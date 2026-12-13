import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectVoicePath } from './voice-smoothing';

class NodeStub {
  edges = new Set<NodeStub>();
  connect(target: NodeStub) {
    this.edges.add(target);
    return target;
  }
  disconnect(target?: NodeStub) {
    if (target) {
      if (!this.edges.delete(target)) throw Error('missing edge');
    } else this.edges.clear();
  }
}

class Gain extends NodeStub {
  gain = {
    value: 1,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
  };
}

class Processor extends NodeStub {
  onprocessorerror: (() => void) | null = null;
  port = { postMessage: vi.fn() };
}

function setup() {
  let load!: () => void;
  const ready = new Promise<void>((resolve) => {
    load = resolve;
  });
  const addModule = vi.fn(() => ready);
  const ctx = {
    currentTime: 0,
    sampleRate: 48000,
    audioWorklet: { addModule },
    createGain: () => new Gain(),
  };
  const voice = () => {
    const source = new NodeStub();
    const destination = new Gain();
    const path = connectVoicePath(
      ctx as unknown as AudioContext,
      source as unknown as AudioNode,
      destination as unknown as GainNode,
    );
    const direct = () => {
      expect(source.edges.size).toBe(1);
      const [dry] = source.edges;
      expect(dry).toBeInstanceOf(Gain);
      expect(dry.edges).toEqual(new Set([destination]));
      expect((dry as Gain).gain.value).toBe(1);
    };
    return { source, destination, path, direct };
  };
  const advance = async (ms = 30) => {
    ctx.currentTime += ms / 1000;
    await vi.advanceTimersByTimeAsync(ms);
  };
  return {
    ctx,
    voice,
    advance,
    addModule,
    load: async () => {
      load();
      await advance(0);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioWorkletNode', Processor);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shares registration but fades each voice once and removes the unused branch', async () => {
  const { voice, addModule, load, advance } = setup();
  const a = voice(),
    b = voice();
  for (const v of [a, b]) {
    v.path.setEnabled(true);
    v.direct();
  }
  expect(addModule).toHaveBeenCalledTimes(1);
  await load();
  const [dry, processor] = [...a.source.edges] as [Gain, Processor];
  const [wet] = [...processor.edges] as Gain[];
  expect(dry.gain.setValueAtTime).toHaveBeenCalledWith(1, 0.002);
  expect(wet.gain.setValueAtTime).toHaveBeenCalledWith(0, 0.002);
  expect(dry.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 0.012);
  expect(wet.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 0.012);
  await advance();
  expect([...a.source.edges]).toEqual([processor]);
  expect(wet.edges.has(a.destination)).toBe(true);
  expect(b.source.edges.has(processor)).toBe(false);
  a.path.setEnabled(false);
  await advance(5);
  a.path.setEnabled(true);
  await advance();
  expect([...a.source.edges]).toEqual([processor]);
  a.path.setEnabled(false);
  await advance();
  a.direct();
  expect(processor.edges.size).toBe(0);
});

it('ignores late loads after disable or dispose, then allows a fresh enable', async () => {
  const { voice, load, advance } = setup();
  const a = voice(),
    b = voice();
  a.path.setEnabled(true);
  b.path.setEnabled(true);
  a.path.setEnabled(false);
  b.path.dispose();
  b.path.dispose();
  await load();
  a.direct();
  expect(b.source.edges.size).toBe(0);
  a.path.setEnabled(true);
  await advance(0);
  await advance();
  expect([...a.source.edges][0]).toBeInstanceOf(Processor);
  a.path.dispose();
  expect(a.source.edges.size).toBe(0);
});

it.each(['unsupported', 'blocked', 'constructor', 'processor'])(
  'keeps a single direct route on %s failure',
  async (failure) => {
    const { voice, ctx, addModule, load, advance } = setup();
    const v = voice();
    if (failure === 'unsupported') Reflect.deleteProperty(ctx, 'audioWorklet');
    if (failure === 'blocked') addModule.mockRejectedValueOnce(Error('blocked'));
    if (failure === 'constructor')
      vi.stubGlobal(
        'AudioWorkletNode',
        class {
          constructor() {
            throw Error('failed');
          }
        },
      );
    v.path.setEnabled(true);
    await load();
    await advance();
    if (failure === 'processor') {
      const [node] = [...v.source.edges] as Processor[];
      node.onprocessorerror!();
    }
    v.direct();
    if (failure === 'blocked') {
      v.path.setEnabled(false);
      v.path.setEnabled(true);
      await advance(0);
      await advance();
      expect(addModule).toHaveBeenCalledTimes(2);
      expect([...v.source.edges][0]).toBeInstanceOf(Processor);
    }
  },
);
