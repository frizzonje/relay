'use client';

import type { UplinkStatus } from '@/stores/voice';
import type { TransportHost } from '../types';
import { gradeQuality, pingGrade } from '../quality';
import { reportScreenSend, mergeSendVideo } from '../screen-send';
import {
  netDelta,
  createSendSampler,
  type SendVideo,
  readStats,
  toHistory,
  worseUplink,
  type NetSnapshot,
  type StatsSnapshot,
} from '../stats';
import { createScreenTelemetry } from '../screen-telemetry';
import type { Silence, SilenceFix } from './silence';

/**
 * Всё, что показывают о звонке цифры: пинг, палочки качества на плитках,
 * здоровье своего аплинка и сторож односторонней тишины.
 *
 * Читатели разные, а источник у них один — снимок статистики за тик. Поэтому и
 * предмет один: разведи их по разным местам, и они снова начнут спрашивать
 * `getStats` каждый сам, каждый в свой момент времени. Точно так же устроены
 * метрики SFU (`sfu/metrics.ts`).
 *
 * Палочки — тот же getStats, что кормит панель пинга, но пер-пир: RTT из
 * candidate-pair, потери за интервал (дельта packetsLost/Received между тиками)
 * и джиттер аудио. Результат едет в `tile.net`, рисует его SignalBars.
 *
 * Пороги, проценты и битрейт — в `lib/voice/quality.ts`: по тем же цифрам
 * считает SFU-транспорт, и расходиться им нельзя. Палочка должна значить одно
 * и то же, каким бы транспортом ни пришёл звук.
 */

/** Собеседник глазами метрик. */
export interface MetricsPeer {
  name: string;
  pc: RTCPeerConnection;
  /**
   * Сводное состояние, а не сырой `connectionState`: на Safari/iOS последний
   * ненадёжен — висит в 'connecting' при живом медиа.
   */
  connected: boolean;
}

export interface MetricsDeps {
  host: TransportHost;
  silence: Silence;
  /** Таблица собеседников на этот тик. */
  peers(): Map<string, MetricsPeer>;
  /** Мы в звонке? Вне его цифрам некуда ехать. */
  inRoom(): boolean;
  /** Смотрит ли собеседник нашу трансляцию — только таким она и уходит. */
  receivesScreen(peerId: string): boolean;
  watchingScreen(peerId: string): boolean;
  /** Починить связь, в которой звук был и пропал. Чинит лестница, не метрики. */
  repair(peerId: string, fix: SilenceFix): void;
}

export interface Metrics {
  /** Тик опроса: один снимок с каждого соединения, все читатели по нему. */
  tick(): Promise<void>;
  /** Соединения больше нет — историю счётчиков с ним. */
  forget(peerId: string): void;
  reset(): void;
}

