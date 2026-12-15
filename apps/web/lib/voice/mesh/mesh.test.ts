import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { answeringWith } from '@/lib/testing/socket';
import { useConfigStore } from '@/stores/config';

/**
 * Mesh-транспорт целиком, через публичный API дирижёра (`lib/voice/index.ts`).
 *
 * Через дирижёра, а не по файлам: mesh разрезан на предметы — переговоры,
 * лестница, сторож тишины, метрики, публикация дорожек, — и ценно здесь ровно
 * то, как они работают ВМЕСТЕ. Чужой offer доезжает до сторожа ступени, сторож
 * тишины дёргает ту же лестницу, что и провал ICE; все известные баги этой
 * машины жили как раз на стыках, а не внутри предметов.
 *
 * RTCPeerConnection, getUserMedia и socket замоканы — реальной сети и медиа
 * не требуется.
 */

// ─── Моки внешних зависимостей voice.ts ──────────────────────────────────
// `requestWithin(…, 'sfu-token')` — так дирижёр спрашивает пропуск в
// медиасервер при входе. Здесь он всегда отказ: тест про mesh, и транспорт
// должен выбраться он.
const sockets = {
  id: 'self',
  connected: true,
  recovered: false, // socket.io восстановил сессию с тем же id
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  timeout: answeringWith(() => Promise.resolve({ ok: false, error: 'not-sfu' })),
};
const handlers: Record<string, (...a: unknown[]) => unknown> = {};
sockets.on = vi.fn((event: string, h: (...a: unknown[]) => unknown) => {
  handlers[event] = h;
});

