'use client';

import type { Transport } from 'mediasoup-client/types';
import type { TransportHost } from '../types';
import { gradeQuality, pingGrade, SILENCE_MS } from '../quality';
import { reportScreenSend } from '../screen-send';
import { createScreenTelemetry } from '../screen-telemetry';
import {
  netDelta,
  readStats,
  sumStats,
  toHistory,
  type NetSnapshot,
  type SendVideo,
  type StatsSnapshot,
} from '../stats';
import { SCREEN_TOP_LAYER, TOP_SPATIAL_LAYER, type Ask } from './protocol';
import type { ConsumerEntry, Subscriber } from './subscribe';
import type { UplinkStatus } from '@/stores/voice';

/**
 * Всё, что показывают о звонке цифры: пинг, палочки качества, здоровье своего
 * аплинка и сторож односторонней тишины.
 *
 * Читатели разные, а источник у них один — снимок статистики за тик (см.
 * ../stats.ts). Поэтому и предмет один: разведи их по разным местам, и они
 * снова начнут спрашивать `getStats` каждый сам, каждый в свой момент времени.
 */

/** Отсев пропавших снимков, он же сужение типа: `undefined` из карты сюда не едет. */
const isSnapshot = (s: StatsSnapshot | undefined): s is StatsSnapshot => s !== undefined;

export interface MetricsDeps {
  host: TransportHost;
  subscriber: Subscriber;
  ask: Ask;
  /** Транспорты до сервера — с них снимается RTT. */
  transports(): (Transport | null)[];
  /** Здоровье своего аплинка знает публикация: producer'ы у неё. */
  uplink(): Promise<UplinkStatus>;
  /** Что уходит с трансляции экрана — тоже у публикации. */
  screenSend(): Promise<SendVideo | null>;
  screenIdle(): boolean;
  /** Развалилась ли связь с сервером. */
  broken(): boolean;
  /** Встали ли мы хоть раз и не сдались ли уже. */
  isUp(): boolean;
  gaveUp(): boolean;
  /** Ступени починки пути до сервера — те же, которыми ходит лестница. */
  restartIce(): Promise<void>;
  rebuild(): Promise<void>;
}

export interface Metrics {
  /** Тик опроса: один снимок с каждого источника, все читатели по нему. */
  tick(): Promise<void>;
  /**
   * Погасить палочки у всех сразу: путь до медиасервера один на всех, и если
   * развалился он, то про связь с каждым мы не знаем ничего.
   *
   * Гасить приходится явно. Само по себе молчание транспорта выглядит на
   * счётчиках consumer'ов как полный штиль: потерь за интервал ноль, rtt
   * `null`, — и `gradeQuality(null, 0)` уверенно рисует четыре палочки ровно в
   * ту минуту, когда связи нет. Индикатор для того и нужен, чтобы в тишине
   * ответить «у меня или у него», и врать он не имеет права. В mesh это есть с
   * самого начала (`connState !== 'connected'` — и всё в `null`).
   */
  dim(): void;
  reset(): void;
}