export function createMetrics({
  host,
  silence,
  peers,
  inRoom,
  receivesScreen,
  watchingScreen,
  repair,
}: MetricsDeps): Metrics {
  const netHistory = new Map<string, NetSnapshot>();
  // Плашка своей трансляции: напрямую поток уходит каждому собеседнику свой,
  // и на плашке — их сумма, а не размер захвата.
  function connection(id: string, pc: RTCPeerConnection) {
    const telemetry = createScreenTelemetry((event, detail) =>
      host.diag(event, event === 'screen tx' ? `${id} ${detail}` : detail),
    );
    return { pc, telemetry, sampler: createSendSampler(), track: null as MediaStreamTrack | null };
  }
  const screens = new Map<string, ReturnType<typeof connection>>();

  /**
   * Один снимок с каждого соединения за тик — и три читателя на него.
   *
   * Раньше пинг, палочки и сторож тишины ходили в `getStats` каждый сам, то
   * есть на пятерых с видео выходило пятнадцать полных снимков статистики
   * каждые три секунды. Дело даже не в работе: это были три РАЗНЫХ момента
   * времени, и сторож видел байты, которых палочки в том же тике уже не
   * видели. Свести такие показания в одну картину нельзя в принципе.
   */
  function collect(table: Map<string, MetricsPeer>) {
    return Promise.all(
      [...table].map(async ([id, peer]) => {
        if (!peer.connected) return null;
        const track = host.screenOn() && receivesScreen(id) ? host.videoTrack() : null;
        const watching = watchingScreen(id);
        try {
          return { id, peer, track, watching, report: await peer.pc.getStats() };
        } catch {
          return null; // соединение могло закрыться
        }
      }),
    );
  }

  function summarize(samples: Awaited<ReturnType<typeof collect>>, live: Map<string, MetricsPeer>) {
    const snaps = new Map<string, StatsSnapshot>();
    const sends: (SendVideo | null)[] = [];
    for (const sample of samples) {
      if (!sample || live.get(sample.id)?.pc !== sample.peer.pc) continue;
      const { id, peer, track, watching, report } = sample;
      const snap = readStats(report);
      snaps.set(id, snap);
      let state = screens.get(id);
      if (!state || state.pc !== peer.pc) {
        state = connection(id, peer.pc);
        screens.set(id, state);
      }
      state.telemetry.rx(id, watching && watchingScreen(id) ? report : null, null);
      // Видео-sender в mesh общий у камеры и экрана: при идущей трансляции
      // исходящее видео — это она. Тем, кто не смотрит, она не уходит, а их
      // отчёт хранит застывшие цифры прошлого — его не считаем.
      if (state.track !== track) {
        state.track = track;
        state.sampler.reset();
        state.telemetry.tx(null);
      }
      if (host.screenOn()) {
        const send = track && track === host.videoTrack() && receivesScreen(id);
        if (!send) state.sampler.reset();
        const video = send ? state.sampler.read(report) : null;
        state.telemetry.tx(send ? report : null);
        snap.uplink = video?.limit ?? 'ok';
        sends.push(video);
      }
    }
    for (const [id, state] of screens) if (!snaps.has(id)) state.sampler.reset();
    return { snaps, sends };
  }

  function updatePing(table: Map<string, MetricsPeer>, snaps: Map<string, StatsSnapshot>) {
    if (table.size === 0) {
      host.setPing({ waiting: true, ms: null, grade: null, label: 'ping.alone' });
      return;
    }

    let rttMs: number | null = null;
    for (const snap of snaps.values()) {
      if (snap.rttMs !== null && (rttMs === null || snap.rttMs < rttMs)) rttMs = snap.rttMs;
    }
    // «Устанавливаем связь» и «меряем» — разные вещи: связь есть, а цифры ещё
    // не приехали. Отвечает на это состояние соединения, а не наличие снимка.
    const anyConnected = [...table.values()].some((p) => p.connected);

    if (rttMs === null) {
      host.setPing({
        waiting: true,
        ms: null,
        grade: null,
        label: anyConnected ? 'ping.measuring' : 'ping.connecting',
      });
      return;
    }

    host.setPing({ waiting: false, ms: rttMs, grade: pingGrade(rttMs), label: '' });
  }

  function updatePeerQuality(table: Map<string, MetricsPeer>, snaps: Map<string, StatsSnapshot>) {
    // Худшее «узкое место» аплинка по всем пирам (bandwidth важнее cpu). Считаем
    // за один проход и раскладываем в стор после цикла — это СВОЙ показатель, общий.
    let worstUplink: UplinkStatus = 'ok';

    for (const [id, peer] of table) {
      // Связь переустанавливается — палочки гаснут (bad), метрики неизвестны.
      if (!peer.connected) {
        netHistory.delete(id);
        host.setTileNet(id, {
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
        });
        continue;
      }

      const snap = snaps.get(id);
      if (!snap) continue; // соединение закрылось под руками сборщика
      // Своё «узкое место» — общее на всех: аплинк у нас один, а видим мы его
      // с каждого соединения по-своему. Берём худшее.
      worstUplink = worseUplink(worstUplink, snap.uplink);

      // Потери и битрейт — за интервал, а не накопленным итогом с начала звонка.
      const now = Date.now();
      const delta = netDelta(netHistory.get(id), snap, now);
      netHistory.set(id, toHistory(snap, now));

      host.setTileNet(id, {
        grade: gradeQuality(snap.rttMs, delta.lossPct ?? 0),
        rttMs: snap.rttMs,
        lossPct: delta.lossPct,
        jitterMs: snap.jitterMs,
        relay: snap.relay,
        sendKbps: delta.sendKbps,
        recvKbps: delta.recvKbps,
        videoRes: snap.videoRes,
        fps: snap.fps,
        codec: snap.codec,
      });
    }

    host.setUplink(worstUplink);
  }

  return {
    async tick() {
      if (!inRoom()) return;
      const table = peers();
      const samples = await collect(table);
      if (!inRoom()) return;
      // Пока ждали последнего собеседника, первого могли уже пересобрать.
      // Сверяем все снимки с одной таблицей перед обновлением истории.
      const live = peers();
      const { snaps, sends } = summarize(samples, live);
      reportScreenSend(
        host,
        mergeSendVideo(sends),
        ![...live.keys()].some((id) => receivesScreen(id)),
      );
      updatePing(live, snaps);
      // Палочки — до сторожа: сторож чинит связь, и после его ступени снимок
      // этого тика описывал бы соединение, которого уже нет.
      updatePeerQuality(live, snaps);
      const probes = [...table]
        .filter(([id, peer]) => live.get(id)?.pc === peer.pc)
        .map(([id, peer]) => ({
          id,
          name: peer.name,
          pc: peer.pc,
          connected: peer.connected,
          audioBytesRecv: snaps.get(id)?.audioBytesRecv ?? null,
        }));
      for (const { peerId, fix } of silence.check(probes)) repair(peerId, fix);
    },

    forget(peerId) {
      screens.delete(peerId);
      netHistory.delete(peerId);
    },

    reset() {
      screens.clear();
      netHistory.clear();
      host.setScreenSend(null);
    },
  };
}
