import type { SfuProducerInfo } from '@relay/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Device, Transport } from 'mediasoup-client/types';
import type { TransportHost } from '../types';
import { createSubscriber } from './subscribe';

vi.mock('@/lib/i18n', () => ({ tx: (key: string) => key }));
vi.stubGlobal('MediaStream', class {});

/**
 * Трансляция через медиасервер идёт к зрителю только по его просьбе.
 *
 * Это не косметика, а канал сервера: 1440p — это ~8–10 Мбит/с на каждого, кто
 * его получает, и в канале на десятерых раздавать его всем подряд значит
 * класть порт сервера ради тех, кто трансляцию даже не открывал.
 */
/** `gate` придерживает ответ сервера на `consume`, пока тест его не отпустит. */
function setup(
  opts: {
    gate?: Promise<void>;
    deferred?: boolean;
    receiverGate?: Promise<void>;
    reject?: (event: string, id: string) => string | undefined | Promise<string | undefined>;
  } = {},
) {
  const watch = new Map<string, string | null>();
  const host = {
    addTile: vi.fn(),
    removeTile: vi.fn(),
    setTileState: vi.fn(),
    setTileWatch: vi.fn((id: string, state: string | null) => watch.set(id, state)),
    attachRemoteAudio: vi.fn(),
    detachRemoteAudio: vi.fn(),
    diag: vi.fn(),
  } as unknown as TransportHost;
  const asked: { event: string; payload: { producerId?: string; consumerId?: string } }[] = [];
  const ask = vi.fn(
    async (
      event: string,
      payload: { producerId?: string; consumerId?: string },
      onError?: (reason: string) => void,
    ) => {
      asked.push({ event, payload });
      if (opts.reject) {
        const reason = await opts.reject(event, payload.producerId ?? payload.consumerId ?? '');
        if (reason) {
          if (reason !== 'timeout') onError?.(reason);
          return null;
        }
      }
      if (event === 'consume') {
        await opts.gate;
        return {
          ok: true,
          consumer: {
            id: `c-${payload.producerId}`,
            producerId: payload.producerId,
            kind: payload.producerId?.match(/:(mic|screen-audio)/) ? 'audio' : 'video',
            rtpParameters: {},
            source: payload.producerId?.split(':')[1],
          },
        };
      }
      return { ok: true };
    },
  );
  const transport = {
    id: 'recv',
    consume: vi.fn(async (o: { id: string; producerId: string; kind: string }) => {
      await opts.receiverGate;
      return {
        id: o.id,
        producerId: o.producerId,
        kind: o.kind,
        closed: false,
        track: { muted: false, addEventListener: vi.fn() },
        close: vi.fn(),
      };
    }),
  };
  const subscriber = createSubscriber({
    host,
    recvTransport: () => (opts.deferred ? null : (transport as unknown as Transport)),
    device: () => ({ recvRtpCapabilities: {} }) as unknown as Device,
    ask: ask as never,
    linked: () => true,
  });
  const consumed = () =>
    asked.filter((a) => a.event === 'consume').map((a) => a.payload.producerId);
  const byEvent = (event: string) =>
    asked.filter((a) => a.event === event).map((a) => a.payload) as Record<string, unknown>[];
  return { subscriber, host, watch, consumed, asked: byEvent, transport };
}

const info = (peer: string, source: SfuProducerInfo['source']): SfuProducerInfo => ({
  id: `${peer}:${source}`,
  kind: source === 'mic' || source === 'screen-audio' ? 'audio' : 'video',
  source,
});

it('одиночный звук экрана сохраняет свою роль при появлении и уходе микрофона', async () => {
  const { subscriber, host } = setup();
  subscriber.addPeer('a', 'Аня');
  await subscriber.consume('a', info('a', 'screen-audio'));
  await subscriber.watch('a');
  expect(host.attachRemoteAudio).toHaveBeenCalledWith(
    'a',
    expect.anything(),
    '1',
    expect.anything(),
    'screen',
  );
  await subscriber.consume('a', info('a', 'mic'));
  const mic = subscriber.entries().find((e) => e.source === 'mic')!.consumer.track;
  expect(host.attachRemoteAudio).toHaveBeenCalledWith('a', mic, '0', expect.anything(), 'voice');
  subscriber.producerClosed('a:mic');
  expect(host.detachRemoteAudio).toHaveBeenCalledWith('a', mic);
  expect(host.attachRemoteAudio).toHaveBeenCalledTimes(2);
  expect(subscriber.entries().map((e) => e.source)).toEqual(['screen-audio']);
});

