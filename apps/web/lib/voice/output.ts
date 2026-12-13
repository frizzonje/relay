'use client';

import { toast } from 'sonner';
import { getSfx } from '@/lib/sfx';
import { tx as msg } from '@/lib/i18n';
import { useVoiceStore } from '@/stores/voice';
import { diag } from '@/lib/voice/diag';
import { connectVoicePath } from './voice-smoothing';
import { roleOf, setTileScreenAudio, tileOf } from '@/lib/voice/tiles';
import { readStored, writeStored } from '@/lib/storage';

let vadBuf: Uint8Array<ArrayBuffer> | null = null;

// ─────────────────────────────────────────────────────────────────────────
// Микшер входящего звука (Web Audio): независимая громкость голоса и
// демонстрации каждого собеседника. Каждую входящую аудиодорожку гоним через
// собственный GainNode → destination; чужой <video> при этом заглушён (muted),
// чтобы звук не игрался дважды.
//
// Роль сообщает транспорт. Сглаживание работает только на микрофонах,
// перед ручным усилением. Анализаторы получают исходный сигнал.
//
// Плюс держим на каждого пира скрытый muted-<audio> с его потоком: без привязки
// дорожки к media-элементу WebAudio-граф на части Chrome/Safari молчит. Громкость
// 0–3 (1 = 100%).
// ─────────────────────────────────────────────────────────────────────────

interface RemoteAudioEntry {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode; // ответвление от source для детекта «говорит сейчас»
  track: MediaStreamTrack;
  role: 'voice' | 'screen';
  path: ReturnType<typeof connectVoicePath> | null;
  dispose(): void;
}

interface PeerAudio {
  entries: Map<string, RemoteAudioEntry>; // ключ — mid (или роль до назначения mid)
  sink: HTMLAudioElement; // скрытый muted-приёмник: «прокачивает» дорожки
  micGain: GainNode | null; // вычисляемые ссылки для setPeerVolume/setPeerScreenVolume
  screenGain: GainNode | null;
}

let audioCtx: AudioContext | null = null;
let masterGain: GainNode | null = null;
let speakersOn = true;
const SMOOTHING_KEY = 'relay-voice-smoothing';
const SPEAKER_KEY = 'relay-speaker-id';

const peerAudio = new Map<string, PeerAudio>();

/**
 * Размер окна анализатора — один на весь звонок: и на голоса собеседников, и
 * на свой микрофон. 512 отсчётов при 48 кГц это ~10 мс, ровно тот масштаб, на
 * котором слышно начало слова.
 */
export const ANALYSER_FFT_SIZE = 512;

/**
 * Что микшеру нужно от того, чем он не владеет.
 */
export interface OutputSurroundings {
  /** Собеседник ушёл совсем — забыть, когда он в последний раз говорил. */
  forgetSpeaker(peerId: string): void;
}

let around: OutputSurroundings = { forgetSpeaker: () => {} };

export function initOutput(surroundings: OutputSurroundings): void {
  around = surroundings;
  applyVoiceSmoothing(readStored(SMOOTHING_KEY) !== '0');
}

/**
 * Корень графа Web Audio. Он тут не потому, что микшер главнее захвата, а
 * потому, что мастер-громкость («глушилка») живёт ровно здесь: контекст и
 * узел, который её держит, создаются одной строкой и порознь не бывают.
 * Микрофону нужен тот же контекст — он его и спрашивает.
 */
export function getAudioCtx(): AudioContext {
  if (!audioCtx) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new Ctor();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = speakersOn ? 1 : 0;
    masterGain.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') void audioCtx.resume();
  return audioCtx;
}

/**
 * Принудительно возобновляет звук после жеста пользователя. Браузер мог
 * заблокировать автоплей (особенно Safari/iOS) — тогда AudioContext висит в
 * `suspended`, и весь входящий звук уходит в тишину, хотя медиа течёт. Дёргается
 * из кнопки разблокировки (AudioUnlock) — только там есть нужный жест.
 */
export function resumeVoiceAudio() {
  if (audioCtx && audioCtx.state === 'suspended') void audioCtx.resume();
  peerAudio.forEach((pa) => void pa.sink.play().catch(() => {}));
}

