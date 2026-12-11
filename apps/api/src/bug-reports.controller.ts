import { createHash } from 'node:crypto';
import { Body, Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  BUG_REPORT_EVENT_LIMIT,
  BUG_REPORT_REPOSITORY,
  BUG_REPORT_TEXT_LIMIT,
  isReportEvent,
  reportVersion,
  type BugReport,
} from '@relay/shared';
import { IdentityService } from './identity/identity.service';
import { requireIdentity } from './identity/session-guard';
import { RolesService } from './identity/roles.service';
import { SettingsService } from './settings/settings.service';
import { serverVersion } from './version';
import { WindowCounter } from './window-counter';

function parseReport(input: unknown): BugReport | null {
  if (!input || typeof input !== 'object') return null;
  const data = input as Record<string, unknown>;
  if (typeof data.description !== 'string' || data.description.length > BUG_REPORT_TEXT_LIMIT)
    return null;
  const description = data.description.trim();
  if (!description || (data.client !== 'web' && data.client !== 'desktop')) return null;
  if (
    !Array.isArray(data.events) ||
    data.events.length > BUG_REPORT_EVENT_LIMIT ||
    !data.events.every(isReportEvent)
  )
    return null;
  return {
    description,
    client: data.client,
    events: data.events,
    clientVersion: reportVersion(data.clientVersion),
    shellVersion: data.client === 'desktop' ? reportVersion(data.shellVersion) : '',
    serverVersion: reportVersion(data.serverVersion),
  };
}

async function publish(report: BugReport, token: string): Promise<number> {
  const environment = [
    `Client: ${report.client} ${report.clientVersion}`.trimEnd(),
    report.shellVersion && `Desktop shell: ${report.shellVersion}`,
    report.serverVersion && `Server: ${report.serverVersion}`,
  ].filter(Boolean);
  // Indented plain text keeps Markdown links, images and mentions in the
  // user's description inert when posted by the installation's account.
  const description = report.description
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => '    ' + line)
    .join('\n');
  const body = [
    description,
    environment.join('\n'),
    report.events.length &&
      'Client events (oldest first)\n\n' + report.events.map((event) => '    ' + event).join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
  const result = await fetch(`https://api.github.com/repos/${BUG_REPORT_REPOSITORY}/issues`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      title: '[relay] ' + report.description.split(/[\r\n]/, 1)[0].slice(0, 100),
      body,
    }),
  });
  if (result.status !== 201) throw new Error('GitHub rejected the report');
  const issue = await result.json();
  if (!Number.isSafeInteger(issue?.number) || issue.number < 1)
    throw new Error('Missing issue number');
  return issue.number;
}

const HOUR = 60 * 60 * 1000;

@Controller('api/bug-reports')
export class BugReportsController {
  private readonly attempts = new WindowCounter(HOUR);
  private readonly recent = new Map<string, { expires: number; issue: Promise<number> }>();

  constructor(
    private readonly identity: IdentityService,
    private readonly settings: SettingsService,
    private readonly roles: RolesService,
  ) {}

  @Post()
  async submit(@Req() req: Request, @Res() res: Response, @Body() input: unknown) {
    const me = await requireIdentity(this.identity, req, res);
    if (!me) return;
    const token = process.env.BUG_REPORT_GITHUB_TOKEN?.trim();
    if (!token) return res.sendStatus(503);
    if ((await this.roles.rightsOf(me.identity.id)).banned) return res.sendStatus(403);
    if (!req.is('application/json')) return res.sendStatus(415);
    const report = parseReport(input);
    if (!report) return res.sendStatus(400);
    if (
      !this.settings.get<boolean>('appearance.showVersion') ||
      report.serverVersion !== serverVersion()
    ) {
      report.serverVersion = '';
    }

    // Double-clicks and retries after a lost client response share one issue.
    const now = Date.now();
    for (const [key, entry] of this.recent) if (entry.expires <= now) this.recent.delete(key);
    const id = me.identity.id;
    const key = createHash('sha256')
      .update(JSON.stringify([id, report]))
      .digest('hex');
    let entry = this.recent.get(key);
    if (!entry) {
      if (this.attempts.count(id) >= 3 || this.attempts.count('installation') >= 20)
        return res.sendStatus(429);
      this.attempts.hit(id);
      this.attempts.hit('installation');
      entry = { expires: now + HOUR, issue: publish(report, token) };
      this.recent.set(key, entry);
    }
    try {
      return res.status(201).json({ number: await entry.issue });
    } catch {
      this.recent.delete(key);
      return res.sendStatus(502);
    }
  }
}
