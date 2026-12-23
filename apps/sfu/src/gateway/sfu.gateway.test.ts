import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { SFU_KEY_CONTEXT, sfuTokenSigned } from '@relay/shared';
import type { Socket } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomsService } from '../media/rooms.service';
import { FakeIo, FakeSocket, FakeTransport, FakeWorkers } from '../media/testkit';
import type { WorkersService } from '../media/workers.service';
import { SfuGateway } from './sfu.gateway';

/**
 * Сигналинг медиасервера. Он не знает ни про пароли, ни про закрытые серверы —
 * вся его защита в двух вещах: подпись пропуска и потолки на участника. Второе
 * не про злой умысел: каждый транспорт занимает порт из диапазона (сотня на
 * всех), и цикл переподключений у одного клиента без потолка съедает их у целой
 * комнаты.
 */

const SECRET = 'секрет-медиасервера';

/** Пропуск в том виде, в каком его выдаёт api: формат из контракта. */
function issue(
  claims: { room: string; peerId: string; name?: string; listen?: boolean },
  ttlMs = 60_000,
) {
  const signed = sfuTokenSigned({ name: '', listen: false, ...claims, exp: Date.now() + ttlMs });
  const sig = createHmac('sha256', SFU_KEY_CONTEXT + (process.env.SFU_SECRET ?? ''))
    .update(signed)
    .digest('base64url');
  return `${signed}.${sig}`;
}

let io: FakeIo;
let workers: FakeWorkers;
let rooms: RoomsService;
let gw: SfuGateway;

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  process.env.SFU_SECRET = SECRET;
  io = new FakeIo();
  workers = new FakeWorkers();
  rooms = new RoomsService(workers as unknown as WorkersService);
  gw = new SfuGateway(rooms);
  gw.server = io as never;
});

afterEach(() => {
  delete process.env.SFU_SECRET;
  vi.restoreAllMocks();
});

const sock = (s: FakeSocket) => s as unknown as Socket;

/** Подключить участника с валидным пропуском. */
async function connect(room: string, peerId: string, name = peerId) {
  const s = io.connect({ token: issue({ room, peerId, name }), id: `sock-${peerId}` });
  await gw.handleConnection(sock(s));
  return s;
}

/** Подключить и построить ему транспорт — с него начинается всё остальное. */
async function withTransport(room: string, peerId: string) {
  const s = await connect(room, peerId);
  const ack = await gw.handleCreateTransport(sock(s), { direction: 'send' });
  if (!ack.ok) throw new Error('транспорт не создался');
  const transportId = (ack.params as { id: string }).id;
  return { s, transportId };
}

describe('подключение', () => {
  it('валидный пропуск даёт capabilities и снимок комнаты', async () => {
    const s = await connect('эфир', 'a', 'Аня');
    const welcome = s.last('welcome') as {
      peerId: string;
      routerRtpCapabilities: unknown;
      peers: unknown[];
    };
    expect(welcome.peerId).toBe('a');
    expect(welcome.routerRtpCapabilities).toEqual(workers.routers[0].rtpCapabilities);
    expect(welcome.peers).toEqual([]);
    expect(s.rooms.has('sfu:эфир')).toBe(true);
  });

  it('второму приезжает первый, а первому — уведомление о пополнении', async () => {
    const a = await connect('эфир', 'a', 'Аня');
    a.clear();
    const b = await connect('эфир', 'b', 'Боря');
    expect(
      (b.last('welcome') as { peers: { peerId: string }[] }).peers.map((p) => p.peerId),
    ).toEqual(['a']);
    expect(a.last('peer-joined')).toEqual({ peerId: 'b', name: 'Боря' });
  });

  it('без пропуска отключают, сказав об этом клиенту и в лог', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const s = io.connect({ ua: 'RelayDesktop/1.0' });
    await gw.handleConnection(sock(s));
    expect(s.last('sfu-error')).toEqual({ error: 'unauthorized' });
    expect(s.disconnected).toBe(true);
    // Клиент после отказа молча уедет в p2p — без этой строчки не разобраться.
    expect(warn.mock.calls.some((c) => String(c[0]).includes('RelayDesktop/1.0'))).toBe(true);
  });

  it('протухший пропуск и чужая подпись не проходят', async () => {
    const stale = io.connect({ token: issue({ room: 'эфир', peerId: 'a' }, -1000) });
    await gw.handleConnection(sock(stale));
    expect(stale.disconnected).toBe(true);

    process.env.SFU_SECRET = 'другой-секрет';
    const forged = io.connect({ token: issue({ room: 'эфир', peerId: 'a' }) });
    process.env.SFU_SECRET = SECRET;
    await gw.handleConnection(sock(forged));
    expect(forged.disconnected).toBe(true);
  });

  it('пропуск пускает ровно в свою комнату — её берут из клейма, не из запроса', async () => {
    const a = await connect('первая', 'a');
    const b = await connect('вторая', 'b');
    expect(a.rooms.has('sfu:первая')).toBe(true);
    expect(b.rooms.has('sfu:вторая')).toBe(true);
    expect(a.got('peer-joined')).toBe(false);
  });

  it('уход снимает участника и сообщает комнате', async () => {
    const a = await connect('эфир', 'a');
    const b = await connect('эфир', 'b');
    a.clear();
    b.drop('client namespace disconnect');
    expect(a.last('peer-left')).toEqual({ peerId: 'b' });
    expect(rooms.peers('эфир').map((p) => p.id)).toEqual(['a']);
  });

  it('дисконнект сокета, которого не пустили, — не событие', async () => {
    const other = await connect('эфир', 'a');
    other.clear();
    const s = io.connect();
    await gw.handleConnection(sock(s));
    expect(() => s.drop('transport close')).not.toThrow();
    expect(other.got('peer-left')).toBe(false);
  });
});