describe('трансляция по кнопке «Смотреть»', () => {
  it('голос и камера приходят сразу, трансляция — только предлагается', async () => {
    const { subscriber, watch, consumed } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'mic'));
    await subscriber.consume('a', info('a', 'screen'));
    await subscriber.consume('a', info('a', 'screen-audio'));

    expect(consumed()).toEqual(['a:mic']);
    expect(watch.get('a')).toBe('offered');
  });

  it('«Смотреть» подписывает на экран и его звук — экран первым', async () => {
    const { subscriber, watch, consumed } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'screen-audio'));
    await subscriber.consume('a', info('a', 'screen'));

    await subscriber.watch('a');

    expect(consumed()).toEqual(['a:screen', 'a:screen-audio']);
    expect(watch.get('a')).toBe('watching');
  });

  it('«Перестать смотреть» снимает подписки и снова предлагает', async () => {
    const { subscriber, watch, asked } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'mic'));
    await subscriber.consume('a', info('a', 'screen'));
    await subscriber.watch('a');

    subscriber.unwatch('a');

    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic']);
    expect(watch.get('a')).toBe('offered');
    // Закрыть у себя мало: сервер слал бы поток дальше в пустоту.
    expect(asked('close-consumer')).toEqual([{ consumerId: 'c-a:screen' }]);
  });

  it.each(['no-consumer', 'timeout'])(
    'не повторяет закрытие после %s и смены транспорта',
    async (reason) => {
      const { subscriber, asked } = setup({
        reject: (event) => (event === 'close-consumer' ? reason : undefined),
      });
      subscriber.addPeer('a', 'Аня');
      await subscriber.consume('a', info('a', 'screen'));
      await subscriber.watch('a');
      subscriber.unwatch('a');
      await Promise.resolve();
      if (reason === 'timeout') subscriber.detachInFlight();
      subscriber.retryClosures();
      expect(asked('close-consumer')).toHaveLength(1);
    },
  );

  it('«Перестать» посреди подписки — поток не приходит, серверу сказано', async () => {
    const { subscriber, asked, transport } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'screen'));

    const watching = subscriber.watch('a');
    subscriber.unwatch('a');
    await watching;

    expect(subscriber.entries()).toEqual([]);
    expect(asked('close-consumer')).toEqual([{ consumerId: 'c-a:screen' }]);
    expect(transport.consume).not.toHaveBeenCalled();
    expect(asked('resume')).toHaveLength(0);
  });

  /**
   * Стример сменил окно, или сеть моргнула и дорожку заменили: старый
   * producer закрыт, новый объявлен. Зритель остаётся зрителем — второй раз
   * жать «Смотреть» ради того же показа он не должен.
   */
  it('перезапущенный показ того, кого смотрим, приходит сам', async () => {
    const { subscriber, watch, consumed } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'screen'));
    await subscriber.watch('a');

    subscriber.producerClosed('a:screen');
    expect(watch.get('a')).toBeNull();
    await subscriber.consume('a', { ...info('a', 'screen'), id: 'a:screen:2' });

    expect(consumed()).toEqual(['a:screen', 'a:screen:2']);
    expect(watch.get('a')).toBe('watching');
  });

  it('выбор зрителя — у каждого собеседника свой', async () => {
    const { subscriber, watch, consumed } = setup();
    subscriber.addPeer('a', 'Аня');
    subscriber.addPeer('b', 'Боря');
    await subscriber.consume('a', info('a', 'screen'));
    await subscriber.consume('b', info('b', 'screen'));

    await subscriber.watch('b');

    expect(consumed()).toEqual(['b:screen']);
    expect(watch.get('a')).toBe('offered');
  });

  it('ушедший собеседник уносит и выбор: вернулся — снова предложение', async () => {
    const { subscriber, watch, consumed } = setup();
    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', info('a', 'screen'));
    await subscriber.watch('a');
    subscriber.dropPeer('a');

    subscriber.addPeer('a', 'Аня');
    await subscriber.consume('a', { ...info('a', 'screen'), id: 'a:screen:2' });

    expect(consumed()).toEqual(['a:screen']);
    expect(watch.get('a')).toBe('offered');
  });
});

