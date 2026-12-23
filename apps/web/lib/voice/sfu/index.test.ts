import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TransportHost } from '../types';
import { SIGNALING_GRACE_MS } from './recovery';

/**
 * Сессии SFU-транспорта. Транспорт один на всё приложение и переживает выходы,
 * а вход (`welcome` → устройство → транспорты → публикация) — цепочка ожиданий.
 * Разобрать звонок посреди неё успевают: переезд, выход, реконнект.
 *
 * Недоделанный вход прошлой сессии раньше доезжал до конца и звал `giveUp` уже
 * в лестнице, которую `teardown` только что сбросил: лестница становилась
 * «уже сдавшейся», а следующий `join` без прошлого сокета её не сбрасывал. У
 * новой сессии не было ни сторожа входа, ни ступеней — звонок мог молча висеть
 * без звука. На overhype это читалось как «sfu setup failed no transports»
 * уже после ухода с медиасервера.
 */

type Handler = (...args: unknown[]) => unknown;
type Reply = (err: unknown, res?: unknown) => void;

/**
 * Ответ сервера на запрос. По умолчанию ответа нет вовсе: первым тестам важно
 * только, что вход остановился на ожидании.
 */
let answer: (event: string, payload: unknown, reply: Reply) => void = () => {};

class FakeSocket {
  handlers: Record<string, Handler> = {};
  connected = true;
  recovered = false;
  /** Остановлен нами (`disconnect()`): сам он больше не переподключится. */
  stopped = false;
  opts: Record<string, unknown> = {};
  asked: string[] = [];
  on(event: string, h: Handler) {
    this.handlers[event] = h;
    return this;
  }
  timeout() {
    return {
      emit: (event: string, payload: unknown, reply: Reply) => {
        this.asked.push(event);
        answer(event, payload, reply);
      },
    };
  }
  removeAllListeners() {
    this.handlers = {};
  }
  disconnect() {
    this.connected = false;
    this.stopped = true;
  }
}

const sockets: FakeSocket[] = [];
vi.mock('socket.io-client', () => ({
  io: (_url: unknown, opts: Record<string, unknown>) => {
    const s = new FakeSocket();
    s.opts = opts;
    sockets.push(s);
    return s;
  },
}));

// Загрузку устройства держим, пока тест не отпустит: ровно в этом ожидании
// звонок и разбирают.
let releaseLoad: () => void = () => {};
let devices = 0;
// Роли, чья публикация сорвётся один раз — как `produce`, ответ на который
// пропал вместе с сокетом.
const failOnce = new Set<string>();
const produced: string[] = [];

const setScreenParameters = vi.fn();
function fakeTransport(id: string) {
  const handlers: Record<string, Handler> = {};
  return {
    handlers,
    id,
    connectionState: 'connected',
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
    close() {},
    async produce({ track, appData }: { track: { kind: string }; appData: { source: string } }) {
      const { id } = await new Promise<{ id: string }>((resolve, reject) =>
        handlers.produce({ kind: track.kind, appData, rtpParameters: {} }, resolve, reject),
      );
      produced.push(appData.source);
      return {
        id,
        track,
        rtpSender:
          appData.source === 'screen'
            ? { getParameters: () => ({ encodings: [{}] }), setParameters: setScreenParameters }
            : undefined,
        kind: track.kind,
        closed: false,
        rtpParameters: { codecs: [{ mimeType: 'x' }] },
        close() {},
        async replaceTrack() {},
      };
    },
    async consume(o: { id: string; producerId: string; kind: string }) {
      return { ...o, closed: false, track: { muted: false }, close() {} };
    },
  };
}

vi.mock('mediasoup-client', () => ({
  Device: class {
    sendRtpCapabilities = {};
    recvRtpCapabilities = {};
    constructor() {
      devices += 1;
    }
    load() {
      return new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
    }
    canProduce() {
      return true;
    }
    createSendTransport(params: { id: string }) {
      return fakeTransport(params.id);
    }
    createRecvTransport(params: { id: string }) {
      return fakeTransport(params.id);
    }
  },
}));
vi.mock('@/stores/config', () => ({ setting: () => 8 }));
vi.mock('@/lib/i18n', () => ({ tx: (key: string) => key }));

const SETUP_TIMEOUT_MS = 12_000;

