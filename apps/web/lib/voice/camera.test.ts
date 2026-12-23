// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Камера между нажатием и разрешением. Запрос `getUserMedia` висит, пока
 * человек читает системный вопрос «разрешить камеру?», — секунды, за которые он
 * успевает нажать ещё раз или выйти из звонка. Проверяется то, что ломается
 * молча: вторая дорожка, которую никто не остановит (лампочка камеры горит до
 * перезагрузки), и дорожка, легшая в звонок, из которого уже вышли.
 */

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@/lib/voice/desktop-screen-audio', () => ({
  isDesktopWindows: () => false,
  notifyScreenPicker: () => {},
  startNativeScreenAudio: async () => null,
  stopNativeScreenAudio: async () => {},
}));
vi.mock('@/lib/voice/tiles', () => ({ setTileScreen: vi.fn() }));

class FakeTrack {
  kind = 'video';
  readyState: 'live' | 'ended' = 'live';
  contentHint = '';
  label = 'cam';
  onended: (() => void) | null = null;
  stop() {
    this.readyState = 'ended';
  }
  getSettings() {
    return { deviceId: 'cam-1' };
  }
}

class FakeStream {
  tracks: FakeTrack[] = [];
  getVideoTracks() {
    return this.tracks;
  }
  addTrack(t: FakeTrack) {
    this.tracks.push(t);
  }
  removeTrack(t: FakeTrack) {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

/** Ответы на `getUserMedia`, которые тест отпускает сам. */
const asked: { resolve: (s: unknown) => void; track: FakeTrack }[] = [];

function grant(n: number) {
  const { resolve, track } = asked[n];
  resolve({ getVideoTracks: () => [track], getTracks: () => [track] });
}

let call: FakeStream | null;

async function boot(publish: () => void = () => {}) {
  vi.resetModules();
  asked.length = 0;
  call = new FakeStream();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(
        () =>
          new Promise((resolve) => {
            asked.push({ resolve, track: new FakeTrack() });
          }),
      ),
      getDisplayMedia: vi.fn(
        () =>
          new Promise((resolve) => {
            asked.push({ resolve, track: new FakeTrack() });
          }),
      ),
      enumerateDevices: async () => [],
    },
  });
  const camera = await import('./camera');
  camera.initCamera({
    stream: () => call as unknown as MediaStream,
    maySend: () => true,
    publish,
    unpublish: () => {},
    retune: () => {},
    transport: () => 'mesh',
    syncStore: () => {},
    announce: () => {},
  });
  return camera;
}

beforeEach(() => {
  call = null;
});

describe('камера, пока висит вопрос о разрешении', () => {
  it('второе нажатие не открывает вторую камеру', async () => {
    const camera = await boot();
    const first = camera.toggleCamera();
    const second = camera.toggleCamera();
    await second;
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);

    grant(0);
    await first;
    expect(call!.tracks).toHaveLength(1);
    expect(camera.isCamOn()).toBe(true);
  });

  it('вышли из звонка до ответа — дорожка остановлена, а не легла в чужой поток', async () => {
    const camera = await boot();
    const pending = camera.toggleCamera();
    // Выход: дирижёр гасит поток и отпускает видео-слот.
    camera.teardownVideo();
    call = null;

    grant(0);
    await expect(pending).resolves.toBeUndefined();
    expect(asked[0].track.readyState).toBe('ended');
    expect(camera.isCamOn()).toBe(false);
  });

  it('вышли и сразу вошли снова — старая дорожка в новый звонок не попадает', async () => {
    const camera = await boot();
    const pending = camera.toggleCamera();
    camera.teardownVideo();
    call = new FakeStream();

    grant(0);
    await pending;
    expect(call.tracks).toHaveLength(0);
    expect(asked[0].track.readyState).toBe('ended');
  });
});

