'use client';

import { voiceTransceiver } from '@/lib/voice/mid';

/**
 * RED (RFC 2198) для голоса в прямых звонках: каждый пакет несёт новый кадр
 * Opus и копию прошлого. Потерянный пакет восстанавливается из следующего —
 * голос перестаёт «булькать» на плохом Wi-Fi и мобильной сети.
 *
 * Кодек отправки каждая сторона берёт первым из списка СОБЕСЕДНИКА. Поэтому
 * ставим RED первым в своём списке — тогда RED шлют нам. Chrome и WebKit RED
 * объявляют и сами, но вторым, после Opus, и договариваются на Opus.
 *
 * Только голос: звук демонстрации (музыка до 256 кбит/с) с копией стоил бы
 * вдвое больше на каждого собеседника. RED идёт поверх потолка Opus, а не
 * делит его: `maxBitrate` ограничивает Opus, копия добавляется сверху
 * (разведка: 259 кбит/с при потолке 128).
 *
 * Всё необязательно: нет RED у браузера (Firefox), нет setCodecPreferences,
 * браузер отказал — переговоры идут как без этого модуля, на Opus.
 */

type Codec = NonNullable<ReturnType<typeof RTCRtpReceiver.getCapabilities>>['codecs'][number];

const isRed = (c: Codec) => c.mimeType.toLowerCase() === 'audio/red';

/** RED первым, остальные в прежнем порядке; null — RED у браузера нет. */
export function redFirst(codecs: Codec[]): Codec[] | null {
  const red = codecs.filter(isRed);
  return red.length ? [...red, ...codecs.filter((c) => !isRed(c))] : null;
}

/** Поставить RED первым голосу. Звать перед каждым createOffer и createAnswer. */
export function preferRedForVoice(pc: RTCPeerConnection): void {
  const voice = voiceTransceiver(pc);
  if (!voice || typeof voice.setCodecPreferences !== 'function') return;
  if (
    typeof RTCRtpReceiver === 'undefined' ||
    typeof RTCRtpReceiver.getCapabilities !== 'function'
  ) {
    return;
  }
  const codecs = RTCRtpReceiver.getCapabilities('audio')?.codecs;
  const ordered = codecs ? redFirst(codecs) : null;
  if (!ordered) return;
  try {
    voice.setCodecPreferences(ordered);
  } catch (err) {
    console.warn('RED preference rejected:', err);
  }
}
