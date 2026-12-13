const registrations = new WeakMap<AudioContext, Promise<void>>();
const fadeSeconds = 0.01;

function register(ctx: AudioContext) {
  let pending = registrations.get(ctx);
  if (!pending) {
    pending = ctx.audioWorklet.addModule('/voice-smoothing-worklet.js');
    registrations.set(ctx, pending);
    pending.catch(() => registrations.delete(ctx));
  }
  return pending;
}

/** Обе ветки заканчиваются перед ползунком собеседника, в том числе при отказе. */
export function connectVoicePath(ctx: AudioContext, source: AudioNode, destination: GainNode) {
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  wet.gain.value = 0;
  source.connect(dry).connect(destination);
  let direct = true;
  let processor: AudioWorkletNode | null = null;
  let disposed = false;
  let enabled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start = 0;
  let from = 0;
  let target = 0;

  function removeProcessor() {
    if (!processor) return;
    processor.onprocessorerror = null;
    processor.port.postMessage('stop');
    source.disconnect(processor);
    processor.disconnect();
    wet.disconnect();
    processor = null;
  }

  function ensureDirect() {
    if (!direct) source.connect(dry);
    direct = true;
  }

  function fallback() {
    clearTimeout(timer);
    enabled = false;
    ensureDirect();
    dry.gain.cancelScheduledValues(ctx.currentTime);
    dry.gain.value = 1;
    wet.gain.cancelScheduledValues(ctx.currentTime);
    wet.gain.value = 0;
    from = target = 0;
    removeProcessor();
  }

  function fade(on: boolean, delay = 0) {
    clearTimeout(timer);
    const now = ctx.currentTime;
    // Повторный клик может застать предыдущий переход в любой точке.
    const progress = Math.min(1, Math.max(0, (now - start) / fadeSeconds));
    from += (target - from) * progress;
    target = on ? 1 : 0;
    start = now + delay;
    const end = start + fadeSeconds;
    ensureDirect();
    for (const gain of [dry.gain, wet.gain]) {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain === wet.gain ? from : 1 - from, start);
      gain.linearRampToValueAtTime(gain === wet.gain ? target : 1 - target, end);
    }
    function finish() {
      // В suspended время контекста стоит, а таймеры продолжают идти.
      if (ctx.currentTime < end) {
        timer = setTimeout(finish, ctx.state === 'suspended' ? 100 : 10);
      } else if (on) {
        source.disconnect(dry);
        direct = false;
      } else removeProcessor();
    }
    timer = setTimeout(finish, (delay + fadeSeconds) * 1000);
  }

  async function enable() {
    try {
      await register(ctx);
      if (disposed || !enabled || processor) return;
      const node = new AudioWorkletNode(ctx, 'relay-voice-smoothing', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      node.onprocessorerror = () => {
        if (processor === node) fallback();
      };
      source.connect(node);
      processor = node;
      node.connect(wet).connect(destination);
      fade(true, Math.round(ctx.sampleRate * 0.002) / ctx.sampleRate);
    } catch {
      if (!disposed && enabled) fallback();
    }
  }

  return {
    setEnabled(on: boolean) {
      if (disposed || enabled === on) return;
      enabled = on;
      if (processor) fade(on);
      else if (on && ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') void enable();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      removeProcessor();
      if (direct) source.disconnect(dry);
      dry.disconnect();
    },
  };
}
