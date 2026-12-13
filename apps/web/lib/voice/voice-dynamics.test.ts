import compressor from '@audio/dynamics-compressor';
import limiter from '@audio/dynamics-limiter';
import { expect, it } from 'vitest';
import { createVoiceDynamics } from './voice-dynamics';

function tone(rate: number, peak: number) {
  return Float32Array.from(
    { length: rate / 2 },
    (_, i) => 10 ** (peak / 20) * Math.sin((2 * Math.PI * 200 * i) / rate),
  );
}

function maxAbs(values: Float32Array) {
  let max = 0;
  for (const x of values) max = Math.max(max, Math.abs(x));
  return max;
}

function maxAbsDiff(a: Float32Array, b: Float32Array) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

function renderBlocks(
  dsp: ReturnType<typeof createVoiceDynamics>,
  input: Float32Array,
  size: number,
  delay: number,
) {
  const length = input.length + delay;
  const padded = new Float32Array(Math.ceil(length / size) * size);
  padded.set(input);
  const out = new Float32Array(padded.length);
  for (let i = 0; i < out.length; i += size) {
    dsp.process(padded.subarray(i, i + size), out.subarray(i, i + size));
  }
  expect(maxAbsDiff(input, padded)).toBe(0);
  return out.subarray(0, length);
}

it.each([44100, 48000])('matches balanced offline render at %i Hz', (sampleRate) => {
  const quiet = tone(sampleRate, -35);
  const input = new Float32Array(quiet.length * 3);
  input.set(quiet);
  input.set(tone(sampleRate, -2), quiet.length);
  input.set(quiet, quiet.length * 2);
  input.set([1.2, -1.2], 127);
  input[input.length - 1] = 0.1;
  const reference = limiter(
    compressor(input, {
      sampleRate,
      threshold: -25,
      ratio: 5,
      knee: 5,
      attack: 3,
      release: 75,
      detector: 'rms',
      rmsWindow: Math.round(sampleRate * 0.005),
      makeup: 0,
      depth: 1,
      upThreshold: null,
    }),
    { sampleRate, ceiling: -13, lookahead: 2, release: 45, truePeak: false },
  );
  for (const size of [64, 128, 256]) {
    const dsp = createVoiceDynamics(sampleRate);
    const delay = sampleRate === 48000 ? 96 : 88;
    const out = renderBlocks(dsp, input, size, delay);
    expect(dsp.latencySamples).toBe(delay);
    expect(out.slice(0, delay)).toEqual(new Float32Array(delay));
    expect(out.length).toBe(input.length + delay);
    expect(maxAbsDiff(out.subarray(delay), reference)).toBeLessThan(1e-6);
    expect(maxAbs(out)).toBeLessThanOrEqual(10 ** (-13 / 20) + 1e-6);
  }
});

it('keeps silence silent', () => {
  const out = new Float32Array(128).fill(1);
  createVoiceDynamics(48000).process(new Float32Array(128), out);
  expect(maxAbs(out)).toBe(0);
});

it('keeps a quiet voice intact while another participant shouts', () => {
  const quiet = createVoiceDynamics(48000);
  const loud = createVoiceDynamics(48000);
  const input = tone(48000, -35);
  const shout = tone(48000, -2);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 128) {
    const block = out.subarray(i, i + 128);
    loud.process(shout.subarray(i, i + 128), block);
    quiet.process(input.subarray(i, i + 128), block);
  }
  expect(maxAbsDiff(out.subarray(96), input.subarray(0, -96))).toBeLessThan(1e-6);
});
