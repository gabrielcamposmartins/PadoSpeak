/**
 * Transcrição pelo servidor (`server/src/transcribe.rs`, o ASR do servidor de modelos): o áudio vai em WAV mono de
 * 16 kHz, que o ASR lê direto. As mensagens de voz são WebM/Opus ou MP4: o navegador decodifica e reamostra aqui.
 */

const RATE = 16000;

/** Qualquer áudio que o navegador toca → WAV mono, 16 kHz, 16 bits. */
export async function toWav16k(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC || !OAC) throw new Error('este navegador não decodifica áudio');
  const buf = await blob.arrayBuffer();
  const ctx = new AC();
  let decoded;
  try {
    decoded = await new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(buf, resolve, reject);
      if (p?.then) p.then(resolve, reject);
    });
  } catch {
    throw new Error('não deu para ler este áudio');
  } finally {
    ctx.close?.().catch(() => {});
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * RATE));
  // um canal só: o OfflineAudioContext mistura os canais do original
  const off = new OAC(1, frames, RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  return encodeWav(out.getChannelData(0), RATE);
}

/** Amostras float (-1..1) → WAV PCM 16 bits mono. */
export function encodeWav(samples, rate) {
  const data = samples.length * 2;
  const view = new DataView(new ArrayBuffer(44 + data));
  const str = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, 'data');
  view.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

/** Transcreve um áudio por uma conexão (o store dela): devolve o texto. */
export async function transcribeBlob(conn, blob) {
  const wav = await toWav16k(blob);
  const d = await conn.getState().transcribe(wav);
  return (d?.text || '').trim();
}

/** Se a conexão transcreve agora (guardado por 1 min, por servidor). */
const seen = new Map();
export async function canTranscribe(conn) {
  const st = conn.getState();
  const key = st.voiceLink?.().base || 'server';
  const hit = seen.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const p = st
    .transcribeStatus?.()
    .then((d) => Boolean(d?.available))
    .catch(() => false);
  seen.set(key, { at: Date.now(), ok: p });
  return p;
}
