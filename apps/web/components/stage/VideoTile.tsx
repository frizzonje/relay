'use client';

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { avatarGradient } from '@/lib/avatar';
import { Identicon } from '@/components/ui/Identicon';
import {
  clearFocus,
  toggleFocus,
  kickGuest,
  setPeerVolume,
  setPeerScreenVolume,
  reportTileView,
  unwatchStream,
  watchStream,
} from '@/lib/voice';
import { useAudioUnlockStore } from '@/stores/audio-unlock';
import { useVoiceStore, type TileNet, type TileSend, type VoiceTile } from '@/stores/voice';
import { useDismiss } from '@/lib/use-dismiss';
import { useLocale, useT } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';

// WebKit (Safari/WKWebView) до сих пор отдаёт Fullscreen API только под
// webkit-префиксом — держим необязательные варианты рядом со стандартными.
type FsElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};
type FsDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

// Сколько держим «шторку» проводов из демонстрации, прежде чем сами вернуть
// зрителя в сетку. Меньше секунды читается как рывок, больше двух — как зависший
// экран; полторы секунды хватает прочитать строку и понять, что происходит.
const OUTRO_MS = 1600;

// Поля по краям кадра считаем заметными от 4% расхождения пропорций — ниже это
// уже мера погрешности округления, а не «чёрные полосы».
const LETTERBOX_TOLERANCE = 0.04;

// Сколько размер плитки трансляции должен простоять, прежде чем по нему сменят слой.
const VIEW_SETTLE_MS = 300;

// Отсчёт начинается после подтверждения resume, только на видимой плитке.
const FIRST_FRAME_MS = 12_000;

// Выше 200% ползунок физически «тормозит»: 200 единиц драга дают только 100%
// прироста (вместо 1:1) — тот же путь мышкой требует вдвое больше усилия,
// а итоговая громкость применяется как есть, без урезания усиления.
const RESIST_FROM = 200;
const RAW_MAX = 400; // 200 (1:1) + 200 (2:1) → значение доходит до 300%

function pctToRaw(pct: number): number {
  return pct <= RESIST_FROM ? pct : RESIST_FROM + (pct - RESIST_FROM) * 2;
}

function rawToPct(raw: number): number {
  return raw <= RESIST_FROM ? raw : RESIST_FROM + (raw - RESIST_FROM) / 2;
}

/** Ползунок громкости 0–300% (1 = 100%). Усиление выше 100% — за счёт Web Audio. */
function VolumeSlider({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
}) {
  const pct = Math.round(value * 100);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-xs font-semibold text-white">
        <span>{label}</span>
        <span className={cn('tabular-nums', pct === 0 ? 'text-danger' : 'text-text-muted')}>
          {pct}%
        </span>
      </div>
      <input
        type="range"
        min={0}
        max={RAW_MAX}
        step={1}
        value={pctToRaw(pct)}
        aria-label={label}
        onChange={(e) => onChange(rawToPct(Number(e.target.value)) / 100)}
        className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-white/15 accent-accent"
      />
    </div>
  );
}

// Сколько палочек «горит» и каким тоном — по классу качества связи.
const NET_ACTIVE: Record<TileNet['grade'], number> = { strong: 4, good: 3, weak: 2, bad: 1 };
const NET_TONE: Record<TileNet['grade'], string> = {
  strong: 'bg-ok',
  good: 'bg-ok',
  weak: 'bg-warn',
  bad: 'bg-danger',
};
const NET_LABEL: Record<TileNet['grade'], MessageKey> = {
  strong: 'net.grade.strong',
  good: 'net.grade.good',
  weak: 'net.grade.weak',
  bad: 'net.grade.bad',
};

// Короткая подпись пилюли аплинка + разъяснение в title (на своей плитке).
const UPLINK_PILL: Record<'cpu' | 'bandwidth', { short: MessageKey; title: MessageKey }> = {
  bandwidth: { short: 'uplink.bandwidth.short', title: 'uplink.bandwidth.title' },
  cpu: { short: 'uplink.cpu.short', title: 'uplink.cpu.title' },
};

// Слой simulcast, который реально доехал (только режим медиасервера): мелкой
// плитке отдают экономный, крупной — исходный. См. lib/voice/sfu/subscribe.ts.
const LAYER_LABEL: Record<number, MessageKey> = {
  0: 'net.layer.low',
  1: 'net.layer.mid',
  2: 'net.layer.high',
};

/**
 * Индикатор качества связи с собеседником — четыре нарастающие «палочки» в чипе
 * имени (как в Discord). Горящих палочек — по grade, цвет — зелёный/янтарь/красный.
 * Наведение раскрывает тултип с сырыми метриками (пинг, потери, джиттер), которые
 * снимает активный транспорт: mesh — до собеседника, SFU — до медиасервера.
 */
