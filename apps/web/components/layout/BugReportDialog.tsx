'use client';

import { useState, type FormEvent } from 'react';
import {
  BUG_REPORT_REPOSITORY,
  BUG_REPORT_TEXT_LIMIT,
  reportVersion,
  type BugReport,
} from '@relay/shared';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { apiUrl } from '@/lib/api-url';
import { useT, type MessageKey } from '@/lib/i18n';
import { snapshotReportEvents } from '@/lib/report-events';
import { useServerVersion } from '@/lib/use-sfu';
import { clientVersion } from '@/lib/version';
import { useSetting } from '@/stores/config';
import { useDesktopStore } from '@/stores/desktop';

export function BugReportDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [description, setDescription] = useState('');
  const [events] = useState(snapshotReportEvents);
  const [includeEvents, setIncludeEvents] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [issue, setIssue] = useState<number>();
  const desktop = useDesktopStore((s) => s.isDesktop);
  const shellVersion = reportVersion(useDesktopStore((s) => s.shell?.version));
  const client = reportVersion(clientVersion());
  const server = useServerVersion();
  const visibleServer = useSetting<boolean>('appearance.showVersion') ? reportVersion(server) : '';
  const environment = [
    desktop ? t('report.desktop') : t('report.web'),
    client && `${t('about.client')} ${client}`,
    visibleServer && `${t('about.server')} ${visibleServer}`,
    desktop && shellVersion && `${t('about.shell')} ${shellVersion}`,
  ]
    .filter(Boolean)
    .join(' · ');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !description.trim()) return;
    setBusy(true);
    setError(null);
    const report: BugReport = {
      description: description.trim(),
      client: desktop ? 'desktop' : 'web',
      clientVersion: client,
      shellVersion: desktop ? shellVersion : '',
      serverVersion: visibleServer,
      events: includeEvents ? events : [],
    };
    try {
      const response = await fetch(apiUrl('/api/bug-reports'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify(report),
      });
      if (response.status === 429) return setError('report.limit');
      if (response.status === 401 || response.status === 403) return setError('report.session');
      if (response.status === 503) return setError('report.disabled');
      if (response.status !== 201) throw new Error();
      const result = await response.json();
      if (!Number.isSafeInteger(result?.number) || result.number < 1) throw new Error();
      setIssue(result.number);
    } catch {
      setError('report.error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{t('report.title')}</DialogTitle>
          <DialogDescription role={issue ? 'status' : undefined}>
            {issue
              ? t('report.success', { number: issue })
              : t('report.public', { repo: BUG_REPORT_REPOSITORY })}
          </DialogDescription>
        </DialogHeader>
        {issue ? (
          <DialogFooter>
            <Button onClick={onClose}>{t('common.close')}</Button>
          </DialogFooter>
        ) : (
          <form onSubmit={submit}>
            <label htmlFor="bug-description" className="text-sm font-semibold">
              {t('report.description')}
            </label>
            <textarea
              id="bug-description"
              autoFocus
              required
              rows={4}
              maxLength={BUG_REPORT_TEXT_LIMIT}
              disabled={busy}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('report.placeholder')}
              className="mt-1.5 w-full resize-y rounded-lg border border-line bg-bg-deep px-3 py-2 text-sm outline-none focus:border-accent"
            />
            <p className="mt-2 text-xs text-text-muted">{environment}</p>
            {events.length > 0 && (
              <div className="mt-3">
                <label className="flex cursor-pointer items-center justify-between gap-4 text-sm font-medium">
                  {t('report.events', { count: events.length })}
                  <Switch
                    label={t('report.events', { count: events.length })}
                    checked={includeEvents}
                    disabled={busy}
                    onChange={setIncludeEvents}
                  />
                </label>
                {includeEvents && (
                  <pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-bg-deep p-2 text-xs text-text-muted">
                    {events.join('\n')}
                  </pre>
                )}
              </div>
            )}
            {error && (
              <p role="alert" className="mt-3 text-sm text-danger">
                {t(error)}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={busy || !description.trim()}>
                {t(busy ? 'report.sending' : 'report.send')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
