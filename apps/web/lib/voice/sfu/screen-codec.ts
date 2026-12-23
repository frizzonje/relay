'use client';

import type { Device, RtpCodecCapability } from 'mediasoup-client/types';
import { preferH264 } from '../screen-codec';
import type { ScreenProfile } from '../screen-profile';

export function isH264(codec: RtpCodecCapability | undefined): boolean {
  return codec?.mimeType.toLowerCase() === 'video/h264';
}

/** Для двух пространственных слоёв без SVC подходят VP8 и H264. */
export function screenCodecs(device: Device) {
  const codecs =
    device.sendRtpCapabilities.codecs?.filter(
      (c) => c.kind === 'video' && c.mimeType.toLowerCase() !== 'video/rtx',
    ) ?? [];
  const vp8 = codecs.find((c) => c.mimeType.toLowerCase() === 'video/vp8');
  return { h264: codecs.find(isH264), vp8, defaultCodec: codecs[0] };
}

/** Не задаём codec явно, когда VP8 и так первый. */
export async function pickScreenCodec(
  device: Device,
  profile: ScreenProfile,
  settings: MediaTrackSettings,
) {
  const { h264, vp8, defaultCodec } = screenCodecs(device);
  if (h264 && (!vp8 || (await preferH264(profile, settings, h264.mimeType)))) return h264;
  return defaultCodec === vp8 ? undefined : vp8;
}
