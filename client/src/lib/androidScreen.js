// Transmitir a tela no app do Android. O WebView do Android não tem `getDisplayMedia`: o app captura a tela
// (MediaProjection, ScreenService.kt) e manda para cá, pela ponte `PadoSpeakAndroid`, cada imagem em JPEG e o som dos
// outros apps em PCM (16 bits, 48 kHz, mono), em mensagens binárias com um byte de tipo na frente (1 = imagem,
// 2 = som). Aqui elas viram trilhas de verdade (`MediaStreamTrackGenerator`; sem ele, a imagem passa por um canvas
// e vai sem som), e `navigator.mediaDevices.getDisplayMedia` passa a existir: o resto da chamada (voice.js) usa como
// a captura do navegador. Importado no começo do main.jsx, antes das telas que conferem se dá para transmitir.
import { isAndroidApp } from './env.js';

const RATE = 48000;
// o app anuncia no user agent que sabe capturar a tela (os APKs antigos não têm)
const supported =
  isAndroidApp &&
  typeof navigator !== 'undefined' &&
  / PadoSpeakScreen\/1/.test(navigator.userAgent) &&
  typeof window !== 'undefined' &&
  typeof window.PadoSpeakAndroid?.addEventListener === 'function';

let session = null;

function post(type, data = {}) {
  try {
    window.PadoSpeakAndroid.postMessage(JSON.stringify({ type, ...data }));
    return true;
  } catch (e) {
    console.warn('[tela]', e);
    return false;
  }
}

/** A imagem: cada JPEG vira um quadro da trilha. */
function videoSink(fps) {
  if (typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function') {
    const gen = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = gen.writable.getWriter();
    let busy = false;
    return {
      track: gen,
      async push(bytes) {
        // ainda decodificando o anterior: este fica para trás (o app manda o mais novo)
        if (busy) return;
        busy = true;
        try {
          const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
          const frame = new VideoFrame(bmp, { timestamp: Math.round(performance.now() * 1000) });
          bmp.close();
          await writer.write(frame);
        } catch (e) {
          console.warn('[tela] quadro', e);
        } finally {
          busy = false;
        }
      },
      close() {
        writer.close().catch(() => {});
      },
    };
  }
  // WebView sem os geradores de trilha: um canvas que a própria trilha acompanha
  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  const track = canvas.captureStream(fps).getVideoTracks()[0];
  let busy = false;
  return {
    track,
    async push(bytes) {
      if (busy) return;
      busy = true;
      try {
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
      } catch (e) {
        console.warn('[tela] quadro', e);
      } finally {
        busy = false;
      }
    },
    close() {},
  };
}

/** O som dos outros apps (só com o gerador de trilhas). */
function audioSink() {
  if (typeof MediaStreamTrackGenerator !== 'function' || typeof AudioData !== 'function') return null;
  const gen = new MediaStreamTrackGenerator({ kind: 'audio' });
  const writer = gen.writable.getWriter();
  let ts = Math.round(performance.now() * 1000);
  return {
    track: gen,
    push(bytes) {
      const data = new Int16Array(bytes);
      if (!data.length) return;
      try {
        writer.write(new AudioData({ format: 's16', sampleRate: RATE, numberOfChannels: 1, numberOfFrames: data.length, timestamp: ts, data }));
      } catch (e) {
        console.warn('[tela] som', e);
      }
      ts += Math.round((data.length * 1e6) / RATE);
    },
    close() {
      writer.close().catch(() => {});
    },
  };
}

/** Os bytes de uma mensagem do app: binária (o normal) ou texto com base64 (WebView sem mensagens binárias). */
function unpack(data) {
  if (data instanceof ArrayBuffer) {
    if (data.byteLength < 2) return null;
    return { kind: new Uint8Array(data, 0, 1)[0], bytes: data.slice(1) };
  }
  if (typeof data === 'string' && (data[0] === 'v' || data[0] === 'a')) {
    const bin = atob(data.slice(1));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return { kind: data[0] === 'v' ? 1 : 2, bytes: out.buffer };
  }
  return null;
}

