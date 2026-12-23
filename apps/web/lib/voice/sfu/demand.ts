'use client';

import type { SfuScreenDemand } from '@relay/shared';
import type { Producer } from 'mediasoup-client/types';
import { setSenderParameters } from '../sender-params';

type Source = 'screen' | 'screen-audio';
interface Publication {
  source: Source;
  producer: Producer;
  revision: number;
  timer?: ReturnType<typeof setTimeout>;
  target: boolean;
  active: boolean;
  writing: boolean;
}

/** Пауза отправителя не меняет ни track.enabled, ни локальное превью. */
export function createScreenDemand(
  publishing: () => boolean,
  diag: (event: string, detail: string) => void,
  recover: (source: Source, track: MediaStreamTrack) => void,
) {
  const live = new Map<string, Publication>();
  const early = new Map<string, SfuScreenDemand>();
  // Если движок не умеет вернуть active, на этом захвате больше не рискуем.
  const unsupported = new WeakSet<MediaStreamTrack>();

  // У публикации только одна запись в полёте. Пока движок отвечает,
  // новые ревизии обновляют цель, и после записи сверяемся с ней заново.
  async function reconcile(state: Publication) {
    if (state.writing) return;
    const { producer, source } = state;
    const sender = producer.rtpSender;
    if (!sender) return;
    state.writing = true;
    try {
      while (state.target !== state.active) {
        const track = producer.track;
        if (!track || producer.closed || unsupported.has(track)) return;
        const active = state.target;
        const error = await setSenderParameters(sender, (p) => {
          for (const encoding of p.encodings) encoding.active = active;
        });
        if (live.get(producer.id) !== state || producer.closed) return;
        if (error) {
          diag('screen demand', `${source} active=${active} ${error}`);
          if (active && state.target) {
            unsupported.add(track);
            recover(source, track);
          }
          return;
        }
        state.active = active;
      }
    } finally {
      state.writing = false;
    }
  }

  function setDemand(value: SfuScreenDemand) {
    const { producerId, revision, needed } = value;
    const state = live.get(producerId);
    if (!state) {
      // new-producer уже дошёл до зрителя, а transport.produce ещё ждёт ack.
      if (publishing() && revision > (early.get(producerId)?.revision ?? -1))
        early.set(producerId, value);
      return;
    }
    if (revision <= state.revision) return;
    state.revision = revision;
    clearTimeout(state.timer);
    const apply = () => {
      state.target = needed;
      void reconcile(state);
    };
    if (needed) apply();
    else state.timer = setTimeout(apply, 1500);
  }

  function drop(id: string) {
    clearTimeout(live.get(id)?.timer);
    live.delete(id);
    early.delete(id);
  }

  return {
    setDemand,
    attach(source: Source, producer: Producer) {
      live.set(producer.id, {
        source,
        producer,
        revision: -1,
        target: true,
        active: true,
        writing: false,
      });
      const value = early.get(producer.id);
      if (value) setDemand(value);
      early.delete(producer.id);
    },
    idle: () =>
      live.size > 0 &&
      [...live.values()].some((p) => p.source === 'screen') &&
      [...live.values()].every((p) => !p.active),
    drop,
    settled() {
      if (!publishing()) early.clear();
    },
    reset() {
      for (const id of live.keys()) drop(id);
      early.clear();
    },
  };
}
