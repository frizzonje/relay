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
  pausing: boolean;
  idle: boolean;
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

  async function apply(state: Publication, active: boolean) {
    const { producer, source } = state;
    const sender = producer.rtpSender;
    const track = producer.track;
    if (!sender || !track || producer.closed || unsupported.has(track)) return;
    if (!active) state.pausing = true;
    const error = await setSenderParameters(sender, (p) => {
      for (const encoding of p.encodings) encoding.active = active;
    });
    if (live.get(producer.id) !== state || producer.closed) return;
    if (!active) state.pausing = false;
    if (!error) {
      state.idle = !active;
      return;
    }
    diag('screen demand', `${source} active=${active} ${error}`);
    if (active && state.idle && !unsupported.has(track)) {
      unsupported.add(track);
      recover(source, track);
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
    if (needed) {
      if (state.pausing || state.idle) void apply(state, true);
    } else {
      state.timer = setTimeout(() => void apply(state, false), 1500);
    }
  }

  function drop(id: string) {
    clearTimeout(live.get(id)?.timer);
    live.delete(id);
    early.delete(id);
  }

  return {
    setDemand,
    attach(source: Source, producer: Producer) {
      live.set(producer.id, { source, producer, revision: -1, pausing: false, idle: false });
      const value = early.get(producer.id);
      if (value) setDemand(value);
      early.delete(producer.id);
    },
    idle: () =>
      live.size > 0 &&
      [...live.values()].some((p) => p.source === 'screen') &&
      [...live.values()].every((p) => p.idle),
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
