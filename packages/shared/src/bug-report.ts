export const BUG_REPORT_REPOSITORY = 'frizzonje/relay';
export const BUG_REPORT_TEXT_LIMIT = 4000;
export const BUG_REPORT_EVENT_LIMIT = 20;

const REPORT_EVENTS = [
  'socket connected',
  'socket disconnected',
  'socket connect error',
  'mesh recover',
  'mesh silence',
  'transport split',
  'sfu up',
  'sfu-lost',
  'sfu start failed',
  'sfu setup failed',
  'sfu connect_error',
  'sfu rejected',
  'sfu no video codec',
  'sfu produce failed',
  'sfu consume failed',
  'sfu recover',
  'sfu signaling lost',
  'sfu signaling back',
  'listener audio dropped',
] as const;

type ReportEvent = (typeof REPORT_EVENTS)[number];
const allowedEvents = new Set<string>(REPORT_EVENTS);
export function isReportEvent(value: unknown): value is ReportEvent {
  return typeof value === 'string' && allowedEvents.has(value);
}

// Only release numbers belong in public diagnostics. A custom build tag can
// contain an internal host, branch or username.
export function reportVersion(value: unknown): string {
  return typeof value === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : '';
}

export interface BugReport {
  description: string;
  client: 'web' | 'desktop';
  clientVersion: string;
  shellVersion: string;
  serverVersion: string;
  events: ReportEvent[];
}
