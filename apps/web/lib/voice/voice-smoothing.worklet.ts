import { createVoiceDynamics } from './voice-dynamics';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class VoiceSmoothing extends AudioWorkletProcessor {
  private readonly dynamics = createVoiceDynamics(sampleRate);
  private running = true;

  constructor() {
    super();
    // Пустой вход бывает и у живой дорожки. Завершаемся только при снятии узла.
    this.port.onmessage = () => {
      this.running = false;
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    if (!this.running) return false;
    const out = outputs[0][0];
    // Web Audio обнуляет выход перед каждым вызовом. На паузе выводим хвост.
    this.dynamics.process(inputs[0]?.[0] ?? out, out);
    return true;
  }
}

registerProcessor('relay-voice-smoothing', VoiceSmoothing);
