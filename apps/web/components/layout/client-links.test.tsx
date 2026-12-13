// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GITHUB_URL, RELEASE_URL } from '@/lib/client-download';
import { ClientLinks } from './ClientLinks';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(layout: 'rail' | 'entry' | 'strip' = 'rail') {
  act(() => root.render(<ClientLinks layout={layout} />));
  return host.querySelector('button')!;
}

it.each(['rail', 'entry', 'strip'] as const)(
  'показывает %s только после проверки оболочки',
  (layout) => {
    expect(renderToString(<ClientLinks layout={layout} />)).toBe('');
    expect(render(layout).getAttribute('aria-label')).toBe('Download client');
    const link = host.querySelector('a')!;
    expect(link.href).toBe(GITHUB_URL);
    expect(link.target).toBe('_blank');
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('до входа показывает две иконки без текста', () => {
  const download = render('entry');
  expect(host.textContent).toBe('');
  expect(host.querySelectorAll('svg')).toHaveLength(2);
  expect(download.title).toBe('Download client');
});

it.each(['tauri', 'electron'])('в %s обе кнопки скрыты даже до входа', (shell) => {
  const bridge = { listen: vi.fn(), emit: vi.fn() };
  if (shell === 'tauri') vi.stubGlobal('__TAURI__', { event: bridge });
  else vi.stubGlobal('__RELAY_SHELL__', bridge);
  for (const layout of ['entry', 'rail', 'strip'] as const) {
    render(layout);
    expect(host.innerHTML).toBe('');
  }
});

it('один запрос и одно скачивание при повторном нажатии', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const name = 'relay_2.0.1_x64-setup.exe';
  const tag = 'desktop-v2.0.1';
  const url = `${GITHUB_URL}/releases/download/${tag}/${name}`;
  let resolve!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const button = render();
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  await act(async () =>
    resolve(
      Response.json({
        tag_name: tag,
        assets: [{ name, state: 'uploaded', browser_download_url: url }],
      }),
    ),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
  expect(click.mock.instances[0]).toHaveProperty('href', url);
  expect(button.disabled).toBe(false);
});

it.each([
  ['Macintosh; Intel Mac OS X', 2],
  ['Android', 4],
] as const)('на %s предлагает выбрать сборку до обращения к GitHub', async (ua, count) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  const button = render('entry');
  await act(async () => button.click());
  const choices = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button');
  expect(choices).toHaveLength(count + 1); // плюс «Закрыть»
  expect(fetch).not.toHaveBeenCalled();
  vi.mocked(fetch).mockResolvedValue(Response.json({ tag_name: 'desktop-v2.0.1', assets: [] }));
  await act(async () => choices[0].click());
  expect(document.querySelector<HTMLAnchorElement>('[role="dialog"] a')?.href).toBe(RELEASE_URL);
});

it.each(['offline', 'rate limit'])('предлагает ссылку на релиз при ошибке %s', async (failure) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux x86_64');
  if (failure === 'offline') vi.mocked(fetch).mockRejectedValue(new Error('offline'));
  else vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 403 }));
  const button = render();
  await act(async () => button.click());
  expect(document.querySelector<HTMLAnchorElement>('[role="dialog"] a')?.href).toBe(RELEASE_URL);
  expect(button.disabled).toBe(false);
});
