'use client';

import type { SfuProducerInfo, SfuSource } from '@relay/shared';
import type { Consumer, Device, Transport } from 'mediasoup-client/types';
import { tx } from '@/lib/i18n';
import type { VoiceTile } from '@/stores/voice';
import type { TransportHost } from '../types';
import {
  AUDIO_SLOT,
  SCREEN_TOP_LAYER,
  TOP_SPATIAL_LAYER,
  type Ask,
  type ConsumerPayload,
} from './protocol';

/**
 * Чужие дорожки и витрина, которую они собой наполняют.
 *
 * Владеет всем, что относится к собеседникам: подписками, их именами, тем,
 * какое видео сейчас отдано плитке, и каким слоем simulcast сервер отвечает.
 * Наружу отсюда уходит ровно одно — плитка; сюда снаружи не пишет никто.
 */

/** Чужая дорожка, которую мы слушаем: сам consumer плюс чья она и какой роли. */
export interface ConsumerEntry {
  /** Ключ — id producer'а на той стороне: по нему сервер сообщает о закрытии. */
  producerId: string;
  consumer: Consumer;
  peerId: string;
  source: SfuSource;
}

export interface SubscribeDeps {
  host: TransportHost;
  /** Транспорт, по которому едут чужие дорожки (лестница его пересобирает). */
  recvTransport(): Transport | null;
  device(): Device | null;
  ask: Ask;
  /**
   * Стоит ли наша связь с сервером. От этого зависит надпись на плитке — и
   * только от этого: медиа здесь общее, и ждёт плитка не собеседника, а нас.
   */
  linked(): boolean;
}

type ScreenOffers = Map<string, Partial<Record<'screen' | 'screen-audio', string>>>;

export interface Subscriber {
  /** Объявления до начала сверки, включая ещё не выбранные зрителем. */
  screenOffers(): ScreenOffers;
  /**
   * Подписаться на дорожку — если она нам нужна. Трансляцию (экран и её звук)
   * берём, только когда зритель нажал «Смотреть»; до того лишь запоминаем, что
   * она есть, и говорим об этом плитке.
   */
  consume(peerId: string, info: SfuProducerInfo): Promise<void>;
  /** Собеседник закрыл дорожку (а не мы перестали её слушать). */
  producerClosed(producerId: string): void;
  watch(peerId: string): Promise<void>;
  unwatch(peerId: string): void;
  /** Подписаться на всё, что объявилось, пока транспорт ещё не стоял. */
  drainPending(): Promise<void>;
  /** Дослать неподтверждённые закрытия после восстановления того же сокета. */
  retryClosures(): void;
  /** Сначала принять весь снимок без ожидания сети. Закрытие отменит и ожидающую подписку. */
  queue(peerId: string, info: SfuProducerInfo): void;
  /** Перестать слушать дорожку. Сама дорожка у собеседника может и жить дальше. */
  dropConsumer(producerId: string): void;
  /** Собеседник появился: плитка, имя, надпись. Дорожки приедут следом. */
  addPeer(peerId: string, name: string): void;
  dropPeer(peerId: string): void;
  rename(peerId: string, name: string): void;
  peerIds(): string[];
  nameOf(peerId: string): string | undefined;
  entries(): ConsumerEntry[];
  /**
   * Пересборка приёма: подписки в полёте брошены — их транспорт закрыт, ответа
   * не будет, а доехавшая закроется сама. Возвращает, на что подписаться заново.
   */
  detachInFlight(): { peerId: string; info: SfuProducerInfo }[];
  /** Крупный план сменился — перекладываем слои simulcast. */
  setFocus(id: string | null): void;
  /**
   * Сколько пикселей устройства по высоте занимает плитка трансляции
   * собеседника (0 — её не видно). По нему выбирается слой и пауза.
   */
  setView(peerId: string, px: number): void;
  /** Сервер сообщил, какой слой реально отдаёт по этому consumer'у. */
  layerReported(consumerId: string, spatialLayer: number | null): void;
  layerOf(consumerId: string): number | null;
  /** Сказать на всех плитках, что связь чинится (или что починили). */
  sayAll(state: 'reconnecting' | 'settled'): void;
  /** Пересчитать надпись на одной плитке по состоянию нашей связи. */
  sayTileState(peerId: string): void;
  /** Разбор: закрыть подписки и забыть собеседников. Плитки снимает дирижёр. */
  clear(): void;
}

