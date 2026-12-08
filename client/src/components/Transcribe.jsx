/**
 * Transcrição pelo reconhecimento de voz do servidor (veja `lib/transcribe.js`):
 * - `DictateButton`: ditado numa caixa de texto. Clique, fale, clique de novo: o texto entra na caixa.
 * - `TranscribeVoice`: o "Transcrever" ao lado do botão de ouvir uma mensagem de voz; o texto aparece embaixo.
 * Os botões só aparecem quando o servidor da conversa tem o reconhecimento de voz ligado.
 */
import { useEffect, useRef, useState } from 'react';
import { MicVocal, Square, LoaderCircle, Captions } from 'lucide-react';
import { useStore } from '../store.js';
import { useConn } from './conn.jsx';
import { canTranscribe, transcribeBlob } from '../lib/transcribe.js';

/** Maior ditado de uma vez: ao chegar nele, para sozinho e transcreve. */
const DICTATE_MAX_MS = 4 * 60 * 1000;
const RING = 2 * Math.PI * 10;

const mmss = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** O servidor desta conexão transcreve? */
export function useCanTranscribe() {
  const useC = useConn();
  const [ok, setOk] = useState(false);
  useEffect(() => {
    let alive = true;
    Promise.resolve(canTranscribe(useC)).then((v) => alive && setOk(Boolean(v)));
    return () => {
      alive = false;
    };
  }, [useC]);
  return ok;
}

/** Ditado: grava o microfone e põe o texto transcrito na caixa (`onText(texto)`). */
export function DictateButton({ onText, className = 'gloss compose-ico' }) {
  const useC = useConn();
  const ok = useCanTranscribe();
  const [phase, setPhase] = useState('idle'); // idle | starting | recording | working
  const [now, setNow] = useState(0);
  const rec = useRef(null);
  // o texto vai para a caixa como ela estiver no fim (a parada sozinha roda de dentro do relógio)
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  useEffect(() => () => cleanup(), []);
  useEffect(() => {
    if (phase !== 'recording') return undefined;
    const t = setInterval(() => {
      setNow(Date.now());
      if (rec.current && Date.now() - rec.current.started >= DICTATE_MAX_MS) {
        useStore.getState().notify(`O ditado chegou a ${DICTATE_MAX_MS / 60000} min e parou sozinho: transcrevendo.`, 'info');
        stop();
      }
    }, 250);
    return () => clearInterval(t);
  }, [phase]);

  function cleanup() {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    r.recorder.ondataavailable = null;
    r.recorder.onstop = null;
    if (r.recorder.state !== 'inactive') r.recorder.stop();
    r.stream.getTracks().forEach((t) => t.stop());
  }

  async function start() {
    setPhase('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.start();
      rec.current = { stream, recorder, chunks, started: Date.now() };
      setNow(Date.now());
      setPhase('recording');
    } catch (e) {
      setPhase('idle');
      useStore.getState().notify(e?.name === 'NotAllowedError' ? 'O microfone foi bloqueado: libere para ditar.' : 'Não deu para abrir o microfone.');
    }
  }

  function stop() {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    const ms = Date.now() - r.started;
    r.recorder.onstop = async () => {
      r.stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(r.chunks, { type: r.recorder.mimeType || 'audio/webm' });
      if (ms < 600 || !blob.size) {
        setPhase('idle');
        return;
      }
      setPhase('working');
      try {
        const text = await transcribeBlob(useC, blob);
        if (text) onTextRef.current(text);
        else useStore.getState().notify('Não entendi nada no áudio.', 'info');
      } catch (e) {
        useStore.getState().notify(e.message || 'Não deu para transcrever.');
      } finally {
        setPhase('idle');
      }
    };
    if (r.recorder.state !== 'inactive') r.recorder.stop();
    else r.recorder.onstop();
  }

  if (!ok) return null;
  const recording = phase === 'recording';
  const elapsed = recording ? Math.max(0, now - (rec.current?.started || now)) : 0;
  const label =
    phase === 'working'
      ? 'Transcrevendo…'
      : recording
        ? `Parar e transcrever (${mmss(elapsed)}; para sozinho em ${mmss(DICTATE_MAX_MS)})`
        : `Ditar: falar e virar texto (até ${DICTATE_MAX_MS / 60000} min)`;
  return (
    <button
      type="button"
      className={`${className} dictate-btn${recording ? ' recording' : ''}${phase === 'working' ? ' working' : ''}`}
      onClick={() => (recording ? stop() : phase === 'idle' ? start() : null)}
      disabled={phase === 'starting' || phase === 'working'}
      title={label}
      aria-label={label}
      aria-pressed={recording}
    >
      {phase === 'working' ? (
        <LoaderCircle size={17} className="spin" />
      ) : recording ? (
        <>
          {/* o botão continua do mesmo tamanho: o anel mostra quanto falta para os 4 min, e o tempo fica num selo em cima */}
          <span className="dictate-stop" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <circle className="track" cx="12" cy="12" r="10" />
              <circle className="fill" cx="12" cy="12" r="10" strokeDasharray={RING} strokeDashoffset={RING * (1 - Math.min(1, elapsed / DICTATE_MAX_MS))} transform="rotate(-90 12 12)" />
            </svg>
            <Square size={8} fill="currentColor" />
          </span>
          <span className={`dictate-time${DICTATE_MAX_MS - elapsed <= 30000 ? ' ending' : ''}`}>{mmss(elapsed)}</span>
        </>
      ) : (
        <MicVocal size={17} className="ico-purple" />
      )}
    </button>
  );
}

/** As transcrições já feitas nesta sessão (a lista de mensagens desmonta o que sai da tela). */
const done = new Map();

/** "Transcrever" de uma mensagem de voz ou arquivo de áudio: o botão e, depois, o texto. */
export function useVoiceTranscript(key, url) {
  const useC = useConn();
  const ok = useCanTranscribe();
  const [state, setState] = useState(() => (done.has(key) ? { text: done.get(key) } : null)); // null | {busy} | {text} | {error}
  const run = async () => {
    if (state?.busy) return;
    if (state?.text != null) return setState(null); // esconder
    if (done.has(key)) return setState({ text: done.get(key) });
    setState({ busy: true });
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('não deu para baixar o áudio');
      const text = await transcribeBlob(useC, await res.blob());
      done.set(key, text);
      setState({ text });
    } catch (e) {
      setState({ error: e.message || 'Não deu para transcrever.' });
    }
  };
  const button = ok ? (
    <button
      type="button"
      className={`voice-transcribe${state?.text != null ? ' on' : ''}`}
      onClick={run}
      disabled={Boolean(state?.busy)}
      title={state?.busy ? 'Transcrevendo…' : state?.text != null ? 'Esconder a transcrição' : 'Transcrever o áudio'}
      aria-label={state?.busy ? 'Transcrevendo' : state?.text != null ? 'Esconder a transcrição' : 'Transcrever o áudio'}
      aria-pressed={state?.text != null}
    >
      {state?.busy ? <LoaderCircle size={15} className="spin" /> : <Captions size={15} />}
    </button>
  ) : null;
  const text =
    state?.text != null ? (
      <p className="voice-transcript">{state.text || <em>Nada para transcrever: o áudio parece estar sem fala.</em>}</p>
    ) : state?.error ? (
      <p className="voice-transcript error">{state.error}</p>
    ) : null;
  return { button, text };
}
