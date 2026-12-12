// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { BugReportDialog } from './BugReportDialog';

vi.mock('@/lib/report-events', () => ({ snapshotReportEvents: () => ['mesh recover'] }));
vi.mock('@/lib/use-sfu', () => ({ useServerVersion: () => '2.1.0' }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function enterDraft(textarea: HTMLTextAreaElement) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      'Audio stopped',
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('keeps the draft on failure, previews optional events, then confirms publication in place', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const send = vi
    .fn()
    .mockResolvedValueOnce({ status: 502 })
    .mockResolvedValueOnce({ status: 201, json: async () => ({ number: 42 }) });
  vi.stubGlobal('fetch', (url: string, options: RequestInit) =>
    url.endsWith('/limit') ? Promise.resolve({ status: 404 }) : send(url, options),
  );
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<BugReportDialog onClose={() => {}} />));
    const textarea = document.querySelector('textarea')!;
    const form = textarea.form!;
    const diagnostics = form.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(diagnostics.getAttribute('aria-checked')).toBe('false');
    enterDraft(textarea);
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

it('counts down on the button on open and after a 429, without losing or auto-sending the draft', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ retryAfterSeconds: 600 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '61' } }));
  vi.stubGlobal('fetch', fetch);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<BugReportDialog onClose={() => {}} />));
    const textarea = document.querySelector('textarea')!;
    const form = textarea.form!;
    const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    enterDraft(textarea);
    expect(button.textContent).toContain('10:00');
    expect(button.disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(button.textContent).toContain('09:59');
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(599_000);
    });
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(button.textContent).toContain('01:01');
    expect(button.disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(61_000);
    });
    expect(button.disabled).toBe(false);
    expect(textarea.value).toBe('Audio stopped');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
  }
});