function makeHost() {
  return {
    setStatus: vi.fn(),
    diag: vi.fn(),
    transportLost: vi.fn(),
    transportUp: vi.fn(),
    setUplink: vi.fn(),
    setScreenSend: vi.fn(),
    setTileState: vi.fn(),
    setTileNet: vi.fn(),
    setTileWatch: vi.fn(),
  } as unknown as TransportHost & {
    diag: ReturnType<typeof vi.fn>;
    transportLost: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  answer = () => {};
  failOnce.clear();
  produced.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('сессии SFU-транспорта', () => {
  it('недоделанный вход разобранной сессии не глушит сторожа следующей', async () => {
    const { createSfuTransport } = await import('./index');
    const host = makeHost();
    const sfu = createSfuTransport(host);
    const ticket = { url: 'https://sfu.example', token: 't' };

    // Первая сессия: сервер поздоровался, грузим устройство…
    sfu.join('room', ticket);
    void sockets[0].handlers['welcome']({ routerRtpCapabilities: {}, peers: [] });
    await vi.advanceTimersByTimeAsync(0);

    // …и тут звонок разбирают (переезд, выход).
    sfu.leave();
    // Загрузка доехала уже после разбора: вход прошлой сессии обязан сойти.
    releaseLoad();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.transportLost).not.toHaveBeenCalled();
    expect(host.diag).not.toHaveBeenCalledWith('sfu setup failed', expect.anything());

    // Вторая сессия не встаёт — сторож входа обязан это заметить.
    sfu.join('room', ticket);
    await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS);
    expect(host.transportLost).toHaveBeenCalledTimes(1);
    expect(host.transportLost).toHaveBeenCalledWith('setup');
  });

  it('сдавшаяся лестница не переживает новый вход и без прошлого сокета', async () => {
    const { createSfuTransport } = await import('./index');
    const host = makeHost();
    const sfu = createSfuTransport(host);
    const ticket = { url: 'https://sfu.example', token: 't' };

    // Первая сессия не встала и сдалась — дирижёр позван.
    sfu.join('room', ticket);
    await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS);
    expect(host.transportLost).toHaveBeenCalledTimes(1);
    sfu.leave();

    // Новая сессия со своим сторожем: не встала — позван снова.
    sfu.join('room', ticket);
    await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS);
    expect(host.transportLost).toHaveBeenCalledTimes(2);
  });

  /**
   * Обрыв сигналинга посреди звонка. Сокет переподключается сам, а медиасервер
   * держит сессию на время восстановления: вернулась та же сессия — звонок
   * идёт дальше как шёл. Не вернулась — сервер нас уже не помнит, и честнее
   * сразу войти заново, чем сидеть на транспортах, которых у него больше нет.
   */
  it('сокет медиасервера переподключается сам', async () => {
    const { createSfuTransport } = await import('./index');
    const sfu = createSfuTransport(makeHost());
    sfu.join('room', { url: 'https://sfu.example', token: 't' });
    expect(sockets[0].opts.reconnection).toBe(true);
  });

  it('вернулась та же сессия — не сдаёмся; не та — сдаёмся сразу и чужой welcome не берём', async () => {
    const { createSfuTransport } = await import('./index');
    const host = makeHost();
    const sfu = createSfuTransport(host);
    sfu.join('room', { url: 'https://sfu.example', token: 't' });
    const s = sockets[0];
    s.handlers['connect']();

    s.recovered = true;
    s.handlers['connect']();
    expect(host.transportLost).not.toHaveBeenCalled();

    s.recovered = false;
    s.handlers['connect']();
    expect(host.transportLost).toHaveBeenCalledTimes(1);
  });

  it('второй welcome на том же сокете не запускает второй вход', async () => {
    const { createSfuTransport } = await import('./index');
    const host = makeHost();
    const sfu = createSfuTransport(host);
    sfu.join('room', { url: 'https://sfu.example', token: 't' });
    const s = sockets[0];
    const before = devices;
    const welcome = { routerRtpCapabilities: {}, peers: [] };
    void s.handlers['welcome'](welcome);
    void s.handlers['welcome'](welcome);
    await vi.advanceTimersByTimeAsync(0);
    expect(devices - before).toBe(1);
  });

  it('сокет, не открывшийся на входе, останавливается и не входит сам позже', async () => {
    const { createSfuTransport } = await import('./index');
    const host = makeHost();
    const sfu = createSfuTransport(host);
    sfu.join('room', { url: 'https://sfu.example', token: 't' });
    const s = sockets[0];
    const before = devices;
    s.handlers['connect_error']({ message: 'timeout' });
    expect(host.transportLost).toHaveBeenCalledWith('setup');
    expect(s.connected).toBe(false);
    // Даже если welcome всё же доедет — входа нет.
    void s.handlers['welcome']({ routerRtpCapabilities: {}, peers: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(devices - before).toBe(0);
  });

  it('уходя со страницы, прощаемся с медиасервером явно — он снимет нас сразу', async () => {
    const g = globalThis as { window?: EventTarget };
    const had = g.window;
    g.window = new EventTarget();
    try {
      const { createSfuTransport } = await import('./index');
      const sfu = createSfuTransport(makeHost());
      sfu.join('room', { url: 'https://sfu.example', token: 't' });
      g.window.dispatchEvent(new Event('pagehide'));
      expect(sockets[0].connected).toBe(false);
    } finally {
      g.window = had;
    }
  });
});

