import type { Page } from '@playwright/test';

/**
 * До кода приложения: соединения страницы — в window.__pcs, а экран —
 * анимированный canvas. Функция уезжает в браузер целиком, поэтому всё внутри.
 */
export function fakeScreenAndSpy() {
  const Native = window.RTCPeerConnection;
  const pcs: RTCPeerConnection[] = [];
  (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = pcs;
  window.RTCPeerConnection = class extends Native {
    constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
      super(...args);
      pcs.push(this);
    }
  } as typeof RTCPeerConnection;

  const spy = window as unknown as { __captures: number };
  spy.__captures = 0;
  navigator.mediaDevices.getDisplayMedia = async () => {
    spy.__captures++;
    const canvas = document.createElement('canvas');
    canvas.width = 2560;
    canvas.height = 1440;
    const ctx = canvas.getContext('2d')!;
    let n = 0;
    // Мелкий текст по всему кадру и бегущая плашка: кодировщику есть что
    // кодировать, и каждый кадр отличается от прошлого.
    setInterval(() => {
      n += 1;
      ctx.fillStyle = '#1b1d22';
      ctx.fillRect(0, 0, 2560, 1440);
      ctx.fillStyle = '#d8dce4';
      ctx.font = '22px monospace';
      for (let row = 0; row < 52; row++) {
        ctx.fillText(`${row} relay screen share 1440p ${n} `.repeat(6), 8, 28 + row * 27);
      }
      ctx.fillStyle = '#ff5a5f';
      ctx.fillRect((n * 17) % 2400, 600, 160, 160);
    }, 1000 / 60);
    return canvas.captureStream(60);
  };
}

/** Своё исходящее видео: высоты кадров по слоям simulcast. */
export function sentLayers(page: Page) {
  return page.evaluate(async () => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs;
    const heights: Record<string, number> = {};
    const codecs = new Set<string>();
    for (const pc of pcs) {
      if (pc.connectionState !== 'connected') continue;
      const stats = await pc.getStats();
      stats.forEach((r) => {
        if (
          r.type === 'outbound-rtp' &&
          r.kind === 'video' &&
          r.active !== false &&
          r.framesEncoded > 0 &&
          r.frameHeight
        ) {
          heights[r.rid ?? '-'] = r.frameHeight;
          codecs.add(stats.get(r.codecId)?.mimeType ?? '');
        }
      });
    }
    return { heights, codecs: [...codecs] };
  });
}

/** Входящее видео: высота кадра и сколько кадров принято (всё вместе). */
export function received(page: Page) {
  return page.evaluate(async () => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs;
    let height = 0;
    let frames = 0;
    for (const pc of pcs) {
      if (pc.connectionState !== 'connected') continue;
      (await pc.getStats()).forEach((r) => {
        if (r.type !== 'inbound-rtp' || r.kind !== 'video') return;
        frames += r.framesDecoded ?? 0;
        if (r.frameHeight && r.framesDecoded) height = Math.max(height, r.frameHeight);
      });
    }
    return { height, frames };
  });
}
