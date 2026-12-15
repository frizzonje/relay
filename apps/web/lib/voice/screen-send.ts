'use client';

import type { TransportHost } from './types';
import { worseUplink, type SendVideo } from './stats';

/**
 * Плашка своей трансляции: что реально уходит, а не что заказано. Одна на оба
 * транспорта — через медиасервер поток один, напрямую он у каждого собеседника
 * свой, но человек на плашке должен видеть одно и то же: что за кадр, сколько
 * кадров и сколько всего уходит с его аплинка.
 */

/**
 * Свести отправку с нескольких соединений (mesh — по одному на собеседника):
 * кадр — самый крупный из реально идущих, битрейт — сумма скоростей, ограничение — худшее.
 */
export function mergeSendVideo(list: (SendVideo | null)[]): SendVideo | null {
  let top: SendVideo | null = null;
  let kbps: number | null = 0;
  let limit: SendVideo['limit'] = 'ok';
  for (const send of list) {
    if (!send) continue;
    kbps = kbps === null || send.kbps === null ? null : kbps + send.kbps;
    limit = worseUplink(limit, send.limit);
    if (!top || send.height > top.height) top = send;
  }
  return top && { ...top, kbps, limit };
}

export function reportScreenSend(
  host: Pick<TransportHost, 'setScreenSend' | 'screenOn' | 'videoTrack' | 'screenProfile'>,
  send: SendVideo | null,
  nobody = false,
) {
  if (!host.screenOn()) return host.setScreenSend(null);
  if (nobody) {
    // Что уйдёт, как только кто-то зайдёт: захват, ужатый до профиля, — а
    // не сырой захват (экран 1440p в канале с потолком 720p уйдёт 720p).
    const s = host.videoTrack()?.getSettings();
    const profile = host.screenProfile();
    host.setScreenSend({
      height: Math.min(s?.height || profile.height, profile.height),
      fps: Math.min(s?.frameRate ? Math.round(s.frameRate) : profile.fps, profile.fps),
      kbps: null,
      codec: null,
      hardware: null,
      limit: 'ok',
      idle: true,
    });
    return;
  }
  if (!send) return host.setScreenSend(null);
  const { height, fps, kbps, codec, hardware, limit } = send;
  host.setScreenSend({ height, fps, kbps, codec, hardware, limit });
}
