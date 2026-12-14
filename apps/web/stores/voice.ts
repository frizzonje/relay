import { create } from 'zustand';
import type { VoicePresence } from '@relay/shared';
import type { MessageKey, Vars } from '@/lib/i18n/translate';
import { DEFAULT_SETUP, type ScreenMode, type ScreenSetup } from '@/lib/voice/screen-profile';

/**
 * Статус подключения хранится ключом словаря, а не готовой фразой: текст
 * собирает тот, кто рисует, — на языке, который выбран сейчас. Заодно статус
 * снова можно сравнивать (`status?.key === '…'`), не угадывая по подстроке.
 */
export type VoiceStatus = { key: MessageKey; vars?: Vars } | null;

/**
 * Реактивная «витрина» голосового канала. Вся императивная механика mesh-WebRTC
 * (RTCPeerConnection, MediaStream, sender'ы, perfect negotiation) живёт в
 * `lib/voice/index.ts`; сюда менеджер выкладывает лишь то, что нужно для отрисовки
 * React-компонентами (плитки, состояние кнопок, состав голосовых каналов,
 * фокус-режим).
 */
export interface VoiceTile {
  /** 'local' для своей плитки, иначе socket-id собеседника. */
  id: string;
  name: string;
  /** Медиапоток (у себя — localStream, у собеседников — e.streams[0]). */
  stream: MediaStream | null;
  /** Подпись статуса: '' | 'соединение…' | 'переподключение…' | 'резервный канал…'. */
  state: MessageKey | '';
  isLocal: boolean;
  /**
   * В видеослоте плитки — демонстрация экрана, а не камера. У себя ставится при
   * старте/остановке показа, у собеседников приходит с `media-update`. Такую
   * плитку не зеркалим и показываем кадр целиком (object-contain): обрезать
   * чужой рабочий стол по краям нельзя.
   */
  screen: boolean;
  /**
   * Достоверное состояние видео: true — камера/экран активны, false — отключены.
   * Для своей плитки обновляется локально при старте/остановке.
   * Для чужих — приходит через socket `media-update` от собеседника.
   * undefined — состояние пока неизвестно (до первого сигнала).
   */
  videoOn?: boolean;
  /**
   * Громкость голоса (микрофона) собеседника, 0–2 (1 = 100%). Применяется
   * к GainNode в lib/voice/output.ts. У своей плитки не используется.
   */
  volume?: number;
  /** Громкость звука демонстрации экрана собеседника, 0–2 (1 = 100%). */
  screenVolume?: number;
  /**
   * У собеседника есть живая аудиодорожка демонстрации экрана — показываем
   * иконку громкости трансляции на плитке.
   */
  hasScreenAudio?: boolean;
  /**
   * Трансляция собеседника: `offered` — он показывает экран, а мы не смотрим
   * (поток к нам не идёт, на плитке кнопка «Смотреть»); `watching` — смотрим.
   * В SFU ждём подтверждения (starting), отказ можно повторить (unsupported, failed).
   * Нет поля — трансляции нет. Так и через медиасервер, и в прямом канале.
   */
  watch?: 'offered' | 'starting' | 'watching' | 'unsupported' | 'failed';
  /** Своя плитка трансляции: что реально уходит (в прямом канале — сумма по зрителям). */
  send?: TileSend;
  /**
   * Качество связи с собеседником (per-peer getStats): grade для «палочек» +
   * сырые метрики для тултипа. undefined — пока не измерено / своя плитка.
   */
  net?: TileNet;
  /**
   * Отпечаток ключа владельца плитки — его лицо (см. lib/identicon). Приезжает
   * с presence и потому может опоздать: плитку заводит транспорт, а роли и
   * отпечатки — сигналинг. У гостя по инвайту отпечатка нет вовсе: ключа ему
   * не выдавали, и лица у него не будет — только имя.
   */
  fingerprint?: string;
  /** Собеседник пришёл по инвайт-ссылке (его можно выгнать — см. kickGuest). */
  guest?: boolean;
  /** Гость-слушатель: слышит канал, но своего медиа не отдаёт (канал под паролем). */
  listen?: boolean;
}

