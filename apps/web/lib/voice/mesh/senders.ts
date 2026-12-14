'use client';

import {
  boostVideoBitrate,
  boostAudioBitrate,
  OPUS_MAX_BITRATE,
  SDP_MIN_BITRATE_KBPS,
} from '@/lib/voice/sdp';
import { setting } from '@/stores/config';
import type { TransportHost } from '../types';
import { meshScreenEncoding } from '../screen-profile';
import { preferH264 } from '../screen-codec';
import { describeSender, setSenderParameters } from '../sender-params';

/**
 * Потолки битрейта и публикация своих дорожек в одно соединение.
 *
 * Лист дерева: знает про `RTCRtpSender` и дирижёра — и больше ни про что. Ни
 * лестницы восстановления, ни сигналинга здесь нет и быть не должно.
 *
 * Всё, что зовёт `setParameters`, живёт здесь и только здесь. Параметры
 * кодировщика — как раз та вещь, которая разъезжается молча: потолок,
 * выставленный в двух местах по-разному, ничего не ломает сразу, а просто
 * однажды начинает значить не то, что написано в соседнем файле.
 */

// ─────────────────────────────────────────────────────────────────────────
// Потолки битрейта (SDP задаёт предел кодеку, setParameters — sender'у)
// ─────────────────────────────────────────────────────────────────────────

// Потолок звука демонстрации (музыка/фильм) — заметно жирнее голоса: там
// слышно разницу. Это весь потолок кодека из SDP.
const SCREEN_AUDIO_MAX_BITRATE = OPUS_MAX_BITRATE;

/**
 * Потолки камеры и голоса выбирает владелец инсталляции
 * (`voice.videoBitrateKbps`, `voice.audioBitrateKbps`); умолчания каталога —
 * те самые 2500 и 128 кбит/с, с которыми relay жил до этапа C.
 *
 * Спрашиваем в момент, когда дорожку настраивают, а не при загрузке модуля:
 * снимок настроек приезжает после первого кадра, и число, снятое на старте,
 * осталось бы вчерашним до перезагрузки вкладки. Демонстрацию экрана эта
 * настройка не трогает: у трансляции свой профиль (`host.screenProfile()`), а в
 * групповом mesh — свой потолок 720p, см. screen-profile.ts.
 */
function videoMaxBitrate(): number {
  return setting<number>('voice.videoBitrateKbps') * 1000;
}

function micAudioMaxBitrate(): number {
  return setting<number>('voice.audioBitrateKbps') * 1000;
}

/**
 * Кто и что отдаёт одному собеседнику. Два слота на соединение: общий видеослот
 * (в нём едет ЛИБО камера, ЛИБО экран — одновременно они не нужны никому) и
 * отдельная дорожка со звуком демонстрации.
 *
 * Слоты живут здесь, а не в записи о собеседнике. Собеседник — это `pc`, имя,
 * роль в переговорах и состояние связи; `RTCRtpSender` описывает не его, а нашу
 * отправку, и держать их в одной структуре означало приглашать четыре разные
 * подсистемы писать в одну запись — ровно та болезнь, от которой этот разрез.
 */
interface Slots {
  videoSender: RTCRtpSender | null;
  screenAudioSender: RTCRtpSender | null;
}

/**
 * Поднять потолки в SDP: и видео (x-google-bitrate), и голос (Opus:
 * стерео/битрейт/FEC) — иначе звонок звучит глухо на дефолтном ~32 кбит/с моно.
 * Минимум одного видеослота должен подходить и камере, и экрану.
 */
export function tuneSdp(sdp: string | undefined, maxKbps?: number): string | undefined {
  const minKbps = Math.min(
    SDP_MIN_BITRATE_KBPS,
    setting<number>('voice.videoBitrateKbps'),
    setting<number>('voice.screenBitrateKbps'),
  );
  return boostAudioBitrate(boostVideoBitrate(sdp, maxKbps, minKbps));
}

export interface Senders {
  /** Только для нового видеослота экрана при первых переговорах. */
  prepareScreenOffer(peerId: string, pc: RTCPeerConnection, current: () => boolean): Promise<void>;
  /** Отдать собеседнику текущее видео (камеру ИЛИ экран) через общий слот. */
  sendVideoTo(peerId: string, pc: RTCPeerConnection): void;
  /** То же плюс отдельная дорожка со звуком экрана. */
  sendScreenTo(peerId: string, pc: RTCPeerConnection): void;
  /** Убрать из общего видеослота то, что там едет. */
  stopVideo(peerId: string): void;
  /** Убрать и картинку экрана, и его звук. */
  stopScreen(peerId: string): void;
  /** Привести потолки всех аудио-sender'ов пира к их ролям. */
  tuneAudio(peerId: string, pc: RTCPeerConnection): Promise<void>;
  /** Перетюнить видео: после выхода на связь и при смене тумблера «качество/ФПС». */
  tuneVideo(peerId: string, isScreen: boolean): void;
  /** Соединение закрылось: слоты вместе с ним. */
  forget(peerId: string): void;
  forgetAll(): void;
}