// Скрытый muted-приёмник на пира гарантирует «прокачку» входящих аудиодорожек
// (иначе WebAudio-граф на части браузеров молчит). Поток у всех дорожек пира
// один (sender'ы добавлены с общим localStream) — достаточно одного элемента.
function ensurePeerAudio(peerId: string, stream: MediaStream | null): PeerAudio {
  let pa = peerAudio.get(peerId);
  if (!pa) {
    const sink = document.createElement('audio');
    sink.muted = true; // звук слышно через WebAudio; элемент лишь «прокачивает» дорожку
    sink.autoplay = true;
    sink.setAttribute('playsinline', '');
    sink.style.display = 'none';
    if (stream) sink.srcObject = stream;
    document.body.appendChild(sink);
    const savedSpeaker = readStored(SPEAKER_KEY);
    if (savedSpeaker) {
      const s = sink as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof s.setSinkId === 'function') void s.setSinkId(savedSpeaker).catch(() => {});
    }
    void sink.play().catch(() => {});
    pa = { entries: new Map(), sink, micGain: null, screenGain: null };
    peerAudio.set(peerId, pa);
  } else if (stream && pa.sink.srcObject !== stream) {
    pa.sink.srcObject = stream;
    void pa.sink.play().catch(() => {});
  }
  return pa;
}

export function setVoiceSmoothing(on: boolean) {
  writeStored(SMOOTHING_KEY, on ? '1' : '0');
  applyVoiceSmoothing(on);
}

function applyVoiceSmoothing(on: boolean) {
  useVoiceStore.getState().setVoiceSmoothing(on);
  for (const pa of peerAudio.values()) {
    for (const entry of pa.entries.values()) entry.path?.setEnabled(on);
  }
}

function refreshGains(peerId: string, pa: PeerAudio) {
  pa.micGain = null;
  pa.screenGain = null;
  for (const entry of pa.entries.values()) {
    if (entry.role === 'screen') pa.screenGain = entry.gain;
    else pa.micGain = entry.gain;
  }
  recomputeScreenAudioIcon(peerId);
}

// Иконку громкости трансляции показываем, пока жива незаглушённая дорожка демонстрации.
function recomputeScreenAudioIcon(peerId: string) {
  const pa = peerAudio.get(peerId);
  const screen = pa && [...pa.entries.values()].find((e) => e.role === 'screen');
  setTileScreenAudio(peerId, !!screen && !screen.track.muted && screen.track.readyState === 'live');
}

export function attachRemoteAudio(
  peerId: string,
  track: MediaStreamTrack,
  slot: string | null,
  stream: MediaStream | null,
  role: 'voice' | 'screen',
) {
  // Слушателя не подключаем к микшеру вовсе. В прямых звонках сервера между
  // нами нет, и «он не вправе говорить» здесь держится только на этой строчке:
  // клиент у гостя свой, дорожку он может собрать любую — а звучать она будет
  // ровно там, где её примут. Не примем.
  if (roleOf(peerId)?.listen) {
    diag('listener audio dropped', peerId);
    return;
  }
  const ctx = getAudioCtx();
  const pa = ensurePeerAudio(peerId, stream);
  const key = slot ?? `role-${role}`;
  pa.entries.get(key)?.dispose();

  const source = ctx.createMediaStreamSource(new MediaStream([track]));
  const gain = ctx.createGain();
  const tile = tileOf(peerId);
  gain.gain.value = (role === 'voice' ? tile?.volume : tile?.screenVolume) ?? 1;
  const path = role === 'voice' ? connectVoicePath(ctx, source, gain) : null;
  if (path) path.setEnabled(useVoiceStore.getState().voiceSmoothing);
  else source.connect(gain);
  gain.connect(masterGain ?? ctx.destination);

  const analyser = ctx.createAnalyser();
  analyser.fftSize = ANALYSER_FFT_SIZE;
  source.connect(analyser);

  const refreshIcon = () => recomputeScreenAudioIcon(peerId);
  function ended() {
    if (peerAudio.get(peerId) !== pa || pa.entries.get(key) !== entry) return;
    entry.dispose();
    pa.entries.delete(key);
    refreshGains(peerId, pa);
  }

  const entry: RemoteAudioEntry = {
    source,
    gain,
    analyser,
    track,
    role,
    path,
    dispose() {
      track.removeEventListener('ended', ended);
      track.removeEventListener('mute', refreshIcon);
      track.removeEventListener('unmute', refreshIcon);
      path?.dispose();
      source.disconnect();
      analyser.disconnect();
      gain.disconnect();
    },
  };
  pa.entries.set(key, entry);
  track.addEventListener('ended', ended);
  track.addEventListener('mute', refreshIcon);
  track.addEventListener('unmute', refreshIcon);
  refreshGains(peerId, pa);
}

/**
 * Снять узлы микшера у одной дорожки собеседника (SFU закрывает producer'ы
 * поштучно, и `ended` при этом не приходит). Плитка и остальные дорожки живут.
 */
