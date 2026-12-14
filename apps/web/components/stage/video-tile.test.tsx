// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import type { VoiceTile } from '@/stores/voice';
import { unwatchStream, watchStream, toggleFocus } from '@/lib/voice';
import { VideoTile } from './VideoTile';

vi.mock('@/lib/voice', () => ({
  watchStream: vi.fn(),
  unwatchStream: vi.fn(),
  reportTileView: vi.fn(),
  toggleFocus: vi.fn(),
}));

/** Дорожка, которая помнит, кто на неё подписан. */
class FakeTrack extends EventTarget {
  kind = 'video';
  enabled = true;
  muted = false;
  readyState = 'live';
  listeners = 0;
  getSettings() {
    return { height: 720 };
  }
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.listeners += 1;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) {
    this.listeners -= 1;
    super.removeEventListener(...args);
  }
}

class FakeStream extends EventTarget {
  constructor(private tracks: FakeTrack[]) {
    super();
  }
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return [];
  }
}

function tile(stream: FakeStream): VoiceTile {
  return {
    id: 'peer',
    name: 'Марта',
    stream: stream as unknown as MediaStream,
    state: '',
    isLocal: false,
    screen: false,
  };
}

/**
 * Дорожки живут дольше плитки: поток держит стор голоса, и плитка его только
 * показывает. Подписки плитки на дорожку уходят вместе с ней — иначе каждая
 * перерисовка с новым потоком и каждый уход плитки оставляли на живой дорожке
 * обработчик, который зовёт setState у размонтированного компонента.
 */
