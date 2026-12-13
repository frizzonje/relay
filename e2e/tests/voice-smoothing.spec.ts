import { expect } from '@playwright/test';
import { test } from '../fixtures/stand';

test('worklet preserves quiet audio with 96 samples of delay and limits peaks', async ({
  page,
}) => {
  await page.goto('/login');
  const result = await page.evaluate(async () => {
    const ctx = new OfflineAudioContext(1, 48000, 48000);
    await ctx.audioWorklet.addModule('/voice-smoothing-worklet.js');
    const node = new AudioWorkletNode(ctx, 'relay-voice-smoothing');
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 24000, 48000);
    const samples = source.buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++)
      samples[i] = 0.01 * Math.cos((2 * Math.PI * 200 * i) / 48000);
    samples[12000] = 1;
    samples[23999] = 0.01;
    source.connect(node).connect(ctx.destination);
    source.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    let peak = 0;
    for (const x of out) peak = Math.max(peak, Math.abs(x));
    return {
      delay: out.findIndex((x) => x !== 0),
      quiet: out[96],
      peak: 20 * Math.log10(peak),
      tail: out[23999 + 96],
    };
  });
  expect(result.delay).toBe(96);
  expect(result.quiet).toBeCloseTo(0.01, 5);
  expect(result.tail).toBeGreaterThan(0);
  expect(result.peak).toBeLessThanOrEqual(-12.99);
  expect(result.peak).toBeGreaterThanOrEqual(-13.01);
});
