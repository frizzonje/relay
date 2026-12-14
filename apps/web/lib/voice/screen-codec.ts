'use client';

import { isWebKit } from './engine';
import { screenProbe, type ScreenProfile } from './screen-profile';

/** Проба относится только к этому кадру. О фактической отправке говорит getStats. */
export async function preferH264(
  profile: ScreenProfile,
  settings: MediaTrackSettings,
  contentType: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Переговоры не должны ждать движок, который так и не ответил.
    const probe = navigator.mediaCapabilities?.encodingInfo({
      type: 'webrtc',
      video: { contentType, ...screenProbe(profile, settings) },
    });
    const info = await Promise.race([
      probe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 400);
      }),
    ]);
    if (info) return info.supported && info.powerEfficient && info.smooth !== false;
  } catch {
    // Не каждый движок принимает конфигурацию webrtc.
  } finally {
    clearTimeout(timer);
  }
  return isWebKit();
}