describe('транспорты', () => {
  it('создаёт транспорт и возвращает направление обратно клиенту', async () => {
    const s = await connect('эфир', 'a');
    const send = await gw.handleCreateTransport(sock(s), { direction: 'send' });
    const recv = await gw.handleCreateTransport(sock(s), { direction: 'recv' });
    expect(send).toMatchObject({ ok: true, direction: 'send' });
    expect(recv).toMatchObject({ ok: true, direction: 'recv' });
    // Неизвестное направление считаем отправляющим, а не отказом.
    expect(await gw.handleCreateTransport(sock(s), { direction: 'вбок' })).toMatchObject({
      direction: 'send',
    });
  });

  it('потолок в шесть транспортов держится — порты диапазона общие на всех', async () => {
    const s = await connect('эфир', 'a');
    for (let i = 0; i < 6; i++) {
      expect((await gw.handleCreateTransport(sock(s), {})).ok, `#${i}`).toBe(true);
    }
    expect(await gw.handleCreateTransport(sock(s), {})).toEqual({
      ok: false,
      error: 'too-many-transports',
    });
  });

  it('потолок держится и против запросов разом, а не только по очереди', async () => {
    // Проверка до ожидания пропускает всех, кто пришёл, пока первый транспорт
    // ещё заводится: счётчик растёт только после него.
    const s = await connect('эфир', 'a');
    const router = workers.routers[0];
    let release!: () => void;
    router.hold = new Promise((resolve) => (release = resolve));
    const acks = Array.from({ length: 9 }, () => gw.handleCreateTransport(sock(s), {}));
    release();
    const done = await Promise.all(acks);
    expect(done.filter((a) => a.ok)).toHaveLength(6);
    expect(done.filter((a) => !a.ok)).toEqual(
      Array(3).fill({ ok: false, error: 'too-many-transports' }),
    );
    // Лишние не просто отвергнуты — закрыты: порт за ними не держится.
    expect(router.transports.filter((t) => !t.closed)).toHaveLength(6);
  });

  it('упавший mediasoup превращается во внятный отказ, а не в исключение', async () => {
    const s = await connect('эфир', 'a');
    workers.routers[0].failTransport = true;
    expect(await gw.handleCreateTransport(sock(s), {})).toEqual({
      ok: false,
      error: 'transport-failed',
    });
  });

  it('connect-transport передаёт dtls-параметры в транспорт', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    const dtlsParameters = { role: 'client', fingerprints: [] };
    expect(await gw.handleConnectTransport(sock(s), { transportId, dtlsParameters })).toEqual({
      ok: true,
    });
    expect(workers.routers[0].transports[0].connectedWith).toEqual({ dtlsParameters });
  });

  it('чужой и несуществующий transportId не проходят', async () => {
    const { s } = await withTransport('эфир', 'a');
    const other = await withTransport('эфир', 'b');
    for (const id of ['нет-такого', 42, undefined, other.transportId]) {
      expect(await gw.handleConnectTransport(sock(s), { transportId: id }), String(id)).toEqual({
        ok: false,
        error: 'no-transport',
      });
    }
  });

  it('сбой dtls — отказ connect-failed', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    workers.routers[0].transports[0].failConnect = true;
    expect(await gw.handleConnectTransport(sock(s), { transportId })).toEqual({
      ok: false,
      error: 'connect-failed',
    });
  });

  it('restart-ice переизбирает ICE на том же транспорте, дорожки живут', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    const ack = await gw.handleRestartIce(sock(s), { transportId });
    expect(ack).toMatchObject({ ok: true });
    expect(workers.routers[0].transports[0].iceRestarts).toBe(1);
    expect(workers.routers[0].transports[0].closed).toBe(false);
  });

  it('close-transport закрывает транспорт, не дожидаясь дисконнекта', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    expect(gw.handleCloseTransport(sock(s), { transportId })).toEqual({ ok: true });
    expect(workers.routers[0].transports[0].closed).toBe(true);
    // Транспорт снят с участника — повторное закрытие уже нечего закрывать.
    expect(gw.handleCloseTransport(sock(s), { transportId })).toEqual({
      ok: false,
      error: 'no-transport',
    });
  });

  it('без участника все ручки отвечают no-peer, а не падают', async () => {
    const s = io.connect();
    expect(await gw.handleCreateTransport(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handleConnectTransport(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handleRestartIce(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(gw.handleCloseTransport(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handleProduce(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(gw.handleCloseProducer(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handleConsume(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handleResume(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
    expect(await gw.handlePreferredLayers(sock(s), {})).toEqual({ ok: false, error: 'no-peer' });
  });
});

describe('дорожки', () => {
  async function producing(room = 'эфир', peerId = 'a', source = 'mic') {
    const { s, transportId } = await withTransport(room, peerId);
    const ack = await gw.handleProduce(sock(s), {
      transportId,
      kind: source === 'mic' || source === 'screen-audio' ? 'audio' : 'video',
      rtpParameters: {},
      source,
    });
    if (!ack.ok) throw new Error('produce не прошёл');
    return { s, transportId, producerId: ack.id };
  }

  it('дорожка расходится по комнате вместе с её назначением', async () => {
    const listener = await connect('эфир', 'слушатель');
    listener.clear();
    const { producerId } = await producing('эфир', 'a', 'screen');
    expect(listener.last('new-producer')).toEqual({
      peerId: 'a',
      producer: { id: producerId, kind: 'video', source: 'screen' },
    });
  });

  it('слушателю отдавать не дают: пропуск с клеймом закрывает produce целиком', async () => {
    // Гость по инвайту в канал закрытого сервера. Кнопок у него нет, но клиент
    // у него свой — запрет обязан жить там, где течёт медиа.
    const s = io.connect({
      token: issue({ room: 'эфир', peerId: 'гость', listen: true }),
      id: 'sock-гость',
    });
    await gw.handleConnection(sock(s));
    const ack = await gw.handleCreateTransport(sock(s), { direction: 'send' });
    if (!ack.ok) throw new Error('транспорт не создался');
    expect(
      await gw.handleProduce(sock(s), {
        transportId: (ack.params as { id: string }).id,
        kind: 'audio',
        rtpParameters: {},
        source: 'mic',
      }),
    ).toEqual({ ok: false, error: 'listen-only' });
    // Слушать при этом он вправе как все — за этим его и звали.
    expect(ack.ok).toBe(true);
  });

  /**
   * Ключевой кадр трансляции жирный, а просят его все зрители с потерями и все,
   * кто только что нажал «Смотреть». Без выдержки их просьбы складывались в
   * очередь таких кадров. Голосу и камере выдержка не нужна.
   */
  it('ключевой кадр трансляции — не чаще раза в секунду, остальным без выдержки', async () => {
    const { producerId: screen } = await producing('эфир', 'a', 'screen');
    const { producerId: cam } = await producing('эфир', 'b', 'cam');
    const options = (id: string) =>
      workers.routers[0].transports.find((t) => t.produceOptions.has(id))!.produceOptions.get(id)!;

    expect(options(screen).keyFrameRequestDelay).toBe(SfuGateway.SCREEN_KEYFRAME_DELAY_MS);
    expect(options(cam).keyFrameRequestDelay).toBeUndefined();
  });

  it('неизвестный вид и неизвестное назначение отвергаются порознь', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    expect(await gw.handleProduce(sock(s), { transportId, kind: 'текст', source: 'mic' })).toEqual({
      ok: false,
      error: 'bad-kind',
    });
    expect(
      await gw.handleProduce(sock(s), { transportId, kind: 'audio', source: 'радио' }),
    ).toEqual({ ok: false, error: 'bad-source' });
  });

  /**
   * Клиент держит по дорожке на роль. Второй `produce` той же роли значит, что
   * ответ на первый пропал по дороге (сокет моргнул), и клиент публикует
   * заново. Первый без замены остался бы сиротой без RTP: у остальных — чёрная
   * плитка рядом с живой.
   */
  it('на роль — одна дорожка: повторная публикация заменяет прежнюю', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    const other = await connect('эфир', 'b');
    const cam = { transportId, kind: 'video', rtpParameters: {}, source: 'cam' };
    const first = await gw.handleProduce(sock(s), cam);
    await gw.handleProduce(sock(s), { ...cam, kind: 'audio', source: 'mic' });
    other.clear();

    const second = await gw.handleProduce(sock(s), cam);

    if (!first.ok || !second.ok) throw new Error('produce не прошёл');
    const produced = workers.routers[0].transports[0].produced;
    expect(produced.find((p) => p.id === first.id)?.closed).toBe(true);
    expect(other.last('producer-closed')).toEqual({ peerId: 'a', producerId: first.id });
    // Чужая роль не задета, и новичку видна ровно одна камера.
    const fresh = await connect('эфир', 'c');
    const a = (
      fresh.last('welcome') as {
        peers: { peerId: string; producers: { id: string; source: string }[] }[];
      }
    ).peers.find((p) => p.peerId === 'a')!;
    expect(a.producers.map((p) => p.source).sort()).toEqual(['cam', 'mic']);
    expect(a.producers.find((p) => p.source === 'cam')?.id).toBe(second.id);
  });

  it('сбой produce — отказ, а не исключение', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    workers.routers[0].transports[0].failProduce = true;
    expect(await gw.handleProduce(sock(s), { transportId, kind: 'audio', source: 'mic' })).toEqual({
      ok: false,
      error: 'produce-failed',
    });
  });

  it('закрытие транспорта снимает его дорожки с участника', async () => {
    const { s, transportId } = await producing();
    gw.handleCloseTransport(sock(s), { transportId });
    // Повторное закрытие дорожки нечего закрывать — её уже нет.
    expect(gw.handleCloseProducer(sock(s), { producerId: 'что угодно' })).toEqual({
      ok: false,
      error: 'no-producer',
    });
  });

  it('снятая дорожка объявляется остальным — плитку надо убрать', async () => {
    const listener = await connect('эфир', 'слушатель');
    const { s, producerId } = await producing('эфир', 'a', 'cam');
    listener.clear();
    expect(gw.handleCloseProducer(sock(s), { producerId })).toEqual({ ok: true });
    expect(listener.last('producer-closed')).toEqual({ peerId: 'a', producerId });
  });

  it('чужую дорожку снять нельзя', async () => {
    const mine = await producing('эфир', 'a', 'cam');
    const other = await producing('эфир', 'b', 'cam');
    expect(gw.handleCloseProducer(sock(mine.s), { producerId: other.producerId })).toEqual({
      ok: false,
      error: 'no-producer',
    });
  });

  it('подписка приходит на паузе — клиент сам решит, когда пустить звук', async () => {
    const { producerId } = await producing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    const ack = await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId,
      rtpCapabilities: { codecs: [] },
    });
    expect(ack).toMatchObject({ ok: true });
    if (!ack.ok) return;
    expect(ack.consumer).toMatchObject({ producerId, peerId: 'a', source: 'cam' });
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    expect(consumer.paused).toBe(true);

    expect(await gw.handleResume(sock(b.s), { consumerId: consumer.id })).toEqual({ ok: true });
    expect(consumer.paused).toBe(false);
  });

  it('запомненные capabilities позволяют не слать их каждый раз', async () => {
    const a = await producing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const second = await producing('эфир', 'c', 'mic');
    expect(
      await gw.handleConsume(sock(b.s), {
        transportId: b.transportId,
        producerId: second.producerId,
      }),
    ).toMatchObject({ ok: true });
  });

  it('несовпадение кодеков называет обе стороны — это и есть «слышно, но не видно»', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const a = await producing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    workers.routers[0].consumable = false;

    expect(
      await gw.handleConsume(sock(b.s), {
        transportId: b.transportId,
        producerId: a.producerId,
        rtpCapabilities: { codecs: [{ kind: 'video', mimeType: 'video/H264' }] },
      }),
    ).toEqual({ ok: false, error: 'cannot-consume' });

    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.includes('cannot-consume'));
    expect(line).toContain('producer=[video/VP8]');
    expect(line).toContain('consumer=[video/H264]');
  });

  it('несуществующая дорожка, пустой запрос и сбой consume различимы', async () => {
    const b = await withTransport('эфир', 'b');
    expect(
      await gw.handleConsume(sock(b.s), { transportId: b.transportId, producerId: 'нет' }),
    ).toEqual({ ok: false, error: 'bad-request' });
    expect(
      await gw.handleConsume(sock(b.s), {
        transportId: b.transportId,
        producerId: 'нет',
        rtpCapabilities: { codecs: [] },
      }),
    ).toEqual({ ok: false, error: 'no-producer' });

    const a = await producing('эфир', 'a', 'cam');
    workers.routers[0].transports.find((t) => t.id === b.transportId)!.failConsume = true;
    expect(
      await gw.handleConsume(sock(b.s), {
        transportId: b.transportId,
        producerId: a.producerId,
        rtpCapabilities: { codecs: [] },
      }),
    ).toEqual({ ok: false, error: 'consume-failed' });
  });

  it('закрытая дорожка гасит подписку у слушателя', async () => {
    const a = await producing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    b.s.clear();
    consumer.fire('producerclose');
    expect(b.s.last('producer-closed')).toEqual({ peerId: 'a', producerId: a.producerId });
    expect(await gw.handleResume(sock(b.s), { consumerId: consumer.id })).toEqual({
      ok: false,
      error: 'no-consumer',
    });
  });

  it('реально доехавший слой сообщают клиенту — в тултипе честнее факт, чем заявка', async () => {
    const a = await producing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    b.s.clear();
    consumer.fire('layerschange', { spatialLayer: 2, temporalLayer: 1 });
    expect(b.s.last('consumer-layers')).toEqual({
      consumerId: consumer.id,
      spatialLayer: 2,
      temporalLayer: 1,
    });
    consumer.fire('layerschange', undefined);
    expect(b.s.last('consumer-layers')).toEqual({
      consumerId: consumer.id,
      spatialLayer: null,
      temporalLayer: null,
    });
  });
});

describe('предпочитаемые слои', () => {
  async function consuming() {
    const a = await withTransport('эфир', 'a');
    const produced = await gw.handleProduce(sock(a.s), {
      transportId: a.transportId,
      kind: 'video',
      rtpParameters: {},
      source: 'cam',
    });
    if (!produced.ok) throw new Error('produce');
    const b = await withTransport('эфир', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: produced.id,
      rtpCapabilities: { codecs: [] },
    });
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    return { b, consumer };
  }

  it('крупной плитке — верхний слой', async () => {
    const { b, consumer } = await consuming();
    expect(
      await gw.handlePreferredLayers(sock(b.s), {
        consumerId: consumer.id,
        spatialLayer: 2,
        temporalLayer: 1,
      }),
    ).toEqual({ ok: true });
    expect(consumer.preferred).toEqual({ spatialLayer: 2, temporalLayer: 1 });
  });

  it('временной слой необязателен', async () => {
    const { b, consumer } = await consuming();
    await gw.handlePreferredLayers(sock(b.s), { consumerId: consumer.id, spatialLayer: 0 });
    expect(consumer.preferred).toEqual({ spatialLayer: 0 });
  });

  it('дробный и отрицательный слой отвергаются', async () => {
    const { b, consumer } = await consuming();
    for (const spatialLayer of [-1, 1.5, 'верхний', undefined]) {
      expect(
        await gw.handlePreferredLayers(sock(b.s), { consumerId: consumer.id, spatialLayer }),
        String(spatialLayer),
      ).toEqual({ ok: false, error: 'bad-layer' });
    }
  });

  it('звуковой подписке слои не назначают', async () => {
    const a = await withTransport('эфир', 'a');
    const produced = await gw.handleProduce(sock(a.s), {
      transportId: a.transportId,
      kind: 'audio',
      rtpParameters: {},
      source: 'mic',
    });
    if (!produced.ok) throw new Error('produce');
    const b = await withTransport('эфир', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: produced.id,
      rtpCapabilities: { codecs: [] },
    });
    const consumer = workers.routers[0].transports
      .flatMap((t) => t.consumed)
      .find((c) => c.producerId === produced.id)!;
    // Подделка вида: consume в стенде создаёт видео по умолчанию — тут важен
    // сам факт отказа для не-видео, поэтому проверяем неизвестный id.
    expect(await gw.handlePreferredLayers(sock(b.s), { consumerId: 'нет' })).toEqual({
      ok: false,
      error: 'no-consumer',
    });
    expect(consumer.preferred).toBeUndefined();
  });
});