describe('отказ трансляции', () => {
  async function ready(opts: Parameters<typeof setup>[0]) {
    const env = setup(opts);
    env.subscriber.addPeer('a', 'Аня');
    for (const source of ['mic', 'screen', 'screen-audio'] as const) {
      await env.subscriber.consume('a', info('a', source));
    }
    return env;
  }

  it.each([
    ['consume', 'cannot-consume', 'unsupported'],
    ['consume', 'timeout', 'failed'],
    ['resume', 'not-found', 'failed'],
  ])('%s: %s не гасит голос и не запускает звук экрана', async (stage, error, state) => {
    const { subscriber, watch, consumed, asked } = await ready({
      reject: (event, id) => (event === stage && id.endsWith(':screen') ? error : undefined),
    });
    const attempt = subscriber.watch('a');
    expect(watch.get('a')).toBe('starting');
    await attempt;
    expect(watch.get('a')).toBe(state);
    expect(consumed()).toEqual(['a:mic', 'a:screen']);
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic']);
    expect(asked('close-consumer')).toEqual(
      stage === 'resume' ? [{ consumerId: 'c-a:screen' }] : [],
    );
    await subscriber.consume('a', info('a', 'screen'));
    expect(watch.get('a')).toBe(state);
    subscriber.producerClosed('a:screen');
    expect(watch.get('a')).not.toBe(state);
    await subscriber.consume('a', { ...info('a', 'screen'), id: 'a:screen:2' });
    expect(watch.get('a')).toBe('offered');
  });

  it('локальная ошибка декодера закрывает серверную подписку, повтор работает', async () => {
    const { subscriber, watch, asked, transport } = await ready({});
    transport.consume.mockRejectedValueOnce(new Error('codec'));
    await subscriber.watch('a');
    expect(watch.get('a')).toBe('failed');
    expect(asked('close-consumer')).toEqual([{ consumerId: 'c-a:screen' }]);
    await subscriber.watch('a');
    expect(watch.get('a')).toBe('watching');
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic', 'screen', 'screen-audio']);
  });

  it.each(['consume', 'resume'])('поздний отказ %s не завершит новый просмотр', async (stage) => {
    let finish!: (value: string) => void;
    let first = true;
    const { subscriber, watch } = await ready({
      reject: (event, id) => {
        if (first && event === stage && id.endsWith(':screen')) {
          first = false;
          return new Promise<string>((resolve) => (finish = resolve));
        }
      },
    });
    const old = subscriber.watch('a');
    await vi.waitFor(() => expect(finish).toBeDefined());
    subscriber.unwatch('a');
    await subscriber.watch('a');
    finish('cannot-consume');
    await old;
    expect(watch.get('a')).toBe('watching');
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic', 'screen', 'screen-audio']);
  });

  it('отказ первого resume скрытой плитки снимает видео до запуска звука', async () => {
    const { subscriber, watch, asked } = await ready({
      reject: (event, id) => (event === 'resume' && id.endsWith(':screen') ? 'timeout' : undefined),
    });
    subscriber.setView('a', 0);
    await subscriber.watch('a');
    expect(watch.get('a')).toBe('starting');
    subscriber.setView('a', 300);
    await vi.waitFor(() => expect(watch.get('a')).toBe('failed'));
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic']);
    expect(asked('close-consumer')).toContainEqual({ consumerId: 'c-a:screen' });
  });

  it('новый resume после паузы снимает звук при отказе и не задевает микрофон', async () => {
    let reject = false;
    const { subscriber, watch, asked } = await ready({
      reject: (event, id) =>
        reject && event === 'resume' && id.endsWith(':screen') ? 'timeout' : undefined,
    });
    await subscriber.watch('a');
    subscriber.setView('a', 0);
    reject = true;
    subscriber.setView('a', 600);
    expect(watch.get('a')).toBe('starting');
    await vi.waitFor(() => expect(watch.get('a')).toBe('failed'));
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic']);
    expect(asked('close-consumer')).toEqual([
      { consumerId: 'c-a:screen' },
      { consumerId: 'c-a:screen-audio' },
    ]);
  });

  it('при пересборке звук ждёт новый resume даже при обратном порядке подписок', async () => {
    const { subscriber, watch, consumed } = await ready({});
    await subscriber.watch('a');
    subscriber.dropConsumer('a:screen');
    subscriber.dropConsumer('a:screen-audio');
    await subscriber.consume('a', info('a', 'screen-audio'));
    expect(watch.get('a')).toBe('starting');
    expect(consumed()).toEqual(['a:mic', 'a:screen', 'a:screen-audio']);
    await subscriber.consume('a', info('a', 'screen'));
    expect(watch.get('a')).toBe('watching');
    expect(consumed().slice(-2)).toEqual(['a:screen', 'a:screen-audio']);
  });

  it('звук после закрытия видео ждёт подтверждения нового показа', async () => {
    const { subscriber, consumed } = await ready({});
    await subscriber.watch('a');
    subscriber.producerClosed('a:screen');
    subscriber.producerClosed('a:screen-audio');
    await subscriber.consume('a', { ...info('a', 'screen-audio'), id: 'a:screen-audio:2' });
    expect(consumed()).toEqual(['a:mic', 'a:screen', 'a:screen-audio']);
    await subscriber.consume('a', { ...info('a', 'screen'), id: 'a:screen:2' });
    expect(consumed().slice(-2)).toEqual(['a:screen:2', 'a:screen-audio:2']);
  });

  it('отказ звука не снимает видео', async () => {
    const { subscriber, watch, asked } = await ready({
      reject: (event, id) =>
        event === 'resume' && id.endsWith(':screen-audio') ? 'timeout' : undefined,
    });
    await subscriber.watch('a');
    expect(watch.get('a')).toBe('watching');
    expect(subscriber.entries().map((e) => e.source)).toEqual(['mic', 'screen']);
    expect(asked('close-consumer')).toEqual([{ consumerId: 'c-a:screen-audio' }]);
  });

  it('закрытие до готовности транспорта не воскресит отложенную подписку', async () => {
    const opts = { deferred: true };
    const { subscriber, watch, consumed } = await ready(opts);
    await subscriber.watch('a');
    subscriber.producerClosed('a:screen');
    subscriber.producerClosed('a:screen-audio');
    opts.deferred = false;
    await subscriber.drainPending();
    expect(watch.get('a')).toBeNull();
    expect(consumed()).toEqual(['a:mic']);
  });
});

