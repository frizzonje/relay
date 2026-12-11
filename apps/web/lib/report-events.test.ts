import { expect, it } from 'vitest';
import { recordReportEvent, snapshotReportEvents } from './report-events';

it('retains the last 20 allowed event names and freezes the preview when opened', () => {
  recordReportEvent('socket connected');
  const preview = snapshotReportEvents();
  for (let i = 0; i < 21; i++) recordReportEvent('mesh recover');
  recordReportEvent('mesh recover — private name');
  expect(snapshotReportEvents()).toEqual(Array(20).fill('mesh recover'));
  expect(preview).toEqual(['socket connected']);
});