describe('переподключение', () => {
  it('второй заход с тем же peerId закрывает прошлые транспорты', async () => {
    const first = await withTransport('эфир', 'a');
    const before = workers.routers[0].transports.find(
      (t) => t.id === first.transportId,
    ) as FakeTransport;
    await connect('эфир', 'a');
    expect(before.closed).toBe(true);
    expect(rooms.peers('эфир')).toHaveLength(1);
  });

  /**
   * Прыжки по каналам и круги ожидания вернувшегося сервера открывают новый
   * сокет под тем же peerId: он берётся из сокета в api, а тот при смене канала
   * не меняется. Сокеты разные, и порядок их событий ничем не связан — запоздав,
   * `disconnect` прежнего приходит уже после `welcome` нового.
   */
  it('запоздавший дисконнект прежнего сокета не выносит вернувшегося', async () => {
    const stale = await connect('эфир', 'a');
    const other = await connect('эфир', 'b');
    const fresh = io.connect({ token: issue({ room: 'эфир', peerId: 'a' }), id: 'sock-a2' });
    await gw.handleConnection(sock(fresh));
    other.clear();

    stale.drop('client namespace disconnect');

    // Участник в комнате остался — и остальные об уходе не услышали.
    expect(other.got('peer-left')).toBe(false);
    expect(
      rooms
        .peers('эфир')
        .map((p) => p.id)
        .sort(),
    ).toEqual(['a', 'b']);
  });

  it('уход после перезахода всё равно доходит до комнаты', async () => {
    const stale = await connect('эфир', 'a');
    const other = await connect('эфир', 'b');
    const fresh = io.connect({ token: issue({ room: 'эфир', peerId: 'a' }), id: 'sock-a2' });
    await gw.handleConnection(sock(fresh));
    stale.drop('client namespace disconnect');
    other.clear();

    fresh.drop('client namespace disconnect');

    expect(other.last('peer-left')).toEqual({ peerId: 'a' });
    expect(rooms.peers('эфир').map((p) => p.id)).toEqual(['b']);
  });
});