function onData(e) {
  const s = session;
  if (!s?.video) return;
  const m = unpack(e.data);
  if (!m) return;
  if (m.kind === 1) s.video.push(m.bytes);
  else if (m.kind === 2) s.audio?.push(m.bytes);
}

/** A transmissão acabou (parou pela notificação, pelo sistema ou por aqui): as trilhas terminam. */
function finish(s, tellApp) {
  if (session === s) session = null;
  if (s.done) return;
  s.done = true;
  if (tellApp) post('screen:stop');
  for (const sink of [s.video, s.audio]) {
    if (!sink) continue;
    // parou daqui (`track.stop()`): como numa trilha de verdade, sem "ended"; parou pelo app: "ended" (uma vez só), e
    // a chamada tira a transmissão. A trilha para antes de fechar o gerador: fechar uma trilha viva já dispararia o
    // "ended" do próprio Chrome.
    if (tellApp) sink.stopRaw?.();
    else sink.stopTrack?.();
    sink.close();
  }
}

function onEvent(e) {
  const d = e.detail || {};
  const s = session;
  if (!s) return;
  if (d.type === 'screen:started' && s.resolve) {
    const resolve = s.resolve;
    s.resolve = s.reject = null;
    s.width = d.width || 0;
    s.height = d.height || 0;
    s.video = videoSink(s.fps);
    s.audio = s.wantsAudio && d.audio ? audioSink() : null;
    const stream = new MediaStream();
    for (const sink of [s.video, s.audio]) {
      if (!sink) continue;
      const track = sink.track;
      const stop = track.stop.bind(track);
      sink.stopRaw = stop;
      sink.stopTrack = () => {
        stop();
        track.dispatchEvent(new Event('ended'));
      };
      // parar a imagem para a transmissão inteira; parar só o som não
      track.stop = () => {
        stop();
        if (sink === s.video) finish(s, true);
      };
      stream.addTrack(track);
    }
    const settings = s.video.track.getSettings?.bind(s.video.track);
    s.video.track.getSettings = () => ({ ...(settings?.() || {}), displaySurface: 'monitor', width: s.width, height: s.height, frameRate: s.fps });
    resolve(stream);
  } else if (d.type === 'screen:error' && s.reject) {
    const reject = s.reject;
    session = null;
    reject(new DOMException(d.message || 'Não deu para transmitir a tela', d.name || 'AbortError'));
  } else if (d.type === 'screen:size') {
    s.width = d.width || s.width;
    s.height = d.height || s.height;
  } else if (d.type === 'screen:ended') {
    if (s.reject) {
      const reject = s.reject;
      session = null;
      reject(new DOMException('A transmissão acabou', 'AbortError'));
    } else {
      finish(s, false);
    }
  }
}

const num = (x) => (typeof x === 'number' ? x : x?.max ?? x?.ideal ?? x?.exact);

/** O `getDisplayMedia` do app: o Android pergunta o que transmitir (a tela inteira ou um app). */
async function getDisplayMedia(c = {}) {
  if (session) throw new DOMException('Você já está transmitindo a tela', 'InvalidStateError');
  const v = c.video && typeof c.video === 'object' ? c.video : {};
  const w = num(v.width) || 1280;
  const h = num(v.height) || 720;
  const fps = num(v.frameRate) || 30;
  const s = { fps, wantsAudio: Boolean(c.audio), video: null, audio: null, done: false };
  const started = new Promise((resolve, reject) => {
    s.resolve = resolve;
    s.reject = reject;
  });
  session = s;
  if (!post('screen:start', { maxLong: Math.max(w, h), fps, audio: s.wantsAudio })) {
    session = null;
    throw new DOMException('O app não respondeu', 'NotSupportedError');
  }
  return started;
}

if (supported && navigator.mediaDevices && !navigator.mediaDevices.getDisplayMedia) {
  navigator.mediaDevices.getDisplayMedia = getDisplayMedia;
  window.PadoSpeakAndroid.addEventListener('message', onData);
  window.addEventListener('padospeak:android', onEvent);
}
