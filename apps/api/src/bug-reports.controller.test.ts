import type { Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BugReportsController } from './bug-reports.controller';
import { IDENTITY_COOKIE, issueSession } from './identity/session';
import type { IdentityService } from './identity/identity.service';
import type { RolesService } from './identity/roles.service';
import type { SettingsService } from './settings/settings.service';

const whoIs = vi.fn();
const showVersion = vi.fn();
const rightsOf = vi.fn();
const github = vi.fn();
const report = {
  description: 'Sound stopped',
  client: 'web',
  serverVersion: '2.1.0',
  events: ['mesh recover'],
};
const cookie =
  IDENTITY_COOKIE + '=' + issueSession({ identityId: 'member', deviceId: 'device' }).value;
let controller: BugReportsController;

function request(session: string) {
  const req = { headers: { cookie: session }, is: () => true } as unknown as Request;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    sendStatus: vi.fn(),
    setHeader: vi.fn(),
  };
  return { req, res };
}

async function submit(input: unknown = report, session = cookie) {
  const { req, res } = request(session);
  await controller.submit(req, res as unknown as Response, input);
  return res;
}

async function checkLimit(session = cookie) {
  const { req, res } = request(session);
  await controller.limit(req, res as unknown as Response);
  return res;
}

beforeEach(() => {
  vi.stubEnv('BUG_REPORT_GITHUB_TOKEN', 'test-only');
  vi.stubEnv('RELAY_VERSION', '2.1.0');
  whoIs.mockResolvedValue({ ok: true, identity: { id: 'member' }, device: {} });
  rightsOf.mockResolvedValue({ banned: false });
  showVersion.mockReturnValue(true);
  github.mockResolvedValue({ status: 201, json: async () => ({ number: 42 }) });
  vi.stubGlobal('fetch', github);
  controller = new BugReportsController(
    { whoIs } as unknown as IdentityService,
    { get: showVersion } as unknown as SettingsService,
    { rightsOf } as unknown as RolesService,
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('reports the remaining window without spending attempts and permits sending after ten minutes', async () => {
  vi.useFakeTimers();
  expect((await checkLimit('')).status).toHaveBeenCalledWith(401);
  expect((await checkLimit()).json).toHaveBeenCalledWith({ retryAfterSeconds: 0 });
  await submit();
  vi.advanceTimersByTime(65_250);
  await submit({ ...report, description: 'Second' });
  github.mockResolvedValueOnce({ status: 403 });
  const failed = await submit({ ...report, description: 'Third' });
  expect(failed.sendStatus).toHaveBeenCalledWith(502);
  expect(failed.setHeader).toHaveBeenCalledWith('Retry-After', '535');
  const fourth = { ...report, description: 'Fourth' };
  const limited = await submit(fourth);
  expect(limited.sendStatus).toHaveBeenCalledWith(429);
  expect(limited.setHeader).toHaveBeenCalledWith('Retry-After', '535');
  expect((await checkLimit()).json).toHaveBeenCalledWith({ retryAfterSeconds: 535 });
  expect((await submit()).json).toHaveBeenCalledWith({ number: 42 });
  expect(github).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(534_750);
  expect((await checkLimit()).json).toHaveBeenCalledWith({ retryAfterSeconds: 0 });
  expect((await submit(fourth)).status).toHaveBeenCalledWith(201);
});

it('uses the later deadline when both the installation and the member are limited', async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 17; i++) {
    whoIs.mockResolvedValueOnce({ ok: true, identity: { id: 'other-' + i } });
    await submit();
  }
  vi.advanceTimersByTime(60_000);
  for (const description of ['One', 'Two', 'Three']) await submit({ ...report, description });
  expect((await checkLimit()).json).toHaveBeenCalledWith({ retryAfterSeconds: 600 });
  whoIs.mockResolvedValueOnce({ ok: true, identity: { id: 'unlimited' } });
  expect((await submit()).setHeader).toHaveBeenCalledWith('Retry-After', '540');
  expect(github).toHaveBeenCalledTimes(20);
});

it('publishes the allowed fields and shares a single issue across concurrent retries', async () => {
  const data = {
    ...report,
    logs: 'private log',
    clientVersion: 'private-build',
    clientId: 'private-id',
  };
  const responses = await Promise.all([submit(data), submit(data)]);
  expect(github).toHaveBeenCalledTimes(1);
  const [url, options] = github.mock.calls[0];
  expect(url).toBe('https://api.github.com/repos/frizzonje/relay/issues');
  expect(options.body).toContain('Server: 2.1.0');
  expect(options.body).toContain('mesh recover');
  expect(options.body).not.toMatch(/private|test-only|member/);
  for (const response of responses) expect(response.json).toHaveBeenCalledWith({ number: 42 });
});

it('honours server version visibility on the API even for an old client', async () => {
  showVersion.mockReturnValue(false);
  await submit();
  expect(github.mock.calls[0][1].body).not.toContain('2.1.0');
});

it('rejects unknown diagnostic events, large payloads and empty reports before contacting GitHub', async () => {
  for (const fields of [
    { events: ['mesh recover: private name'] },
    { events: Array(21).fill('mesh recover') },
    { description: 'x'.repeat(4001) },
    { description: '   ' },
  ]) {
    expect((await submit({ ...report, ...fields })).sendStatus).toHaveBeenCalledWith(400);
  }
  expect(github).not.toHaveBeenCalled();
});

it('requires an active identity, an enabled integration and installation access', async () => {
  expect((await submit(report, '')).status).toHaveBeenCalledWith(401);
  rightsOf.mockResolvedValue({ banned: true });
  expect((await submit()).sendStatus).toHaveBeenCalledWith(403);
  vi.stubEnv('BUG_REPORT_GITHUB_TOKEN', '');
  expect((await submit()).sendStatus).toHaveBeenCalledWith(503);
  expect(github).not.toHaveBeenCalled();
});

it('allows retry after rejection and bounds upstream attempts', async () => {
  github.mockResolvedValueOnce({ status: 403 });
  expect((await submit()).sendStatus).toHaveBeenCalledWith(502);
  expect((await submit()).status).toHaveBeenCalledWith(201);
  await submit({ ...report, description: 'Different bug' });
  expect((await submit({ ...report, description: 'Another bug' })).sendStatus).toHaveBeenCalledWith(
    429,
  );
  expect(github).toHaveBeenCalledTimes(3);
});