const attach = vi.hoisted(() => vi.fn());
vi.mock('@/lib/voice/output', async (original) => ({
  ...(await original<typeof import('../output')>()),
  attachRemoteAudio: attach,
}));
vi.mock('@/lib/socket', () => ({ getSocket: () => sockets }));
vi.mock('@/lib/config', () => ({ getIceServers: () => Promise.resolve([]) }));
vi.mock('@/lib/sfx', () => ({ getSfx: () => ({ play: vi.fn() }) }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

// SDP с видеокодеком (VP8/pt96) — чтобы проверить, что boostVideoBitrate применён.
const VIDEO_SDP = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=rtpmap:96 VP8/90000',
  'a=fmtp:96 max-fs=12288',
  '',
].join('\r\n');

// ─── Мок RTCPeerConnection ───────────────────────────────────────────────
class FakePC {
  static instances: FakePC[] = [];
  signalingState = 'stable';
  connectionState = 'new';
  iceConnectionState = 'new';
  localDescription: { type: string; sdp?: string } | null = null;
  remoteDescription: { type: string; sdp?: string } | null = null;
  onnegotiationneeded: (() => Promise<void> | void) | null = null;
  onicecandidate: ((e: unknown) => void) | null = null;
  ontrack: ((e: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  tracks: unknown[] = [];
  addedIce: unknown[] = [];
  restarts = 0;
  closed = false;
  // Что вернёт getStats — тест подменяет, чтобы разыграть «звук перестал идти».
  stats: Map<string, Record<string, unknown>> = new Map();
  // Сколько раз за тик у соединения спросили статистику: читателей трое, а
  // снимок должен быть один (иначе они видят три разных момента времени).
  statCalls = 0;

  constructor() {
    FakePC.instances.push(this);
  }
  addTrack(t: unknown) {
    this.tracks.push(t);
    let encodings: RTCRtpEncodingParameters[] = [{}];
    const sender = {
      track: t,
      getParameters: () => ({ encodings: structuredClone(encodings) }),
      setParameters: async (params: RTCRtpSendParameters) => {
        encodings = params.encodings;
      },
      replaceTrack: async (next: unknown) => {
        await Promise.resolve();
        sender.track = next;
      },
    };
    this.senders.push(sender);
    return sender;
  }
  senders: { track: unknown; getParameters(): { encodings: RTCRtpEncodingParameters[] } }[] = [];
  getSenders() {
    return [];
  }
  getTransceivers(): unknown[] {
    return [];
  }
  async createOffer() {
    return { type: 'offer', sdp: VIDEO_SDP };
  }
  async createAnswer() {
    return { type: 'answer', sdp: VIDEO_SDP };
  }
  async setLocalDescription(d: { type: string; sdp?: string }) {
    this.localDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(d: { type: string; sdp?: string }) {
    this.remoteDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(c: unknown) {
    this.addedIce.push(c);
  }
  restartIce() {
    this.restarts += 1;
  }
  async getStats() {
    this.statCalls += 1;
    return this.stats;
  }
  close() {
    this.connectionState = 'closed';
    this.signalingState = 'closed';
    this.closed = true;
  }

  /** Разыграть смену состояния связи так, как её сообщает браузер. */
  setState(conn: string, ice = conn) {
    this.connectionState = conn;
    this.iceConnectionState = ice;
    this.onconnectionstatechange?.();
    this.oniceconnectionstatechange?.();
  }
}

// Фейковый локальный медиапоток (один аудиотрек).
const audioTrack = { kind: 'audio', enabled: true, stop: vi.fn() };
const fakeStream = {
  getAudioTracks: () => [audioTrack],
  getVideoTracks: () => [],
  getTracks: () => [audioTrack],
  addTrack: vi.fn(),
  removeTrack: vi.fn(),
};

let voice: typeof import('@/lib/voice');

beforeAll(async () => {
  vi.useFakeTimers(); // нейтрализуем ping-setInterval
  vi.stubGlobal('RTCPeerConnection', FakePC);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn(async () => fakeStream) },
  });
  voice = await import('@/lib/voice');
  voice.initVoice(); // регистрирует socket-хендлеры
});

beforeEach(() => {
  FakePC.instances.length = 0;
  sockets.emit.mockClear();
});

afterEach(() => {
  voice.leaveVoice(true); // сбрасывает room/peers/localStream
});

// Вызвать зарегистрированный socket-хендлер и дождаться его завершения.
async function fire(event: string, payload?: unknown) {
  const h = handlers[event];
  if (!h) throw new Error(`нет хендлера для ${event}`);
  await Promise.resolve(h(payload));
}

function emitted(event: string) {
  return sockets.emit.mock.calls.filter((c) => c[0] === event);
}

// Звонок с одним собеседником, инициатор — мы. 'zzz' < 'aaa' ложь ⇒ мы
// «невежливые» и идём по ступеням лестницы без задержки: POLITE_LAG_MS в
// расчёт времени в этих тестах не входит.
async function callWith(peerId = 'aaa') {
  sockets.id = 'zzz';
  sockets.connected = true;
  await voice.joinVoice('room1', 'Канал 1');
  await fire('peers', [{ id: peerId, name: 'A' }]);
  return FakePC.instances[0];
}

it('экран с mid 10 приходит раньше голоса с mid 2', async () => {
  const pc = await callWith();
  const audio = (mid: string) => ({ mid, receiver: { track: { kind: 'audio' } } });
  const screen = audio('10'),
    mic = audio('2');
  pc.getTransceivers = () => [screen, mic];
  for (const transceiver of [screen, mic]) {
    pc.ontrack!({ track: transceiver.receiver.track, transceiver, streams: [fakeStream] });
  }
  expect(attach).toHaveBeenNthCalledWith(
    1,
    'aaa',
    screen.receiver.track,
    '10',
    fakeStream,
    'screen',
  );
  expect(attach).toHaveBeenNthCalledWith(2, 'aaa', mic.receiver.track, '2', fakeStream, 'voice');
});

describe('mesh — perfect negotiation', () => {
  it.each([
    ['voice:dm-0123456789abcdef01234567', 20_000],
    ['voice:болталка', 8000],
    ['room1', 8000],
  ] as const)('первый offer и answer в %s учитывают вид комнаты', async (room, max) => {
    await voice.joinVoice(room, 'Канал');
    await fire('peers', [{ id: 'aaa', name: 'A' }]);
    const pc = FakePC.instances[0];
    await pc.onnegotiationneeded?.();
    expect(pc.localDescription?.sdp).toContain(`x-google-max-bitrate=${max}`);
    await fire('answer', { from: 'aaa', sdp: { type: 'answer', sdp: VIDEO_SDP } });
    await fire('offer', { from: 'aaa', sdp: { type: 'offer', sdp: VIDEO_SDP } });
    expect(pc.localDescription?.type).toBe('answer');
    expect(pc.localDescription?.sdp).toContain(`x-google-max-bitrate=${max}`);
  });

  it('минимум в общем видеослоте не выше разрешённого ни камере, ни экрану', async () => {
    const { apply, settings } = useConfigStore.getState();
    apply({ 'voice.videoBitrateKbps': 500, 'voice.screenBitrateKbps': 1000 });
    try {
      await voice.joinVoice('voice:dm-0123456789abcdef01234567', 'Звонок');
      await fire('peers', [{ id: 'aaa' }]);
      const pc = FakePC.instances[0];
      await pc.onnegotiationneeded?.();
      expect(pc.localDescription?.sdp).toContain('x-google-min-bitrate=500');
      expect(pc.localDescription?.sdp).toContain('x-google-max-bitrate=20000');
    } finally {
      apply(settings);
    }
  });

  it('входящий offer → answer с поднятым битрейтом', async () => {
    sockets.id = 'aaa'; // 'aaa' < 'zzz' ⇒ мы «вежливые»
    await voice.joinVoice('room1', 'Канал 1');

    await fire('offer', { from: 'zzz', name: 'Z', sdp: { type: 'offer', sdp: VIDEO_SDP } });

    const answers = emitted('answer');
    expect(answers).toHaveLength(1);
    const payload = answers[0][1] as { to: string; sdp: { type: string; sdp: string } };
    expect(payload.to).toBe('zzz');
    expect(payload.sdp.type).toBe('answer');
    expect(payload.sdp.sdp).toContain('x-google-start-bitrate');

    const pc = FakePC.instances[0];
    expect(pc.remoteDescription?.type).toBe('offer');
  });

  it('glare: «невежливая» сторона игнорирует встречный offer', async () => {
    sockets.id = 'zzz'; // 'zzz' < 'aaa' ложь ⇒ мы «невежливые»
    await voice.joinVoice('room1', 'Канал 1');

    // создаём пира и сами уходим в have-local-offer (запускаем negotiation вручную)
    await fire('peers', [{ id: 'aaa', name: 'A' }]);
    const pc = FakePC.instances[0];
    await pc.onnegotiationneeded?.();
    expect(pc.signalingState).toBe('have-local-offer');
    expect(emitted('offer')).toHaveLength(1);

    sockets.emit.mockClear();
    // встречный offer во время коллизии — невежливый должен его проигнорировать
    await fire('offer', { from: 'aaa', name: 'A', sdp: { type: 'offer', sdp: VIDEO_SDP } });

    expect(emitted('answer')).toHaveLength(0);
    expect(pc.remoteDescription).toBeNull(); // setRemoteDescription не вызывался
  });

  it('собеседник, пересобравший связь, узнаётся по отпечатку DTLS', async () => {
    sockets.id = 'aaa'; // «вежливые» — отвечаем на чужие offer'ы
    sockets.connected = true;
    await voice.joinVoice('room1', 'Канал 1');

    const offer = (fp: string) => ({
      from: 'zzz',
      name: 'Z',
      sdp: { type: 'offer', sdp: `a=fingerprint:sha-256 ${fp}\r\n${VIDEO_SDP}` },
    });

    await fire('offer', offer('AA:BB'));
    const first = FakePC.instances[0];
    expect(first.remoteDescription?.type).toBe('offer');

    // Тот же отпечаток — обычная ренеготиация: соединение не трогаем.
    await fire('offer', offer('AA:BB'));
    expect(FakePC.instances).toHaveLength(1);
    expect(first.closed).toBe(false);

    // Отпечаток сменился ⇒ за тем же id уже другой pc. Наш выбрасываем.
    await fire('offer', offer('CC:DD'));
    expect(first.closed).toBe(true);
    expect(FakePC.instances).toHaveLength(2);
    expect(FakePC.instances[1].localDescription?.type).toBe('answer');
  });
});

describe('mesh — лестница восстановления', () => {
  it('промежуточное «connecting» больше не гасит сторож ступени', async () => {
    const pc = await callWith();

    pc.setState('disconnected');
    await vi.advanceTimersByTimeAsync(4000); // RECOVER_GRACE_MS → ступень 1
    expect(pc.restarts).toBe(1);

    // Так браузер отвечает на restartIce: ICE уходит перебирать пары. Раньше на
    // этом переходе сторож снимался, и связь застревала здесь навсегда.
    pc.setState('connecting', 'checking');
    await vi.advanceTimersByTimeAsync(7000); // RECOVER_WINDOW_MS → ступень 2

    expect(pc.closed).toBe(true);
    expect(FakePC.instances).toHaveLength(2); // соединение пересобрано
    expect(FakePC.instances[1].closed).toBe(false);
  });

  it('пересборки повторяются, а не заканчиваются снятием собеседника', async () => {
    const pc = await callWith();
    pc.setState('failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.restarts).toBe(1); // ступень 1 — сразу, без грейса

    await vi.advanceTimersByTimeAsync(7000); // пересборка №1
    expect(FakePC.instances).toHaveLength(2);

    FakePC.instances[1].setState('failed');
    await vi.advanceTimersByTimeAsync(14_000); // пересборка №2 (пауза растёт)
    expect(FakePC.instances).toHaveLength(3);
  });

  it('пока сигналинг лежит, ступени не жгутся', async () => {
    const pc = await callWith();
    sockets.connected = false;

    pc.setState('failed');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pc.restarts).toBe(0);
    expect(FakePC.instances).toHaveLength(1);

    // Сокет вернулся с тем же id — догоняем упущенное (voice.ts зовёт resync).
    sockets.connected = true;
    sockets.recovered = true;
    await fire('connect');
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.restarts).toBe(1);
    sockets.recovered = false;
  });
});

describe('mesh — сторож тишины', () => {
  it('связь есть, а звука нет — чиним, а не только пишем в консоль', async () => {
    const pc = await callWith();
    pc.setState('connected');
    // Входящий звук замер на одном и том же счётчике байт.
    pc.stats = new Map([['in-a', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 4096 }]]);

    await vi.advanceTimersByTimeAsync(3000); // первый снимок — база
    expect(pc.restarts).toBe(0);
    await vi.advanceTimersByTimeAsync(9000); // SILENCE_MS вышло → ступень 1
    expect(pc.restarts).toBe(1);
    await vi.advanceTimersByTimeAsync(9000); // всё ещё тихо → пересборка
    expect(pc.closed).toBe(true);
    expect(FakePC.instances).toHaveLength(2);
  });
});

