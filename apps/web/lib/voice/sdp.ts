/**
 * Чистые помощники над SDP — выделены из lib/voice/index.ts, чтобы тестировать без
 * RTCPeerConnection/DOM.
 */

// Быстрый старт без «разгона с 360p»: впихиваем x-google-*-bitrate в fmtp
// строки видеокодеков, чтобы соединение сразу шло на высоком битрейте.
export const SDP_START_BITRATE_KBPS = 4000;
export const SDP_MIN_BITRATE_KBPS = 1200;
export const SDP_MAX_BITRATE_KBPS = 8000;

// ─────────────────────────────────────────────────────────────────────────
// Качество голоса (Opus). Дефолт WebRTC для голоса — ~32 кбит/с без тюнинга, и
// звонок звучит глухо. Поднимаем: высокий средний битрейт, in-band FEC
// (устойчивость к потерям), без DTX (без «проглатывания» тихих участков).
//
// Каналы — по роли линии. Голос — моно: микрофон моно, а стерео заставляло
// кодек кодировать два одинаковых канала (разведка: 100% кадров голоса шли
// стерео). Звук демонстрации — стерео: там музыка и фильмы. Роль линии — её
// место среди аудиолиний: первая — голос, остальные — демонстрация. То же
// правило, по которому микшер (lib/voice/output.ts) отличает голос от показа:
// микрофон добавляется первым, звук экрана — позже, а m-линии не
// переупорядочиваются никогда.
//
// Это ПОТОЛОК кодека в SDP (maxaveragebitrate). Фактический максимум каждого
// потока задаётся отдельно через sender.encodings.maxBitrate (см.
// lib/voice/mesh/senders.ts) — голос держим скромнее и по числу, которое
// выбирает владелец инсталляции (`voice.audioBitrateKbps`), а звук демонстрации
// пускаем под этот потолок ради музыки/фильмов.
// ─────────────────────────────────────────────────────────────────────────
export const OPUS_MAX_BITRATE = 256_000;

// Параметры fmtp Opus, общие для обеих ролей (перетирают встречные значения).
const OPUS_FMTP_COMMON: Record<string, string> = {
  maxaveragebitrate: String(OPUS_MAX_BITRATE),
  maxplaybackrate: '48000',
  useinbandfec: '1',
  usedtx: '0',
  minptime: '10',
};

const VOICE_CHANNELS: Record<string, string> = { stereo: '0', 'sprop-stereo': '0' };
const SCREEN_CHANNELS: Record<string, string> = { stereo: '1', 'sprop-stereo': '1' };

/**
 * Прокачивает Opus в SDP по ролям линий: первая аудиолиния — голос (моно),
 * остальные — звук демонстрации (стерео); битрейт, FEC и DTX — общие. Кодеку
 * без строки a=fmtp дописывает её сразу после a=rtpmap. Не-Opus строки (RED,
 * видео) не трогает. Идемпотентна. undefined → undefined.
 */
export function boostAudioBitrate(sdp: string | undefined): string | undefined {
  if (!sdp) return sdp;
  let audioSeen = 0;
  return tuneSections(sdp, 'audio', /^a=rtpmap:(\d+) opus\/\d+/i, () => ({
    ...OPUS_FMTP_COMMON,
    ...(audioSeen++ === 0 ? VOICE_CHANNELS : SCREEN_CHANNELS),
  }));
}

/** Payload type может повториться в другой m-линии, параметры меняем только в своей. */
function tuneSections(
  sdp: string,
  kind: 'audio' | 'video',
  codec: RegExp,
  params: () => Record<string, string>,
): string {
  return sdp
    .split(/\r\n(?=m=)/)
    .map((section) => {
      if (!section.startsWith(`m=${kind} `)) return section;
      return tuneFmtp(section.split('\r\n'), codec, params()).join('\r\n');
    })
    .join('\r\n');
}

/** fmtp обновить на месте, недостающий — дописать сразу после rtpmap. */
function tuneFmtp(lines: string[], codec: RegExp, params: Record<string, string>): string[] {
  const payloads = new Map<string, number>();
  lines.forEach((l, i) => {
    const m = l.match(codec);
    if (m) payloads.set(m[1], i);
  });
  if (!payloads.size) return lines;

  const seen = new Set<string>();
  const out = lines.map((l) => {
    const m = l.match(/^a=fmtp:(\d+) (.*)$/);
    if (!m || !payloads.has(m[1])) return l;
    seen.add(m[1]);
    return `a=fmtp:${m[1]} ${mergeFmtp(m[2], params)}`;
  });

  // Кодекам без fmtp дописываем строку сразу после rtpmap (с конца, чтобы
  // индексы не съезжали)
  const missing = [...payloads.entries()].filter(([pt]) => !seen.has(pt));
  missing.sort((a, b) => b[1] - a[1]);
  const fresh = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(';');
  for (const [pt, idx] of missing) out.splice(idx + 1, 0, `a=fmtp:${pt} ${fresh}`);
  return out;
}

// Сливает существующие параметры fmtp с нашими (наши перетирают встречные).
function mergeFmtp(existing: string, ours: Record<string, string>): string {
  const params = new Map<string, string>();
  for (const part of existing.split(';')) {
    const [k, ...rest] = part.split('=');
    if (k.trim()) params.set(k.trim(), rest.join('='));
  }
  for (const [k, v] of Object.entries(ours)) params.set(k, v);
  return [...params.entries()].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
}

export function boostVideoBitrate(
  sdp: string | undefined,
  maxKbps = SDP_MAX_BITRATE_KBPS,
  minKbps = SDP_MIN_BITRATE_KBPS,
): string | undefined {
  if (!sdp) return sdp;
  return tuneSections(sdp, 'video', /^a=rtpmap:(\d+) (?:VP8|VP9|H264|H265|AV1)\b/i, () => ({
    'x-google-start-bitrate': String(Math.min(SDP_START_BITRATE_KBPS, maxKbps)),
    'x-google-min-bitrate': String(Math.min(minKbps, maxKbps)),
    'x-google-max-bitrate': String(maxKbps),
  }));
}
