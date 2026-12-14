import { EventEmitter } from 'node:events';
import type { types } from 'mediasoup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchScreenStart } from './screen-start';

function setup() {
  const stats = {
    roundTripTime: 8,
    availableOutgoingBitrate: 86_000,
    minOutgoingBitrate: 30_000,
    maxOutgoingBitrate: 10_000_000,
  };
  const transport = {
    closed: false,
    getStats: vi.fn(async () => [stats]),
    setMinOutgoingBitrate: vi.fn(async (_bps: number) => {}),
  };
  const observer = new EventEmitter();
  const consumer = {
    type: 'simulcast',
    observer,
    on: observer.on.bind(observer),
    paused: false,
    closed: false,
    currentLayers: undefined as types.ConsumerLayers | undefined,
  };
  const others = new Map<string, types.Consumer>();
  const start = () => {
    watchScreenStart(
      transport as unknown as types.WebRtcTransport,
      consumer as unknown as types.Consumer,
      others,
    );
    observer.emit('resume');
  };
  return { start, transport, stats, consumer, observer, others };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('даёт застрявшему зрителю один старт и возвращает прежний минимум даже после ухода', async () => {
  const { start, transport, consumer, observer } = setup();
  start();
  await vi.advanceTimersByTimeAsync(1199);
  expect(transport.setMinOutgoingBitrate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(transport.setMinOutgoingBitrate.mock.calls).toEqual([[1_000_000]]);
  consumer.closed = true;
  observer.emit('close');
  await vi.advanceTimersByTimeAsync(500);
  expect(transport.setMinOutgoingBitrate.mock.calls).toEqual([[1_000_000], [30_000]]);
  consumer.closed = false;
  start();
  await vi.advanceTimersByTimeAsync(3000);
  expect(transport.setMinOutgoingBitrate).toHaveBeenCalledTimes(2);
});

it.each(['слой', 'пауза', 'выход', 'другое видео', 'медленная сеть', 'потолок', 'есть полоса'])(
  'не вмешивается, если причина другая — %s',
  async (reason) => {
    const { start, transport, stats, consumer, observer, others } = setup();
    start();
    if (reason === 'слой') consumer.currentLayers = { spatialLayer: 0 };
    if (reason === 'пауза') observer.emit('pause');
    if (reason === 'выход') observer.emit('close');
    if (reason === 'другое видео') others.set('cam', { kind: 'video' } as types.Consumer);
    if (reason === 'медленная сеть') stats.roundTripTime = 300;
    if (reason === 'потолок') stats.maxOutgoingBitrate = 500_000;
    if (reason === 'есть полоса') stats.availableOutgoingBitrate = 2_000_000;
    await vi.advanceTimersByTimeAsync(3000);
    expect(transport.setMinOutgoingBitrate).not.toHaveBeenCalled();
  },
);

it('проверяет живую подписку после асинхронного снимка', async () => {
  const { start, transport, stats, consumer } = setup();
  transport.getStats.mockImplementationOnce(async () => {
    consumer.closed = true;
    return [stats];
  });
  start();
  await vi.advanceTimersByTimeAsync(3000);
  expect(transport.setMinOutgoingBitrate).not.toHaveBeenCalled();
});

it('уже начавшийся показ не получает толчка при дальнейшем понижении слоя', async () => {
  const { start, transport, observer } = setup();
  start();
  observer.emit('layerschange', { spatialLayer: 0 });
  observer.emit('layerschange', undefined);
  observer.emit('resume');
  await vi.advanceTimersByTimeAsync(2000);
  expect(transport.getStats).not.toHaveBeenCalled();
});

it('повторяет восстановление при разовом отказе воркера', async () => {
  const { start, transport } = setup();
  transport.setMinOutgoingBitrate
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('worker'));
  start();
  await vi.advanceTimersByTimeAsync(2000);
  expect(transport.setMinOutgoingBitrate.mock.calls).toEqual([[1_000_000], [30_000], [30_000]]);
});