describe('mesh — метрики', () => {
  async function callWith(peerId = 'aaa') {
    sockets.id = 'zzz';
    sockets.connected = true;
    await voice.joinVoice('room1', 'Канал 1');
    await fire('peers', [{ id: peerId, name: 'A' }]);
    return FakePC.instances[0];
  }

  it('за тик у соединения статистику спрашивают один раз, а не трижды', async () => {
    const pc = await callWith();
    pc.setState('connected');
    pc.statCalls = 0;

    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.statCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.statCalls).toBe(2);
  });

  it('пока связь не встала, статистику не спрашивают вовсе', async () => {
    const pc = await callWith();
    pc.statCalls = 0;

    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.statCalls).toBe(0);
  });
});

/**
 * «Смотреть» в прямом канале. Трансляция идёт с аплинка стримера каждому
 * зрителю отдельно — слать её тем, кто её не открывал, значит жечь его канал
 * впустую. Поэтому поток уходит только тем, кто попросил.
 */
describe('mesh — трансляция по кнопке «Смотреть»', () => {
  const tileWatch = async (id: string) => {
    const { useVoiceStore } = await import('@/stores/voice');
    return useVoiceStore.getState().tiles.find((t) => t.id === id)?.watch;
  };
  const sentVideo = (pc: FakePC) =>
    pc.senders.filter((s) => (s.track as { kind?: string } | null)?.kind === 'video');

  const screenTrack = {
    readyState: 'live',
    kind: 'video',
    contentHint: '',
    getSettings: () => ({ height: 720, displaySurface: 'monitor' }),
    applyConstraints: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    stop: vi.fn(),
  };

  function cameraStream() {
    const camera = { ...screenTrack, getSettings: () => ({ height: 720 }) };
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
      getVideoTracks: () => [camera],
    } as unknown as MediaStream);
    return camera;
  }

  it('в личном звонке камера, экран и снова камера используют один sender с текущими пределами', async () => {
    await voice.joinVoice('voice:dm-0123456789abcdef01234567', 'Звонок');
    cameraStream();
    await voice.toggleCamera();
    await fire('peers', [{ id: 'aaa' }]);
    const pc = FakePC.instances[0];
    await pc.onnegotiationneeded?.();
    await fire('answer', { from: 'aaa', sdp: { type: 'answer', sdp: VIDEO_SDP } });
    const [sender] = sentVideo(pc);
    expect(sender.getParameters().encodings).toMatchObject([{ maxBitrate: 2_500_000 }]);
    const screen = { ...screenTrack, getSettings: () => ({ height: 2160, frameRate: 60 }) };
    Object.assign(navigator.mediaDevices, {
      getDisplayMedia: async () => ({ getVideoTracks: () => [screen], getAudioTracks: () => [] }),
    });
    await voice.toggleScreen();
    await fire('screen-watch', { from: 'aaa', on: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.track).toBe(screen);
    expect(sender.getParameters().encodings).toMatchObject([
      { maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1.5 },
    ]);
    voice.setScreenMode('fps');
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.getParameters().encodings).toMatchObject([
      { maxBitrate: 8_500_000, maxFramerate: 60, scaleResolutionDownBy: 2 },
    ]);
    const camera = cameraStream();
    await voice.toggleCamera();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentVideo(pc)).toEqual([sender]);
    expect(sender.track).toBe(camera);
    expect(sender.getParameters().encodings).toEqual([
      { maxBitrate: 2_500_000, scaleResolutionDownBy: 1 },
    ]);
    expect(emitted('offer')).toHaveLength(1);
    voice.setScreenMode('quality');
  });

  describe('предпочтение H.264 у новой трансляции в звонке', () => {
    const vp8 = { mimeType: 'video/VP8', clockRate: 90000 };
    const rtx = { mimeType: 'video/rtx', clockRate: 90000 };
    const h264 = { mimeType: 'video/H264', clockRate: 90000 };
    const codecs = [vp8, rtx, h264];
    const supported = { supported: true, powerEfficient: true };
    const encodingInfo = vi.fn(async () => supported);

    afterEach(() => {
      vi.stubGlobal('RTCRtpSender', undefined);
      Reflect.deleteProperty(navigator, 'mediaCapabilities');
      encodingInfo.mockClear();
    });

    async function share(reject = false) {
      Object.assign(navigator, { mediaCapabilities: { encodingInfo } });
      vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs }) });
      sockets.id = '000'; // уступаем встречному offer
      await voice.joinVoice('voice:dm-0123456789abcdef01234567', 'Звонок');
      await fire('peers', [{ id: 'aaa' }]);
      const pc = FakePC.instances[0];
      Object.assign(navigator.mediaDevices, {
        getDisplayMedia: async () => ({
          getVideoTracks: () => [screenTrack],
          getAudioTracks: () => [],
        }),
      });
      await voice.toggleScreen();
      await fire('screen-watch', { from: 'aaa', on: true });
      const order = { current: codecs, atOffer: [] as typeof codecs };
      const transceiver = {
        mid: null,
        sender: sentVideo(pc)[0],
        receiver: { track: { kind: 'video' } },
        setCodecPreferences: (ordered: typeof codecs) => {
          if (reject) throw new Error('unsupported');
          order.current = ordered;
        },
      };
      pc.getTransceivers = () => [transceiver];
      const createOffer = pc.createOffer;
      pc.createOffer = async () => {
        order.atOffer = order.current;
        return createOffer();
      };
      return { pc, order };
    }

    it.each([true, false])(
      'перед offer сохраняет остальные кодеки, отказ API = %s',
      async (reject) => {
        const { pc, order } = await share(reject);
        await pc.onnegotiationneeded?.();
        expect(order.atOffer).toEqual(reject ? codecs : [h264, vp8, rtx]);
        expect(encodingInfo).toHaveBeenCalledWith(
          expect.objectContaining({
            video: expect.objectContaining({ contentType: 'video/H264', height: 720 }),
          }),
        );
        expect(emitted('offer')).toHaveLength(1);
      },
    );

    function holdProbe() {
      let finish!: () => void;
      encodingInfo.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve(supported);
        }),
      );
      return finish;
    }

    it('зависшая проба кодека не задерживает переговоры и не меняет порядок позже', async () => {
      const finish = holdProbe();
      const { pc, order } = await share();
      const pending = pc.onnegotiationneeded?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(emitted('offer')).toHaveLength(1);
      expect(order.atOffer).toEqual(codecs);
      finish();
      await pending;
      expect(order.current).toEqual(codecs);
    });

    it('встречный offer во время пробы получает ответ без лишнего offer', async () => {
      const finish = holdProbe();
      const { pc, order } = await share();
      const pending = pc.onnegotiationneeded?.();
      await fire('offer', { from: 'aaa', sdp: { type: 'offer', sdp: VIDEO_SDP } });
      finish();
      await pending;
      expect(emitted('answer')).toHaveLength(1);
      expect(emitted('offer')).toHaveLength(0);
      expect(order.current).toEqual(codecs);
    });
  });

  it('зритель: показ собеседника предлагается, «Смотреть» просит его у стримера', async () => {
    await callWith('aaa');
    await fire('media-update', { from: 'aaa', camOn: false, screenOn: true });
    expect(await tileWatch('aaa')).toBe('offered');

    voice.watchStream('aaa');
    expect(emitted('screen-watch')).toEqual([['screen-watch', { to: 'aaa', on: true }]]);
    expect(await tileWatch('aaa')).toBe('watching');

    voice.unwatchStream('aaa');
    expect(emitted('screen-watch').at(-1)).toEqual(['screen-watch', { to: 'aaa', on: false }]);
    expect(await tileWatch('aaa')).toBe('offered');

    await fire('media-update', { from: 'aaa', camOn: false, screenOn: false });
    expect(await tileWatch('aaa')).toBeUndefined();
  });

  it('стример: экран уходит только тому, кто попросил, и перестаёт по просьбе', async () => {
    const pc = await callWith('aaa');
    pc.setState('connected');
    (navigator.mediaDevices as { getDisplayMedia?: unknown }).getDisplayMedia = vi.fn(async () => ({
      getVideoTracks: () => [screenTrack],
      getAudioTracks: () => [],
    }));
    await voice.toggleScreen();
    expect(sentVideo(pc)).toHaveLength(0);

    await fire('screen-watch', { from: 'aaa', on: true });
    expect(sentVideo(pc).map((s) => s.track)).toEqual([screenTrack]);

    await fire('screen-watch', { from: 'aaa', on: false });
    await Promise.resolve();
    expect(pc.senders.some((s) => s.track === screenTrack)).toBe(false);
    await voice.toggleScreen();
  });
});

