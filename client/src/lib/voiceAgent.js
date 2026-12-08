// Assistente por voz (veja server/src/voice_agent.rs): manda a voz ao servidor só enquanto há fala e toca as
// respostas faladas.
//
// - `startListening` abre /api/agent/voice/listen e liga o microfone (o da chamada, ou um próprio na janela do
//   assistente) ao portão de fala (voiceTap.worklet.js), que manda PCM 16 bits a 16 kHz em pedaços de 100 ms.
// - `playSpeech` busca a resposta (PCM 16 bits a 24 kHz, que chega enquanto é gerada) e toca aos poucos, na saída
//   de áudio escolhida para os sons. Uma resposta por vez: as outras esperam na fila.
import tapUrl from './voiceTap.worklet.js?url';
import { soundContext, soundOutput } from './soundboard.js';

const SPEECH_RATE = 24000;

/**
 * Escuta para o assistente. `stream`: o microfone (MediaStream). `onEvent(ev)`: o que o servidor manda
 * (`ready`, `partial`, `final`, `armed`, `thinking`, `speak`, `busy`, `error`, `closed`) e `{ type: 'down' }`
 * quando a conexão cai de vez. `context()`: onde a pessoa está (vai antes de cada fala).
 */
export function startListening({ base, token, mode, channelId, stream, context, onEvent }) {
  let stopped = false;
  let ws = null;
  let fails = 0;
  let retry = null;
  let paused = false;
  const ctx = new AudioContext();
  let node = null;
  let source = null;
  const mute = ctx.createGain();
  mute.gain.value = 0;
  mute.connect(ctx.destination);

  const sendContext = () => {
    if (ws?.readyState !== 1) return;
    const c = context?.() || {};
    ws.send(JSON.stringify({ type: 'context', context: { ...c, page: c.page?.kind || c.page || '', callQuality: undefined } }));
  };

  const ready = (async () => {
    await ctx.audioWorklet.addModule(tapUrl);
    if (stopped) return;
    node = new AudioWorkletNode(ctx, 'voice-tap', { numberOfOutputs: 1 });
    node.connect(mute);
    node.port.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        if (ws?.readyState === 1 && !paused) ws.send(e.data);
      } else if (e.data?.speech) sendContext();
      // a fala acabou (o portão fechou): o ASR fecha a frase já, sem esperar mais áudio (que não vem no silêncio)
      else if (e.data?.speech === false && ws?.readyState === 1 && !paused) ws.send(JSON.stringify({ type: 'flush' }));
    };
    attach(stream);
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  })();

  function attach(s) {
    source?.disconnect();
    source = null;
    if (!s?.getAudioTracks().length || !node) return;
    source = ctx.createMediaStreamSource(s);
    source.connect(node);
  }

  function connect() {
    if (stopped) return;
    const q = new URLSearchParams({ token: token || '', mode, channel: channelId || '' });
    let opened = false;
    ws = new WebSocket(`${base.replace(/^http/i, 'ws')}/api/agent/voice/listen?${q}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      opened = true;
      fails = 0;
      sendContext();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      try {
        onEvent?.(JSON.parse(e.data));
      } catch {
        /* mensagem quebrada */
      }
    };
    ws.onclose = () => {
      ws = null;
      if (stopped) return;
      if (!opened) fails++;
      // recusado várias vezes seguidas (sem acesso, desligado, servidor de modelos fora): desiste
      if (fails >= 3) {
        onEvent?.({ type: 'down' });
        return;
      }
      retry = setTimeout(connect, Math.min(10000, 1500 * 2 ** fails));
    };
  }
  connect();

  return {
    ready,
    /** O microfone trocou (outro aparelho, supressão de ruído ligada ou desligada). */
    replaceStream(s) {
      stream = s;
      ready.then(() => !stopped && attach(s));
    },
    /** Pausa (o assistente está falando na janela: o microfone não deve ouvir a própria resposta). */
    setPaused(on) {
      paused = on;
      node?.port.postMessage({ paused: on });
    },
    flush() {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'flush' }));
    },
    /** Manda um aviso ao servidor (`{ type: 'speaking', on }`: a resposta está tocando na janela). */
    send(msg) {
      if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      try {
        ws?.close();
      } catch {
        /* já fechou */
      }
      source?.disconnect();
      node?.disconnect();
      ctx.close().catch(() => {});
    },
  };
}

/** Abre um microfone só para o assistente (na janela dele), com cancelamento de eco. */
export async function openMic(deviceId) {
  if (!navigator.mediaDevices) throw new Error('o navegador só libera o microfone em páginas com HTTPS ou no app');
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (deviceId) audio.deviceId = { ideal: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio, video: false });
}

let queue = Promise.resolve();
const current = new Set();
const watchers = new Set();
// parar descarta também as falas que esperavam na fila
let epoch = 0;
const changed = () => watchers.forEach((f) => f(current.size > 0));

/** Avisa quando o assistente começa ou para de falar (`f(falando)`); devolve a função que para de avisar. */
export function onSpeechChange(f) {
  watchers.add(f);
  return () => watchers.delete(f);
}

/** Muda o volume do que o assistente está falando agora (o das próximas falas vem de `playSpeech`). */
export function setSpeechVolume(volume) {
  for (const c of current) c.setVolume?.(volume);
}

/** Para tudo o que o assistente está falando (e a fila). */
export function stopSpeech() {
  epoch++;
  for (const c of [...current]) c.stop();
  current.clear();
  changed();
}

/**
 * Toca uma resposta falada. `url`: /api/agent/voice/speech/{id}. Devolve quando terminar de tocar (ou falhar).
 * `onStart`: quando o primeiro som sai.
 */
export function playSpeech(url, { token, volume = 1, onStart } = {}) {
  const mine = epoch;
  const run = () =>
    mine !== epoch ? Promise.resolve() : new Promise((resolve) => {
      const ac = soundContext();
      const gain = ac.createGain();
      gain.gain.value = Math.max(0, Math.min(1.5, volume));
      gain.connect(soundOutput());
      const ctl = new AbortController();
      const sources = new Set();
      let next = 0;
      let started = false;
      let finished = false;
      let pending = 0;
      let streamDone = false;
      let rest = new Uint8Array(0);
      const end = () => {
        if (finished) return;
        finished = true;
        current.delete(handle);
        changed();
        setTimeout(() => gain.disconnect(), 200);
        resolve();
      };
      const handle = {
        setVolume(v) {
          gain.gain.setTargetAtTime(Math.max(0, Math.min(1.5, v)), ac.currentTime, 0.03);
        },
        stop() {
          ctl.abort();
          for (const s of sources) {
            try {
              s.stop();
            } catch {
              /* já parou */
            }
          }
          end();
        },
      };
      current.add(handle);
      changed();
      const play = (bytes) => {
        const n = Math.floor(bytes.length / 2);
        if (!n) return;
        const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
        const buf = ac.createBuffer(1, n, SPEECH_RATE);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
        const src = ac.createBufferSource();
        src.buffer = buf;
        src.connect(gain);
        // um respiro no começo (e depois de um atraso da rede) para não picotar
        next = Math.max(next, ac.currentTime + (started ? 0.03 : 0.12));
        src.start(next);
        next += buf.duration;
        sources.add(src);
        pending++;
        src.onended = () => {
          sources.delete(src);
          pending--;
          if (streamDone && pending === 0) end();
        };
        if (!started) {
          started = true;
          onStart?.();
        }
      };
      fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: ctl.signal })
        .then(async (r) => {
          if (!r.ok || !r.body) throw new Error(`fala indisponível (${r.status})`);
          const reader = r.body.getReader();
          let batch = [];
          let size = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (value?.length) {
              batch.push(value);
              size += value.length;
            }
            // junta ~150 ms antes de tocar (pedaços pequenos demais picotam)
            if (size >= SPEECH_RATE * 2 * 0.15 || (done && size)) {
              const all = new Uint8Array(rest.length + size);
              all.set(rest, 0);
              let o = rest.length;
              for (const b of batch) {
                all.set(b, o);
                o += b.length;
              }
              const even = all.length - (all.length % 2);
              play(all.subarray(0, even));
              rest = all.slice(even);
              batch = [];
              size = 0;
            }
            if (done) break;
          }
          streamDone = true;
          if (pending === 0) end();
        })
        .catch((e) => {
          if (e.name !== 'AbortError') console.warn('[assistente por voz]', e.message);
          streamDone = true;
          if (pending === 0) end();
        });
    });
  const p = queue.then(run, run);
  queue = p;
  return p;
}