function SignalBars({ net }: { net: TileNet }) {
  const t = useT();
  const active = NET_ACTIVE[net.grade];
  const tone = NET_TONE[net.grade];
  return (
    <span
      className="group/net relative -ml-0.5 inline-flex h-3.5 items-end gap-[2px]"
      role="img"
      aria-label={t(net.relay ? 'net.aria.relayed' : 'net.aria', {
        grade: t(NET_LABEL[net.grade]),
      })}
    >
      {[0, 1, 2, 3].map((i) => (
        <span
          key={i}
          className={cn(
            'w-[3px] rounded-[1.5px] transition-colors duration-300',
            i < active ? tone : 'bg-white/25',
          )}
          style={{ height: `${5 + i * 3}px` }}
        />
      ))}

      {/* Реле-метка: прямой путь — норма, поэтому помечаем только заметный случай
          (через TURN) — маленькая янтарная «R». Полная строка — в тултипе ниже. */}
      {net.relay && (
        <span
          className="ml-0.5 grid h-3.5 w-3.5 place-items-center self-center rounded-[3px] bg-warn/20 text-[9px] font-bold leading-none text-warn"
          aria-hidden
        >
          R
        </span>
      )}

      {/* Тултип со статами — над палочками, по наведению. Открывается вправо от
          палочек (left-0), чтобы не упираться в левый край плитки (overflow-hidden). */}
      <span className="pointer-events-none absolute bottom-[calc(100%+8px)] left-0 z-[8] w-max origin-bottom-left scale-95 rounded-lg border border-white/10 bg-bg-elev/95 px-2.5 py-2 text-left opacity-0 shadow-[0_10px_30px_rgba(0,0,0,0.6)] backdrop-blur transition-[opacity,transform] duration-150 group-hover/net:scale-100 group-hover/net:opacity-100">
        <span className="mb-1 flex items-center gap-1.5 text-[12px] font-bold text-white">
          <span className={cn('h-2 w-2 rounded-full', tone)} />
          {t('net.title', { grade: t(NET_LABEL[net.grade]) })}
        </span>
        <span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-text-muted">
          <span>{t('net.ping')}</span>
          <span className="text-right text-white">
            {net.rttMs != null ? t('net.ms', { ms: net.rttMs }) : '—'}
          </span>
          <span>{t('net.loss')}</span>
          <span className="text-right text-white">
            {net.lossPct != null ? `${net.lossPct}%` : '—'}
          </span>
          <span>{t('net.jitter')}</span>
          <span className="text-right text-white">
            {net.jitterMs != null ? t('net.ms', { ms: net.jitterMs }) : '—'}
          </span>
          <span>{t('net.route')}</span>
          <span className="text-right text-white">
            {net.via === 'sfu'
              ? t('net.route.sfu')
              : net.relay == null
                ? '—'
                : t(net.relay ? 'net.route.relay' : 'net.route.direct')}
          </span>
          <span>{t('net.bitrate')}</span>
          <span className="text-right text-white">
            {/* В режиме медиасервера исходящий «к нему» не существует: своё
                медиа уходит один раз на сервер, общее на всех. */}
            {net.via === 'sfu'
              ? net.recvKbps != null
                ? t('net.kbps', { value: `↓${net.recvKbps}` })
                : '—'
              : net.recvKbps != null || net.sendKbps != null
                ? t('net.kbps', {
                    value: `↓${net.recvKbps ?? '—'} ↑${net.sendKbps ?? '—'}`,
                  })
                : '—'}
          </span>
          {net.via === 'sfu' && net.layer != null && (
            <>
              <span>{t('net.layer')}</span>
              <span className="text-right text-white">
                {LAYER_LABEL[net.layer] ? t(LAYER_LABEL[net.layer]) : net.layer}
              </span>
            </>
          )}
          {net.videoRes && (
            <>
              <span>{t('net.video')}</span>
              <span className="text-right text-white">
                {net.videoRes}
                {net.fps != null ? ` · ${net.fps}fps` : ''}
              </span>
            </>
          )}
          {net.codec && (
            <>
              <span>{t('net.codec')}</span>
              <span className="text-right text-white">{net.codec}</span>
            </>
          )}
        </span>
      </span>
    </span>
  );
}

/**
 * Заливка полей кадра. Показывая картинку целиком (object-contain), мы получаем
 * чёрные поля везде, где пропорции кадра и плитки разошлись — на мониторе 21:9
 * обычная демонстрация 16:9 висит в пустоте почти на треть ширины. Вместо пустоты
 * кладём под кадр его же размытое продолжение: снимаем крошечное превью (160×90)
 * пять раз в секунду и растягиваем на всю плитку. Стоит это как иконка — рисуем
 * с того же <video>, лишнего декодирования нет.
 */
function AmbientWash({ videoRef }: { videoRef: React.RefObject<HTMLVideoElement | null> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const draw = () => {
      const video = videoRef.current;
      // HAVE_CURRENT_DATA: раньше кадра нет и drawImage нарисует пустоту.
      // Про свёрнутую вкладку не думаем: там таймеры и так придушены браузером,
      // а лишняя проверка на document.hidden уже оставляла заливку пустой в
      // окружениях, где вкладка «скрыта», но кадр всё равно видно.
      if (!video || video.readyState < 2) return;
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      } catch {
        /* кадр ещё не готов — возьмём следующий тик */
      }
    };

    draw();
    const id = window.setInterval(draw, 200);
    return () => window.clearInterval(id);
  }, [videoRef]);

  return (
    <canvas
      ref={canvasRef}
      width={160}
      height={90}
      aria-hidden
      // scale-110 — чтобы размытие не показало собственный край канвы. washIn
      // (globals.css) проявляет заливку; после анимации остаётся базовый opacity-50.
      className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-50 blur-[44px] motion-safe:animate-[washIn_400ms_ease-out]"
    />
  );
}

type CoverPhase = 'offered' | 'loading' | 'unsupported' | 'failed';

// Живой трек ещё не означает, что декодер показал кадр. Привязываем
// подтверждение к дорожке и попытке, не требуя движения на статичном экране.
function useStreamCover(
  { id, watch, stream, state, isLocal }: VoiceTile,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  track: MediaStreamTrack | null,
  hidden: boolean,
) {
  const active = !isLocal && (watch === 'starting' || watch === 'watching');
  const [presented, setPresented] = useState<MediaStreamTrack | null>(null);
  const [timeout, setTimeoutFailure] = useState<{ track: MediaStreamTrack | null } | null>(null);

  useEffect(() => {
    // unwatch снимает дорожку. Сохраняем отказ на оставшейся обложке offered.
    if (!watch || watch === 'starting' || (track && track !== timeout?.track))
      setTimeoutFailure(null);
  }, [watch, track, timeout]);

  useEffect(() => {
    const video = videoRef.current;
    setPresented(null);
    if (!video || !active || !track || !stream?.getVideoTracks().includes(track)) return;
    let cancelled = false;
    const frame = () => {
      if (!cancelled && video.srcObject === stream) setPresented(track);
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const handle = video.requestVideoFrameCallback(frame);
      return () => {
        cancelled = true;
        video.cancelVideoFrameCallback?.(handle);
      };
    }
    const loaded = () => {
      if (video.videoWidth > 0) frame();
    };
    video.addEventListener('loadeddata', loaded);
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) loaded();
    return () => video.removeEventListener('loadeddata', loaded);
  }, [active, videoRef, stream, track]);

  const waiting = active && (!track || presented !== track);
  useEffect(() => {
    if (!waiting || watch !== 'watching' || hidden || state || timeout) return;
    let timer: number | undefined;
    const restart = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      timer = window.setTimeout(() => {
        setTimeoutFailure({ track });
        unwatchStream(id);
      }, FIRST_FRAME_MS);
    };
    restart();
    document.addEventListener('visibilitychange', restart);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', restart);
    };
  }, [id, watch, waiting, hidden, state, timeout, track]);

  let phase: CoverPhase | null = null;
  if (!isLocal && watch) {
    if (timeout) phase = 'failed';
    else if (waiting) phase = 'loading';
    else if (watch !== 'watching' && watch !== 'starting') phase = watch;
  }

  function start() {
    setTimeoutFailure(null);
    watchStream(id);
  }
  return { active, phase, start };
}