describe('слой трансляции', () => {
  async function watching() {
    const env = setup();
    env.subscriber.addPeer('a', 'Аня');
    await env.subscriber.consume('a', info('a', 'screen'));
    return env;
  }

  it('зритель сразу просит верхний слой — то, что выбрал стример', async () => {
    const { subscriber, asked } = await watching();
    await subscriber.watch('a');
    expect(asked('preferred-layers')).toEqual([{ consumerId: 'c-a:screen', spatialLayer: 1 }]);
    expect(asked('resume')).toHaveLength(1);
  });

  it('размер плитки слой не меняет: и в сетке, и развёрнутой — верхний', async () => {
    const { subscriber, asked } = await watching();
    await subscriber.watch('a');
    subscriber.setView('a', 1600);
    subscriber.setView('a', 400);
    expect(asked('preferred-layers').map((p) => p.spatialLayer)).toEqual([1]);
  });

  /**
   * Развернул другую плитку — трансляция свёрнута. Сервер её не шлёт, пока
   * она не покажется снова; подписка при этом живёт, новой не нужно.
   */
  it('невидимую плитку сервер придерживает, показалась — отпускает', async () => {
    const { subscriber, asked } = await watching();
    await subscriber.watch('a');
    subscriber.setView('a', 0);
    subscriber.setView('a', 600);
    expect(asked('pause')).toHaveLength(1);
    expect(asked('resume')).toHaveLength(2);
  });

  it('подписка на трансляцию, которую сейчас не видно, с паузы не отпускается', async () => {
    const { subscriber, asked, watch } = await watching();
    subscriber.setView('a', 0);
    await subscriber.watch('a');
    expect(asked('resume')).toHaveLength(0);
    expect(watch.get('a')).toBe('starting');
    subscriber.setView('a', 900);
    await vi.waitFor(() => expect(watch.get('a')).toBe('watching'));
    expect(asked('resume')).toHaveLength(1);
    expect(asked('preferred-layers').at(-1)?.spatialLayer).toBe(1);
  });
});

