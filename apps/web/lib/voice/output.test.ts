// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('./tiles', () => ({
  roleOf: (id: string) => ({ listen: id === 'listener' }),
  tileOf: () => ({ volume: 1, screenVolume: 0.4 }),
  setTileScreenAudio: vi.fn(),
}));

class GraphNode {
  edges = new Set<GraphNode>();
  gain = {
    value: 1,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  };
  connect(node: GraphNode) {
    this.edges.add(node);
    return node;
  }
  disconnect(node?: GraphNode) {
    if (node) this.edges.delete(node);
    else this.edges.clear();
  }
}

class Processor extends GraphNode {
  port = { postMessage: vi.fn() };
}

function track() {
  return Object.assign(new EventTarget(), { readyState: 'live', muted: false }) as MediaStreamTrack;
}

async function setup() {
  let load!: () => void;
  const ready = new Promise<void>((resolve) => {
    load = resolve;
  });
  const addModule = vi.fn(() => ready);
  const sources: GraphNode[] = [];
  const gains: GraphNode[] = [];
  const analysers: GraphNode[] = [];
  function create(list: GraphNode[]) {
    const node = new GraphNode();
    list.push(node);
    return node;
  }
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    audioWorklet: { addModule },
    destination: new GraphNode(),
    createGain: () => create(gains),
    createAnalyser: () => create(analysers),
    createMediaStreamSource: () => create(sources),
  };
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal(
    'AudioContext',
    class {
      constructor() {
        return ctx;
      }
    },
  );
  vi.stubGlobal('AudioWorkletNode', Processor);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const output = await import('./output');
  async function settle() {
    load();
    await vi.advanceTimersByTimeAsync(0);
    ctx.currentTime += 0.05;
    await vi.advanceTimersByTimeAsync(50);
  }
  return { output, sources, gains, analysers, settle, addModule };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(async () => {
  (await import('./output')).teardownPeerAudio();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps stereo screen audio on its own gain even when the mic disappears', async () => {
  const { output, sources, gains, addModule } = await setup();
  const { setTileScreenAudio } = await import('./tiles');
  const mic = track();
  output.attachRemoteAudio('a', track(), '1', null, 'screen');
  expect(addModule).not.toHaveBeenCalled();
  expect(output.peerVoiceAnalysers()).toEqual([['a', undefined]]);
  const [master, screen] = gains;
  expect(sources[0].edges.has(screen)).toBe(true);
  expect(screen.gain.value).toBe(0.4);
  expect(screen.edges.has(master)).toBe(true);
  output.attachRemoteAudio('a', mic, '0', null, 'voice');
  output.detachRemoteAudio('a', mic);
  output.setPeerGain('a', 'screen', 2);
  output.setPeerGain('a', 'voice', 0);
  expect(screen.gain.value).toBe(2);
  expect(setTileScreenAudio).toHaveBeenLastCalledWith('a', true);
  expect(output.peerVoiceAnalysers()).toEqual([['a', undefined]]);
});

it('routes two independent voices before their faders and taps raw speech, never listeners', async () => {
  const { output, sources, gains, analysers, settle } = await setup();
  for (const id of ['a', 'b', 'listener'])
    output.attachRemoteAudio(id, track(), '0', null, 'voice');
  await settle();
  expect(sources).toHaveLength(2);
  const [master] = gains;
  const processors = new Set<GraphNode>();
  for (const [i, source] of sources.entries()) {
    const id = ['a', 'b'][i];
    expect(output.peerVoiceAnalysers()[i][1]).toBe(analysers[i]);
    expect(source.edges.has(analysers[i])).toBe(true);
    expect(source.edges.size).toBe(2);
    const processor = [...source.edges].find((x) => x instanceof Processor)!;
    processors.add(processor);
    const [wet] = processor.edges;
    const [fader] = wet.edges;
    expect(fader.edges.has(master)).toBe(true);
    for (const level of [0, 1, 2, 3]) {
      output.setPeerGain(id, 'voice', level);
      expect(fader.gain.value).toBe(level);
    }
  }
  expect(processors.size).toBe(2);
  output.setSpeakersOn(false);
  expect(master.gain.value).toBe(0);
  output.setSpeakersOn(true);
  expect(master.gain.value).toBe(1);
  output.cleanupPeerAudio('a');
  expect(sources[0].edges.size).toBe(0);
  expect(sources[1].edges.size).toBe(2);
});

it('ignores stale ended after replacement and releases everything before late registration', async () => {
  const { output, sources, gains, analysers, settle, addModule } = await setup();
  const old = track(),
    next = track();
  output.attachRemoteAudio('a', old, '0', null, 'voice');
  output.attachRemoteAudio('a', next, '0', null, 'voice');
  old.dispatchEvent(new Event('ended'));
  expect(output.peerVoiceAnalysers()[0][1]).toBe(analysers[1]);
  expect(sources[0].edges.size).toBe(0);
  expect(addModule).toHaveBeenCalledTimes(1);
  next.dispatchEvent(new Event('ended'));
  expect(sources[1].edges.size).toBe(0);
  output.attachRemoteAudio('b', track(), '0', null, 'voice');
  output.teardownPeerAudio();
  await settle();
  for (const node of [...sources, ...gains.slice(1), ...analysers]) expect(node.edges.size).toBe(0);
  expect(document.querySelector('audio')).toBeNull();
});

it('restores off without a write or module request and updates current and future voices', async () => {
  const values = new Map([['relay-voice-smoothing', '0']]);
  const setItem = vi.fn((k: string, v: string) => values.set(k, v));
  vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null, setItem });
  const { output, sources, addModule, settle } = await setup();
  const { useVoiceStore } = await import('@/stores/voice');
  output.initOutput({ forgetSpeaker: vi.fn() });
  expect(useVoiceStore.getState().voiceSmoothing).toBe(false);
  expect(setItem).not.toHaveBeenCalled();
  output.attachRemoteAudio('a', track(), '0', null, 'voice');
  expect(addModule).not.toHaveBeenCalled();
  output.setVoiceSmoothing(true);
  await settle();
  output.attachRemoteAudio('b', track(), '0', null, 'voice');
  await settle();
  const active = () => sources.map((s) => [...s.edges].some((node) => node instanceof Processor));
  expect(active()).toEqual([true, true]);
  expect(values.get('relay-voice-smoothing')).toBe('1');
  output.setVoiceSmoothing(false);
  await settle();
  expect(values.get('relay-voice-smoothing')).toBe('0');
  expect(active()).toEqual([false, false]);
});

it('defaults to on and can switch even if storage is blocked', async () => {
  const blocked = () => {
    throw Error('private storage');
  };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
  const { output, addModule } = await setup();
  const { useVoiceStore } = await import('@/stores/voice');
  output.initOutput({ forgetSpeaker: vi.fn() });
  expect(useVoiceStore.getState().voiceSmoothing).toBe(true);
  output.setVoiceSmoothing(false);
  expect(useVoiceStore.getState().voiceSmoothing).toBe(false);
  output.attachRemoteAudio('a', track(), '0', null, 'voice');
  expect(addModule).not.toHaveBeenCalled();
});
