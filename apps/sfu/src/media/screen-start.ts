import { Logger } from '@nestjs/common';
import type { types } from 'mediasoup';
import { INITIAL_OUTGOING_BITRATE } from './media.config';

const tried = new WeakSet<types.WebRtcTransport>();
const logger = new Logger('ScreenStart');

/**
 * После разговора без видео оценка полосы иногда остаётся на уровне голоса
 * (на стенде 86 кбит/с). Даже первый временной слой не помещается, и SFU
 * не отдаёт ни кадра. Один раз возвращаем транспорт к стартовой оценке
 * на полсекунды, затем снова полностью отдаём выбор слоя контроллеру BWE.
 */
export function watchScreenStart(
  transport: types.WebRtcTransport,
  consumer: types.Consumer,
  subscriptions: ReadonlyMap<string, types.Consumer>,
) {
  if (consumer.type !== 'simulcast' || tried.has(transport)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  function waiting() {
    return (
      !started &&
      !consumer.currentLayers &&
      !consumer.paused &&
      !consumer.producerPaused &&
      !consumer.closed &&
      !transport.closed &&
      !tried.has(transport)
    );
  }

  async function check() {
    if (!waiting()) return;
    const attempt = timer;
    const [stats] = await transport.getStats();
    if (!waiting() || timer !== attempt || !stats) return;
    const {
      availableOutgoingBitrate: estimate,
      minOutgoingBitrate,
      maxOutgoingBitrate,
      roundTripTime,
    } = stats;
    // Только при живой обратной связи и без конкурирующего видео.
    // Сохраняем потолок транспорта, при высоком RTT оставляем решение BWE.
    if (
      estimate == null ||
      estimate >= INITIAL_OUTGOING_BITRATE ||
      roundTripTime == null ||
      roundTripTime > 100 ||
      minOutgoingBitrate == null ||
      minOutgoingBitrate >= INITIAL_OUTGOING_BITRATE ||
      (maxOutgoingBitrate != null && maxOutgoingBitrate < INITIAL_OUTGOING_BITRATE)
    )
      return;
    for (const other of subscriptions.values()) {
      if (other !== consumer && other.kind === 'video' && !other.closed && !other.paused) return;
    }
    tried.add(transport);
    await transport.setMinOutgoingBitrate(INITIAL_OUTGOING_BITRATE);
    // Восстановление принадлежит транспорту и обязательно даже после unwatch.
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (transport.closed) return;
    try {
      await transport.setMinOutgoingBitrate(minOutgoingBitrate);
    } catch {
      if (!transport.closed) await transport.setMinOutgoingBitrate(minOutgoingBitrate);
    }
  }

  consumer.observer.on('resume', () => {
    if (!started && !timer) {
      timer = setTimeout(() => {
        void check().catch(() => logger.warn('screen startup bitrate adjustment failed'));
      }, 1200);
    }
  });
  consumer.observer.on('pause', cancel);
  consumer.observer.on('close', cancel);
  consumer.on('layerschange', (layers) => {
    if (!layers) return;
    started = true;
    cancel();
  });
}