/**
 * Подписка — два запроса подряд, и пока они идут, дорожка успевает кончиться:
 * собеседник выключил камеру или ушёл, медиасервер разобрали. Подписки в этот
 * момент ещё нет среди живых, и закрывать было нечего, — доехав, она ложилась
 * туда мёртвой, и на плитке оставался замёрзший кадр того, чего уже нет.
 */
describe('дорожка кончилась, пока на неё подписывались', () => {
  function held() {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    return { gate, open };
  }

  it('собеседник закрыл дорожку — подписка не ложится в живые', async () => {
    const { gate, open } = held();
    const { subscriber } = setup({ gate });
    subscriber.addPeer('a', 'Аня');
    const consuming = subscriber.consume('a', info('a', 'cam'));
    subscriber.producerClosed('a:cam');
    open();
    await consuming;
    expect(subscriber.entries()).toEqual([]);
  });

  it('собеседник ушёл — подписка не ложится в живые', async () => {
    const { gate, open } = held();
    const { subscriber } = setup({ gate });
    subscriber.addPeer('a', 'Аня');
    const consuming = subscriber.consume('a', info('a', 'mic'));
    subscriber.dropPeer('a');
    open();
    await consuming;
    expect(subscriber.entries()).toEqual([]);
  });

  it('приём разобрали и собрали заново — новая подписка того же потока живёт', async () => {
    const { gate, open } = held();
    const { subscriber, transport } = setup({ receiverGate: gate });
    subscriber.addPeer('a', 'Аня');
    const stale = subscriber.consume('a', info('a', 'mic'));
    await vi.waitFor(() => expect(transport.consume).toHaveBeenCalledOnce());
    subscriber.clear();
    subscriber.addPeer('a', 'Аня');
    const fresh = subscriber.consume('a', info('a', 'mic'));
    open();
    await Promise.all([stale, fresh]);
    const [old, current] = await Promise.all(transport.consume.mock.results.map((r) => r.value));
    // Старая — на разобранном приёме: закрыта, а не забыта под ногами у свежей.
    expect(old.close).toHaveBeenCalled();
    expect(subscriber.entries().map((e) => e.consumer)).toEqual([current]);
  });
  /**
   * Пересборка транспортов (ступень 2 лестницы) переподписывает то, что уже
   * слушали. Подписка, бывшая в полёте, в этот список не попадала: её
   * транспорт закрыт, ответ ей не придёт, а новая на ту же дорожку упиралась
   * в «уже подписываемся» — человек молчал до конца звонка.
   */
  it('пересборка забирает и подписки в полёте — их можно подписать заново', async () => {
    const { gate, open } = held();
    const { subscriber, transport } = setup({ receiverGate: gate });
    subscriber.addPeer('a', 'Аня');
    const stale = subscriber.consume('a', info('a', 'mic'));
    await vi.waitFor(() => expect(transport.consume).toHaveBeenCalledOnce());
    const again = subscriber.detachInFlight();
    expect(again.map(({ peerId, info: i }) => [peerId, i.id])).toEqual([['a', 'a:mic']]);
    const fresh = subscriber.consume('a', info('a', 'mic'));
    open();
    await Promise.all([stale, fresh]);
    const [old, current] = await Promise.all(transport.consume.mock.results.map((r) => r.value));
    expect(old.close).toHaveBeenCalled();
    expect(subscriber.entries().map((e) => e.consumer)).toEqual([current]);
  });
});