/**
 * Звонок, который встал: транспорты построены, микрофон и камера уехали.
 * Сервер отвечает на всё «ок», транспорт заводит с id по направлению.
 */
function serverSaysOk(event: string, payload: unknown, reply: Reply) {
  if (event === 'produce') {
    const { source } = payload as { source: string };
    if (failOnce.delete(source)) {
      const s = sockets[sockets.length - 1];
      s.connected = false;
      s.handlers.disconnect();
      return reply(new Error('socket has been disconnected'));
    }
    reply(null, { ok: true, id: `prod-${source}` });
  } else if (event === 'create-transport') {
    reply(null, { ok: true, params: { id: `t-${(payload as { direction: string }).direction}` } });
  } else {
    reply(null, { ok: true });
  }
}

function makeCallHost() {
  const mic = { kind: 'audio' };
  const cam = { kind: 'video' };
  return {
    ...makeHost(),
    localStream: () => ({ getAudioTracks: () => [mic] }),
    screenAudioTrack: () => null,
    videoTrack: () => cam,
    screenOn: () => false,
    addTile: vi.fn(),
    attachRemoteAudio: vi.fn(),
  } as unknown as ReturnType<typeof makeHost> & {
    transportUp: ReturnType<typeof vi.fn>;
    attachRemoteAudio: ReturnType<typeof vi.fn>;
  };
}

async function upAndRunning(host: ReturnType<typeof makeCallHost>) {
  const { createSfuTransport } = await import('./index');
  const sfu = createSfuTransport(host);
  answer = serverSaysOk;
  sfu.join('room', { url: 'https://sfu.example', token: 't' });
  const s = sockets[sockets.length - 1];
  s.handlers['connect']();
  void s.handlers['welcome']({ routerRtpCapabilities: {}, peers: [] });
  await vi.advanceTimersByTimeAsync(0);
  releaseLoad();
  await vi.advanceTimersByTimeAsync(0);
  expect(host.transportUp).toHaveBeenCalled();
  return Object.assign(s, { sfu });
}

it.each([
  ['cannot-consume', 'unsupported'],
  ['timeout', 'failed'],
])('отказ %s на экране доходит до плитки как %s', async (error, state) => {
  const host = makeCallHost();
  const s = await upAndRunning(host);
  s.handlers['peer-joined']({ peerId: 'b', name: 'Боря' });
  s.handlers['new-producer']({
    peerId: 'b',
    producer: { source: 'screen', kind: 'video', id: 'pb' },
  });
  answer = (event, payload, reply) => {
    if (event !== 'consume') serverSaysOk(event, payload, reply);
    else if (error === 'timeout') reply(new Error('timeout'));
    else reply(null, { ok: false, error });
  };
  s.sfu.watch?.('b');
  await vi.advanceTimersByTimeAsync(0);
  expect(host.setTileWatch).toHaveBeenLastCalledWith('b', state);
  expect(host.transportLost).not.toHaveBeenCalled();
});

/** Сокет оборвался и вернулся той же сессией. */
async function blip(s: FakeSocket) {
  s.connected = false;
  s.handlers['disconnect']();
  s.connected = true;
  s.recovered = true;
  s.handlers['connect']();
  await vi.advanceTimersByTimeAsync(0);
}

