// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import type { VoiceTile } from '@/stores/voice';
import { VideoTile } from './VideoTile';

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