/**
 * Что реально уходит со своей трансляции — плашка на своей плитке экрана. Не
 * заявка профиля, а факт из `getStats`: если движок урезал кадр или кадры,
 * человек должен это видеть, а не верить надписи в настройках.
 */
export interface TileSend {
  height: number;
  fps: number | null;
  /** Исходящий битрейт трансляции (все слои), кбит/с; null — нет базы. */
  kbps: number | null;
  codec: string | null;
  /** Признак энергоэффективности кодировщика (powerEfficientEncoder). Устройство неизвестно. */
  hardware: boolean | null;
  /** Что режет трансляцию прямо сейчас. */
  limit: UplinkStatus;
  /** Отправлять некому (в прямом канале никто не смотрит) — не уходит ничего. */
  idle?: boolean;
}

/**
 * Качество связи с собеседником, снятое с getStats (`updatePeerQuality` в
 * lib/voice/{mesh,sfu}/metrics.ts).
 * Метрики округлены на стороне менеджера, чтобы плитка не перерисовывалась на
 * каждый микроскачок float.
 */
export interface TileNet {
  /** Класс качества для сигнальных палочек (4/3/2/1 деление). */
  grade: 'strong' | 'good' | 'weak' | 'bad';
  /** Round-trip time, мс (null — пока не измерен). */
  rttMs: number | null;
  /** Потери пакетов за последний интервал, % (null — нет базовой точки). */
  lossPct: number | null;
  /** Джиттер входящего аудио, мс (null — нет данных). */
  jitterMs: number | null;
  /**
   * Путь медиа: true — через TURN-реле (выбранная candidate-pair опирается на
   * relay-кандидат), false — напрямую (host/srflx), null — пока не определён.
   * Реле всегда добавляет задержку — объясняет высокий пинг «на ровном месте».
   */
  relay?: boolean | null;
  /** Исходящий к собеседнику битрейт (аудио+видео), кбит/с; null — нет базы. */
  sendKbps?: number | null;
  /** Входящий от собеседника битрейт (аудио+видео), кбит/с; null — нет базы. */
  recvKbps?: number | null;
  /** Разрешение входящего видео, напр. «1280×720» (null — видео нет). */
  videoRes?: string | null;
  /** Кадры/с входящего видео (null — видео нет). */
  fps?: number | null;
  /** Кодек входящего видео, напр. «VP8» / «H264» (null — видео нет). */
  codec?: string | null;
  /**
   * Каким транспортом пришли эти цифры. 'p2p' (по умолчанию) — всё меряно до
   * собеседника; 'sfu' — до медиасервера, и часть строк тултипа осмысленно
   * пуста: своего исходящего «к нему» больше нет, он общий на всех.
   */
  via?: 'p2p' | 'sfu';
  /**
   * Слой simulcast, который реально доехал (только SFU): 0 — экономный,
   * 2 — исходный. Не заявка клиента, а факт от сервера (`layerschange`).
   */
  layer?: number | null;
}

/**
 * Здоровье СВОЕГО аплинка (getStats outbound-rtp.qualityLimitationReason,
 * худшее по всем пирам). В mesh именно исходящий канал чаще всего узкое место, а
 * per-peer метрики «net» отражают только ВХОДЯЩее от собеседников. 'ok' — всё в
 * норме; 'bandwidth' — не хватает канала (кодек режет битрейт); 'cpu' — не тянет
 * машина. Показываем предупреждением на своей плитке.
 */
export type UplinkStatus = 'ok' | 'cpu' | 'bandwidth';

export type { ScreenMode } from '@/lib/voice/screen-profile';

