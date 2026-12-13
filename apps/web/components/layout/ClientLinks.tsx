'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import {
  detectPlatform,
  GITHUB_URL,
  installerUrl,
  RELEASE_URL,
  type Platform,
} from '@/lib/client-download';
import { useT } from '@/lib/i18n';
import { inShell } from '@/lib/shell-bridge';
import { cn } from '@/lib/utils';

const MAC = ['apple', 'intel'] as const;
const ALL = ['windows', ...MAC, 'linux'] as const;
const LABELS: Record<Platform, string> = {
  windows: 'Windows · EXE',
  apple: 'macOS · Apple Silicon',
  intel: 'macOS · Intel',
  linux: 'Linux x86_64 · AppImage',
};

function Tooltip({ label }: { label: string }) {
  return (
    <span
      aria-hidden
      role="tooltip"
      className="glass glass-3 pointer-events-none absolute right-full top-1/2 z-30 mr-3 -translate-y-1/2 whitespace-nowrap px-3 py-1.5 text-[13px] font-semibold text-text-header opacity-0 transition-opacity group-hover/link:opacity-100 group-focus-visible/link:opacity-100"
    >
      {label}
    </span>
  );
}

export function ClientLinks({ layout }: { layout: 'rail' | 'strip' | 'entry' }) {
  const t = useT();
  const [browser, setBrowser] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'mac' | 'choose' | 'error' | null>(null);

  // На /login стор оболочки ещё не инициализирован. До проверки моста ничего не рисуем.
  useEffect(() => setBrowser(!inShell()), []);
  if (!browser) return null;

  async function download(choice?: Platform) {
    if (busy) return;
    setBusy(true);
    try {
      const platform = choice ?? (await detectPlatform(navigator));
      if (platform === 'choose' || platform === 'mac') {
        setDialog(platform);
        return;
      }
      const url = await installerUrl(platform);
      if (!url) {
        setDialog('error');
        return;
      }
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.rel = 'noreferrer';
      link.click();
      setDialog(null);
    } catch {
      setDialog('error');
    } finally {
      setBusy(false);
    }
  }

  const label = t(busy ? 'download.loading' : 'download.client');
  const rail = layout === 'rail';
  const entry = layout === 'entry';
  const button = cn(
    'group/link relative inline-flex shrink-0 items-center justify-center text-text-muted outline-none transition-colors hover:bg-bg-hover hover:text-text-header focus-visible:ring-2 focus-visible:ring-line-strong',
    entry ? 'size-9 rounded-lg' : 'size-11 rounded-[14px]',
  );

  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center',
        rail ? 'mt-auto flex-col gap-2' : 'gap-1',
        entry && 'mt-3',
      )}
    >
      <button
        type="button"
        className={cn(button, 'disabled:cursor-wait')}
        aria-label={label}
        title={rail ? undefined : label}
        aria-busy={busy}
        disabled={busy}
        onClick={() => void download()}
      >
        <Icon
          name={busy ? 'refresh' : 'download'}
          className={cn('text-[20px]', busy && 'motion-safe:animate-spin')}
          strokeWidth={1.8}
        />
        {rail && <Tooltip label={label} />}
      </button>
      <a
        href={GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="GitHub"
        title={rail ? undefined : 'GitHub'}
        className={button}
      >
        <Icon name="github" className="text-[20px]" />
        {rail && <Tooltip label="GitHub" />}
      </a>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogContent className="max-w-[360px]">
          <DialogTitle>{t('download.client')}</DialogTitle>
          <DialogDescription className="mb-3 mt-1">
            {dialog === 'error'
              ? t('download.failed')
              : dialog === 'mac'
                ? t('download.chip')
                : t('download.platform')}
          </DialogDescription>
          <div className="flex flex-col gap-1">
            {dialog === 'error' ? (
              <Button asChild>
                <a href={RELEASE_URL} target="_blank" rel="noopener noreferrer">
                  {t('download.release')}
                </a>
              </Button>
            ) : (
              (dialog === 'mac' ? MAC : ALL).map((platform) => (
                <Button
                  key={platform}
                  variant="ghost"
                  className="justify-start"
                  disabled={busy}
                  onClick={() => void download(platform)}
                >
                  <Icon name="download" />
                  {LABELS[platform]}
                </Button>
              ))
            )}
            <Button variant="ghost" className="mt-2" onClick={() => setDialog(null)}>
              {t('common.close')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
