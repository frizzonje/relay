'use client';

import { getSocket } from '@/lib/socket';
import { recordReportEvent } from '@/lib/report-events';

/**
 * Веха звонка — в консоль и в серверный лог (`voice-diag`). Ключевые решения
 * (выбор транспорта, фолбэк в p2p, обрыв) клиент принимает молча у себя, и
 * сервер видит лишь их отсутствие; консоль же умирает вместе с вкладкой.
 * «Телефон в канале, но не слышно» назавтра разбирается ровно по этим строчкам.
 *
 * Отдельным файлом — потому что вехи ставят все части звонка сразу (микшер,
 * захват, транспорт, дирижёр), а зависимость у них ровно одна, сокет. Живи она
 * в дирижёре, к нему тянулся бы каждый.
 */
export function diag(event: string, detail?: string) {
  recordReportEvent(event);
  console.info(`[voice] ${event}${detail ? ` — ${detail}` : ''}`);
  try {
    getSocket().emit('voice-diag', { event, ...(detail ? { detail } : {}) });
  } catch {
    /* сокета ещё нет — веха останется хотя бы в консоли */
  }
}