/** Состояние панели «Голос подключён» (обновляется при замере пинга). */
export interface VoicePing {
  /** Идёт установка связи / замер — показываем подпись с многоточием. */
  waiting: boolean;
  /** RTT в мс, когда измерен (иначе null). */
  ms: number | null;
  /** Класс окраски пинга по порогам 80/200 мс. */
  grade: 'good' | 'mid' | 'bad' | null;
  /** Текст-подпись для режима ожидания. */
  label: MessageKey | '';
}

interface VoiceState {
  tiles: VoiceTile[];
  micOn: boolean;
  camOn: boolean;
  screenOn: boolean;
  screenMode: ScreenMode;
  /** Разрешение и кадры трансляции под каждый режим (вкладка «Трансляция»). */
  screenSetups: Record<ScreenMode, ScreenSetup>;
  /**
   * Каким путём идёт звонок: через медиасервер или напрямую. У трансляции
   * потолки разные, и тумблер в панели показывает реальные цифры.
   */
  callVia: 'sfu' | 'p2p' | null;
  /** Статус подключения для шапки/панели голоса (см. VoiceStatus). */
  status: VoiceStatus;
  presence: VoicePresence;
  /** Свой socket-id — чтобы пометить себя «(вы)» в составе каналов. */
  myId: string | null;
  ping: VoicePing;
  /** Плитка, развёрнутая в «театр-режим» (или null). */
  focusedId: string | null;
  /** Id плиток, чей владелец сейчас говорит (для обводки-индикации). */
  speakingIds: string[];
  /** Список доступных микрофонов (audioinput) — наполняется после выдачи доступа. */
  mics: MediaDeviceInfo[];
  /** deviceId активного микрофона (или null, пока не в звонке). */
  currentMicId: string | null;
  /** Человекочитаемое имя активного микрофона (метка устройства). */
  currentMicLabel: string;
  /** Порог срабатывания микрофона, 0–1 (0 = гейт выключен, слышно всегда). */
  micThreshold: number;
  /** Все звуки сайта включены (false = глобальный мут: и пиры, и sfx). */
  speakersOn: boolean;
  voiceSmoothing: boolean;
  /** Список доступных устройств воспроизведения (audiooutput). */
  speakers: MediaDeviceInfo[];
  /** deviceId выбранного устройства вывода (null = системный дефолт). */
  currentSpeakerId: string | null;
  /** Человекочитаемое имя выбранного устройства вывода. */
  currentSpeakerLabel: string;
  /** Список доступных камер (videoinput). */
  cameras: MediaDeviceInfo[];
  /** deviceId выбранной камеры (или null — устройство по умолчанию). */
  currentCamId: string | null;
  /** Человекочитаемое имя выбранной камеры. */
  currentCamLabel: string;
  /** Аппаратное шумоподавление микрофона (getUserMedia constraint). */
  noiseSuppression: boolean;
  /** Автоусиление микрофона (getUserMedia constraint). */
  autoGain: boolean;
  /** Режим Push-to-talk: микрофон открыт, только пока удерживается пробел. */
  pushToTalk: boolean;
  /** Здоровье своего аплинка (см. UplinkStatus) — предупреждение на своей плитке. */
  uplink: UplinkStatus;
  /**
   * Мы сами — слушатель: пришли по инвайту в канал закрытого сервера. Слышим
   * всех, но своего медиа не отдаём, поэтому кнопок микрофона/камеры/экрана в
   * панели нет вовсе — они бы обещали то, чего не будет.
   */
  listenOnly: boolean;
  /** Нас выгнали из эфира — гостевая сцена показывает это вместо формы входа. */
  kicked: boolean;
  /**
   * Дверь не приняла инвайт этой страницы: подпись не сошлась (пароль сменили,
   * ссылку подделали). Проверяет её api — у страницы ключа нет.
   */
  inviteRefused: boolean;