function StreamCover({
  tile,
  phase,
  start,
}: {
  tile: VoiceTile;
  phase: CoverPhase;
  start: () => void;
}) {
  const t = useT();
  const loading = phase === 'loading';
  const failure = phase === 'unsupported' || phase === 'failed';

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      // Уходит мягче, чем приходит: под ней проявляется первый кадр.
      exit={{ opacity: 0, transition: { duration: 0.45, ease: 'easeOut' } }}
      transition={{ duration: 0.25 }}
      // Под чипом имени и кнопками плитки (они ниже по разметке, слой тот же):
      // обложка подкладывается под них, а не гасит их.
      className="@container absolute inset-0 z-[2] flex items-center justify-center overflow-hidden bg-[radial-gradient(120%_110%_at_50%_0%,#2b2e34_0%,#18191d_55%,#0e0f11_100%)]"
    >
      <div aria-hidden className="stream-dots pointer-events-none absolute inset-0" />
      <div
        aria-hidden
        className="pointer-events-none absolute h-[70%] w-[50%] rounded-full bg-white/[0.06] blur-[60px]"
      />
      {loading && (
        <div
          aria-hidden
          className="stream-sweep pointer-events-none absolute inset-y-0 left-0 w-1/2"
        />
      )}

      <div
        className={cn(
          'relative flex flex-col items-center px-4 text-center @max-[18rem]:px-2',
          failure ? 'gap-2 @max-[18rem]:gap-1' : 'gap-5 @max-[18rem]:gap-3',
        )}
      >
        {/* На мелкой плитке аватар не влезает вместе с кнопкой — остаётся кнопка. */}
        {!failure && (
          <div className="relative @max-[18rem]:hidden">
            {loading && (
              <>
                <span
                  aria-hidden
                  className="absolute -inset-[7px] rounded-full border-[3px] border-white/10"
                />
                <span aria-hidden className="stream-spinner absolute -inset-[7px] rounded-full" />
              </>
            )}
            <div
              className={cn(
                'rounded-full shadow-[0_10px_30px_rgba(0,0,0,0.5)] ring-2 transition-[box-shadow] duration-300',
                loading ? 'ring-white/10' : 'ring-danger/80',
              )}
            >
              {tile.fingerprint ? (
                <Identicon fingerprint={tile.fingerprint} size={56} />
              ) : (
                <div
                  className="h-14 w-14 rounded-full"
                  style={{ background: avatarGradient(tile.name) }}
                />
              )}
            </div>
            {!loading && (
              <span className="absolute -bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-[5px] bg-danger px-1.5 py-px font-mono text-[9px] font-bold uppercase tracking-[0.14em] text-white shadow-[0_2px_8px_rgba(0,0,0,0.45)]">
                {t('tile.watch.live')}
              </span>
            )}
          </div>
        )}

        {failure && (
          <span
            role="alert"
            className="text-[13px] font-semibold leading-tight text-white/90 @max-[18rem]:text-[12px]"
          >
            {t(phase === 'unsupported' ? 'tile.watch.unsupported' : 'tile.watch.failed')}
          </span>
        )}
        {loading ? (
          <motion.div
            key="loading"
            role="status"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="flex max-w-[280px] flex-col items-center gap-1"
          >
            <span className="flex items-center gap-2 text-left text-[13px] @max-[18rem]:text-[12px] font-semibold text-white/90">
              {/* Аватара на мелкой плитке нет — колесо встаёт рядом с подписью. */}
              <span
                aria-hidden
                className="relative hidden h-4 w-4 shrink-0 rounded-full border-[3px] border-white/10 @max-[18rem]:inline-block"
              >
                <span className="stream-spinner absolute -inset-[3px] rounded-full" />
              </span>
              <span>
                {t('tile.watch.loading')}
                <span className="vp-dots inline-block w-[1.2em] text-left @max-[18rem]:hidden" />
              </span>
            </span>
          </motion.div>
        ) : (
          <motion.button
            key="watch"
            type="button"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.2 }}
            onClick={(e) => {
              e.stopPropagation();
              start();
            }}
            className="flex items-center gap-2 rounded-full bg-accent-strong py-2 pl-3.5 pr-[18px] @max-[18rem]:py-1.5 text-[13px] font-bold text-bg-app shadow-[0_8px_28px_rgba(0,0,0,0.5)] outline-none transition-[transform,filter] hover:scale-[1.04] hover:brightness-110 focus-visible:ring-2 focus-visible:ring-white/60 active:scale-[0.96]"
          >
            <Icon name={failure ? 'rotate-ccw' : 'play'} className="text-[14px]" />
            {t(failure ? 'tile.watch.retry' : 'tile.watch')}
          </motion.button>
        )}
      </div>
    </motion.div>
  );
}

/**
 * Плашка своей трансляции: что реально уходит зрителям — верхний слой как он
 * есть, а не как заказан. Урезал движок кадр или кадры (не тянет процессор,
 * узкий аплинк) — плашка желтеет, и это видно сразу, без захода в настройки.
 */
