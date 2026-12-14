// AudioWorklet-процессор для НАТИВНОГО звука демонстрации (десктоп на Windows).
//
// Зачем: в оболочке Tauri звук экрана снимается нативно (WASAPI process-loopback
// с ИСКЛЮЧЕНИЕМ процесса relay — см. clients/desktop/src-tauri/src/screen_audio.rs),
// поэтому в захват НЕ попадает то, что играет сам relay (голоса собеседников). Rust
// шлёт PCM-кадры в web-UI, lib/voice/desktop-screen-audio.ts складывает их сюда через
// port.postMessage, а этот процессор проигрывает их ровным потоком в
// MediaStreamAudioDestinationNode → получаем настоящий MediaStreamTrack для WebRTC.
//
// Курсоры и размер буфера — в аудиокадрах. Внутри кадра один сэмпл
// для старой оболочки или пара L/R для стерео, уже в частоте AudioContext.
class ScreenAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channels = options?.processorOptions?.channels === 2 ? 2 : 1;
    // ~1 c при 48 кГц — с запасом гасит джиттер IPC, но не копит заметную задержку.
    this.capacity = 48000;
    this.buffer = new Float32Array(this.capacity * this.channels);
    this.read = 0;
    this.write = 0;
    this.size = 0;
    this.port.onmessage = (e) => {
      const chunk = e.data;
      if (!(chunk instanceof Float32Array) || chunk.length % this.channels !== 0) return;
      this.push(chunk);
    };
  }

  push(chunk) {
    for (let i = 0; i < chunk.length; i += this.channels) {
      if (this.size === this.capacity) {
        // Переполнение (потребитель отстаёт) — двигаем чтение, роняем старейший
        // кадр целиком, иначе левый и правый каналы поменяются местами.
        this.read = (this.read + 1) % this.capacity;
        this.size--;
      }
      const offset = this.write * this.channels;
      this.buffer[offset] = chunk[i];
      if (this.channels === 2) this.buffer[offset + 1] = chunk[i + 1];
      this.write = (this.write + 1) % this.capacity;
      this.size++;
    }
  }

  process(_inputs, outputs) {
    const left = outputs[0][0];
    const right = outputs[0][1];
    if (!left) return true;
    const frames = Math.min(left.length, this.size);
    for (let i = 0; i < frames; i++) {
      const offset = this.read * this.channels;
      left[i] = this.buffer[offset];
      if (right) right[i] = this.channels === 2 ? this.buffer[offset + 1] : left[i];
      this.read = (this.read + 1) % this.capacity;
    }
    this.size -= frames;
    left.fill(0, frames);
    right?.fill(0, frames);
    return true; // держим процессор живым, пока узел не отключат
  }
}

registerProcessor('screen-audio-processor', ScreenAudioProcessor);