describe('обрыв сигналинга посреди звонка', () => {
  beforeEach(() => {
    vi.stubGlobal('MediaStream', class {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Сдавшейся сессии сокет не нужен: новую заводит дирижёр. Сам же он
   * переподключается — и пока медиасервер лежит (api не выдаёт пропусков, и
   * дирижёр ничего не разбирает), долбил бы его раз в пару секунд, каждый раз
   * с вехой на сервер.
   */
  it('сдавшись, сокет больше не дозванивается сам', async () => {
    const host = makeCallHost();
    const s = await upAndRunning(host);
    s.connected = false;
    s.handlers['disconnect']();
    await vi.advanceTimersByTimeAsync(SIGNALING_GRACE_MS);
    expect(host.transportLost).toHaveBeenCalledWith('lost');
    expect(s.stopped).toBe(false);

    s.handlers['connect_error']({ message: 'xhr poll error' });
    expect(s.stopped).toBe(true);
  });

  it('сессию, вернувшуюся уже после отказа, не подбираем', async () => {
    const host = makeCallHost();
    const s = await upAndRunning(host);
    s.connected = false;
    s.handlers['disconnect']();
    await vi.advanceTimersByTimeAsync(SIGNALING_GRACE_MS);

    s.connected = true;
    s.recovered = true;
    s.handlers['connect']();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.stopped).toBe(true);
    expect(s.asked).not.toContain('snapshot');
  });

  /**
   * Ответы на запросы, бывшие в полёте, обрыв уносит, а сессия идёт дальше —
   * без сверки сорвавшаяся подписка значила бы «его не слышно» до конца
   * звонка, а сорвавшаяся публикация — камеру, которую никто не видит.
   */
  it('вернувшись, добирает то, что обрыв унёс: свою камеру и чужой микрофон', async () => {
    const host = makeCallHost();
    failOnce.add('cam');
    const s = await upAndRunning(host);
    expect(produced).toEqual(['mic']);

    answer = (event, payload, reply) => {
      if (event === 'snapshot') {
        reply(null, {
          ok: true,
          peers: [
            { peerId: 'b', name: 'Боря', producers: [{ id: 'pb', kind: 'audio', source: 'mic' }] },
          ],
        });
      } else if (event === 'consume') {
        reply(null, {
          ok: true,
          consumer: {
            id: 'cb',
            producerId: 'pb',
            peerId: 'b',
            kind: 'audio',
            rtpParameters: {},
            source: 'mic',
          },
        });
      } else serverSaysOk(event, payload, reply);
    };
    await blip(s);

    // Микрофон жив — его не трогаем; камеру публикуем заново.
    expect(produced).toEqual(['mic', 'cam']);
    expect(host.attachRemoteAudio).toHaveBeenCalledWith(
      'b',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'voice',
    );
  });

  it('старый снимок не заменяет новый экран, пока ждали микрофон', async () => {
    const s = await upAndRunning(makeCallHost());
    const screen = { id: 'old', kind: 'video', source: 'screen' };
    const mic = { id: 'mic', kind: 'audio', source: 'mic' };
    const ids: string[] = [];
    let release!: Reply;
    answer = (event, payload, reply) => {
      if (event === 'snapshot')
        reply(null, { ok: true, peers: [{ peerId: 'b', name: 'Боря', producers: [mic, screen] }] });
      else if (event === 'consume') {
        const { producerId } = payload as { producerId: string };
        ids.push(producerId);
        if (producerId === 'mic') release = reply;
        else reply(null, { ok: false, error: 'cannot-consume' });
      } else serverSaysOk(event, payload, reply);
    };
    await blip(s);
    s.handlers['producer-closed']({ producerId: 'old', peerId: 'b' });
    s.handlers['new-producer']({ peerId: 'b', producer: { ...screen, id: 'new' } });
    release(null, { ok: false, error: 'no-producer' });
    await vi.advanceTimersByTimeAsync(0);
    s.sfu.watch!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(ids).toEqual(['mic', 'new']);
  });

  it('дорожку, на которую уже подписываемся, снимок второй раз не подписывает', async () => {
    const host = makeCallHost();
    const s = await upAndRunning(host);
    const pb = { id: 'pb', kind: 'audio', source: 'mic' };
    let consumed: Reply = () => {};
    answer = (event, payload, reply) => {
      if (event === 'snapshot')
        reply(null, { ok: true, peers: [{ peerId: 'b', name: 'Боря', producers: [pb] }] });
      else if (event === 'consume')
        consumed = reply; // ответ задержался
      else serverSaysOk(event, payload, reply);
    };

    // Доигранное за обрыв `new-producer` и снимок приходят почти разом.
    s.handlers['new-producer']({ peerId: 'b', producer: pb });
    await blip(s);
    consumed(null, {
      ok: true,
      consumer: {
        id: 'cb',
        producerId: 'pb',
        peerId: 'b',
        kind: 'audio',
        rtpParameters: {},
        source: 'mic',
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(s.asked.filter((e) => e === 'consume')).toHaveLength(1);
    expect(host.attachRemoteAudio).toHaveBeenCalledTimes(1);
  });
});

it('восстановление сверяет спрос на экран, устаревшее событие не будит sender', async () => {
  const track = { kind: 'video', readyState: 'live', getSettings: () => ({ height: 1440 }) };
  const host = Object.assign(makeCallHost(), {
    videoTrack: () => track,
    screenOn: () => true,
    screenProfile: () => ({ height: 1440, fps: 30, bitrate: 8e6 }),
    screenDegradation: () => 'maintain-resolution',
  });
  const s = await upAndRunning(host);
  const producerId = 'prod-screen';
  await vi.advanceTimersByTimeAsync(2000);
  expect(setScreenParameters).not.toHaveBeenCalledWith(
    expect.objectContaining({ encodings: [expect.objectContaining({ active: false })] }),
  );
  answer = (event, payload, reply) =>
    event === 'snapshot'
      ? reply(null, { ok: true, peers: [], demand: [{ producerId, revision: 2, needed: false }] })
      : serverSaysOk(event, payload, reply);
  s.recovered = true;
  s.handlers.connect();
  await vi.advanceTimersByTimeAsync(1500);
  s.handlers['screen-demand']({ producerId, revision: 1, needed: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(setScreenParameters.mock.lastCall?.[0].encodings[0].active).toBe(false);
  s.handlers['screen-demand']({ producerId, revision: 3, needed: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(setScreenParameters.mock.lastCall?.[0].encodings[0].active).toBe(true);
});

it.each(['продолжение', 'остановка', 'быстрое восстановление'])(
  'после потери ответа на produce сверяем экран с текущим выбором — %s',
  async (scenario) => {
    const keepSharing = scenario !== 'остановка';
    const track = { kind: 'video', readyState: 'live', getSettings: () => ({ height: 1080 }) };
    let sharing = false;
    const host = Object.assign(makeCallHost(), {
      videoTrack: () => (sharing ? track : null),
      screenOn: () => sharing,
      screenProfile: () => ({ height: 1080, fps: 30, bitrate: 5e6 }),
      screenDegradation: () => 'maintain-resolution',
      screenFailed: vi.fn(() => {
        sharing = false;
      }),
    });
    const s = await upAndRunning(host);
    sharing = true;
    let loseAck!: Reply;
    answer = (event, payload, reply) => {
      if (event === 'produce') loseAck = reply;
      else serverSaysOk(event, payload, reply);
    };
    s.sfu.publishScreen();
    await vi.advanceTimersByTimeAsync(0);
    s.connected = false;
    s.handlers.disconnect();
    loseAck(new Error('socket has been disconnected'));
    if (scenario !== 'быстрое восстановление') await vi.advanceTimersByTimeAsync(0);
    expect(host.screenFailed).not.toHaveBeenCalled();
    if (!keepSharing) {
      sharing = false;
      s.sfu.unpublishScreen();
    }
    const closed = vi.fn();
    answer = (event, payload, reply) => {
      if (event === 'close-producer') closed(payload);
      if (event === 'snapshot')
        return reply(null, {
          ok: true,
          peers: [],
          demand: [
            { producerId: keepSharing ? 'prod-screen' : 'orphan', revision: 0, needed: false },
          ],
        });
      serverSaysOk(event, payload, reply);
    };
    s.connected = true;
    s.recovered = true;
    s.handlers.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.screenFailed).not.toHaveBeenCalled();
    expect(produced.includes('screen')).toBe(keepSharing);
    if (keepSharing) expect(closed).not.toHaveBeenCalled();
    else expect(closed).toHaveBeenCalledWith({ producerId: 'orphan' });
    expect(host.transportLost).not.toHaveBeenCalled();
  },
);

it('после обрыва завершаем отменённую подписку на сервере', async () => {
  vi.stubGlobal('MediaStream', class {});
  try {
    const s = await upAndRunning(makeCallHost());
    const producer = { id: 'pb', kind: 'video', source: 'screen' };
    let active = false;
    let loseClose = true;
    answer = (event, payload, reply) => {
      if (event === 'snapshot') {
        return reply(null, {
          ok: true,
          peers: [{ peerId: 'b', name: 'B', producers: [producer] }],
        });
      }
      if (event === 'consume') {
        return reply(null, {
          ok: true,
          consumer: {
            ...producer,
            id: 'c',
            producerId: producer.id,
            rtpParameters: {},
          },
        });
      }
      if (event === 'resume') active = true;
      if (event === 'close-consumer') {
        if (loseClose) return reply(new Error('socket has been disconnected'));
        active = false;
      }
      serverSaysOk(event, payload, reply);
    };
    s.handlers['peer-joined']({ peerId: 'b', name: 'B' });
    s.handlers['new-producer']({ peerId: 'b', producer });
    s.sfu.watch!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(true);
    s.sfu.unwatch!('b');
    await vi.advanceTimersByTimeAsync(0);
    loseClose = false;
    await blip(s);
    expect(s.asked).toContain('snapshot');
    expect(active).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['send', 'recv', 'exception'])(
  'неудачная пересборка вызывает повторный вход при отказе %s',
  async (failure) => {
    const { Device } = await import('mediasoup-client');
    const recv = fakeTransport('t-recv');
    const spy = vi
      .spyOn(Device.prototype, 'createRecvTransport')
      .mockReturnValueOnce(
        recv as unknown as ReturnType<typeof Device.prototype.createRecvTransport>,
      );
    try {
      const host = makeCallHost();
      await upAndRunning(host);
      const closed: string[] = [];
      if (failure === 'exception')
        spy.mockImplementationOnce(() => {
          throw new Error('device failed');
        });
      answer = (event, payload, reply) => {
        if (event === 'close-transport')
          closed.push((payload as { transportId: string }).transportId);
        if (
          event === 'restart-ice' ||
          (event === 'create-transport' && (payload as { direction: string }).direction === failure)
        ) {
          return reply(null, { ok: false, error: 'transport-failed' });
        }
        serverSaysOk(event, payload, reply);
      };
      recv.connectionState = 'failed';
      recv.handlers.connectionstatechange('failed');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(host.transportLost).toHaveBeenCalledOnce();
      expect(host.transportLost).toHaveBeenCalledWith('lost');
      if (failure !== 'send') expect(closed.filter((id) => id === 't-send')).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  },
);

it.each([false, true])(
  'снимок снимает пропавшее предложение и сохраняет более новое, замена %s',
  async (replaced) => {
    const host = makeCallHost();
    const s = await upAndRunning(host);
    const old = { source: 'screen', kind: 'video', id: 'old' };
    s.handlers['peer-joined']({ peerId: 'b', name: 'Боря' });
    s.handlers['new-producer']({ peerId: 'b', producer: old });
    let respond!: Reply;
    answer = (event, payload, reply) => {
      if (event === 'snapshot') respond = reply;
      else serverSaysOk(event, payload, reply);
    };
    await blip(s);
    if (replaced) s.handlers['new-producer']({ peerId: 'b', producer: { ...old, id: 'new' } });
    respond(null, {
      ok: true,
      peers: [{ peerId: 'b', name: 'Боря', producers: replaced ? [old] : [] }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.setTileWatch).toHaveBeenLastCalledWith('b', replaced ? 'offered' : null);
    const ids: string[] = [];
    answer = (event, payload, reply) => {
      if (event === 'consume') ids.push((payload as { producerId: string }).producerId);
      reply(null, { ok: false, error: 'no-producer' });
    };
    s.sfu.watch!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(ids).toEqual(replaced ? ['new'] : []);
  },
);