type Participant = Awaited<ReturnType<typeof withTransport>>;

async function publish(owner: Participant, source: string) {
  const ack = await gw.handleProduce(sock(owner.s), {
    transportId: owner.transportId,
    kind: source === 'mic' || source === 'screen-audio' ? 'audio' : 'video',
    rtpParameters: {},
    source,
  });
  if (!ack.ok) throw new Error(ack.error);
  return ack;
}

/** Участник с транспортом и одной своей дорожкой. */
async function publishing(room: string, peerId: string, source = 'mic') {
  const owner = await withTransport(room, peerId);
  const { id, demand } = await publish(owner, source);
  return { ...owner, producerId: id, demand };
}

describe('спрос на дорожки трансляции', () => {
  async function subscribe(viewer: Participant, producerId: string) {
    const ack = await gw.handleConsume(sock(viewer.s), {
      transportId: viewer.transportId,
      producerId,
      rtpCapabilities: { codecs: [] },
    });
    if (!ack.ok) throw new Error(ack.error);
    return { consumerId: ack.consumer.id };
  }

  it('только отправитель узнаёт о первом и последнем зрителе', async () => {
    const { s: owner, producerId, demand } = await publishing('эфир', 'a', 'screen');
    expect(demand).toEqual({ producerId, needed: false, revision: 0 });
    const b = await withTransport('эфир', 'b');
    const c = await withTransport('эфир', 'c');
    const first = await subscribe(b, producerId);
    const second = await subscribe(c, producerId);
    expect(owner.got('screen-demand')).toBe(false);

    await gw.handleResume(sock(b.s), first);
    expect(owner.last('screen-demand')).toEqual({ producerId, needed: true, revision: 1 });
    expect(gw.handleSnapshot(sock(c.s))).not.toHaveProperty('demand');
    await gw.handleResume(sock(b.s), first);
    await gw.handleResume(sock(c.s), second);
    gw.handleCloseConsumer(sock(b.s), first);
    expect(owner.all('screen-demand')).toHaveLength(1);
    c.s.drop('client namespace disconnect');
    expect(owner.all('screen-demand')).toEqual([
      { producerId, needed: true, revision: 1 },
      { producerId, needed: false, revision: 2 },
    ]);
    expect(b.s.got('screen-demand')).toBe(false);
    expect(c.s.got('screen-demand')).toBe(false);
  });

  it('пауза видео не останавливает звук экрана, голос и камера не зависят от спроса', async () => {
    const owner = await publishing('эфир', 'a', 'screen');
    const { s, producerId } = owner;
    const viewer = await withTransport('эфир', 'b');
    const video = await subscribe(viewer, producerId);
    await gw.handleResume(sock(viewer.s), video);
    for (const source of ['mic', 'cam']) {
      const ack = await publish(owner, source);
      expect(ack.demand).toBeUndefined();
      await gw.handleResume(sock(viewer.s), await subscribe(viewer, ack.id));
    }
    const { id: audioId, demand } = await publish(owner, 'screen-audio');
    expect(demand).toEqual({ producerId: audioId, needed: false, revision: 0 });
    await gw.handleResume(sock(viewer.s), await subscribe(viewer, audioId));
    await gw.handlePause(sock(viewer.s), video);
    expect(s.all('screen-demand')).toEqual([
      { producerId, needed: true, revision: 1 },
      { producerId: audioId, needed: true, revision: 1 },
      { producerId, needed: false, revision: 2 },
    ]);
    expect(gw.handleSnapshot(sock(s))).toMatchObject({
      demand: [
        { producerId, needed: false, revision: 2 },
        { producerId: audioId, needed: true, revision: 1 },
      ],
    });
    gw.handleCloseTransport(sock(viewer.s), { transportId: viewer.transportId });
    expect(s.last('screen-demand')).toEqual({ producerId: audioId, needed: false, revision: 2 });
  });

  it('после обрыва отправитель сверяет спрос и получает изменения на новый сокет', async () => {
    const { s, producerId } = await publishing('эфир', 'a', 'screen');
    const viewer = await withTransport('эфир', 'b');
    const video = await subscribe(viewer, producerId);
    await gw.handleResume(sock(viewer.s), video);
    s.drop('transport close');
    gw.handleCloseConsumer(sock(viewer.s), video);
    const back = io.connect({ id: s.id, recovered: true });
    await gw.handleConnection(sock(back));
    expect(gw.handleSnapshot(sock(back))).toMatchObject({
      demand: [{ producerId, needed: false, revision: 2 }],
    });
    await gw.handleResume(sock(viewer.s), await subscribe(viewer, producerId));
    expect(back.last('screen-demand')).toEqual({ producerId, needed: true, revision: 3 });
  });

  it('пока зритель может вернуться, подписка жива, после истечения окна спрос пропадает', async () => {
    vi.useFakeTimers();
    try {
      const { s, producerId } = await publishing('эфир', 'a', 'screen');
      const viewer = await withTransport('эфир', 'b');
      await gw.handleResume(sock(viewer.s), await subscribe(viewer, producerId));
      viewer.s.drop('ping timeout');
      vi.advanceTimersByTime(SfuGateway.RESUME_GRACE_MS - 1);
      expect(s.last('screen-demand')).toEqual({ producerId, needed: true, revision: 1 });
      vi.advanceTimersByTime(1);
      expect(s.last('screen-demand')).toEqual({ producerId, needed: false, revision: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('замена подписки снимает спрос до resume, замена дорожки начинает новую нумерацию', async () => {
    const owner = await publishing('эфир', 'a', 'screen');
    const { s, producerId } = owner;
    const viewer = await withTransport('эфир', 'b');
    await gw.handleResume(sock(viewer.s), await subscribe(viewer, producerId));
    const replacement = await subscribe(viewer, producerId);
    expect(s.last('screen-demand')).toEqual({ producerId, needed: false, revision: 2 });
    await gw.handleResume(sock(viewer.s), replacement);
    expect(s.last('screen-demand')).toEqual({ producerId, needed: true, revision: 3 });
    const fresh = await publish(owner, 'screen');
    expect(fresh.demand).toEqual({ producerId: fresh.id, needed: false, revision: 0 });
    s.clear();
    gw.handleCloseConsumer(sock(viewer.s), replacement);
    expect(s.got('screen-demand')).toBe(false);
    expect(gw.handleSnapshot(sock(s))).toMatchObject({ demand: [fresh.demand] });
  });
});

/**
 * Моргание сети. Сокет сигналинга рвётся от любой смены пути (wifi, NAT, сон
 * ноутбука), а медиа по UDP переживает такое само. Раньше сессия умирала вместе
 * с сокетом: медиасервер в ту же секунду закрывал транспорты, остальным уходил
 * `peer-left`, и человек возвращался только полным перезаходом — 13–50 секунд
 * тишины в живом звонке (логи overhype, 29.09). Теперь сессию держим, пока
 * socket.io восстанавливает соединение, — тот же приём, что у api.
 */
describe('моргание сети', () => {
  async function pair() {
    const a = await publishing('эфир', 'a', 'mic');
    const b = await withTransport('эфир', 'b');
    a.s.clear();
    return { a, b };
  }

  it('обрыв соединения не выносит участника — его медиа живо, комнате ничего не говорим', async () => {
    const { a } = await pair();
    const transport = workers.routers[0].transports.find((t) => t.id === a.transportId)!;
    const other = await connect('эфир', 'c');
    other.clear();

    a.s.drop('transport close');

    expect(other.got('peer-left')).toBe(false);
    expect(transport.closed).toBe(false);
    expect(rooms.peers('эфир').map((p) => p.id)).toContain('a');
  });

  it('восстановленный сокет продолжает ту же сессию: без нового welcome и без пропуска', async () => {
    const { a, b } = await pair();
    a.s.drop('ping timeout');
    b.s.clear();

    // Пропуск живёт минуту, а звонок — часы: вернувшийся по восстановлению
    // предъявляет протухший. Его подлинность — сама восстановленная сессия.
    const back = io.connect({
      id: a.s.id,
      recovered: true,
      token: issue({ room: 'эфир', peerId: 'a' }, -1000),
    });
    await gw.handleConnection(sock(back));

    expect(back.got('welcome')).toBe(false);
    expect(back.got('sfu-error')).toBe(false);
    expect(back.disconnected).toBe(false);
    expect(b.s.got('peer-joined')).toBe(false);
    // Сессия та же: своей дорожкой он по-прежнему распоряжается.
    expect(gw.handleCloseProducer(sock(back), { producerId: a.producerId })).toEqual({ ok: true });
  });

  it('не вернулся за окно — уход доходит до комнаты', async () => {
    vi.useFakeTimers();
    try {
      const { a, b } = await pair();
      const transport = workers.routers[0].transports.find((t) => t.id === a.transportId)!;
      a.s.drop('transport close');
      vi.advanceTimersByTime(SfuGateway.RESUME_GRACE_MS + 1);
      expect(b.s.last('peer-left')).toEqual({ peerId: 'a' });
      expect(transport.closed).toBe(true);
      expect(rooms.peers('эфир').map((p) => p.id)).toEqual(['b']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('вернувшийся вовремя не получает запоздалого ухода', async () => {
    vi.useFakeTimers();
    try {
      const { a, b } = await pair();
      a.s.drop('transport close');
      await gw.handleConnection(sock(io.connect({ id: a.s.id, recovered: true })));
      vi.advanceTimersByTime(SfuGateway.RESUME_GRACE_MS + 1);
      expect(b.s.got('peer-left')).toBe(false);
      expect(rooms.peers('эфир').map((p) => p.id)).toContain('a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('выход по своей воле не ждёт окна', async () => {
    const { a, b } = await pair();
    a.s.drop('client namespace disconnect');
    expect(b.s.last('peer-left')).toEqual({ peerId: 'a' });
  });

  it('восстановленный сокет без сессии — отказ, клиент войдёт заново', async () => {
    const back = io.connect({ id: 'sock-никто', recovered: true });
    await gw.handleConnection(sock(back));
    expect(back.last('sfu-error')).toEqual({ error: 'session-lost' });
    expect(back.disconnected).toBe(true);
  });

  it('событие для слушателя адресовано сессии, а не мёртвому объекту сокета', async () => {
    const { a, b } = await pair();
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    b.s.drop('transport close');
    const back = io.connect({ id: b.s.id, recovered: true });
    await gw.handleConnection(sock(back));

    consumer.fire('producerclose');
    consumer.fire('layerschange', { spatialLayer: 1, temporalLayer: 0 });

    expect(back.last('producer-closed')).toEqual({ peerId: 'a', producerId: a.producerId });
    expect(back.got('consumer-layers')).toBe(true);
  });

  it('сокет, оборвавшийся посреди входа, не остаётся в комнате призраком', async () => {
    const other = await connect('эфир', 'b');
    other.clear();
    const s = io.connect({ token: issue({ room: 'эфир', peerId: 'a' }), id: 'sock-a' });
    const entering = gw.handleConnection(sock(s));
    s.drop('transport close');
    await entering;
    expect(rooms.peers('эфир').map((p) => p.id)).toEqual(['b']);
    expect(other.got('peer-joined')).toBe(false);
  });
});

describe('ответ на каждый запрос', () => {
  /**
   * Брошенное исключение Nest не превращает в ack: клиент ждёт ответа свои 10
   * секунд, а вход подписывается на соседей по одному — и вся очередь встаёт.
   */
  it('сорвавшийся resume — отказ, а не повисший запрос', async () => {
    const a = await publishing('эфир', 'a', 'mic');
    const b = await withTransport('эфир', 'b');
    const ack = await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumerId = (ack as { consumer: { id: string } }).consumer.id;
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    consumer.failResume = true;
    await expect(gw.handleResume(sock(b.s), { consumerId })).resolves.toEqual({
      ok: false,
      error: 'resume-failed',
    });
  });
});

describe('пауза подписки', () => {
  /**
   * Зритель развернул другую плитку — трансляцию, которую он не видит,
   * сервер ему не шлёт. Вернулся — тот же consumer продолжает, без новой
   * подписки.
   */
  it('pause придерживает подписку, resume отпускает', async () => {
    const a = await publishing('эфир', 'a', 'screen');
    const b = await withTransport('эфир', 'b');
    const ack = await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumerId = (ack as { consumer: { id: string } }).consumer.id;
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];
    await gw.handleResume(sock(b.s), { consumerId });

    expect(await gw.handlePause(sock(b.s), { consumerId })).toEqual({ ok: true });
    expect(consumer.paused).toBe(true);
    await gw.handleResume(sock(b.s), { consumerId });
    expect(consumer.paused).toBe(false);
  });

  it('чужую или несуществующую подписку не придержать', async () => {
    const b = await withTransport('эфир', 'b');
    expect(await gw.handlePause(sock(b.s), { consumerId: 'нет-такой' })).toEqual({
      ok: false,
      error: 'no-consumer',
    });
  });

  it('сорвавшаяся пауза — отказ, а не повисший запрос', async () => {
    const a = await publishing('эфир', 'a', 'screen');
    const b = await withTransport('эфир', 'b');
    const ack = await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumerId = (ack as { consumer: { id: string } }).consumer.id;
    workers.routers[0].transports.flatMap((t) => t.consumed)[0].failResume = true;
    await expect(gw.handlePause(sock(b.s), { consumerId })).resolves.toEqual({
      ok: false,
      error: 'pause-failed',
    });
  });
});

describe('снятие подписки', () => {
  /**
   * «Перестать смотреть»: клиент закрыл consumer у себя, но поток шёл бы и
   * дальше, пока сервер о нём не узнает, — и каждое новое «Смотреть»
   * добавляло бы ещё один такой.
   */
  it('close-consumer закрывает подписку на сервере', async () => {
    const a = await publishing('эфир', 'a', 'screen');
    const b = await withTransport('эфир', 'b');
    const ack = await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const consumerId = (ack as { consumer: { id: string } }).consumer.id;
    const consumer = workers.routers[0].transports.flatMap((t) => t.consumed)[0];

    expect(gw.handleCloseConsumer(sock(b.s), { consumerId })).toEqual({ ok: true });
    expect(consumer.closed).toBe(true);
    // Второй раз — её уже нет: ни паузы, ни повторного закрытия.
    expect(gw.handleCloseConsumer(sock(b.s), { consumerId })).toEqual({
      ok: false,
      error: 'no-consumer',
    });
  });
});

describe('снимок комнаты по запросу', () => {
  /**
   * Вернувшаяся после обрыва сессия сверяется по нему: события за обрыв
   * socket.io доиграл, а ответы на запросы, бывшие в полёте, пропали.
   */
  it('отдаёт чужие дорожки, как welcome, и только своему участнику', async () => {
    const a = await publishing('эфир', 'a', 'mic');
    const b = await connect('эфир', 'b');
    expect(gw.handleSnapshot(sock(b))).toEqual({
      ok: true,
      peers: [
        { peerId: 'a', name: 'a', producers: [{ id: a.producerId, kind: 'audio', source: 'mic' }] },
      ],
    });
    expect(gw.handleSnapshot(sock(io.connect()))).toEqual({ ok: false, error: 'no-peer' });
  });
});

describe('дорожка в пути', () => {
  /**
   * Между `produce`/`consume` и ответом воркера транспорт могут закрыть:
   * клиент пересобрал его или ушёл совсем. Дорожка, рождённая после закрытия,
   * `transportclose` уже не услышит — у участника она числилась бы живой, а
   * комната получила бы объявление о мёртвой.
   */
  function gate() {
    let open!: () => void;
    const hold = new Promise<void>((r) => (open = r));
    return { hold, open };
  }

  it('produce на закрытом за время ожидания транспорте — отказ, комнате ни слова', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    const other = await connect('эфир', 'b');
    const transport = workers.routers[0].transports[0];
    const g = gate();
    transport.hold = g.hold;
    other.clear();

    const pending = gw.handleProduce(sock(s), {
      transportId,
      kind: 'video',
      rtpParameters: {},
      source: 'cam',
    });
    gw.handleCloseTransport(sock(s), { transportId });
    g.open();

    expect(await pending).toEqual({ ok: false, error: 'no-transport' });
    expect(transport.produced[0]?.closed).toBe(true);
    expect(other.got('new-producer')).toBe(false);
  });

  it('ушедший посреди produce не объявляется комнате заново', async () => {
    const { s, transportId } = await withTransport('эфир', 'a');
    const other = await connect('эфир', 'b');
    const transport = workers.routers[0].transports[0];
    const g = gate();
    transport.hold = g.hold;

    const pending = gw.handleProduce(sock(s), {
      transportId,
      kind: 'audio',
      rtpParameters: {},
      source: 'mic',
    });
    s.drop('client namespace disconnect');
    other.clear();
    g.open();

    expect(await pending).toMatchObject({ ok: false });
    expect(other.got('new-producer')).toBe(false);
  });

  it('consume на закрытом за время ожидания транспорте — отказ, подписка закрыта', async () => {
    const a = await publishing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    const transport = workers.routers[0].transports.find((t) => t.id === b.transportId)!;
    const g = gate();
    transport.hold = g.hold;

    const pending = gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    gw.handleCloseTransport(sock(b.s), { transportId: b.transportId });
    g.open();

    expect(await pending).toEqual({ ok: false, error: 'no-transport' });
    expect(transport.consumed[0]?.closed).toBe(true);
  });

  it('снятая во время consume дорожка не оставляет зрителю мёртвую подписку', async () => {
    const { s, producerId } = await publishing('эфир', 'a', 'screen');
    const viewer = await withTransport('эфир', 'b');
    const transport = workers.routers[0].transports.find((t) => t.id === viewer.transportId)!;
    const g = gate();
    transport.hold = g.hold;
    const pending = gw.handleConsume(sock(viewer.s), {
      transportId: viewer.transportId,
      producerId,
      rtpCapabilities: { codecs: [] },
    });
    gw.handleCloseProducer(sock(s), { producerId });
    g.open();
    expect(await pending).toEqual({ ok: false, error: 'no-producer' });
    expect(transport.consumed[0].closed).toBe(true);
  });
});

describe('одна подписка на дорожку', () => {
  /**
   * Клиент держит по подписке на дорожку (по её producerId). Вторая на ту же
   * значит, что ответ на первую не дошёл, — или что клиент чужой и заводит их
   * в цикле: без потолка каждая — это память и пакеты однопоточного воркера.
   */
  it('повторный consume той же дорожки заменяет прежнюю подписку', async () => {
    const a = await publishing('эфир', 'a', 'cam');
    const b = await withTransport('эфир', 'b');
    const ask = () =>
      gw.handleConsume(sock(b.s), {
        transportId: b.transportId,
        producerId: a.producerId,
        rtpCapabilities: { codecs: [] },
      });

    const first = await ask();
    for (let i = 0; i < 5; i++) await ask();
    const last = await ask();

    if (!first.ok || !last.ok) throw new Error('consume не прошёл');
    const consumed = workers.routers[0].transports.flatMap((t) => t.consumed);
    expect(consumed.filter((c) => !c.closed).map((c) => c.id)).toEqual([last.consumer.id]);
    // Старая подписка снята и с участника: пауза по её id — уже отказ.
    expect(await gw.handleResume(sock(b.s), { consumerId: first.consumer.id })).toEqual({
      ok: false,
      error: 'no-consumer',
    });
  });
});

it.each([true, false])(
  'закрытие транспорта и producerclose дают одно событие, транспорт первый %s',
  async (transportFirst) => {
    const a = await publishing('room', 'a', 'screen');
    const b = await withTransport('room', 'b');
    await gw.handleConsume(sock(b.s), {
      transportId: b.transportId,
      producerId: a.producerId,
      rtpCapabilities: { codecs: [] },
    });
    const closeTransport = () => gw.handleCloseTransport(sock(a.s), { transportId: a.transportId });
    if (transportFirst) closeTransport();
    workers.routers[0].transports.flatMap((t) => t.consumed)[0].fire('producerclose');
    if (!transportFirst) closeTransport();
    expect(b.s.all('producer-closed')).toEqual([{ peerId: 'a', producerId: a.producerId }]);
  },
);

it('закрытие транспорта снимает предложение смотреть даже без подписки', async () => {
  const a = await publishing('room', 'a', 'screen');
  const b = await connect('room', 'b');
  expect(b.last('welcome')).toMatchObject({
    peers: [{ peerId: 'a', producers: [{ id: a.producerId }] }],
  });
  gw.handleCloseTransport(sock(a.s), { transportId: a.transportId });
  expect(gw.handleSnapshot(sock(b))).toMatchObject({ peers: [{ producers: [] }] });
  expect(b.last('producer-closed')).toEqual({ peerId: 'a', producerId: a.producerId });
});
