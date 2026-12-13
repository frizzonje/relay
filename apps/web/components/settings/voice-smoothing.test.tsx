// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SettingsDialog } from './SettingsDialog';
import { useVoiceStore } from '@/stores/voice';

it('switches voice leveling in Audio and video without touching capture', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const getUserMedia = vi.fn();
  const replaceTrack = vi.fn();
  vi.stubGlobal(
    'RTCRtpSender',
    class {
      replaceTrack = replaceTrack;
    },
  );
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, enumerateDevices: async () => [] },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<SettingsDialog open onOpenChange={vi.fn()} />));
    const toggle = document.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Voice leveling"]',
    );
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    await act(async () => toggle!.click());
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(useVoiceStore.getState().voiceSmoothing).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(replaceTrack).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});