describe('mesh — очередь ICE-кандидатов', () => {
  it('кандидат до remoteDescription буферизуется и дренажится после offer', async () => {
    sockets.id = 'aaa';
    await voice.joinVoice('room1', 'Канал 1');

    await fire('peers', [{ id: 'zzz', name: 'Z' }]); // peer есть, remoteDescription = null
    const pc = FakePC.instances[0];

    await fire('ice-candidate', { from: 'zzz', candidate: { candidate: 'cand-1' } });
    expect(pc.addedIce).toHaveLength(0); // ещё нет remoteDescription → в очередь

    await fire('offer', { from: 'zzz', name: 'Z', sdp: { type: 'offer', sdp: VIDEO_SDP } });
    expect(pc.remoteDescription?.type).toBe('offer');
    expect(pc.addedIce).toHaveLength(1); // дренаж очереди
    expect((pc.addedIce[0] as { candidate: string }).candidate).toBe('cand-1');
  });

  it('кандидат при готовом remoteDescription добавляется сразу', async () => {
    sockets.id = 'aaa';
    await voice.joinVoice('room1', 'Канал 1');

    await fire('offer', { from: 'zzz', name: 'Z', sdp: { type: 'offer', sdp: VIDEO_SDP } });
    const pc = FakePC.instances[0];
    const before = pc.addedIce.length;

    await fire('ice-candidate', { from: 'zzz', candidate: { candidate: 'cand-2' } });
    expect(pc.addedIce.length).toBe(before + 1);
  });
});