describe('экран, пока открыт выбор источника', () => {
  it('вышли из звонка до выбора — захват остановлен, а не лёг в чужой поток', async () => {
    const camera = await boot();
    const pending = camera.toggleScreen();
    // Пока выбор открыт, второе нажатие второго выбора не открывает.
    await camera.toggleScreen();
    expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledTimes(1);

    camera.teardownVideo();
    call = null;
    grant(0);
    await expect(pending).resolves.toBeUndefined();
    expect(asked[0].track.readyState).toBe('ended');
    expect(camera.isScreenOn()).toBe(false);
  });
});

it('отказ публикации снимает только текущий показ со звуком', async () => {
  const camera = await boot();
  const pending = camera.toggleScreen();
  const { track, resolve } = asked[0];
  const audio = new FakeTrack();
  audio.kind = 'audio';
  resolve({
    getVideoTracks: () => [track],
    getAudioTracks: () => [audio],
    getTracks: () => [track, audio],
  });
  await pending;
  camera.screenFailed(new FakeTrack() as unknown as MediaStreamTrack);
  expect(camera.isScreenOn()).toBe(true);
  camera.screenFailed(track as unknown as MediaStreamTrack);
  expect(call?.tracks).toEqual([]);
  expect([track.readyState, audio.readyState]).toEqual(['ended', 'ended']);
  expect(camera.isScreenOn()).toBe(false);
});

it('синхронный отказ кодека не возвращает плитку в режим трансляции', async () => {
  const camera = await boot(() =>
    camera.screenFailed(asked[0].track as unknown as MediaStreamTrack),
  );
  const { setTileScreen } = await import('./tiles');
  const pending = camera.toggleScreen();
  const { track, resolve } = asked[0];
  resolve({ getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] });
  await pending;
  expect(camera.isScreenOn()).toBe(false);
  expect(setTileScreen).toHaveBeenLastCalledWith('local', false);
});

describe('демонстрация экрана на Windows', () => {
  async function windowsCapture() {
    const camera = await boot();
    const bridge = await import('./desktop-screen-audio');
    const windows = vi.spyOn(bridge, 'isDesktopWindows').mockReturnValue(true);
    const stop = vi.spyOn(bridge, 'stopNativeScreenAudio');
    const native = new FakeTrack();
    native.kind = 'audio';
    let ready!: () => void;
    const start = vi.spyOn(bridge, 'startNativeScreenAudio').mockImplementation(
      () =>
        new Promise((resolve) => {
          ready = () => resolve(native as unknown as MediaStreamTrack);
        }),
    );
    const opening = camera.toggleScreen();
    grant(0);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    return {
      camera,
      ready,
      opening,
      stop,
      native,
      video: asked[0].track,
      restore() {
        windows.mockRestore();
        start.mockRestore();
        stop.mockRestore();
      },
    };
  }

  it('выход во время запуска WASAPI сразу освобождает экран и отменяет захват', async () => {
    const ctx = await windowsCapture();
    try {
      ctx.camera.teardownVideo();
      expect(ctx.video.readyState).toBe('ended');
      expect(ctx.stop).toHaveBeenCalled();
    } finally {
      ctx.ready();
      await ctx.opening;
      ctx.restore();
    }
    expect(ctx.native.readyState).toBe('ended');
    expect(ctx.camera.isScreenOn()).toBe(false);
  });

  it('полный выход останавливает WASAPI', async () => {
    const ctx = await windowsCapture();
    try {
      ctx.ready();
      await ctx.opening;
      expect(ctx.camera.isScreenOn()).toBe(true);
      call!.tracks.forEach((track) => track.stop());
      call = null;
      ctx.camera.teardownVideo();
      expect(ctx.stop).toHaveBeenCalled();
    } finally {
      ctx.restore();
    }
  });

  it.each([true, false])(
    'система завершила видео до запуска WASAPI, событие ended доставлено %s',
    async (ended) => {
      const ctx = await windowsCapture();
      try {
        ctx.video.readyState = 'ended';
        if (ended) ctx.video.onended?.();
        ctx.ready();
        await ctx.opening;
        expect(ctx.stop).toHaveBeenCalled();
        expect([ctx.camera.isScreenOn(), ctx.native.readyState, call!.tracks.length]).toEqual([
          false,
          'ended',
          0,
        ]);
      } finally {
        ctx.restore();
      }
    },
  );
});