function SendBadge({ send }: { send: TileSend }) {
  const t = useT();
  const locale = useLocale();
  const limited = !send.idle && send.limit !== 'ok';
  const picture = send.idle
    ? t('tile.send.idle')
    : [send.height && `${send.height}p`, send.fps != null && t('tile.send.fps', { fps: send.fps })]
        .filter(Boolean)
        .join(' · ');
  const rate =
    !send.idle && send.kbps != null
      ? t('tile.send.mbps', {
          mbps: (send.kbps / 1000).toLocaleString(locale, {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
          }),
        })
      : null;
  const details = send.idle
    ? t('tile.send.idle.title')
    : [t('tile.send.title'), send.codec, send.limit !== 'ok' && t(UPLINK_PILL[send.limit].short)]
        .filter(Boolean)
        .join(' · ');

  return (
    <div className="group/send absolute right-2.5 top-2.5 z-[3]">
      <div
        role="img"
        tabIndex={0}
        aria-label={[details, picture, rate].filter(Boolean).join(' · ')}
        className={cn(
          'flex items-center gap-1.5 whitespace-nowrap rounded-[8px] bg-black/55 px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums outline-none backdrop-blur-[6px] focus-visible:ring-2 focus-visible:ring-white/60',
          limited ? 'text-warn' : 'text-text-muted',
        )}
      >
        <span
          className={cn(
            'h-1.5 w-1.5 rounded-full',
            !send.idle && 'motion-safe:animate-pulse',
            send.idle ? 'bg-text-faint' : limited ? 'bg-warn' : 'bg-danger',
          )}
        />
        <span>
          {picture}
          {rate && <span className="@max-[18rem]:hidden"> · {rate}</span>}
        </span>
      </div>
      <span
        role="tooltip"
        className="pointer-events-none absolute right-0 top-[calc(100%+8px)] w-max max-w-[min(240px,90cqw)] rounded-lg border border-white/10 bg-bg-elev/95 px-2.5 py-2 text-[12px] text-white opacity-0 shadow-lg backdrop-blur transition-opacity group-hover/send:opacity-100 group-focus-within/send:opacity-100"
      >
        {details}
      </span>
    </div>
  );
}

/**
 * Видеоплитка участника. Привязывает поток к <video srcObject>, сама следит
 * за треками (watchStream/updateTileMedia) — показывает видео или аватарку.
 * Кнопка-«развернуть» — настоящий Fullscreen API; клик по телу плитки —
 * театр-режим (фокус через стор).
 *
 * Крупный план и демонстрацию показываем кадром целиком, а поля по краям
 * закрашиваем его же размытым продолжением (AmbientWash) — иначе на мониторе
 * 21:9 картинка либо обрезается, либо висит в чёрной пустоте. Конец показа под
 * крупным планом не выкидывает зрителя рывком: сначала шторка с объяснением,
 * потом плитка сама уезжает обратно в сетку.
 */
/**
 * Плитка участника звонка.
 *
 * `memo` — по той же причине, что у строки чата: опрос качества связи идёт раз
 * в три секунды на каждого собеседника, и каждый замер подменял массив плиток
 * целиком — то есть перерисовывал всю сетку ради цифры на одной. Объекты плиток
 * в сторе личность сохраняют (меняется только та, что изменилась), поэтому
 * теперь перерисовывается ровно она.
 */