export function createSubscriber({
  host,
  recvTransport,
  device,
  ask,
  linked,
}: SubscribeDeps): Subscriber {
  // Consumer'ы по producerId — так их снимает `producer-closed`.
  const consumers = new Map<string, ConsumerEntry>();
  const names = new Map<string, string>();
  // Какая видеодорожка сейчас отдана плитке собеседника (null — показываем
  // аватарку). По ней `syncTileVideo` решает, есть ли что менять.
  const shownVideo = new Map<string, MediaStreamTrack | null>();
  // Реально доехавший слой simulcast по consumerId — сервер сообщает его сам
  // (`consumer-layers`), это факт, а не наша заявка в `preferred-layers`.
  const gotLayer = new Map<string, number | null>();
  let focusedId: string | null = null;
  // Чужие дорожки, объявленные раньше, чем у нас встал приёмный транспорт.
  // Подписаться на них в тот момент нельзя, а забыть — значит остаться без
  // звука до конца звонка (см. ниже).
  type Subscription = { peerId: string; info: SfuProducerInfo };
  const pending = new Map<string, Subscription>();
  // Объект попытки служит жетоном. Отмена сразу освобождает id для повтора.
  const consuming = new Map<string, Subscription>();
  // Идентификатор consumer уникален для попытки. Повтор не затронет новый просмотр.
  const closing = new Set<string>();
  // Высота плитки трансляции на экране зрителя в пикселях устройства — по
  // собеседнику; и что мы уже попросили у сервера для каждой подписки экрана.
  const viewPx = new Map<string, number>();
  const screenAsked = new Map<string, { layer: number | null; paused: boolean }>();
  // Выбор зрителя переживает перепубликацию, ошибка — только свой producer.
  type Stream = {
    screen?: SfuProducerInfo;
    'screen-audio'?: SfuProducerInfo;
    state: NonNullable<VoiceTile['watch']>;
  };
  const streams = new Map<string, Stream>();

  function selected(stream: Stream) {
    return stream.state === 'starting' || stream.state === 'watching';
  }

  function sayWatch(peerId: string, stream: Stream) {
    host.setTileWatch(peerId, stream.screen || stream['screen-audio'] ? stream.state : null);
  }

  function waitForResume(peerId: string) {
    const stream = streams.get(peerId);
    if (stream?.state !== 'watching') return;
    stream.state = 'starting';
    sayWatch(peerId, stream);
  }

  function tracksOf(peerId: string, kind: 'audio' | 'video'): MediaStreamTrack[] {
    return [...consumers.values()]
      .filter((e) => e.peerId === peerId && e.consumer.kind === kind)
      .map((e) => e.consumer.track);
  }

  /** Поток для скрытого стока микшера — только звук: видео он не «прокачивает». */
  function audioOf(peerId: string): MediaStream {
    return new MediaStream(tracksOf(peerId, 'audio'));
  }

  /**
   * Отдать плитке видеодорожку собеседника — новым объектом потока и ТОЛЬКО
   * когда она действительно сменилась.
   *
   * Оба условия здесь выстраданы. Новый объект нужен потому, что дорожки в поток
   * кладём мы сами, а скриптовый `MediaStream.addTrack()` события `addtrack` не
   * порождает — по спецификации его шлёт только движок (в mesh поток приезжал из
   * `ontrack`, там движок и слал). Плитка подписана ровно на это событие, так что
   * подмена дорожки в прежнем потоке для неё не происходит вовсе: видео приезжает,
   * декодируется и навсегда остаётся невидимым под аватаркой.
   *
   * А «только когда сменилась» — потому что каждый новый объект это ещё и
   * переприсваивание `srcObject`, которое обрывает висящий `play()` с AbortError.
   * Подписки приходят пачкой (mic, screen, screen-audio при входе в идущий
   * разговор), и пересборка на каждую давала очередь оборванных play() — а плитка
   * считает любой отказ play() запретом автовоспроизведения и показывает «браузер
   * заглушил звук». Звук до плитки всё равно не доходит: он идёт в микшер, а
   * элемент заглушён навсегда, — поэтому здесь ровно одна видеодорожка и ничего
   * больше.
   */
  function syncTileVideo(peerId: string) {
    const track = tracksOf(peerId, 'video')[0] ?? null;
    if ((shownVideo.get(peerId) ?? null) === track) return;
    shownVideo.set(peerId, track);
    host.addTile(
      peerId,
      names.get(peerId) ?? tx('voice.peer.fallback'),
      new MediaStream(track ? [track] : []),
      false,
    );
  }

  /**
   * Веха «пакеты реально пошли». Дорожка consumer'а рождается `muted` и снимает
   * мут первым дошедшим RTP — но полагаться на одно лишь событие нельзя: живьём
   * оно не пришло ни разу, ни при входе, ни в идущем разговоре. Поэтому сначала
   * смотрим само свойство, и только если дорожка ещё молчит — ждём событие.
   */
  function reportRtp(track: MediaStreamTrack, source: SfuSource, peerId: string) {
    const tell = () => host.diag('sfu rtp', `${source} from ${peerId}`);
    if (!track.muted) {
      tell();
      return;
    }
    const onRtp = () => {
      track.removeEventListener('unmute', onRtp);
      tell();
    };
    track.addEventListener('unmute', onRtp);
  }

  /**
   * Трансляция — всегда верхний слой, то есть ровно то, что выбрал стример:
   * поставил 2K — зритель получает 2K, в плитке любого размера (решение
   * владельца 2026-10-04; раньше плитке ниже 792 пикселей доставался нижний
   * слой 720p, и выбор стримера у зрителя на Windows не менялся вовсе).
   * Нижний слой остался запасным: медиасервер сам переводит на него зрителя,
   * чей канал верхний не тянет, и сам же возвращает обратно.
   *
   * Невидимую плитку (развёрнута другая) сервер не шлёт вовсе — это не
   * экономия качества, а поток, которого никто не видит.
   *
   * Отвечает, нужно ли отпускать подписку с паузы (её задаёт протокол входа).
   */
  function applyScreenView(peerId: string, consumer: Consumer): boolean {
    const asked = screenAsked.get(consumer.id) ?? { layer: null, paused: true };
    screenAsked.set(consumer.id, asked);
    if (viewPx.get(peerId) === 0) {
      if (!asked.paused) {
        screenAsked.set(consumer.id, { ...asked, paused: true });
        void ask('pause', { consumerId: consumer.id });
      }
      return false;
    }
    if (asked.layer !== SCREEN_TOP_LAYER) {
      asked.layer = SCREEN_TOP_LAYER;
      void ask('preferred-layers', { consumerId: consumer.id, spatialLayer: SCREEN_TOP_LAYER });
    }
    if (!asked.paused) return false;
    asked.paused = false;
    return true;
  }

  // Плитка на весь экран просит верхний слой, остальные — нижний. Без этого
  // simulcast бессмысленен: сервер по умолчанию отдаёт максимум всем.
  function applyLayers(peerId: string, consumer: Consumer) {
    if (consumer.kind !== 'video') return;
    if (consumers.get(consumer.producerId)?.source === 'screen') {
      if (applyScreenView(peerId, consumer)) void resumeConsumer(consumer, 'screen', peerId);
      return;
    }
    const spatialLayer = !focusedId || focusedId === peerId ? TOP_SPATIAL_LAYER : 0;
    void ask('preferred-layers', { consumerId: consumer.id, spatialLayer });
  }

  /**
   * Надпись «соединение…» на плитке собеседника.
   *
   * Ждёт она не его, а нас: медиа здесь одно на всех и идёт через сервер, и как
   * только наши транспорты встали, ждать больше нечего. Раньше надпись снимала
   * первая удавшаяся подписка — и собеседник, который не публикует ничего
   * (не выдали микрофон; слушатель закрытого канала своих дорожек не отдаёт
   * вовсе), оставался в «соединение…» до конца звонка. В mesh этого не бывает:
   * там надпись снимает `connected` самого соединения, а не приехавшая дорожка.
   */
  function sayTileState(peerId: string) {
    host.setTileState(peerId, linked() ? '' : 'tile.state.connecting');
  }

  // Протокол требует именно такого порядка: consumer приходит на паузе, трек
  // подключён — только теперь просим пустить пакеты. Не дошло — дорожка так и
  // останется на паузе навсегда, и это неотличимо от «прислали чёрный кадр».
  async function resumeConsumer(consumer: Consumer, source: SfuSource, peerId: string) {
    if (source === 'screen') waitForResume(peerId);
    const view = screenAsked.get(consumer.id);
    let reason: string | undefined;
    const ok = await ask('resume', { consumerId: consumer.id }, (error) => (reason = error));
    // Пока ждали, могли смениться просмотр, транспорт или видимость этой же плитки.
    if (
      consumers.get(consumer.producerId)?.consumer !== consumer ||
      screenAsked.get(consumer.id) !== view
    )
      return;
    if (!ok) {
      host.diag('sfu resume failed', `${source} from ${peerId}`);
      if (source === 'screen') failScreen(peerId, reason);
      if (source === 'screen-audio') release(consumer.producerId);
      return;
    }
    const stream = streams.get(peerId);
    if (source !== 'screen' || stream?.screen?.id !== consumer.producerId) return;
    stream.state = 'watching';
    sayWatch(peerId, stream);
    const audio = stream['screen-audio'];
    if (audio) await subscribe(peerId, audio);
  }

  function dropConsumer(producerId: string) {
    const entry = consumers.get(producerId);
    if (!entry) return;
    if (entry.source === 'screen') waitForResume(entry.peerId);
    consumers.delete(producerId);
    gotLayer.delete(entry.consumer.id);
    screenAsked.delete(entry.consumer.id);
    entry.consumer.close();
    // Дорожки не стало — плитке нужен новый объект потока, иначе она об этом не
    // узнает (`removetrack` скриптовый `removeTrack()` тоже не порождает) и
    // оставит замёрзший последний кадр законченного показа.
    syncTileVideo(entry.peerId);
    // `close()` дорожку останавливает, но `ended` не шлёт — узел микшера
    // пришлось бы оставить висеть. Снимаем его явно.
    if (entry.consumer.kind === 'audio') {
      host.detachRemoteAudio(entry.peerId, entry.consumer.track);
    }
  }

  async function closeRemote(consumerId: string) {
    closing.add(consumerId);
    const ok = await ask('close-consumer', { consumerId }, (reason) => {
      if (reason === 'no-consumer') closing.delete(consumerId);
    });
    if (ok) closing.delete(consumerId);
  }

  /**
   * Перестать слушать дорожку по своей воле — и сказать об этом серверу.
   * `dropConsumer` закрывает подписку только у нас: когда дорожку закрыл сам
   * собеседник или разобран весь транспорт, сервер это знает и так, а здесь
   * нет — и слал бы поток дальше, в транспорт, где его никто не принимает.
   */
  function release(producerId: string) {
    pending.delete(producerId);
    consuming.delete(producerId);
    const entry = consumers.get(producerId);
    if (!entry) return;
    void closeRemote(entry.consumer.id);
    dropConsumer(producerId);
  }

  function stopStream(peerId: string, stream: Stream, state: Stream['state']) {
    stream.state = state;
    if (stream.screen) release(stream.screen.id);
    if (stream['screen-audio']) release(stream['screen-audio'].id);
    sayWatch(peerId, stream);
  }

  function failScreen(peerId: string, reason?: string) {
    const stream = streams.get(peerId);
    if (stream) stopStream(peerId, stream, reason === 'cannot-consume' ? 'unsupported' : 'failed');
  }

  async function subscribe(peerId: string, info: SfuProducerInfo) {
    // На один producer — один consumer. Иначе `drainPending` подписался бы
    // второй раз на то, что уже слушаем, и сервер послушно отдал бы копию.
    if (consumers.has(info.id) || consuming.has(info.id)) return;
    const transport = recvTransport();
    const dev = device();
    if (!transport || !dev) {
      // Собеседник объявил дорожку раньше, чем мы успели построить приёмный
      // транспорт, — а он строится двумя запросами к серверу, так что окно
      // это открыто на каждом входе и на каждой пересборке. Кто вошёл в
      // канал вторым, в своём `welcome` видел первого ЕЩЁ БЕЗ дорожек, и
      // единственное сообщение о них — то самое, которое мы сейчас держим в
      // руках. Потерять его значит не услышать человека до конца звонка;
      // раньше оно молча терялось.
      pending.set(info.id, { peerId, info });
      host.diag('sfu consume deferred', `${info.source} from ${peerId}`);
      return;
    }
    pending.delete(info.id);
    const attempt = { peerId, info };
    consuming.set(info.id, attempt);
    const current = () =>
      consuming.get(info.id) === attempt && transport === recvTransport() && !transport.closed;
    let reason: string | undefined;
    let c: ConsumerPayload | undefined;
    let consumer: Consumer;
    try {
      const res = await ask(
        'consume',
        {
          transportId: transport.id,
          producerId: info.id,
          rtpCapabilities: dev.recvRtpCapabilities,
        },
        (error) => (reason = error),
      );
      if (!res) {
        // Отказ в подписке — это «его дорожка есть, но у меня её нет», а на
        // десктоп-оболочке консоли никто не видит. Веху обязан увидеть сервер.
        if (!current()) return;
        host.diag('sfu consume denied', `${info.source} ${info.kind}`);
        if (info.source === 'screen') failScreen(peerId, reason);
        return;
      }
      c = res.consumer;
      if (!current()) {
        if (transport === recvTransport()) void closeRemote(c.id);
        return;
      }
      consumer = await transport.consume({
        id: c.id,
        producerId: c.producerId,
        kind: c.kind,
        rtpParameters: c.rtpParameters,
      });
      if (!current()) {
        if (transport === recvTransport()) void closeRemote(c.id);
        consumer.close();
        return;
      }
    } catch {
      if (c && transport === recvTransport()) void closeRemote(c.id);
      if (!current()) return;
      host.diag('sfu consume failed', `${info.source} ${info.kind}`);
      if (info.source === 'screen') failScreen(peerId);
      return;
    } finally {
      if (consuming.get(info.id) === attempt) consuming.delete(info.id);
    }
    consumers.set(c.producerId, { producerId: c.producerId, consumer, peerId, source: c.source });
    // Единственное доказательство, что пакеты реально пошли: дорожка consumer'а
    // рождается `muted` и снимает мут первым же дошедшим RTP. Без этой вехи
    // «подписался, но чёрный экран» и «подписался, и ничего не прислали» с
    // сервера выглядят одинаково.
    if (c.kind === 'video') reportRtp(consumer.track, c.source, peerId);

    syncTileVideo(peerId);

    // Трансляцию, плитку которой зритель сейчас не видит, с паузы не
    // отпускаем вовсе: отпустит её `setView`, когда плитка покажется.
    if (c.kind === 'video' && c.source === 'screen') {
      if (applyScreenView(peerId, consumer)) await resumeConsumer(consumer, c.source, peerId);
      return;
    }

    if (c.kind === 'audio') {
      // Звук — в тот же микшер, что и в mesh: громкость по собеседнику, VAD,
      // разделение «голос / звук демонстрации». Само видео на плитке заглушено.
      host.attachRemoteAudio(
        peerId,
        consumer.track,
        AUDIO_SLOT[c.source] ?? '9',
        audioOf(peerId),
        c.source === 'mic' ? 'voice' : 'screen',
      );
    } else {
      applyLayers(peerId, consumer);
    }

    await resumeConsumer(consumer, c.source, peerId);
  }

  function wanted(peerId: string, info: SfuProducerInfo) {
    const source = info.source;
    if (source === 'screen' || source === 'screen-audio') {
      const stream: Stream = streams.get(peerId) ?? { state: 'offered' };
      streams.set(peerId, stream);
      const previous = stream[source];
      if (previous?.id !== info.id) {
        if (previous) {
          release(previous.id);
          if (source === 'screen' && stream['screen-audio']) release(stream['screen-audio'].id);
        }
        stream[source] = info;
        if (source === 'screen') stream.state = selected(stream) ? 'starting' : 'offered';
      }
      sayWatch(peerId, stream);
      if (!selected(stream)) return false;
      // Из снимка или new-producer звук может приехать между consume и resume
      // экрана. Его запустит только подтверждённая подписка на видео.
      if (source === 'screen-audio' && stream.state === 'starting') return false;
    }
    return true;
  }

  return {
    async consume(peerId, info) {
      if (wanted(peerId, info)) await subscribe(peerId, info);
    },

    queue(peerId, info) {
      if (wanted(peerId, info) && !consumers.has(info.id) && !consuming.has(info.id))
        pending.set(info.id, { peerId, info });
    },

    screenOffers() {
      const offers: ScreenOffers = new Map();
      for (const [peerId, stream] of streams) {
        offers.set(peerId, {
          screen: stream.screen?.id,
          'screen-audio': stream['screen-audio']?.id,
        });
      }
      return offers;
    },

    retryClosures() {
      for (const id of closing) void closeRemote(id);
    },

    async drainPending() {
      for (const [id, attempt] of [...pending]) {
        if (pending.get(id) === attempt) await subscribe(attempt.peerId, attempt.info);
      }
    },

    dropConsumer,

    producerClosed(producerId) {
      pending.delete(producerId);
      consuming.delete(producerId);
      dropConsumer(producerId);
      for (const [peerId, stream] of streams) {
        if (stream.screen?.id === producerId) {
          delete stream.screen;
          if (stream['screen-audio']) release(stream['screen-audio'].id);
          stream.state = selected(stream) ? 'starting' : 'offered';
        } else if (stream['screen-audio']?.id === producerId) {
          delete stream['screen-audio'];
        } else continue;
        sayWatch(peerId, stream);
      }
    },

    async watch(peerId) {
      const stream = streams.get(peerId);
      if (!stream || selected(stream)) return;
      const info = stream.screen ?? stream['screen-audio'];
      if (!info) return;
      stream.state = stream.screen ? 'starting' : 'watching';
      sayWatch(peerId, stream);
      await subscribe(peerId, info);
    },

    unwatch(peerId) {
      const stream = streams.get(peerId);
      if (stream && selected(stream)) stopStream(peerId, stream, 'offered');
    },

    addPeer(peerId, name) {
      const shown = name || tx('voice.peer.fallback');
      names.set(peerId, shown);
      host.addTile(peerId, shown, null, false);
      sayTileState(peerId);
    },

    dropPeer(peerId) {
      for (const requests of [pending, consuming]) {
        for (const [id, attempt] of requests) if (attempt.peerId === peerId) requests.delete(id);
      }
      for (const entry of [...consumers.values()]) {
        if (entry.peerId === peerId) dropConsumer(entry.producerId);
      }
      names.delete(peerId);
      shownVideo.delete(peerId);
      viewPx.delete(peerId);
      streams.delete(peerId);
      host.removeTile(peerId);
    },

    rename(peerId, name) {
      names.set(peerId, name);
    },

    peerIds: () => [...names.keys()],
    nameOf: (peerId) => names.get(peerId),
    entries: () => [...consumers.values()],

    setFocus(id) {
      focusedId = id;
      for (const entry of consumers.values()) applyLayers(entry.peerId, entry.consumer);
    },

    setView(peerId, px) {
      if (viewPx.get(peerId) === px) return;
      viewPx.set(peerId, px);
      for (const entry of consumers.values()) {
        if (entry.peerId === peerId && entry.source === 'screen') {
          applyLayers(entry.peerId, entry.consumer);
        }
      }
    },

    layerReported(consumerId, spatialLayer) {
      gotLayer.set(consumerId, spatialLayer);
    },
    layerOf: (consumerId) => gotLayer.get(consumerId) ?? null,

    sayAll(state) {
      for (const peerId of names.keys()) {
        host.setTileState(peerId, state === 'reconnecting' ? 'tile.state.reconnecting' : '');
      }
    },

    sayTileState,

    detachInFlight() {
      closing.clear();
      const again = [...consuming.values()];
      consuming.clear();
      return again;
    },

    clear() {
      closing.clear();
      pending.clear();
      consuming.clear();
      streams.clear();
      viewPx.clear();
      screenAsked.clear();
      consumers.forEach((e) => e.consumer.close());
      consumers.clear();
      names.clear();
      shownVideo.clear();
      gotLayer.clear();
      focusedId = null;
    },
  };
}