  setTiles: (tiles: VoiceTile[]) => void;
  setMedia: (
    m: Partial<Pick<VoiceState, 'micOn' | 'camOn' | 'screenOn' | 'screenMode' | 'screenSetups'>>,
  ) => void;
  setStatus: (status: VoiceStatus) => void;
  setCallVia: (via: 'sfu' | 'p2p' | null) => void;
  setPresence: (presence: VoicePresence) => void;
  setMyId: (id: string | null) => void;
  setPing: (ping: VoicePing) => void;
  setFocus: (id: string | null) => void;
  setSpeakingIds: (ids: string[]) => void;
  setMics: (mics: MediaDeviceInfo[]) => void;
  setCurrentMic: (id: string | null, label: string) => void;
  setMicThreshold: (v: number) => void;
  setSpeakersOn: (v: boolean) => void;
  setVoiceSmoothing: (on: boolean) => void;
  setSpeakers: (speakers: MediaDeviceInfo[]) => void;
  setCurrentSpeaker: (id: string | null, label: string) => void;
  setCameras: (cameras: MediaDeviceInfo[]) => void;
  setCurrentCamera: (id: string | null, label: string) => void;
  setNoiseSuppression: (v: boolean) => void;
  setAutoGain: (v: boolean) => void;
  setPushToTalk: (v: boolean) => void;
  setUplink: (v: UplinkStatus) => void;
  setListenOnly: (v: boolean) => void;
  setKicked: (v: boolean) => void;
}

export const useVoiceStore = create<VoiceState>((set) => ({
  tiles: [],
  micOn: true,
  camOn: false,
  screenOn: false,
  screenMode: 'quality',
  screenSetups: { ...DEFAULT_SETUP },
  callVia: null,
  status: null,
  presence: {},
  myId: null,
  ping: { waiting: true, ms: null, grade: null, label: '' },
  focusedId: null,
  speakingIds: [],
  mics: [],
  currentMicId: null,
  currentMicLabel: '',
  micThreshold: 0,
  speakersOn: true,
  voiceSmoothing: true,
  speakers: [],
  currentSpeakerId: null,
  currentSpeakerLabel: '',
  cameras: [],
  currentCamId: null,
  currentCamLabel: '',
  noiseSuppression: true,
  autoGain: true,
  pushToTalk: false,
  uplink: 'ok',
  listenOnly: false,
  kicked: false,
  inviteRefused: false,

  setTiles: (tiles) => set({ tiles }),
  setMedia: (m) => set(m),
  setStatus: (status) => set({ status }),
  setCallVia: (callVia) => set({ callVia }),
  setPresence: (presence) => set({ presence }),
  setMyId: (id) => set({ myId: id }),
  setPing: (ping) => set({ ping }),
  setFocus: (id) => set({ focusedId: id }),
  setSpeakingIds: (ids) => set({ speakingIds: ids }),
  setMics: (mics) => set({ mics }),
  setCurrentMic: (id, label) => set({ currentMicId: id, currentMicLabel: label }),
  setMicThreshold: (v) => set({ micThreshold: v }),
  setSpeakersOn: (v) => set({ speakersOn: v }),
  setVoiceSmoothing: (on) => set({ voiceSmoothing: on }),
  setSpeakers: (speakers) => set({ speakers }),
  setCurrentSpeaker: (id, label) => set({ currentSpeakerId: id, currentSpeakerLabel: label }),
  setCameras: (cameras) => set({ cameras }),
  setCurrentCamera: (id, label) => set({ currentCamId: id, currentCamLabel: label }),
  setNoiseSuppression: (v) => set({ noiseSuppression: v }),
  setAutoGain: (v) => set({ autoGain: v }),
  setPushToTalk: (v) => set({ pushToTalk: v }),
  setUplink: (v) => set({ uplink: v }),
  setListenOnly: (v) => set({ listenOnly: v }),
  setKicked: (v) => set({ kicked: v }),
}));
