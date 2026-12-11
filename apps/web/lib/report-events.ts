import { BUG_REPORT_EVENT_LIMIT, isReportEvent, type BugReport } from '@relay/shared';

const recent: BugReport['events'] = [];

export function recordReportEvent(name: string) {
  if (!isReportEvent(name)) return;
  if (recent.length === BUG_REPORT_EVENT_LIMIT) recent.shift();
  recent.push(name);
}

export function snapshotReportEvents() {
  return recent.slice();
}
