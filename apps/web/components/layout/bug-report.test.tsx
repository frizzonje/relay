// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { BugReportDialog } from './BugReportDialog';

vi.mock('@/lib/report-events', () => ({ snapshotReportEvents: () => ['mesh recover'] }));
vi.mock('@/lib/use-sfu', () => ({ useServerVersion: () => '2.1.0' }));

afterEach(() => vi.unstubAllGlobals());

it('keeps the draft on failure, previews optional events, then confirms publication in place', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const send = vi
    .fn()
    .mockResolvedValueOnce({ status: 502 })
    .mockResolvedValueOnce({ status: 201, json: async () => ({ number: 42 }) });
  vi.stubGlobal('fetch', send);
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<BugReportDialog onClose={() => {}} />));
    const textarea = document.querySelector('textarea')!;
    const form = textarea.form!;
    const diagnostics = form.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(diagnostics.getAttribute('aria-checked')).toBe('false');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Audio stopped',
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = () =>
      act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    await submit();
    expect(JSON.parse(send.mock.calls[0][1].body).events).toEqual([]);
    expect(document.querySelector('[role=alert]')).toBeTruthy();
    expect(textarea.value).toBe('Audio stopped');
    act(() => diagnostics.click());
    expect(diagnostics.getAttribute('aria-checked')).toBe('true');
    expect(form.querySelector('pre')?.textContent).toBe('mesh recover');
    await submit();
    expect(JSON.parse(send.mock.calls[1][1].body).events).toEqual(['mesh recover']);
    expect(document.querySelector('[role=status]')?.textContent).toContain('42');
  } finally {
    act(() => root.unmount());
  }
});
