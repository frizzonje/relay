import { describe, expect, it, vi } from 'vitest';
import type { TransportHost } from './types';
import type { SendVideo } from './stats';
import { reportScreenSend, mergeSendVideo } from './screen-send';

const send = (height: number, kbps: number | null, extra: Partial<SendVideo> = {}): SendVideo => ({
  width: Math.round((height * 16) / 9),
  height,
  fps: 30,
  kbps,
  codec: 'VP8',
  hardware: false,
  limit: 'ok',
  ...extra,
});

function setup(screenOn = true) {
  const setScreenSend = vi.fn();
  const track = { getSettings: () => ({ height: 1440, frameRate: 59.9 }) };
  const host = {
    setScreenSend,
    screenOn: () => screenOn,
    videoTrack: () => track,
    screenProfile: () => ({ height: 720, fps: 30, bitrate: 3_000_000 }),
  } as unknown as TransportHost;
  return { host, setScreenSend };
}

describe('плашка трансляции', () => {
  /**
   * Напрямую поток уходит каждому собеседнику свой: на плашке — их сумма
   * (столько уходит с аплинка), кадр — самый крупный, ограничение — худшее.
   */
  it('mesh: отправка с нескольких соединений сводится в одну', () => {
    expect(
      mergeSendVideo([send(720, 1000), null, send(720, 3000, { limit: 'cpu' })]),
    ).toMatchObject({ height: 720, kbps: 4000, limit: 'cpu' });
    expect(mergeSendVideo([])).toBeNull();
  });

  it('показывает битрейт после первого полного интервала', () => {
    const { host, setScreenSend } = setup();
    reportScreenSend(host, send(1440, null));
    expect(setScreenSend.mock.lastCall?.[0]).toMatchObject({ height: 1440, kbps: null });
    reportScreenSend(host, send(1440, 8000));
    expect(setScreenSend.mock.lastCall?.[0]).toMatchObject({ kbps: 8000 });
  });

  /** В прямом канале никого — не уходит ничего, и плашка не изображает эфир. */
  it('некому отправлять — что уйдёт (захват под профилем) и пометка, без битрейта', () => {
    const { host, setScreenSend } = setup();
    reportScreenSend(host, null, true);
    expect(setScreenSend).toHaveBeenLastCalledWith(
      expect.objectContaining({ height: 720, fps: 30, kbps: null, idle: true }),
    );
  });

  it('трансляции нет — плашки нет', () => {
    const { host, setScreenSend } = setup(false);
    reportScreenSend(host, send(1440, 100));
    expect(setScreenSend).toHaveBeenLastCalledWith(null);
  });
});