export const VideoTile = memo(function VideoTile({
  tile,
  focused,
  hidden,
}: {
  tile: VoiceTile;
  focused: boolean;
  hidden?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const tileRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Кнопка громкости трансляции: она сама переключает поповер, поэтому «клик
  // мимо» её не считает — иначе закрытие по mousedown и открытие по click гасят
  // друг друга, и повторный щелчок не закрывает меню.
  const volumeBtnRef = useRef<HTMLButtonElement>(null);
  // Шёл ли на плитке показ экрана к прошлой отрисовке — чтобы отличить его конец
  // от «камеры тут и не было».
  const wasScreen = useRef(false);
  const t = useT();
  const micOn = useVoiceStore((s) => s.micOn);
  // Мы сами слушатель: своя плитка тогда подписана наушниками, а не молчащим
  // микрофоном (выключать его было нечем).
  const listenOnly = useVoiceStore((s) => s.listenOnly);
  // Обводка «говорит сейчас»: булев селектор — плитка перерисуется только на
  // смене состояния, а не на каждый тик опроса уровня.
  const speaking = useVoiceStore((s) => s.speakingIds.includes(tile.id));
  // Здоровье своего аплинка — предупреждение показываем только на своей плитке.
  const uplink = useVoiceStore((s) => (tile.isLocal ? s.uplink : 'ok'));

  const [track, setTrack] = useState<MediaStreamTrack | null>(null);
  const [hasVideo, setHasVideo] = useState(false);
  // Разрешение живого видео («720p») — не переводится, поэтому держим отдельно
  // от ключа качества: подпись показывает его, если оно известно.
  const [videoRes, setVideoRes] = useState<string | null>(null);
  // Тег качества в углу плитки: разрешение живого видео («720p»), «видео» без
  // метрики размера, либо «аудио» когда камеры/экрана нет.
  const [quality, setQuality] = useState<MessageKey>('tile.quality.audio');
  const [isFs, setIsFs] = useState(false);
  // Запасной «полный экран» через CSS-оверлей: WKWebView (десктоп на macOS) не
  // отдаёт Fullscreen API на произвольный <div>, и нативный вызов там молча
  // отклоняется. Тогда разворачиваем плитку fixed-оверлеем на всё окно.
  const [cssFs, setCssFs] = useState(false);
  // Открытое меню громкости: 'voice' (ПКМ по плитке) | 'screen' (иконка снизу)
  const [menu, setMenu] = useState<'voice' | 'screen' | null>(null);
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 });
  const closeMenu = useCallback(() => setMenu(null), []);
  // Идут проводы из демонстрации: показ кончился, пока мы смотрели его крупно.
  const [outro, setOutro] = useState(false);
  // Пропорции живого кадра и самой плитки — по расхождению видно чёрные поля.
  const [videoAr, setVideoAr] = useState(0);
  const [boxAr, setBoxAr] = useState(0);

  // Своя плитка: videoOn — единственный источник истины (избегаем гонки с addtrack).
  // Чужая плитка: videoOn === false от сигнала перекрывает hasVideo (замёрзший кадр).
  const novideo = tile.isLocal ? tile.videoOn !== true : !hasVideo || tile.videoOn === false;
  // Полный экран любой природы (нативный API или CSS-фолбэк) против «крупного
  // плана» вообще — включая театр-режим внутри сцены.
  const fullscreen = isFs || cssFs;
  const immersive = focused || fullscreen;
  // Кадр показываем целиком, а не по размеру плитки: крупный план — потому что
  // ради него и разворачивали, демонстрацию — потому что обрезать чужой рабочий
  // стол по краям нельзя (на 21:9 «обрезка» съедает верх и низ картинки).
  const fitContain = immersive || tile.screen;
  // Поля есть только при object-contain и только если пропорции разошлись.
  const letterboxed =
    fitContain &&
    videoAr > 0 &&
    boxAr > 0 &&
    Math.abs(videoAr - boxAr) / boxAr > LETTERBOX_TOLERANCE;

  // Привязка потока + слежение за треками (watchStream/updateTileMedia)
  useEffect(() => {
    const video = videoRef.current;
    const stream = tile.stream;
    if (!video) return;

    if (stream && video.srcObject !== stream) {
      video.srcObject = stream;
      video.play().catch((err: unknown) => {
        // Отказы у play() разной природы, и путать их нельзя. Запрет
        // автовоспроизведения — это `NotAllowedError`, только он повод звать
        // человека нажать кнопку. `AbortError` же означает «загрузку прервала
        // следующая»: srcObject переприсвоили, пока play() ещё висел, — элемент
        // при этом продолжает играть новый поток. Показывать из-за него «браузер
        // заглушил звук» значит врать в лицо.
        if ((err as { name?: string })?.name !== 'NotAllowedError') return;
        // Отказ мог догнать плитку, которая уже показывает другой поток.
        if (!tile.isLocal && video.srcObject === stream) useAudioUnlockStore.getState().show();
      });
    }
    if (!stream) {
      // Поток ушёл — не держим его в элементе: иначе декодер жил бы дальше и
      // последний кадр оставался под заглушкой.
      video.srcObject = null;
      setTrack(null);
      setHasVideo(false);
      return;
    }

    const refresh = () => {
      const current = stream.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
      setTrack(current);
      const vt = current?.enabled && !current.muted ? current : null;
      setHasVideo(!!vt);
      const h = vt?.getSettings().height;
      setVideoRes(vt && h ? `${h}p` : null);
      setQuality(vt ? 'tile.quality.video' : 'tile.quality.audio');
    };
    // addEventListener вместо onX — не перебиваем обработчики lib/voice (onended и др.).
    // Дорожки живут дольше плитки (поток держит стор голоса), поэтому каждую
    // подписку запоминаем и снимаем в уборке.
    const TRACK_EVENTS = ['mute', 'unmute', 'ended'] as const;
    const watched = new Set<MediaStreamTrack>();
    const watchTrack = (t: MediaStreamTrack) => {
      if (watched.has(t)) return;
      watched.add(t);
      for (const name of TRACK_EVENTS) t.addEventListener(name, refresh);
    };
    stream.getTracks().forEach(watchTrack);

    const handleAddTrack = (e: MediaStreamTrackEvent) => {
      watchTrack(e.track);
      refresh();
    };
    stream.addEventListener('addtrack', handleAddTrack);
    stream.addEventListener('removetrack', refresh);
    // Дорожку мало получить — надо заметить, что по ней пошли кадры, иначе
    // `hasVideo` остаётся снимком, сделанным в момент привязки. Дорожка приходит
    // `muted` и снимает мут первым RTP, но одного события `unmute` мало: на
    // consumer'ах SFU оно живьём не приходило ни разу, и плитка так и висела с
    // аватаркой поверх идущего видео (входящий стрим при заходе в разговор).
    // Сам элемент об этом знает точно — метаданные, первый кадр и смена размера
    // означают, что декодер получил картинку; свойство `muted` к этому моменту
    // уже честное, даже если событие мы прозевали.
    video.addEventListener('loadedmetadata', refresh);
    video.addEventListener('playing', refresh);
    video.addEventListener('resize', refresh);
    refresh();

    return () => {
      for (const t of watched)
        for (const name of TRACK_EVENTS) t.removeEventListener(name, refresh);
      stream.removeEventListener('addtrack', handleAddTrack);
      stream.removeEventListener('removetrack', refresh);
      video.removeEventListener('loadedmetadata', refresh);
      video.removeEventListener('playing', refresh);
      video.removeEventListener('resize', refresh);
    };
  }, [tile.stream, tile.isLocal]);

  // Пропорции живого кадра: сначала из метаданных, дальше — на каждой смене
  // разрешения (у демонстрации оно скачет при смене окна и при адаптации к каналу).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const read = () =>
      setVideoAr(video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 0);
    read();
    video.addEventListener('loadedmetadata', read);
    video.addEventListener('resize', read);
    return () => {
      video.removeEventListener('loadedmetadata', read);
      video.removeEventListener('resize', read);
    };
  }, [tile.stream]);

  // Пропорции самой плитки — только пока кадр вписан целиком: в остальных
  // режимах полей не бывает, и наблюдатель зря будет дёргать ре-рендер.
  useEffect(() => {
    const el = tileRef.current;
    if (!fitContain || !el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      // Округляем: без этого каждый пиксель ресайза окна — новый ре-рендер.
      if (width > 0 && height > 0) setBoxAr(Math.round((width / height) * 100) / 100);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitContain]);

  const [collapsed, setCollapsed] = useState(false);
  const {
    active,
    phase: cover,
    start,
  } = useStreamCover(tile, videoRef, track, !!hidden || collapsed);

  // Невидимая плитка просит паузу, видимая — верхний слой. Отправляем
  // размер после анимации, но отсчёт первого кадра останавливаем сразу.
  useEffect(() => {
    const el = tileRef.current;
    if (!active || !el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const report = (cssHeight: number) => {
      setCollapsed(cssHeight === 0);
      if (timer) clearTimeout(timer);
      const px = Math.round(cssHeight * (window.devicePixelRatio || 1));
      timer = setTimeout(() => reportTileView(tile.id, px), VIEW_SETTLE_MS);
    };
    const ro = new ResizeObserver(([entry]) => report(entry.contentRect.height));
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [tile.id, active]);

  // Иконка кнопки полноэкранного режима отражает состояние. Слушаем и
  // webkit-префиксное событие — WebKit (Safari/WKWebView) шлёт его вместо
  // стандартного `fullscreenchange`.
  useEffect(() => {
    const onChange = () => {
      const d = document as FsDocument;
      const fsEl = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
      setIsFs(fsEl === tileRef.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  // CSS-полноэкран закрываем по Escape (нативный FS браузер гасит сам).
  useEffect(() => {
    if (!cssFs) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCssFs(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cssFs]);

  /** Вернуть плитку в сетку из любого крупного плана: FS, CSS-фолбэк, театр. */
  const leaveImmersive = useCallback(() => {
    setCssFs(false);
    const d = document as FsDocument;
    const el = tileRef.current;
    if (el && (d.fullscreenElement ?? d.webkitFullscreenElement) === el) {
      void (d.exitFullscreen ?? d.webkitExitFullscreen)?.call(d);
    }
    // Фокус глобальный: гасим только свой, чужой крупный план не трогаем.
    if (useVoiceStore.getState().focusedId === tile.id) clearFocus();
  }, [tile.id]);

  // Демонстрация кончилась, пока мы смотрели её крупно. Выкидывать зрителя в
  // сетку тем же кадром — резко: только что был экран во всю ширину, и вдруг
  // мелкая плитка с аватаркой. Поэтому сначала «шторка» с объяснением, а зум-аут
  // уже осмысленный — его ждут. Ловим именно переход показа true → false: если
  // плитку развернули уже после конца показа, провожать не из чего.
  useEffect(() => {
    if (tile.screen) {
      wasScreen.current = true;
      return;
    }
    if (!wasScreen.current) return;
    wasScreen.current = false;
    if (immersive) setOutro(true);
  }, [tile.screen, immersive]);

  useEffect(() => {
    if (!outro) return;
    const id = window.setTimeout(() => {
      setOutro(false);
      leaveImmersive();
    }, OUTRO_MS);
    return () => window.clearTimeout(id);
  }, [outro, leaveImmersive]);

  // Свернули руками (Escape, кнопка, клик по плитке) — шторке больше не за чем
  // следить, снимаем её сразу, без остатка отсчёта.
  useEffect(() => {
    if (!immersive) setOutro(false);
  }, [immersive]);

  // Меню громкости закрываем по щелчку мимо него и по Escape
  useDismiss(menu !== null, closeMenu, menuRef, volumeBtnRef);

  // ПКМ по чужой плитке — регулятор громкости голоса собеседника
  function onContextMenu(e: React.MouseEvent) {
    if (tile.isLocal) return; // у себя громкость не крутим
    e.preventDefault();
    const rect = tileRef.current?.getBoundingClientRect();
    if (!rect) return;
    // Прижимаем поповер к краям плитки, чтобы не уезжал за её пределы
    const x = Math.min(Math.max(e.clientX - rect.left, 8), Math.max(rect.width - 228, 8));
    const y = Math.min(Math.max(e.clientY - rect.top, 8), Math.max(rect.height - 80, 8));
    setMenuPos({ x, y });
    setMenu('voice');
  }

  function onExpand(e: React.MouseEvent) {
    e.stopPropagation(); // клик по кнопке не должен включать театр-режим
    const el = tileRef.current as FsElement | null;
    if (!el) return;
    const d = document as FsDocument;

    // Уже развёрнуто (нативно или CSS-оверлеем) — сворачиваем.
    if (cssFs) {
      setCssFs(false);
      return;
    }
    const nativeEl = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
    if (nativeEl === el) {
      // Отказ выйти значит, что полноэкранного режима уже нет, — делать нечего.
      Promise.resolve((d.exitFullscreen ?? d.webkitExitFullscreen)?.call(d)).catch(() => {});
      return;
    }

    // Пытаемся нативным Fullscreen API (webkit-префикс для Safari/WKWebView).
    // Если метода нет или промис отклонён (WKWebView на macOS) — CSS-оверлей.
    const request = el.requestFullscreen ?? el.webkitRequestFullscreen;
    if (!request) {
      setCssFs(true);
      return;
    }
    Promise.resolve(request.call(el)).catch(() => setCssFs(true));
  }

  return (
    <motion.div
      ref={tileRef}
      // layout — плавная перестройка сетки и «зум» в театр-режим (план §3.3,
      // заменяет CSS tilePop/tileZoom). Вход/выход пира — через AnimatePresence.
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      aria-hidden={hidden || undefined}
      style={hidden ? { display: 'none' } : undefined}
      transition={{
        layout: { type: 'spring', stiffness: 360, damping: 34 },
        opacity: { duration: 0.22 },
      }}
      onClick={() => toggleFocus(tile.id)}
      onContextMenu={onContextMenu}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          toggleFocus(tile.id);
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={t(focused ? 'tile.collapse' : 'tile.expand', { name: tile.name })}
      className={cn(
        '@container group relative aspect-video cursor-zoom-in overflow-hidden rounded-[11px] border border-line bg-media outline-none transition-[border-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-line-strong',
        // Своя плитка — чуть более светлая рамка (раздел 02 референса).
        tile.isLocal && !speaking && 'border-[1.5px] border-[rgba(215,219,224,0.35)]',
        // «Говорит сейчас» — обводка в наш зелёный (--color-ok, #46c17f) с мягким
        // свечением. ring даёт чёткий кант, shadow — ореол; Tailwind склеивает их
        // в один box-shadow.
        speaking && 'border-ok ring-2 ring-ok shadow-[0_0_16px_3px_rgba(70,193,127,0.45)]',
        focused && 'col-span-full row-span-full !aspect-auto h-full min-h-0 cursor-zoom-out',
        // CSS-полноэкран (фолбэк для WKWebView): плитка поверх всего окна.
        cssFs && 'fixed inset-0 z-[100] !m-0 h-screen w-screen !max-w-none !aspect-auto',
        // Во весь экран уезжает кадр, а не оформление: рамка, скругление и ободок
        // «говорит сейчас», растянутые на монитор целиком, выглядят мусором.
        fullscreen && 'cursor-zoom-out rounded-none border-none bg-black shadow-none ring-0',
      )}
    >
      {/* Подложка «без видео»: мягкое свечение + аватар в кольце с тихим «дыханием».
          Видна ТОЛЬКО когда нет живого видео — при видеосвязи её перекрывает
          <video> (object-cover), при демонстрации экрана/театре — кадр целиком и
          заливка полей поверх неё, плюс мы гасим её opacity синхронно с novideo.
          Поэтому ни видео, ни демонстрация не страдают. */}
      <div
        className={cn(
          'absolute inset-0 flex items-center justify-center overflow-hidden bg-[radial-gradient(125%_125%_at_50%_22%,#33363c_0%,#202227_46%,#121316_100%)] transition-opacity duration-300',
          novideo ? 'opacity-100' : 'opacity-0',
        )}
      >
        {/* мягкий холодный ореол за аватаром (нейтральная палитра relay) */}
        <div className="pointer-events-none absolute h-[58%] w-[58%] rounded-full bg-accent/10 blur-[55px]" />
        {/* Лицо ключа: кольцо и тень — здесь, а само поле живёт своей жизнью
            (см. lib/identicon). Отдельного «дыхания» ему не нужно: оно и так
            наплывает, а когда человек говорит — бьётся поясами. Гостю по
            инвайту ключа не выдавали, ему остаётся градиент по имени. */}
        <div className="relative rounded-full shadow-[0_10px_34px_rgba(0,0,0,0.55)] ring-2 ring-white/15">
          {tile.fingerprint ? (
            <Identicon fingerprint={tile.fingerprint} size={92} speaking={speaking} />
          ) : (
            <div
              className="h-[92px] w-[92px] rounded-full bg-cover bg-center motion-safe:animate-[avatarBreath_4.5s_ease-in-out_infinite]"
              style={{ background: avatarGradient(tile.name) }}
            />
          )}
        </div>
      </div>

      {/* Поля кадра заливаем его же размытым продолжением — но только когда они
          реально есть (кадр 16:9 на мониторе 21:9 и наоборот). */}
      {letterboxed && !novideo && <AmbientWash videoRef={videoRef} />}

      <video
        ref={videoRef}
        autoPlay
        playsInline
        // Заглушаем всегда: чужой звук идёт через микшер Web Audio (раздельная
        // громкость голоса/демонстрации), свой — не воспроизводим эхом.
        muted
        className={cn(
          'relative z-[1] block h-full w-full object-cover',
          tile.isLocal && !tile.screen && '-scale-x-100', // зеркалим себя, но не демонстрацию
          // Кадр целиком: крупный план и любая демонстрация — своя и чужая.
          // Прозрачный фон вместо чёрного — под полями лежит заливка.
          fitContain && 'object-contain',
          // Кадр уже погас, но плитка ещё крупная — под шторкой держим последний
          // кадр и мягко отводим его назад, чтобы зум-аут читался как движение.
          // Переход навешиваем вместе с самим отъездом: постоянный ломал бы
          // мгновенное «раззеркаливание» своей плитки на старте демонстрации.
          outro && 'scale-[0.98] opacity-70 transition-[transform,opacity] duration-500',
          novideo && !outro && 'invisible',
        )}
      />

      <AnimatePresence>
        {cover && !outro && (
          <StreamCover key="stream-cover" tile={tile} phase={cover} start={start} />
        )}
      </AnimatePresence>

      {/* Перестать смотреть — рядом с «во весь экран», тоже по наведению */}
      {active && cover !== 'failed' && (
        <button
          type="button"
          title={t('tile.unwatch')}
          aria-label={t('tile.unwatch')}
          onClick={(e) => {
            e.stopPropagation();
            unwatchStream(tile.id);
          }}
          className="absolute left-[48px] top-2.5 z-[4] grid h-[30px] w-[30px] place-items-center rounded-md bg-black/55 text-white opacity-0 transition group-hover:opacity-90 focus-visible:opacity-100 hover:!opacity-100 hover:!bg-black/85 active:scale-[0.88]"
        >
          <Icon name="eye-off" className="text-lg" />
        </button>
      )}

      {/* Кнопка «во весь экран» (видна при наведении) */}
      <button
        type="button"
        title={t(fullscreen ? 'tile.fullscreen.exit' : 'tile.fullscreen.enter')}
        aria-label={t(fullscreen ? 'tile.fullscreen.exit.aria' : 'tile.fullscreen.enter')}
        onClick={onExpand}
        className="absolute left-2.5 top-2.5 z-[4] grid h-[30px] w-[30px] place-items-center rounded-md bg-black/55 text-white opacity-0 transition group-hover:opacity-90 focus-visible:opacity-100 hover:!opacity-100 hover:!bg-black/85 active:scale-[0.88]"
      >
        <Icon name={fullscreen ? 'minimize-2' : 'maximize-2'} className="text-lg" />
      </button>

      {/* Статус соединения — либо тег разрешения в углу при видео. Тег «аудио»
          (нет камеры/экрана) не показываем — он лишний шум на голосовой плитке. */}
      {tile.state ? (
        <div className="absolute right-2.5 top-2.5 z-[2] rounded-[8px] bg-black/65 px-2.5 py-1 text-xs font-semibold text-text-dim backdrop-blur-[6px]">
          {t(tile.state)}
        </div>
      ) : tile.isLocal && tile.screen ? (
        tile.send && <SendBadge send={tile.send} />
      ) : !cover && quality !== 'tile.quality.audio' ? (
        <div className="absolute right-2.5 top-2.5 z-[2] rounded-[8px] bg-black/55 px-2 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-text-muted backdrop-blur-[6px]">
          {videoRes ?? t(quality)}
        </div>
      ) : null}

      {/* Чип имени + индикатор связи + микрофон (blur, раздел 02 референса) */}
      <div className="absolute bottom-2 left-2 z-[2] flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2.5 py-1 text-[13px] font-semibold text-white backdrop-blur-[6px]">
        {!tile.isLocal && tile.net && <SignalBars net={tile.net} />}
        {tile.name}
        {tile.isLocal && !micOn && !listenOnly && (
          <Icon name="mic-off" className="h-3.5 w-3.5 text-danger" />
        )}
        {/* Слушатель молчит не потому, что выключил микрофон, — говорить в этом
            канале ему нечем. Наушники вместо перечёркнутого микрофона: свою
            плитку узнаём по listenOnly, чужую — по флагу из presence. */}
        {(tile.listen || (tile.isLocal && listenOnly)) && (
          <Icon name="headphones" className="h-3.5 w-3.5 text-text-dim" title={t('tile.listen')} />
        )}
      </div>

      {/* Предупреждение о своём аплинке: в mesh исходящий канал — частое узкое
          место, а «палочки» показывают только входящее от собеседников. */}
      {tile.isLocal && !tile.screen && uplink !== 'ok' && (
        <div
          title={t(UPLINK_PILL[uplink].title)}
          className="absolute bottom-2 right-2 z-[3] flex items-center gap-1 rounded-[8px] bg-warn/90 px-2 py-1 text-[11px] font-bold text-black backdrop-blur-[6px]"
        >
          <span className="grid h-3.5 w-3.5 place-items-center rounded-full bg-black/25 text-[10px] leading-none text-black">
            !
          </span>
          {t(UPLINK_PILL[uplink].short)}
        </div>
      )}

      {/* Громкость звука демонстрации: иконка снизу справа, пока у пира идёт звук экрана */}
      {!tile.isLocal && tile.hasScreenAudio && (
        <button
          type="button"
          ref={volumeBtnRef}
          title={t('tile.screenAudio')}
          aria-label={t('tile.screenAudio.aria')}
          onClick={(e) => {
            e.stopPropagation();
            setMenu((m) => (m === 'screen' ? null : 'screen'));
          }}
          className={cn(
            // Видна сразу (не только по наведению) — иначе регулятор трансляции
            // легко не заметить; на hover/при открытом меню — ярче.
            'absolute bottom-2 right-2 z-[4] grid h-[30px] w-[30px] place-items-center rounded-md bg-black/65 text-white opacity-90 ring-1 ring-white/15 transition hover:!bg-black/85 hover:opacity-100 active:scale-[0.88]',
            menu === 'screen' && 'opacity-100 ring-accent',
            (tile.screenVolume ?? 1) === 0 && 'text-danger opacity-100',
          )}
        >
          <Icon
            name={(tile.screenVolume ?? 1) === 0 ? 'volume-x' : 'volume-2'}
            className="text-lg"
          />
        </button>
      )}

      {/* Поповер громкости: голос (ПКМ по плитке) либо звук трансляции (иконка) */}
      {menu && !tile.isLocal && (
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          style={menu === 'voice' ? { left: menuPos.x, top: menuPos.y } : { right: 8, bottom: 44 }}
          className="absolute z-[6] w-56 rounded-lg border border-white/10 bg-bg-elev/95 p-3 shadow-[0_12px_40px_rgba(0,0,0,0.6)] backdrop-blur"
        >
          {menu === 'voice' ? (
            <>
              <VolumeSlider
                label={t('tile.volume.voice')}
                value={tile.volume ?? 1}
                onChange={(v) => setPeerVolume(tile.id, v)}
              />
              {/* Гостя из этого же меню можно и выгнать: со сцены сайдбар не
                  виден (а на мобиле и подавно), и искать список участников,
                  когда надо прямо сейчас, — не то, чем стоит заниматься. */}
              {tile.guest && (
                <button
                  type="button"
                  onClick={() => {
                    closeMenu();
                    kickGuest(tile.id, tile.name);
                  }}
                  className="mt-2.5 flex w-full items-center gap-2 rounded-lg border-t border-line-strong px-1 pt-2.5 text-left text-[13px] font-semibold text-text-muted outline-none transition hover:text-danger focus-visible:text-danger"
                >
                  <Icon name="user-x" className="text-[15px]" />
                  {t('tile.kick')}
                </button>
              )}
            </>
          ) : (
            <VolumeSlider
              label={t('tile.volume.screen')}
              value={tile.screenVolume ?? 1}
              onChange={(v) => setPeerScreenVolume(tile.id, v)}
            />
          )}
        </div>
      )}

      {/* Проводы из демонстрации: показ кончился, а мы всё ещё во весь экран.
          Шторка накрывает погасший кадр (и заодно размывает подписи под собой),
          объясняет, что произошло, и полоской показывает, сколько осталось до
          возврата в сетку. Клик — вернуться сразу, не досматривая отсчёт. */}
      <AnimatePresence>
        {outro && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.28, ease: 'easeOut' }}
            onClick={(e) => {
              e.stopPropagation();
              setOutro(false);
              leaveImmersive();
            }}
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-[7] flex cursor-zoom-out flex-col items-center justify-center gap-3 bg-black/45 backdrop-blur-[10px]"
          >
            <motion.span
              initial={{ scale: 0.85, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ type: 'spring', stiffness: 340, damping: 24 }}
              className="grid h-12 w-12 place-items-center rounded-full bg-white/10 ring-1 ring-inset ring-white/15"
            >
              <Icon name="screen-share-off" className="text-[22px] text-text-header" />
            </motion.span>

            <div className="px-4 text-center">
              <p className="text-[15px] font-bold text-text-header">
                {t('tile.screenShare.ended')}
              </p>
              <p className="mt-0.5 text-[12px] text-text-muted">
                {tile.isLocal ? t('tile.outro.self') : t('tile.outro.peer', { name: tile.name })}
              </p>
            </div>

            {/* Полоска отсчёта: истекает ровно за OUTRO_MS — видно, что возврат
                произойдёт сам, и ждать нечего. */}
            <span className="h-[3px] w-24 overflow-hidden rounded-full bg-white/15">
              <motion.span
                initial={{ scaleX: 1 }}
                animate={{ scaleX: 0 }}
                transition={{ duration: OUTRO_MS / 1000, ease: 'linear' }}
                style={{ originX: 0 }}
                className="block h-full w-full rounded-full bg-accent"
              />
            </span>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
});
