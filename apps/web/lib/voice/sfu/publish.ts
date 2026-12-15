'use client';

import { createScreenDemand } from './demand';
import type { SfuSource, SfuScreenDemand } from '@relay/shared';
import type { Device, Producer, RtpCodecCapability, Transport } from 'mediasoup-client/types';
import type { UplinkStatus } from '@/stores/voice';
import { setting } from '@/stores/config';
import { SDP_START_BITRATE_KBPS } from '@/lib/voice/sdp';
import type { TransportHost } from '../types';
import { createSendSampler, readStats, worseUplink, type SendVideo } from '../stats';
import { sfuScreenEncodings, type ScreenProfile } from '../screen-profile';
import { createScreenTelemetry } from '../screen-telemetry';
import { describeSender, setSenderParameters } from '../sender-params';
import { isH264, pickScreenCodec, screenCodecs } from './screen-codec';
import {
  AUDIO_ENCODINGS,
  CAM_ENCODINGS,
  MIC_CODEC_OPTIONS,
  SCREEN_AUDIO_CODEC_OPTIONS,
  SignalingError,
  type Ask,
} from './protocol';

/**
 * Лестница simulcast, ужатая под потолок инсталляции (`voice.videoBitrateKbps`).
 *
 * Именно потолок, а не замена: слои различаются не только битрейтом, но и
 * разрешением, и подставить одно число вместо трёх значило бы отдать плитке в
 * 160px тот же поток, что и полноэкранной. Умолчание каталога (2500 кбит/с)
 * выше самого жирного слоя, поэтому инсталляция, где панель не открывали,
 * публикует сегодняшнюю лестницу байт в байт; настройкой её только сжимают.
 */
function camEncodings(): typeof CAM_ENCODINGS {
  const cap = setting<number>('voice.videoBitrateKbps') * 1000;
  return CAM_ENCODINGS.map((layer) => ({ ...layer, maxBitrate: Math.min(layer.maxBitrate, cap) }));
}

/**
 * Голос под потолком инсталляции (`voice.audioBitrateKbps`). Умолчание каталога
 * — те же 128 кбит/с, что стоят в профиле, поэтому ненастроенная инсталляция
 * звучит ровно как вчера.
 */
function micCodecOptions(): typeof MIC_CODEC_OPTIONS {
  return {
    ...MIC_CODEC_OPTIONS,
    opusMaxAverageBitrate: setting<number>('voice.audioBitrateKbps') * 1000,
  };
}

/**
 * Стартовая оценка канала под трансляцию. Без неё движок начинает с 300 кбит/с
 * и разгоняется осторожно: верхний слой включался секунд через десять, а
 * зритель всё это время смотрел мыло (стенд 2026-10-04: со стартом верхний
 * слой идёт с третьей секунды). Тот же старт, что в mesh, но не выше профиля:
 * 720p незачем начинать с четырёх мегабит.
 */
function screenCodecOptions(profile: ScreenProfile) {
  return {
    videoGoogleStartBitrate: Math.min(SDP_START_BITRATE_KBPS, Math.round(profile.bitrate / 1000)),
  };
}

/**
 * Свои дорожки на медиасервере.
 *
 * Уезжают они туда ровно по разу, сколько бы людей ни было в канале, — в этом
 * весь смысл режима. Отсюда и владение: `producers` заводятся, подменяются и
 * закрываются только здесь, а всё остальное про них спрашивает.
 *
 * Транспорт этот файл не держит: его пересобирает лестница восстановления, и
 * ссылка на него протухает. Поэтому — функцией, каждый раз заново.
 */
export interface PublishDeps {
  host: TransportHost;
  /** Транспорт, по которому уходит наше медиа (лестница его пересобирает). */
  sendTransport(): Transport | null;
  device(): Device | null;
  ask: Ask;
}

