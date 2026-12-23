import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Нативный звук демонстрации (оболочка на Windows): граф Web Audio, который
 * собирается по формату от оболочки и разбирается остановкой. Остановка
 * асинхронна (`AudioContext.close`), и следующий старт успевает начаться, пока
 * она не кончилась, — проверяется, что они не затирают друг друга и что
 * старт, который остановили, не повисает навсегда.
 */

type Handler = (e: { payload: unknown }) => void;
const shell = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  register: vi.fn(async (_event: string) => {}),
  emit: vi.fn(async () => {}),
}));
vi.mock('@/lib/shell-bridge', () => ({
  shellBridge: () => ({
    listen: async (event: string, handler: Handler) => {
      await shell.register(event);
      shell.handlers.set(event, handler);
      return () => {
        if (shell.handlers.get(event) === handler) shell.handlers.delete(event);
      };
    },
    emit: shell.emit,
  }),
}));

const contexts: FakeCtx[] = [];
const addModule = vi.fn(async (_url: string) => {});
class FakeCtx {
  state: AudioContextState = 'running';
  audioWorklet = { addModule };
  /** Закрытие, которое тест отпускает сам. */
  release: () => void = () => {};
  close = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        this.release = () => {
          this.state = 'closed';
          resolve();
        };
      }),
  );
  constructor() {
    contexts.push(this);
  }
  createMediaStreamDestination() {
    return {
      stream: { getAudioTracks: () => [{ id: `track-${contexts.length}` }] },
      disconnect: () => {},
    };
  }
}
const nodes: FakeNode[] = [];
class FakeNode {
  constructor(
    _ctx: FakeCtx,
    _name: string,
    readonly options: AudioWorkletNodeOptions,
  ) {
    nodes.push(this);
  }
  port = { postMessage: vi.fn((_pcm: Float32Array) => {}) };
  connect() {}
  disconnect() {}
}

let audio: typeof import('./desktop-screen-audio');

beforeEach(async () => {
  vi.resetModules();
  contexts.length = 0;
  addModule.mockReset().mockResolvedValue(undefined);
  nodes.length = 0;
  shell.handlers.clear();
  shell.emit.mockClear();
  shell.register.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('AudioContext', FakeCtx);
  vi.stubGlobal('AudioWorkletNode', FakeNode);
  audio = await import('./desktop-screen-audio');
});

afterEach(() => {
  void audio.stopNativeScreenAudio();
  vi.unstubAllGlobals();
});

/** Оболочка прислала формат — граф собирается. */
async function format(channels?: number) {
  await vi.waitFor(() => expect(shell.handlers.has('screen-audio-format')).toBe(true));
  shell.handlers.get('screen-audio-format')!({ payload: { sampleRate: 48000, channels } });
}

describe('нативный звук демонстрации', () => {
  it.each<[number | undefined, number]>([
    [undefined, 1],
    [1, 1],
    [2, 2],
    [6, 1],
  ])('формат оболочки channels=%s даёт %i входных каналов', async (channels, count) => {
    const starting = audio.startNativeScreenAudio();
    await format(channels);
    expect(await starting).not.toBeNull();
    expect(nodes[0].options).toMatchObject({
      outputChannelCount: [2],
      processorOptions: { channels: count },
    });
    expect(addModule).toHaveBeenCalledWith(
      expect.stringMatching(/^\/screen-audio-worklet\.js\?v=.+/),
    );
    const bytes = Buffer.alloc(960 * count * 2);
    bytes.writeInt16LE(16384);
    bytes.writeInt16LE(-16384, 2);
    shell.handlers.get('screen-audio-frame')!({ payload: bytes.toString('base64') });
    const [pcm] = nodes[0].port.postMessage.mock.calls[0];
    expect(pcm.length).toBe(count === 2 ? 1920 : 960);
    expect(Array.from(pcm.slice(0, 3))).toEqual([0.5, -0.5, 0]);
  });

  it.each(['screen-audio-format', 'screen-audio-frame'])(
    'ждёт подписки %s перед запросом стерео',
    async (delayed) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      shell.register.mockImplementation((event) =>
        event === delayed ? pending : Promise.resolve(),
      );
      const starting = audio.startNativeScreenAudio();
      await vi.waitFor(() => expect(shell.register).toHaveBeenCalledWith(delayed));
      expect(shell.emit.mock.calls.flat()).not.toContain('screen-audio-start');
      release();
      await vi.waitFor(() =>
        expect(shell.emit).toHaveBeenCalledWith('screen-audio-start', { channels: 2 }),
      );
      await format(2);
      expect(await starting).not.toBeNull();
    },
  );

  it('после остановки во время загрузки worklet не подключает узел', async () => {
    let release!: () => void;
    addModule.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const starting = audio.startNativeScreenAudio();
    await format(2);
    await audio.stopNativeScreenAudio();
    await expect(starting).resolves.toBeNull();
    release();
    await vi.waitFor(() => expect(contexts[0].close).toHaveBeenCalled());
    expect(nodes).toHaveLength(0);
  });

  it('поздний пакет от старого обработчика не попадает в новый граф', async () => {
    const first = audio.startNativeScreenAudio();
    await format();
    await first;
    const stale = shell.handlers.get('screen-audio-frame')!;
    const second = audio.startNativeScreenAudio();
    contexts[0].release();
    await format(2);
    await second;
    stale({ payload: Buffer.alloc(3840).toString('base64') });
    expect(nodes[1].port.postMessage).not.toHaveBeenCalled();
  });

  it('игнорирует битые данные и неполные кадры стерео', async () => {
    const starting = audio.startNativeScreenAudio();
    await format(2);
    await starting;
    const receive = shell.handlers.get('screen-audio-frame')!;
    receive({ payload: Buffer.alloc(5).toString('base64') });
    receive({ payload: Buffer.alloc(6).toString('base64') });
    receive({ payload: '%%%!' });
    expect(nodes[0].port.postMessage).not.toHaveBeenCalled();
  });

  it('старт, отменённый до закрытия предыдущего графа, не запускает захват', async () => {
    const first = audio.startNativeScreenAudio();
    await format();
    await first;
    shell.emit.mockClear();
    const restart = audio.startNativeScreenAudio();
    await audio.stopNativeScreenAudio();
    contexts[0].release();
    await expect(restart).resolves.toBeNull();
    expect(shell.emit.mock.calls.flat()).not.toContain('screen-audio-start');
  });

  it('остановка посреди старта отпускает старт, а не оставляет его висеть', async () => {
    let settled = false;
    const starting = audio.startNativeScreenAudio().then((t) => {
      settled = true;
      return t;
    });
    await vi.waitFor(() =>
      expect(shell.emit).toHaveBeenCalledWith('screen-audio-start', { channels: 2 }),
    );
    void audio.stopNativeScreenAudio();
    await vi.waitFor(() => expect(settled).toBe(true));
    await expect(starting).resolves.toBeNull();
  });

  it('новый старт, пока закрывается прошлый граф, остаётся живым', async () => {
    const first = audio.startNativeScreenAudio();
    await format();
    expect(await first).not.toBeNull();

    // Показ остановили и сразу начали снова; закрытие первого ещё идёт.
    const stopping = audio.stopNativeScreenAudio();
    const second = audio.startNativeScreenAudio();
    await format();
    await vi.waitFor(() => expect(contexts).toHaveLength(2));
    contexts[0].release();
    await stopping;
    expect(await second).not.toBeNull();

    // Модуль по-прежнему знает второй граф: следующая остановка закрывает его.
    void audio.stopNativeScreenAudio();
    expect(contexts[1].close).toHaveBeenCalled();
  });
});