export function createMetrics({
  host,
  subscriber,
  ask,
  transports,
  uplink,
  screenSend,
  screenIdle,
  broken,
  isUp,
  gaveUp,
  restartIce,
  rebuild,
}: MetricsDeps): Metrics {
  // Счётчики прошлого тика по собеседникам — из них считаются потери за
  // интервал и мгновенный битрейт.
  const netHistory = new Map<string, NetSnapshot>();
  // Входящий звук по consumer: сколько байт видели в прошлый раз, когда они
  // в последний раз росли и сколько раз мы уже будили эту дорожку.
  let audioFlow = new WeakMap<
    ConsumerEntry['consumer'],
    { bytes: number; since: number; kicks: number }
  >();
  // Что доходит до нас с чужих трансляций — в серверный лог (см. screen-telemetry.ts).
  const telemetry = createScreenTelemetry((event, detail) => host.diag(event, detail));

  function dim() {
    for (const peerId of subscriber.peerIds()) {
      netHistory.delete(peerId);
      host.setTileNet(peerId, {
        grade: 'bad',
        rttMs: null,
        lossPct: null,
        jitterMs: null,
        relay: null,
        sendKbps: null,
        recvKbps: null,
        videoRes: null,
        fps: null,
        codec: null,
        via: 'sfu',
        layer: null,
      });
    }
  }

  // ── Палочки качества ──────────────────────────────────────────────────
  //
  // Семантика здесь другая, чем в mesh, и подменять одно другим нельзя: RTT и
  // потери — это НАШ канал до сервера, а не до собеседника; его половину пути
  // мы не видим в принципе. Поэтому «↑ кбит/с к нему» и «через реле» на плитке
  // молчат (их больше нет), зато появляется то, чего в mesh не бывает: какой
  // слой simulcast реально доехал. Тултип помечен `via: 'sfu'`.

  /** RTT до медиасервера — общий для всех плиток: путь-то один. */
  async function serverRtt(): Promise<number | null> {
    for (const transport of transports()) {
      if (!transport || transport.closed) continue;
      try {
        const rtt = readStats(await transport.getStats()).rttMs;
        if (rtt != null) return rtt;
      } catch {
        /* транспорт мог закрыться под руками — просто пробуем второй */
      }
    }
    return null;
  }

  function updatePing(rtt: number | null) {
    if (subscriber.peerIds().length === 0) {
      host.setPing({ waiting: true, ms: null, grade: null, label: 'ping.alone' });
      return;
    }
    if (rtt == null) {
      host.setPing({
        waiting: true,
        ms: null,
        grade: null,
        label: isUp() ? 'ping.measuring' : 'ping.connecting',
      });
      return;
    }
    host.setPing({ waiting: false, ms: rtt, grade: pingGrade(rtt), label: '' });
  }

  /**
   * Один снимок с каждой чужой дорожки за тик — и два читателя на него.
   *
   * Палочки и сторож тишины спрашивали каждый свой `getStats`, то есть звук
   * собеседника опрашивался дважды за тик и в два разных момента: сторож видел
   * байты, которых палочки в том же тике уже не видели.
   */
  async function collectConsumerStats(): Promise<Map<string, StatsSnapshot>> {
    const snaps = new Map<string, StatsSnapshot>();
    const watched = new Set<string>();
    for (const entry of subscriber.entries()) {
      if (entry.consumer.closed) continue;
      try {
        const report = await entry.consumer.getStats();
        snaps.set(entry.producerId, readStats(report));
        if (entry.source === 'screen') {
          watched.add(entry.peerId);
          telemetry.rx(entry.peerId, report, subscriber.layerOf(entry.consumer.id));
        }
      } catch {
        /* consumer мог закрыться между тиками */
      }
    }
    for (const peerId of subscriber.peerIds()) {
      if (!watched.has(peerId)) telemetry.rx(peerId, null, null);
    }
    return snaps;
  }

  function updatePeerQuality(rtt: number | null, snaps: Map<string, StatsSnapshot>) {
    // Связь до сервера развалилась — мерить нечего и незачем: см. `dim`.
    if (broken()) {
      dim();
      return;
    }
    const byPeer = new Map<string, ConsumerEntry[]>();
    for (const entry of subscriber.entries()) {
      const tracks = byPeer.get(entry.peerId);
      if (tracks) tracks.push(entry);
      else byPeer.set(entry.peerId, [entry]);
    }

    for (const peerId of subscriber.peerIds()) {
      const mine = byPeer.get(peerId);
      if (!mine) {
        netHistory.delete(peerId); // ещё ничего не слушаем — мерить нечего
        continue;
      }

      // Дорожек у собеседника несколько, а плитка одна: складываем в один снимок.
      const snap = sumStats(mine.map((e) => snaps.get(e.producerId)).filter(isSnapshot));

      // Потери и битрейт — за интервал, а не накопленным итогом с начала звонка.
      const now = Date.now();
      const delta = netDelta(netHistory.get(peerId), snap, now);
      netHistory.set(peerId, toHistory(snap, now));

      // Слой — той картинки, что на плитке: трансляция главнее камеры. У
      // трансляции слоёв два, и её верхний — это «исходный», как у камеры
      // третий: подпись в тултипе одна на оба случая.
      const screen = mine.find((e) => e.source === 'screen');
      const cam = mine.find((e) => e.source === 'cam');
      const screenLayer = screen ? subscriber.layerOf(screen.consumer.id) : null;
      const layer = screen
        ? screenLayer === SCREEN_TOP_LAYER
          ? TOP_SPATIAL_LAYER
          : screenLayer
        : cam
          ? subscriber.layerOf(cam.consumer.id)
          : null;

      host.setTileNet(peerId, {
        grade: gradeQuality(rtt, delta.lossPct ?? 0),
        rttMs: rtt,
        lossPct: delta.lossPct,
        jitterMs: snap.jitterMs,
        relay: null, // TURN в этом режиме не участвует — путь всегда через сервер
        sendKbps: null, // исходящий у нас общий на всех, «к нему» не существует
        recvKbps: delta.recvKbps,
        videoRes: snap.videoRes,
        fps: snap.fps,
        codec: snap.codec,
        via: 'sfu',
        layer,
      });
    }
  }

  // ── Сторож односторонней тишины ───────────────────────────────────────
  //
  // Самая частая жалоба на звонок: «связь есть, палочки горят, а звука нет, и
  // само не проходит». В mesh её ловит `monitorAudioFlow` по байтам входящего
  // аудио; здесь до сих пор не ловил никто, хотя на медиасервере у этого сбоя
  // есть свой отдельный путь, вдобавок к сетевому: consumer приезжает на паузе
  // и снимается с неё отдельным запросом `resume`. Не дошёл запрос — дорожка
  // осталась на паузе навсегда, и снаружи это неотличимо от «прислали тишину».
  //
  // Отсюда и лестница, и её первая ступень, которой в mesh быть не может:
  // повторить `resume`. Дальше — общая сетевая: переизбрать ICE, потом собрать
  // транспорты заново.
  //
  // Условия «звук шёл и оборвался» здесь, в отличие от mesh, нет намеренно:
  // consumer существует только потому, что у собеседника есть дорожка, — и
  // ноль байт с самого начала как раз и означает ту самую вечную паузу.
  async function monitorAudioFlow(snaps: Map<string, StatsSnapshot>) {
    // Лестница уже идёт своим ходом — второй раз чинить то же самое незачем.
    if (!isUp() || gaveUp() || broken()) return;

    const now = Date.now();
    const wake: { entry: ConsumerEntry; secs: number }[] = [];
    let worstKick = 0;
    // Дорожки, по которым звук идёт: хоть одна — и наш путь до сервера жив.
    let flowing = 0;

    for (const entry of subscriber.entries()) {
      if (entry.consumer.kind !== 'audio' || entry.consumer.closed) continue;
      const snap = snaps.get(entry.producerId);
      if (!snap) continue; // дорожка закрылась под руками сборщика
      const bytes = snap.audioBytesRecv;
      const prev = audioFlow.get(entry.consumer);
      // Рост байтов экрана доказывает, что приём жив. Его пауза штатна,
      // поэтому будить и чинить по тишине можно только микрофоны.
      if (entry.source === 'screen-audio') {
        if (prev && bytes > prev.bytes) flowing += 1;
        audioFlow.set(entry.consumer, { bytes, since: now, kicks: 0 });
        continue;
      }
      if (!prev || bytes > prev.bytes) {
        audioFlow.set(entry.consumer, { bytes, since: now, kicks: 0 });
        flowing += 1;
        // Молчал, а теперь пошёл — снять с плитки надпись, которую поставили мы.
        if (prev?.kicks) subscriber.sayTileState(entry.peerId);
        continue;
      }
      if (now - prev.since <= SILENCE_MS) {
        if (!prev.kicks) flowing += 1; // пауза короче порога — ещё не молчание
        continue;
      }

      // Байты не растут дольше порога. Отметку времени двигаем сразу: она же и
      // не даёт лестнице сорваться в цикл — следующая попытка не раньше чем
      // через SILENCE_MS.
      const kicks = prev.kicks + 1;
      const secs = Math.round((now - prev.since) / 1000);
      audioFlow.set(entry.consumer, { bytes, since: now, kicks });
      const name = subscriber.nameOf(entry.peerId) ?? entry.peerId;
      console.warn(
        `[sfu] нет входящего звука от «${name}» (${entry.peerId}) ${secs}с; bytesReceived=${bytes}`,
      );
      host.setTileState(entry.peerId, 'tile.state.reconnecting');
      if (kicks === 1) wake.push({ entry, secs });
      worstKick = Math.max(worstKick, kicks);
    }

    // Ступень 1 — по каждой молчащей дорожке отдельно: она и молчит отдельно.
    for (const { entry, secs } of wake) {
      host.diag(
        'sfu silence',
        `${subscriber.nameOf(entry.peerId) ?? entry.peerId} ${secs}s: resume`,
      );
      if (!(await ask('resume', { consumerId: entry.consumer.id }))) {
        host.diag('sfu resume failed', `wake ${entry.peerId}`);
      }
    }
    // Ступени 2 и 3 — общие: чинится не дорожка, а путь до сервера. Поэтому и
    // одна попытка на тик, сколько бы дорожек ни молчало.
    //
    // И только когда не слышно НИКОГО. Путь до сервера у нас один на всех: если
    // по нему доходит хоть чей-то звук, он жив, а молчит сам собеседник — у
    // него отвалилась сеть, заснул телефон. Пересобирать в ответ свои
    // транспорты значит заглушить себя для всей комнаты, и делал это раньше
    // каждый слушатель разом (overhype, 29.09: один телефон — и у всех ICE
    // restart с пересборкой). Его плитка и так говорит «переподключение».
    if (flowing > 0) return;
    if (worstKick === 2) {
      host.diag('sfu silence', 'stage 2: restart-ice');
      await restartIce();
    } else if (worstKick > 2) {
      host.diag('sfu silence', 'stage 3: rebuild transports');
      await rebuild();
    }
  }

  return {
    async tick() {
      const rtt = await serverRtt();
      const snaps = await collectConsumerStats();
      updatePing(rtt);
      // Палочки — до сторожа: сторож чинит связь, и после его ступени снимок
      // этого тика описывал бы дорожки, которых уже нет.
      updatePeerQuality(rtt, snaps);
      const send = await screenSend();
      host.setUplink(send?.limit ?? (await uplink()));
      reportScreenSend(host, send, screenIdle());
      await monitorAudioFlow(snaps);
    },

    dim,

    reset() {
      netHistory.clear();
      audioFlow = new WeakMap();
      telemetry.reset();
    },
  };
}
