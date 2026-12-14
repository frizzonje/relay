'use client';

import { isWebKit } from './engine';
import { screenProbe, type ScreenProfile } from './screen-profile';

/** Проба относится только к этому кадру. О фактической отправке говорит getStats. */
export async function preferH264(
  profile: ScreenProfile,
  settings: MediaTrackSettings,
  contentType: string,
) {
  try {
    const info = await navigator.mediaCapabilities?.encodingInfo({
      type: 'webrtc',
      video: { contentType, ...screenProbe(profile, settings) },
    });
    if (info) return info.supported && info.powerEfficient && info.smooth !== false;
  } catch {
    // Не каждый движок принимает конфигурацию webrtc.
  }
  return isWebKit();
}