export function detachRemoteAudio(peerId: string, track: MediaStreamTrack) {
  const pa = peerAudio.get(peerId);
  if (!pa) return;
  for (const [key, entry] of pa.entries) {
    if (entry.track !== track) continue;
    entry.dispose();
    pa.entries.delete(key);
  }
  refreshGains(peerId, pa);
}

export function cleanupPeerAudio(peerId: string) {
  const pa = peerAudio.get(peerId);
  if (!pa) return;
  pa.entries.forEach((entry) => entry.dispose());
  pa.entries.clear();
  pa.sink.srcObject = null;
  pa.sink.remove();
  peerAudio.delete(peerId);
  around.forgetSpeaker(peerId);
}

/** Обновляет список устройств вывода (audiooutput) и текущий выбор в сторе. */
async function refreshSpeakerInfo() {
  const store = useVoiceStore.getState();
  const saved = readStored(SPEAKER_KEY);
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const speakers = devices.filter((d) => d.kind === 'audiooutput');
    store.setSpeakers(speakers);
    const current = saved ? speakers.find((d) => d.deviceId === saved) : null;
    store.setCurrentSpeaker(saved, current?.label ?? '');
  } catch {
    /* enumerateDevices недоступен */
    store.setCurrentSpeaker(saved, '');
  }
}

/** Перечитать список устройств вывода (для UI). */
export function refreshSpeakers() {
  void refreshSpeakerInfo();
}

/**
 * Переключает устройство вывода звука для всех входящих аудиопотоков и sfx.
 * Сохраняет выбор в localStorage — применяется к новым синкам автоматически.
 */
export async function setSpeaker(deviceId: string) {
  writeStored(SPEAKER_KEY, deviceId);

  type SinkEl = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
  type SinkCtx = AudioContext & { setSinkId?: (id: string) => Promise<void> };

  peerAudio.forEach((pa) => {
    const s = pa.sink as SinkEl;
    if (typeof s.setSinkId === 'function') void s.setSinkId(deviceId).catch(() => {});
  });

  if (audioCtx) {
    const c = audioCtx as SinkCtx;
    if (typeof c.setSinkId === 'function') void c.setSinkId(deviceId).catch(() => {});
  }

  getSfx().setSinkId(deviceId);

  await refreshSpeakerInfo();
  const { currentSpeakerLabel } = useVoiceStore.getState();
  toast(
    msg('voice.toast.speakerSwitched', {
      device: currentSpeakerLabel || msg('voice.toast.speakerSwitched.fallback'),
    }),
  );
}

/** Снимаем микшер целиком: узлы Web Audio и скрытые приёмники всех собеседников. */
export function teardownPeerAudio() {
  for (const id of peerAudio.keys()) cleanupPeerAudio(id);
}

/** Включён ли звук. Глушилка выключает и микрофон — но это решает дирижёр. */
export function isSpeakersOn(): boolean {
  return speakersOn;
}

/**
 * Мастер-громкость: 0 или 1. «Глушилка» целиком — это ещё и погасший микрофон
 * и sfx, но здесь только та её часть, которой владеет микшер.
 */
export function setSpeakersOn(on: boolean): void {
  speakersOn = on;
  useVoiceStore.getState().setSpeakersOn(on);
  if (masterGain) masterGain.gain.value = on ? 1 : 0;
}

/** Применить громкость к живому узлу собеседника. Плитка помнит, микшер играет. */
export function setPeerGain(peerId: string, kind: 'voice' | 'screen', value: number): void {
  const pa = peerAudio.get(peerId);
  const gain = kind === 'voice' ? pa?.micGain : pa?.screenGain;
  if (gain) gain.gain.value = value;
}

/**
 * Анализаторы голосовых дорожек собеседников — по ним зажигается обводка
 * «говорит сейчас». Звук демонстрации сюда не попадает: фильм не говорит.
 */
export function peerVoiceAnalysers(): [string, AnalyserNode | undefined][] {
  return [...peerAudio].map(([peerId, pa]) => [
    peerId,
    [...pa.entries.values()].find((e) => e.role === 'voice')?.analyser,
  ]);
}

/** Перечитать устройства вывода — зовётся, когда доступ к устройствам выдан. */
export function refreshOutputDevices(): void {
  void refreshSpeakerInfo();
}

// RMS-уровень (0..1) по временной форме сигнала анализатора.
export function analyserRms(an: AnalyserNode): number {
  if (!vadBuf || vadBuf.length !== an.fftSize) vadBuf = new Uint8Array(new ArrayBuffer(an.fftSize));
  an.getByteTimeDomainData(vadBuf);
  let sum = 0;
  for (let i = 0; i < vadBuf.length; i++) {
    const v = (vadBuf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / vadBuf.length);
}
