import { compress, compressorState } from '@audio/dynamics-compressor';
import { latency, limiterLine } from '@audio/dynamics-limiter';

const curve = {
  threshold: -25,
  ratio: 5,
  knee: 5,
  upThreshold: null,
  upRatio: 2,
  upKnee: 6,
  upRange: 12,
};

// Один экземпляр на микрофон. Детектор и задержка лимитера переживают границы блоков.
export function createVoiceDynamics(sampleRate: number) {
  const state = compressorState(3, 75, sampleRate, 'rms', Math.round(sampleRate * 0.005));
  const options = { sampleRate, lookahead: 2, truePeak: false };
  const line = limiterLine(
    options,
    Float64Array.of(10 ** (-13 / 20), Math.exp(-1 / (0.045 * sampleRate))),
  );
  return {
    latencySamples: latency(options),
    process(input: Float32Array, output: Float32Array) {
      compress(input, output, state, curve, 1, 0);
      line.run(output, output);
    },
  };
}