describe('VideoTile', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => host.remove());

  const local = {
    ...tile(new FakeStream([new FakeTrack()])),
    isLocal: true,
    screen: true,
    send: { height: 1080, fps: 59, kbps: 8200, codec: 'H264', hardware: true, limit: 'cpu' },
  } satisfies VoiceTile;

  it('keeps codec and limit in the accessible tooltip, outside the send rate', () => {
    act(() => root.render(<VideoTile tile={local} focused={false} />));
    const badge = host.querySelector<HTMLElement>('[role="img"]');
    expect(badge?.textContent).toBe('1080p · 59 fps · 8.2 Mbit/s');
    expect(badge?.tabIndex).toBe(0);
    expect(badge?.getAttribute('aria-label')).toMatch(/Sending.*H264.*CPU overload/);
    expect(host.querySelector('[role="tooltip"]')?.textContent).toMatch(
      /Sending.*H264.*CPU overload/,
    );
    act(() => root.unmount());
  });

  it('localizes the send rate and replaces it entirely when idle or no longer sending', () => {
    document.cookie = 'relay-lang=ru';
    const render = (send?: VoiceTile['send']) =>
      act(() =>
        root.render(
          <I18nProvider locale="ru">
            <VideoTile tile={{ ...local, send }} focused={false} />
          </I18nProvider>,
        ),
      );
    try {
      render(local.send);
      expect(host.textContent).toContain('1080p · 59 к/с · 8,2 Мбит/с');
      render({ ...local.send, idle: true });
      expect(host.textContent).toContain('Никто не смотрит');
      expect(host.textContent).not.toMatch(/1080|59|8,2|H264/);
      render();
      expect(host.textContent).not.toMatch(/Никто не смотрит|720p/);
    } finally {
      act(() => root.unmount());
      document.cookie = 'relay-lang=; Max-Age=0';
    }
  });

  describe('watching a screen', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.clearAllMocks();
    });
    afterEach(() => {
      act(() => root.unmount());
      vi.useRealTimers();
      document.cookie = 'relay-lang=; Max-Age=0';
    });

    const show = (peer: VoiceTile, hidden = false) =>
      act(() => root.render(<VideoTile tile={peer} focused={false} hidden={hidden} />));
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    const playing = () => ({
      ...tile(new FakeStream([new FakeTrack()])),
      screen: true,
      watch: 'watching' as const,
    });

    it('allows cancellation during startup and gives the visible video 12 seconds after resume', () => {
      const peer = playing();
      show({ ...peer, watch: 'starting' });
      expect(host.textContent).toContain('Connecting to the stream');
      expect(host.querySelector('button[aria-label="Stop watching"]')).not.toBeNull();
      advance(20_000);
      expect(unwatchStream).not.toHaveBeenCalled();
      show(peer);
      advance(11_999);
      expect(host.textContent).not.toContain('Retry');
      advance(1);
      expect(unwatchStream).toHaveBeenCalledWith('peer');
      show({ ...peer, stream: null, watch: 'offered' });
      expect(host.textContent).toContain('Could not connect');
      const retry = Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent === 'Retry',
      );
      expect(retry?.tabIndex).toBe(0);
      act(() => {
        retry!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        retry!.click();
      });
      expect(toggleFocus).not.toHaveBeenCalled();
      expect(watchStream).toHaveBeenCalledWith('peer');
      expect(host.textContent).not.toContain('Retry');
    });

    it('restarts the deadline after hiding or reconnecting, and validates loadeddata width', () => {
      const peer = playing();
      show(peer);
      advance(10_000);
      show(peer, true);
      advance(15_000);
      show(peer);
      advance(10_000);
      show({ ...peer, state: 'tile.state.reconnecting' });
      advance(15_000);
      show(peer);
      const video = host.querySelector('video')!;
      act(() => {
        video.dispatchEvent(new Event('loadeddata'));
      });
      advance(11_999);
      expect(unwatchStream).not.toHaveBeenCalled();
      advance(1);
      expect(unwatchStream).toHaveBeenCalledTimes(1);
    });

    it('a single decoded still frame prevents timeouts even after hiding', () => {
      const peer = playing();
      show(peer);
      const video = host.querySelector('video')!;
      Object.defineProperty(video, 'videoWidth', { value: 1280 });
      act(() => {
        video.dispatchEvent(new Event('loadeddata'));
      });
      show(peer, true);
      show(peer);
      advance(30_000);
      expect(unwatchStream).not.toHaveBeenCalled();
    });

    it('ignores a stale video frame callback and prefers presented frames to loadeddata', () => {
      show({ ...playing(), watch: 'offered' });
      const video = host.querySelector('video')!;
      const frames: VideoFrameRequestCallback[] = [];
      video.requestVideoFrameCallback = (cb) => frames.push(cb);
      video.cancelVideoFrameCallback = vi.fn();
      Object.defineProperty(video, 'videoWidth', { value: 1280 });
      show(playing());
      const stale = frames.at(-1)!;
      show(playing());
      expect(frames).toHaveLength(2);
      act(() => {
        video.dispatchEvent(new Event('loadeddata'));
        stale(0, {} as VideoFrameCallbackMetadata);
      });
      advance(12_000);
      expect(unwatchStream).toHaveBeenCalledTimes(1);
      show(playing());
      act(() => frames.at(-1)!(0, {} as VideoFrameCallbackMetadata));
      advance(12_000);
      expect(unwatchStream).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['unsupported', 'Формат не поддерживается'],
      ['failed', 'Не удалось подключиться'],
    ] as const)('shows a single localized retry after %s', (watch, reason) => {
      document.cookie = 'relay-lang=ru';
      act(() =>
        root.render(
          <I18nProvider locale="ru">
            <VideoTile tile={{ ...playing(), watch }} focused={false} />
          </I18nProvider>,
        ),
      );
      expect(host.textContent).toContain(reason);
      expect(host.textContent).toContain('Повторить');
      expect(host.textContent).not.toContain('Смотреть');
    });
  });

  it('unmounting the tile removes its listeners from a still-live track', () => {
    const track = new FakeTrack();
    act(() => root.render(<VideoTile tile={tile(new FakeStream([track]))} focused={false} />));
    expect(track.listeners).toBeGreaterThan(0);
    act(() => root.unmount());
    expect(track.listeners).toBe(0);
  });

  it('switching the stream releases the previous stream’s tracks', () => {
    const first = new FakeTrack();
    const second = new FakeTrack();
    act(() => root.render(<VideoTile tile={tile(new FakeStream([first]))} focused={false} />));
    act(() => root.render(<VideoTile tile={tile(new FakeStream([second]))} focused={false} />));
    expect(first.listeners).toBe(0);
    act(() => root.unmount());
  });
});
