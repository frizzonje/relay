import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

interface Processor {
  port: { onmessage(e: { data: Float32Array }): void };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

type ProcessorConstructor = new (options: { processorOptions?: { channels: number } }) => Processor;

// Загружаем тот же скрипт, что AudioContext в WebView2, без копии алгоритма в тесте.
const source = readFileSync(
  new URL('../../public/screen-audio-worklet.js', import.meta.url),
  'utf8',
);
const processors = new Map<string, ProcessorConstructor>();
runInNewContext(source, {
  Float32Array,
  AudioWorkletProcessor: class {
    port = {};
  },
  registerProcessor: (name: string, ctor: ProcessorConstructor) => processors.set(name, ctor),
});

function worklet(channels?: number) {
  const ScreenAudio = processors.get('screen-audio-processor')!;
  const processor = new ScreenAudio(channels ? { processorOptions: { channels } } : {});
  return {
    send: (data: Float32Array) => processor.port.onmessage({ data }),
    read(frames: number) {
      const left = new Float32Array(frames).fill(NaN);
      const right = new Float32Array(frames).fill(NaN);
      expect(processor.process([], [[left, right]])).toBe(true);
      return [left, right];
    },
  };
}

describe('воспроизведение звука демонстрации', () => {
  it('20 мс стерео идут раздельно, после 960 кадров наступает тишина', () => {
    const player = worklet(2);
    const pcm = new Float32Array(1920);
    pcm.set([0.5, 0, 0, -0.5]);
    pcm.set([1, -1], 1918);
    player.send(pcm);
    const [left, right] = player.read(128);
    expect(Array.from(left.slice(0, 3))).toEqual([0.5, 0, 0]);
    expect(Array.from(right.slice(0, 3))).toEqual([0, -0.5, 0]);
    const [tailL, tailR] = player.read(834);
    expect(Array.from(tailL.slice(-3))).toEqual([1, 0, 0]);
    expect(Array.from(tailR.slice(-3))).toEqual([-1, 0, 0]);
  });

  it.each([undefined, 1])('моно при channels=%s идёт 20 мс на оба выхода', (channels) => {
    const player = worklet(channels);
    const mono = new Float32Array(960);
    mono[959] = 0.5;
    player.send(mono);
    const [left, right] = player.read(961);
    expect(Array.from(left.slice(-3))).toEqual([0, 0.5, 0]);
    expect(right).toEqual(left);
  });

  it('при переполнении отбрасывает старейшие кадры целиком', () => {
    const player = worklet(2);
    const full = new Float32Array(48000 * 2);
    full.set([1, 1, 0.25, -0.5]);
    player.send(full);
    player.send(new Float32Array([0.5, -0.25]));
    const [left, right] = player.read(48000);
    expect([left[0], right[0]]).toEqual([0.25, -0.5]);
    expect([left[47999], right[47999]]).toEqual([0.5, -0.25]);
  });

  it('не принимает повреждённый пакет с неполной парой', () => {
    const player = worklet(2);
    player.send(new Float32Array([1, 1, 1]));
    player.send(new Float32Array([0.25, -0.5]));
    const [left, right] = player.read(2);
    expect(Array.from(left)).toEqual([0.25, 0]);
    expect(Array.from(right)).toEqual([-0.5, 0]);
  });
});