export interface Publisher {
  setDemand(value: SfuScreenDemand): void;
  reconcileDemand(snapshot: SfuScreenDemand[]): void;
  screenIdle(): boolean;
  /** Отправить всё, что есть: микрофон, звук демонстрации, видео. */
  publishLocal(): Promise<boolean>;
  /** Привести видео-producer к тому, что сейчас в видео-слоте у дирижёра. */
  syncVideo(): Promise<void>;
  /** Применить тумблер «качество/ФПС» к демонстрации. */
  retuneScreen(): Promise<void>;
  /** Подменить микрофонную дорожку, не пересоздавая producer. */
  replaceMic(track: MediaStreamTrack): Promise<void>;
  /** Отправить звук демонстрации: он включается отдельно от картинки. */
  publishScreenAudio(track: MediaStreamTrack): Promise<void>;
  closeProducer(source: SfuSource): void;
  /** Закрыть все свои дорожки молча — сервер и так узнает (выход, разбор). */
  closeAll(): void;
  /** Сколько своих дорожек сейчас едет. Ноль на входе — это немой заход. */
  count(): number;
  /** Здоровье своего аплинка — там же, где в mesh: qualityLimitationReason. */
  uplink(): Promise<UplinkStatus>;
  /** Что реально уходит с трансляции экрана; null — её нет. */
  screenSend(): Promise<SendVideo | null>;
}

/** Высота и кадры того, что снимается сейчас: от них считаются слои и битрейт экрана. */
function trackHeight(track: MediaStreamTrack): number {
  return track.getSettings?.().height ?? 0;
}

function trackFps(track: MediaStreamTrack): number {
  return track.getSettings?.().frameRate ?? 0;
}

