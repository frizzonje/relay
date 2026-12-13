const REPO = 'frizzonje/relay';
export const GITHUB_URL = `https://github.com/${REPO}`;
export const RELEASE_URL = `${GITHUB_URL}/releases/latest`;

const INSTALLERS = {
  windows: /^relay_[\d.]+_x64-setup\.exe$/,
  apple: /^relay_[\d.]+_aarch64\.dmg$/,
  intel: /^relay_[\d.]+_x64\.dmg$/,
  linux: /^relay_[\d.]+_linux_x86_64\.AppImage$/,
};
export type Platform = keyof typeof INSTALLERS;

interface Device {
  userAgent: string;
  maxTouchPoints: number;
  userAgentData?: {
    mobile?: boolean;
    getHighEntropyValues?: (keys: string[]) => Promise<{ architecture?: string }>;
  };
}

export async function detectPlatform({
  userAgent: ua,
  maxTouchPoints,
  userAgentData,
}: Device): Promise<Platform | 'mac' | 'choose'> {
  // iPadOS в режиме «для компьютера» представляется как Macintosh.
  if (
    userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1)
  )
    return 'choose';
  if (/Windows NT/i.test(ua)) return 'windows';
  if (/Linux (?:x86_64|amd64)/i.test(ua)) return 'linux';
  if (!/Macintosh|Mac OS X/i.test(ua)) return 'choose';

  // «Intel Mac OS X» встречается и на Apple Silicon. Доверяем только Client Hints.
  const hints = await userAgentData?.getHighEntropyValues?.(['architecture']).catch(() => null);
  if (hints?.architecture === 'arm') return 'apple';
  if (hints?.architecture === 'x86') return 'intel';
  return 'mac';
}

export async function installerUrl(platform: Platform): Promise<string | null> {
  const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const release: {
    tag_name: string;
    draft: boolean;
    prerelease: boolean;
    assets: { name: string; state: string; browser_download_url: string }[];
  } = await response.json();
  if (release.draft || release.prerelease || !/^desktop-v\d+\.\d+\.\d+$/.test(release.tag_name)) {
    return null;
  }
  const file = release.assets.find(
    (asset) => asset.state === 'uploaded' && INSTALLERS[platform].test(asset.name),
  );
  if (!file) return null;
  const url = `${GITHUB_URL}/releases/download/${release.tag_name}/${file.name}`;
  return file.browser_download_url === url ? url : null;
}
