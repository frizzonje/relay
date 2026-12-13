// В mesh микрофон добавляется раньше демонстрации. Сравнение общее для RED
// и входящего звука, в том числе для числовых mid «2» и «10».
function cmpMid(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Голосовой трансивер — аудио с наименьшим mid. До
 * первых переговоров mid нет ни у кого — тогда первый аудио: микрофон
 * добавляется в createPeer раньше всего остального.
 */
export function voiceTransceiver(pc: RTCPeerConnection): RTCRtpTransceiver | null {
  const audio = pc
    .getTransceivers()
    .filter(
      (t) =>
        t.direction !== 'stopped' &&
        t.currentDirection !== 'stopped' &&
        t.receiver.track.kind === 'audio',
    );
  const withMid = audio.filter((t) => t.mid !== null);
  if (withMid.length) return withMid.sort((a, b) => cmpMid(a.mid!, b.mid!))[0];
  return audio[0] ?? null;
}