export function createPublisher({ host, sendTransport, device, ask }: PublishDeps): Publisher {
  const producers = new Map<SfuSource, Producer>();
  // Публикации, которые уже идут, по роли. Роль публикуют с разных сторон почти
  // разом — вход, сверка после обрыва, тумблер камеры, — а в `producers` она
  // попадает только после ответа сервера. Без этой записи обе проходили
  // проверку «уже течёт»: сервер оставлял вторую, а первая так и кодировалась
  // у нас сиротой — для экрана это двойная нагрузка на процессор и аплинк.
  const inflight = new Map<SfuSource, { track: MediaStreamTrack; run: Promise<boolean> }>();
  // Публикация — запрос к медиасерверу, и пока он летит, роль успевают снять
  // (`closeProducer`: камеру выключили, показ остановили) или разобрать всё
  // (`closeAll`: пересборка, выход). Снятие видит только опубликованное, поэтому
  // каждая публикация несёт номер жизни своей роли и номер эпохи транспорта:
  // доехавшая после снятия закрывается сразу, а не ложится в живые замёрзшим
  // кадром у зрителей.
  const lives = new Map<SfuSource, number>();
  let epoch = 0;
  type Ticket = { life: number; epoch: number };
  const ticketOf = (source: SfuSource): Ticket => ({ life: lives.get(source) ?? 0, epoch });
  // Что реально уходит с трансляции — по слоям, в серверный лог.
  const telemetry = createScreenTelemetry((event, detail) => host.diag(event, detail));

  const demand = createScreenDemand(
    () => inflight.has('screen') || inflight.has('screen-audio'),
    (event, detail) => host.diag(event, detail),
    (source, track) => {
      if (
        track.readyState === 'ended' ||
        !host.screenOn() ||
        producers.get(source)?.track !== track
      )
        return;
      closeProducer(source);
      // new-producer заново запустит выбранные подписки у зрителей.
      if (source === 'screen') void syncVideo();
      else if (host.screenAudioTrack() === track) void produce(source, track);
    },
  );
  const sampler = createSendSampler();
  function resetSample() {
    sampler.reset();
    telemetry.tx(null);
  }

  async function produce(source: SfuSource, track: MediaStreamTrack): Promise<boolean> {
    const ticket = ticketOf(source);
    // При смене окна прежняя публикация сама закроется как устаревшая.
    // Новая проходит те же проверки дорожки и транспорта, что и первая.
    for (let pending = inflight.get(source); pending; pending = inflight.get(source)) {
      if (pending.track === track) return pending.run;
      await pending.run;
      if (ticket.epoch !== epoch || ticket.life !== (lives.get(source) ?? 0)) return false;
    }
    const run = produceNow(source, track, ticket).catch((err) => {
      if (err instanceof SignalingError) return false;
      throw err;
    });
    inflight.set(source, { track, run });
    try {
      return await run;
    } finally {
      // Снятие роли уже могло освободить место следующей публикации.
      if (inflight.get(source)?.run === run) inflight.delete(source);
      demand.settled();
    }
  }

  async function produceNow(
    source: SfuSource,
    track: MediaStreamTrack,
    ticket: Ticket,
  ): Promise<boolean> {
    const transport = sendTransport();
    const dev = device();
    if (!transport || !dev) {
      host.diag('sfu produce skipped', `${source} no transport`);
      return false;
    }
    function current() {
      if (
        ticket.epoch !== epoch ||
        ticket.life !== (lives.get(source) ?? 0) ||
        track.readyState === 'ended' ||
        !transport ||
        transport.closed ||
        transport !== sendTransport()
      )
        return false;
      if (source === 'screen-audio') return host.screenOn() && host.screenAudioTrack() === track;
      if (source === 'mic') return true;
      return host.videoTrack() === track && host.screenOn() === (source === 'screen');
    }
    if (!current()) return false;
    if (track.kind === 'video' && !dev.canProduce('video')) {
      // Тихий отказ здесь — это и есть «звук есть, видео нет»: движок не нашёл
      // ни одного видеокодека роутера в своих send-возможностях (WebKit шлёт
      // почти только H264 нужного профиля). Раньше молчали — теперь кричим, и в
      // консоль, и на сервер: иначе диагностируется только гаданием.
      console.error('[sfu] device cannot produce video — нет совпадающего кодека');
      host.diag('sfu no video codec', source);
      if (source === 'screen') host.screenFailed(track);
      return false;
    }
    // Дорожка этой роли уже течёт (повторный вызов publishScreen и т.п.) —
    // подменяем её в существующем producer'е, а не заводим второй.
    const live = producers.get(source);
    if (live) {
      await live.replaceTrack({ track }).catch(() => {});
      if (source === 'screen') await retuneScreen();
      return true;
    }
    if (source !== 'screen') return produceWith(source, track, transport, current);

    const profile = host.screenProfile();
    const settings = track.getSettings();
    const codec = await pickScreenCodec(dev, profile, settings);
    if (!current()) return false;
    const { vp8, defaultCodec } = screenCodecs(dev);
    const chosen = codec ?? defaultCodec;
    host.diag(
      'screen probe',
      `${settings.width ?? '?'}x${settings.height ?? '?'}@${settings.frameRate ?? '?'} → ${chosen?.mimeType ?? 'default'}`,
    );
    if (await produceWith(source, track, transport, current, codec)) return true;
    if (current() && isH264(chosen) && vp8) {
      const fallback = defaultCodec === vp8 ? undefined : vp8;
      host.diag(
        'sfu produce fallback',
        `screen ${chosen?.mimeType} → ${fallback?.mimeType ?? 'default'}`,
      );
      if (await produceWith(source, track, transport, current, fallback)) return true;
    }
    if (current()) host.screenFailed(track);
    return false;
  }

  async function produceWith(
    source: SfuSource,
    track: MediaStreamTrack,
    transport: Transport,
    current: () => boolean,
    codec?: RtpCodecCapability,
  ): Promise<boolean> {
    if (!current()) return false;
    // appData уходит в `produce` на сервер — по нему остальные узнают роль
    // дорожки, а не гадают по порядку.
    const isScreen = source === 'screen';
    try {
      const producer = await transport.produce({
        track,
        appData: { source },
        ...(codec ? { codec } : {}),
        // Дорожкой владеет приложение, а не производитель: mediasoup-client по
        // умолчанию (stopTracks: true) останавливает трек при закрытии
        // producer'а, и любой разбор транспорта — переезд, реконнект сокета,
        // пересборка лестницей — молча гасил микрофон и экран. Следующая
        // публикация падала с «track ended», и звонок оставался в тишине до
        // перезахода. Гасят дорожки только их владельцы: mic.ts и camera.ts.
        stopTracks: false,
        // Экран — два слоя simulcast под профиль трансляции: нижний для
        // плитки, верхний для того, кто развернул (см. screen-profile.ts).
        // Голос и звук трансляции — с высоким приоритетом: стример льёт
        // десяток мегабит, и на забитом аплинке голос иначе рвался бы наравне
        // с картинкой (в mesh так с самого начала, см. setAudioSenderBitrate).
        encodings:
          track.kind === 'audio'
            ? AUDIO_ENCODINGS
            : isScreen
              ? screenEncodings(track, codec)
              : camEncodings(),
        ...(track.kind === 'audio'
          ? {
              codecOptions:
                source === 'screen-audio' ? SCREEN_AUDIO_CODEC_OPTIONS : micCodecOptions(),
            }
          : isScreen
            ? { codecOptions: screenCodecOptions(host.screenProfile()) }
            : {}),
      });
      if (!current()) {
        producer.close();
        if (transport === sendTransport() && !transport.closed)
          void ask('close-producer', { producerId: producer.id });
        return false;
      }
      producers.set(source, producer);
      if (source === 'screen' || source === 'screen-audio') demand.attach(source, producer);
      // Какой кодек реально согласовали — виден в консоли обеих сторон и на
      // сервере. По нему сразу ясно, что ушло (video/VP8, video/H264…), а не
      // «producer вроде создан». Дёшево и снимает половину догадок при разборе.
      host.diag('sfu produce', `${source} ${producer.rtpParameters.codecs[0]?.mimeType ?? '?'}`);
      return true;
    } catch (err) {
      if (err instanceof SignalingError) {
        host.diag('sfu signaling failed', `${source} ${err.message}`);
        if (isScreen && err.action === 'reject' && current()) host.screenFailed(track);
        throw err;
      }
      // Молчать здесь нельзя: не уехавший микрофон — это «я в канале, меня не
      // слышно», ровно та тишина, которую разбирают перезаходами. В нативной
      // оболочке консоли нет вовсе, так что веху обязан увидеть сервер.
      console.error(`[sfu] produce ${source} failed:`, err);
      host.diag('sfu produce failed', `${source} ${err instanceof Error ? err.name : 'error'}`);
      return false;
    }
  }

  /**
   * Слои трансляции. Временные слои (`L1T3`) просим только у VP8: аппаратный
   * H264 их часто не умеет, а неизвестный `scalabilityMode` движок вправе
   * отвергнуть вместе со всей публикацией.
   */
  function screenEncodings(track: MediaStreamTrack, codec?: RtpCodecCapability) {
    const layers = sfuScreenEncodings(host.screenProfile(), trackHeight(track), trackFps(track));
    if (!isH264(codec)) return layers;
    return layers.map(({ scalabilityMode: _, ...layer }) => layer);
  }

  /** Закрыть свой producer и сказать серверу — иначе он останется висеть. */
  function closeProducer(source: SfuSource) {
    if (source === 'screen') resetSample();
    lives.set(source, (lives.get(source) ?? 0) + 1);
    inflight.delete(source);
    const producer = producers.get(source);
    if (!producer) return;
    producers.delete(source);
    demand.drop(producer.id);
    producer.close();
    void ask('close-producer', { producerId: producer.id });
  }

  /**
   * Приводим свой видео-producer к тому, что сейчас в видео-слоте у дирижёра
   * (камера, экран или ничего). Смена дорожки внутри той же роли — дешёвый
   * `replaceTrack`; смена самой роли требует пересоздания: `source` вшит в
   * producer при создании, и врать про него нельзя — по нему остальные решают,
   * что показывать.
   */
  async function syncVideo() {
    const track = host.videoTrack();
    const wanted: SfuSource | null = !track ? null : host.screenOn() ? 'screen' : 'cam';
    for (const stale of ['cam', 'screen'] as const) {
      if (stale !== wanted) closeProducer(stale);
    }
    if (!wanted || !track) return;
    const existing = producers.get(wanted);
    if (existing) {
      if (existing.track !== track) {
        if (wanted === 'screen') resetSample();
        await existing.replaceTrack({ track }).catch(() => {});
      }
    } else {
      await produce(wanted, track);
    }
    if (wanted === 'screen') await retuneScreen();
  }

  /**
   * Привести кодировки экрана к профилю трансляции: битрейт и кадры каждого
   * слоя, масштаб нижнего (кадр мог смениться — другой режим, другое окно) и
   * что беречь при нехватке. Слоёв столько же, сколько было при создании:
   * число кодировок `setParameters` менять не даёт. Тот же тумблер в mesh
   * ставится тем же `setParameters` — иначе в двух режимах он делал бы разное.
   */
  async function retuneScreen() {
    const producer = producers.get('screen');
    const sender = producer?.rtpSender;
    if (!producer || !sender || !producer.track) return;
    const wanted = sfuScreenEncodings(
      host.screenProfile(),
      trackHeight(producer.track),
      trackFps(producer.track),
    );
    const failed = await setSenderParameters(
      sender,
      (params) => {
        params.encodings.forEach((encoding, i) => {
          const layer = wanted[Math.min(i, wanted.length - 1)];
          encoding.maxBitrate = layer.maxBitrate;
          encoding.maxFramerate = layer.maxFramerate;
          encoding.scaleResolutionDownBy = layer.scaleResolutionDownBy;
        });
      },
      host.screenDegradation(),
    );
    // Что движок принял на самом деле — рядом с тем, что просили: отказ здесь
    // и есть «поменял настройку — ничего не изменилось».
    host.diag('screen enc', describeSender(sender, failed));
  }

  return {
    async publishLocal() {
      // Быстрый реконнект может опередить отказ старого transport.produce.
      // Дожидаемся его до сверки, иначе повтор присоединится к сорванной попытке.
      if (inflight.size) {
        const generation = epoch;
        await Promise.all([...inflight.values()].map(({ run }) => run));
        if (generation !== epoch) return false;
      }
      const stream = host.localStream();
      const screenAudio = host.screenAudioTrack();
      const mic = stream?.getAudioTracks().find((t) => t !== screenAudio) ?? null;
      let micOk = true;
      if (mic) micOk = await produce('mic', mic);
      // Микрофона нет вовсе (не выдали устройство) — это не отказ медиасервера:
      // напрямую человек будет так же нем, переезжать незачем. Но веха нужна:
      // снаружи «его не слышно» выглядит одинаково в обоих случаях.
      else host.diag('sfu no mic track', stream ? 'stream without audio' : 'no local stream');
      if (screenAudio) await produce('screen-audio', screenAudio);
      await syncVideo();
      return micOk;
    },

    setDemand: demand.setDemand,
    reconcileDemand(snapshot) {
      // Сервер мог принять produce, ответ на который потерян. Если показ
      // уже остановлен, замещающей публикации не будет. Во время новой
      // публикации id ещё неизвестен, до ack сохраняем ранний спрос.
      const publishing = inflight.has('screen') || inflight.has('screen-audio');
      for (const value of snapshot) {
        const { producerId } = value;
        if (
          publishing ||
          producers.get('screen')?.id === producerId ||
          producers.get('screen-audio')?.id === producerId
        )
          demand.setDemand(value);
        else void ask('close-producer', { producerId });
      }
    },
    screenIdle: demand.idle,
    syncVideo,
    retuneScreen,
    closeProducer,

    async replaceMic(track) {
      const mic = producers.get('mic');
      if (mic) await mic.replaceTrack({ track }).catch(() => {});
      else await produce('mic', track);
    },

    async publishScreenAudio(track) {
      await produce('screen-audio', track);
    },

    closeAll() {
      epoch += 1;
      demand.reset();
      resetSample();
      inflight.clear();
      producers.forEach((p) => p.close());
      producers.clear();
    },

    count: () => producers.size,

    async uplink() {
      let worst: UplinkStatus = 'ok';
      for (const producer of producers.values()) {
        if (producer === producers.get('screen') || producer.kind !== 'video' || producer.closed)
          continue;
        try {
          worst = worseUplink(worst, readStats(await producer.getStats()).uplink);
        } catch {
          /* producer мог закрыться между тиками */
        }
      }
      return worst;
    },

    async screenSend() {
      const producer = producers.get('screen');
      if (!producer || producer.closed) {
        resetSample();
        return null;
      }
      try {
        const track = producer.track;
        const report = await producer.getStats();
        if (producers.get('screen') !== producer || track !== producer.track) return null;
        telemetry.tx(report);
        return sampler.read(report);
      } catch {
        if (producers.get('screen') === producer) sampler.reset();
        return null; // закрылся между тиками
      }
    },
  };
}
