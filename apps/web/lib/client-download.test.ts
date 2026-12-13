import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPlatform, installerUrl, GITHUB_URL } from './client-download';

describe('выбор сборки для браузера', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';

  it.each([
    ['Windows NT 10.0; Win64; x64', 0, 'windows'],
    ['X11; Linux x86_64', 0, 'linux'],
    ['Linux aarch64', 0, 'choose'],
    ['Linux x86_64; Android 13', 1, 'choose'],
    ['iPhone; CPU iPhone OS 17 like Mac OS X', 1, 'choose'],
    [mac, 5, 'choose'],
    [mac, 0, 'mac'],
    ['unknown', 0, 'choose'],
  ] as const)('%s, касаний %i → %s', async (userAgent, maxTouchPoints, expected) => {
    expect(await detectPlatform({ userAgent, maxTouchPoints })).toBe(expected);
  });

  it.each([
    ['arm', 'apple'],
    ['x86', 'intel'],
    ['', 'mac'],
  ])('Mac с Client Hints %s → %s', async (architecture, expected) => {
    const getHighEntropyValues = vi.fn().mockResolvedValue({ architecture });
    expect(
      await detectPlatform({
        userAgent: mac,
        maxTouchPoints: 0,
        userAgentData: { getHighEntropyValues },
      }),
    ).toBe(expected);
    expect(getHighEntropyValues).toHaveBeenCalledWith(['architecture']);
  });
});

describe('GitHub Releases', () => {
  const tag = 'desktop-v3.4.5';
  const base = `${GITHUB_URL}/releases/download/${tag}/`;
  const installers = {
    windows: 'relay_3.4.5_x64-setup.exe',
    apple: 'relay_3.4.5_aarch64.dmg',
    intel: 'relay_3.4.5_x64.dmg',
    linux: 'relay_3.4.5_linux_x86_64.AppImage',
  };
  const assets = [
    installers.windows + '.sig',
    'relay_3.4.5_x64_en-US.msi',
    'relay_aarch64.app.tar.gz',
    'latest.json',
    ...Object.values(installers),
  ].map((name) => ({ name, state: 'uploaded', browser_download_url: base + name }));
  const release = { tag_name: tag, draft: false, prerelease: false, assets };

  afterEach(() => vi.unstubAllGlobals());

  it.each(['windows', 'apple', 'intel', 'linux'] as const)(
    'возвращает только установщик %s',
    async (platform) => {
      const fetch = vi.fn().mockResolvedValue(Response.json(release));
      vi.stubGlobal('fetch', fetch);
      expect(await installerUrl(platform)).toBe(base + installers[platform]);
      expect(fetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/frizzonje/relay/releases/latest',
        expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }),
      );
    },
  );

  it.each([
    { tag_name: 'nightly' },
    { prerelease: true },
    { draft: true },
    { assets: assets.slice(0, 4) },
    { assets: [{ ...assets[4], state: 'starter' }] },
    { assets: [{ ...assets[4], browser_download_url: 'https://example.org/setup.exe' }] },
  ])('не скачивает неподходящую сборку %#', async (overrides) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...release, ...overrides })));
    expect(await installerUrl('windows')).toBeNull();
  });
});