export function createSenders(host: TransportHost): Senders {
  const slots = new Map<string, Slots>();
  const newScreens = new WeakSet<RTCRtpSender>();

  function slotsOf(peerId: string): Slots {
    let s = slots.get(peerId);
    if (!s) {
      s = { videoSender: null, screenAudioSender: null };
      slots.set(peerId, s);
    }
    return s;
  }

  // Поднимаем потолок битрейта у одного аудио-sender'а. SDP задаёт
  // maxaveragebitrate кодеку, а это — фактический максимум кодировщика.
  async function setAudioSenderBitrate(sender: RTCRtpSender, max: number) {
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings.forEach((e) => {
        e.maxBitrate = max;
        // Голос/звук демонстрации важнее картинки: под нагрузкой WebRTC душит
        // потоки по приоритету. Без этого голос рвётся наравне с видео, когда
        // кто-то параллельно льёт экран на 8 Мбит/с. high = и DSCP-метка, и
        // распределение полосы в пользу аудио.
        e.priority = 'high';
        e.networkPriority = 'high';
      });
      await sender.setParameters(params);
    } catch (err) {
      console.warn('audio setParameters failed:', err);
    }
  }

  async function tuneVideoSender(sender: RTCRtpSender, isScreen: boolean) {
    const captured = isScreen ? sender.track?.getSettings() : undefined;
    const failed = await setSenderParameters(
      sender,
      (params) => {
        if (isScreen) {
          const layer = meshScreenEncoding(
            host.screenProfile(),
            captured?.height ?? 0,
            captured?.frameRate ?? 0,
          );
          params.encodings[0].maxBitrate = layer.maxBitrate;
          params.encodings[0].maxFramerate = layer.maxFramerate;
          params.encodings[0].scaleResolutionDownBy = layer.scaleResolutionDownBy;
        } else {
          params.encodings[0].maxBitrate = videoMaxBitrate();
          // Камера и экран делят слот: кадры, оставленные трансляцией, камере
          // не нужны — у неё свой предел в захвате.
          delete params.encodings[0].maxFramerate;
          params.encodings[0].scaleResolutionDownBy = 1;
        }
      },
      // Экран — по выбору пользователя (тумблер Качество/ФПС); камера — сбалансированно
      isScreen ? host.screenDegradation() : 'balanced',
    );
    if (isScreen) {
      host.diag('screen enc', describeSender(sender, failed));
    }
  }

  function sendVideoTo(peerId: string, pc: RTCPeerConnection) {
    const track = host.videoTrack();
    if (!track) return;
    const slot = slotsOf(peerId);
    if (slot.videoSender) {
      const sender = slot.videoSender;
      newScreens.delete(sender);
      // До завершения replaceTrack браузер всё ещё показывает настройки старой камеры.
      void sender
        .replaceTrack(track)
        .then(() => {
          if (slots.get(peerId) !== slot || sender.track !== track || host.videoTrack() !== track)
            return;
          return tuneVideoSender(sender, host.screenOn());
        })
        .catch(() => {});
      return;
    }
    slot.videoSender = pc.addTrack(track, host.localStream()!);
    if (host.screenOn()) newScreens.add(slot.videoSender);
    void tuneVideoSender(slot.videoSender, host.screenOn());
  }

  return {
    sendVideoTo,

    async prepareScreenOffer(peerId, pc, current) {
      const sender = slots.get(peerId)?.videoSender;
      const track = sender?.track;
      if (!sender || !newScreens.delete(sender) || !track) return;
      try {
        const tx = pc.getTransceivers().find((t) => t.sender === sender && t.mid === null);
        if (!tx?.setCodecPreferences || typeof RTCRtpSender === 'undefined') return;
        const codecs = RTCRtpSender.getCapabilities?.('video')?.codecs ?? [];
        const h264 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        if (!h264.length) return;
        const preferred = await preferH264(
          host.screenProfile(),
          track.getSettings(),
          h264[0].mimeType,
        );
        if (!preferred || !current() || sender.track !== track || host.videoTrack() !== track) {
          return;
        }
        tx.setCodecPreferences([...h264, ...codecs.filter((c) => !h264.includes(c))]);
      } catch {
        // Предпочтение необязательно: при отказе оставляем браузерный порядок.
      }
    },

    // Демонстрация = видео экрана (общий слот) + отдельная аудиодорожка со звуком экрана
    sendScreenTo(peerId, pc) {
      sendVideoTo(peerId, pc);
      const audio = host.screenAudioTrack();
      if (!audio) return;
      const slot = slotsOf(peerId);
      if (slot.screenAudioSender) {
        slot.screenAudioSender.replaceTrack(audio).catch(() => {});
      } else {
        slot.screenAudioSender = pc.addTrack(audio, host.localStream()!);
      }
      // Звуку демонстрации — высокий потолок сразу (показ мог стартовать уже после
      // того, как связь установилась, и общий tuneAudio по нему не прошёлся).
      void setAudioSenderBitrate(slot.screenAudioSender, SCREEN_AUDIO_MAX_BITRATE);
    },

    stopVideo(peerId) {
      slots
        .get(peerId)
        ?.videoSender?.replaceTrack(null)
        .catch(() => {});
    },

    stopScreen(peerId) {
      const slot = slots.get(peerId);
      if (!slot) return;
      slot.videoSender?.replaceTrack(null).catch(() => {});
      slot.screenAudioSender?.replaceTrack(null).catch(() => {});
    },

    // Тюним все аудио-sender'ы пира: звук демонстрации — под высокий потолок
    // (музыка/фильм), микрофон и прочее — под голосовой.
    async tuneAudio(peerId, pc) {
      const screenAudio = slots.get(peerId)?.screenAudioSender ?? null;
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind !== 'audio') continue;
        const max = sender === screenAudio ? SCREEN_AUDIO_MAX_BITRATE : micAudioMaxBitrate();
        await setAudioSenderBitrate(sender, max);
      }
    },

    tuneVideo(peerId, isScreen) {
      const sender = slots.get(peerId)?.videoSender;
      if (sender) void tuneVideoSender(sender, isScreen);
    },

    forget(peerId) {
      slots.delete(peerId);
    },

    forgetAll() {
      slots.clear();
    },
  };
}
