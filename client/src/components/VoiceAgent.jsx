/**
 * Assistente por voz (veja server/src/voice_agent.rs e lib/voiceAgent.js):
 * - `GuildVoiceAgent`: as opções dos administradores (Configurações do servidor → Geral → Voz): o assistente do
 *   servidor nos canais de voz e no chat (@assistente), e a palavra de ativação;
 * - `AgentTopPanel`: na barra de cena do topo, um painel flutuante sempre que algum assistente está ouvindo (o da
 *   chamada ou o da janela): o estado, o que está sendo ouvido e o pedido em andamento com a resposta;
 * - `useAgentVoice` + `AgentMicButton`: conversar por voz na janela do assistente.
 */
import { useEffect, useRef, useState } from 'react';
import { Sparkles, Mic, MicOff, LoaderCircle, Volume2, Pause, Play, Zap, X, Ban } from 'lucide-react';
import { useStore } from '../store.js';
import { startListening, playSpeech, stopSpeech, openMic } from '../lib/voiceAgent.js';
import { requestContext } from '../lib/agentContext.js';
import { plain } from '../lib/text.js';

/** Configurações do servidor: o assistente do servidor (só administradores mudam). */
export function GuildVoiceAgent({ guildId }) {
  const agent = useStore((s) => s.config?.agent === true);
  const cfg = useStore((s) => s.voiceAgent[guildId]);
  const [word, setWord] = useState(cfg?.word || 'assistente');
  const [busy, setBusy] = useState(false);
  const st = useStore.getState();
  useEffect(() => {
    if (!agent) return;
    st.api()
      .get(`/api/agent/voice/guilds/${guildId}`)
      .then((d) => {
        useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } }));
        setWord(d.word || 'assistente');
      })
      .catch(() => {});
  }, [guildId, agent]);
  if (!agent || !cfg) return null;
  const save = async (patch) => {
    setBusy(true);
    try {
      const d = await st.api().put(`/api/agent/voice/guilds/${guildId}`, patch);
      useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } }));
      setWord(d.word);
    } catch (e) {
      st.notify(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="settings-sec">Assistente do servidor</div>
      <p className="kv voice-agent-intro">
        Usa o assistente do dono do servidor (ou, se o dono não tiver, o do administrador que ligou esta opção): qualquer membro pode
        usar, até quem não tem o assistente e os convidados. Ele age com as permissões de quem pediu, e o gasto fica na chave de quem
        empresta.
        {cfg.ownerReady && cfg.keeper && <> Agora: o assistente de <b>{plain(cfg.keeper)}</b>.</>}
        {!cfg.ownerReady && <b> Nem o dono nem o administrador que ligou têm o assistente configurado: assim ele não funciona.</b>}
      </p>
      <label className="checkbox">
        <input type="checkbox" checked={Boolean(cfg.enabled)} disabled={busy} onChange={(e) => save({ enabled: e.target.checked })} />
        <span>
          Nos canais de voz
          <small className="check-hint">
            Quem diz a palavra de ativação fala com o assistente, e a resposta é falada para todos da chamada. A voz de cada pessoa
            passa pelo servidor de modelos de voz só quando há fala (nada é gravado), e todos veem no topo que o assistente está
            ouvindo.
            {!cfg.available && ' O servidor de modelos de voz não está ligado agora.'}
          </small>
        </span>
      </label>
      {cfg.enabled && (
        <form
          className="field voice-agent-word"
          onSubmit={(e) => {
            e.preventDefault();
            save({ word });
          }}
        >
          <label htmlFor="gs-agent-word">Palavra de ativação</label>
          <div className="gs-name-row">
            <input id="gs-agent-word" value={word} maxLength={24} onChange={(e) => setWord(e.target.value)} placeholder="assistente" />
            <button className="btn small-btn" disabled={busy || !word.trim() || word.trim().toLowerCase() === cfg.word}>
              Salvar
            </button>
          </div>
          <small>
            Diga a palavra e o pedido na mesma frase (“{cfg.word}, que horas são?”), ou a palavra sozinha e o pedido logo depois. Enquanto
            alguém dita o pedido, o assistente não ouve os outros.
          </small>
        </form>
      )}
      <label className="checkbox">
        <input type="checkbox" checked={Boolean(cfg.auto)} disabled={busy} onChange={(e) => save({ auto: e.target.checked })} />
        <span>
          Modo automático
          <small className="check-hint">
            Ligado, ele faz as ações pedidas sem perguntar antes. Desligado, pergunta antes do que fala pelos outros ou não tem volta, e
            só faz quando quem pediu confirmar. Também dá para ligar no botão Auto, na chamada.
          </small>
        </span>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={Boolean(cfg.text)} disabled={busy} onChange={(e) => save({ text: e.target.checked })} />
        <span>
          No chat, com @assistente
          <small className="check-hint">Uma mensagem com @assistente num canal de texto vai para o assistente, e ele responde no canal.</small>
        </span>
      </label>
      <BlockList guildId={guildId} cfg={cfg} busy={busy} save={save} />
    </>
  );
}

/** Quem não fala com o assistente do servidor (na chamada continua ouvindo as respostas). */
function BlockList({ guildId, cfg, busy, save }) {
  const members = useStore((s) => s.guildData[guildId]?.members || []);
  const ownerId = useStore((s) => s.guilds.find((g) => g.id === guildId)?.ownerId);
  const [pick, setPick] = useState('');
  const blocked = cfg.blocked || [];
  const ids = blocked.map((u) => u.id);
  const options = members.filter((m) => !ids.includes(m.id) && m.id !== ownerId).sort((a, b) => plain(a.displayName).localeCompare(plain(b.displayName)));
  return (
    <div className="field voice-agent-block">
      <label htmlFor="gs-agent-block">Não falam com o assistente</label>
      <small>Quem está nesta lista não faz pedidos ao assistente (nem na chamada, nem com @assistente), mas ouve as respostas na chamada.</small>
      {blocked.length > 0 && (
        <ul className="voice-agent-blocked">
          {blocked.map((u) => (
            <li key={u.id}>
              <Ban size={13} aria-hidden="true" /> {plain(u.displayName)}
              <button type="button" className="ico-btn" disabled={busy} aria-label={`Tirar ${plain(u.displayName)} da lista`} title="Tirar da lista" onClick={() => save({ blocked: ids.filter((i) => i !== u.id) })}>
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="gs-name-row">
        <select id="gs-agent-block" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">Escolha um membro…</option>
          {options.map((m) => (
            <option key={m.id} value={m.id}>
              {plain(m.displayName)}
              {m.guest ? ' (convidado)' : ` (@${m.username})`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn small-btn"
          disabled={busy || !pick}
          onClick={() => {
            save({ blocked: [...ids, pick] });
            setPick('');
          }}
        >
          Adicionar
        </button>
      </div>
    </div>
  );
}

const CALL_STATE = {
  connecting: 'Ligando o assistente…',
  listening: 'Assistente ouvindo',
  armed: 'Pode falar o seu pedido',
  off: 'Assistente sem ouvir',
};

const WINDOW_STATE = {
  connecting: 'Ligando o microfone…',
  listening: 'Seu assistente ouvindo',
  thinking: 'Seu assistente pensando…',
  speaking: 'Seu assistente respondendo…',
};

/** O pedido em andamento (ou a última resposta, por alguns segundos). */
function Card({ who, ask, state, text }) {
  return (
    <div className="agent-top-card">
      <div className="agent-top-ask">
        {who && <b>{who}: </b>}
        {ask}
      </div>
      <div className="agent-top-reply">
        {state === 'thinking' ? (
          <>
            <LoaderCircle size={13} className="spin" aria-hidden="true" /> Pensando…
          </>
        ) : text ? (
          <>
            <Volume2 size={13} aria-hidden="true" /> <span>{text}</span>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** O assistente da chamada (o do dono do servidor): estado, a vez de quem chamou, pausas e o pedido em andamento. */
function CallSection() {
  const guildId = useStore((s) => (s.voice?.dm ? null : s.voice?.guildId));
  const cfg = useStore((s) => (guildId ? s.voiceAgent[guildId] : null));
  const mine = useStore((s) => s.callAgent);
  const last = useStore((s) => s.callAgentLast);
  const floor = useStore((s) => s.callAgentFloor);
  const pausedAll = useStore((s) => s.callAgentPaused);
  const meId = useStore((s) => s.me?.id);
  const pausedMe = useStore((s) => Boolean(s.prefs.voiceAgentOff));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!last) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [last]);
  if (!cfg?.enabled || !cfg.ownerReady || !cfg.available) return null;
  const st = useStore.getState();
  const word = mine?.word || cfg.word;
  let label;
  if (cfg.blockedMe) label = 'Assistente ouvindo a chamada (você não fala com ele neste servidor)';
  else if (pausedAll) label = `Assistente pausado para todos${pausedAll.by ? ` por ${plain(pausedAll.by)}` : ''}`;
  else if (floor?.by) label = floor.by.id === meId ? 'Ouvindo só você: diga o pedido' : `Ouvindo só ${plain(floor.by.displayName)}…`;
  else if (pausedMe) label = 'Assistente pausado para você (não fala nem ouve as respostas)';
  else label = mine ? CALL_STATE[mine.state] || CALL_STATE.listening : 'Assistente na chamada';
  const showLast = last && (last.state === 'thinking' || now - last.at < 20000);
  const hint = !cfg.blockedMe && !pausedAll && !floor && !pausedMe && mine?.state !== 'off' ? `diga “${word}”` : null;
  return (
    <div className={`agent-top-sec${floor ? ' floor' : ''}${pausedAll ? ' paused' : ''}`}>
      <div className="agent-top-row">
        <Sparkles size={15} className="agent-top-ico" aria-hidden="true" />
        <span className="agent-top-label">
          {label}
          {hint && <small> · {hint}</small>}
        </span>
        <span className="agent-top-actions">
          {!pausedAll && !cfg.blockedMe && (
            <button
              type="button"
              className="agent-top-btn"
              onClick={() => st.setAppearance({ voiceAgentOff: !pausedMe })}
              title={pausedMe ? 'Voltar a falar com o assistente e a ouvir as respostas' : 'Não falar com o assistente nem ouvir as respostas dele'}
            >
              {pausedMe ? <Mic size={13} /> : <MicOff size={13} />}
              {pausedMe ? 'Voltar' : 'Pausar para mim'}
            </button>
          )}
          {(cfg.owner || cfg.admin) && (
            <button
              type="button"
              className={`agent-top-btn${cfg.auto ? ' on' : ''}`}
              aria-pressed={Boolean(cfg.auto)}
              onClick={() => st.setGuildAgent(guildId, { auto: !cfg.auto })}
              title={cfg.auto ? 'Modo automático ligado: o assistente faz as ações sem perguntar (clique para desligar)' : 'Ligar o modo automático: o assistente faz as ações sem perguntar'}
            >
              <Zap size={13} />
              Auto
            </button>
          )}
          {cfg.owner && (
            <button
              type="button"
              className="agent-top-btn"
              onClick={() => st.pauseCallAgentForAll(!pausedAll)}
              title={pausedAll ? 'O assistente volta a ouvir a chamada' : 'Ninguém da chamada fala com o assistente até você voltar'}
            >
              {pausedAll ? <Play size={13} /> : <Pause size={13} />}
              {pausedAll ? 'Voltar para todos' : 'Pausar para todos'}
            </button>
          )}
        </span>
      </div>
      {mine?.partial && !pausedAll && <div className="agent-top-heard">“{mine.partial}”</div>}
      {mine?.error && <div className="agent-top-note">{mine.error}</div>}
      {showLast && <Card who={plain(last.by?.displayName || 'Alguém')} ask={last.ask} state={last.state} text={last.text} />}
    </div>
  );
}

/** O assistente da janela ouvindo (a conversa por voz no balão do assistente). */
function WindowSection() {
  const w = useStore((s) => s.windowAgent);
  if (!w) return null;
  return (
    <div className="agent-top-sec">
      <div className="agent-top-row">
        {w.state === 'thinking' || w.state === 'connecting' ? <LoaderCircle size={15} className="spin agent-top-ico" /> : <Mic size={15} className="agent-top-ico" />}
        <span className="agent-top-label">{WINDOW_STATE[w.state] || WINDOW_STATE.listening}</span>
      </div>
      {w.partial && <div className="agent-top-heard">“{w.partial}”</div>}
      {w.error && <div className="agent-top-note">{w.error}</div>}
      {w.ask && (w.state === 'thinking' || w.state === 'speaking') && <Card ask={w.ask} state={w.state === 'thinking' ? 'thinking' : 'speak'} text={w.reply} />}
    </div>
  );
}

/** Na barra de cena do topo: flutua ao lado das opções de áudio, sem empurrar nada, enquanto algum assistente ouve. */
export function AgentTopPanel() {
  const call = useStore((s) => {
    const g = s.voice && !s.voice.dm ? s.voiceAgent[s.voice.guildId] : null;
    return Boolean(g?.enabled && g.ownerReady && g.available);
  });
  const win = useStore((s) => Boolean(s.windowAgent));
  if (!call && !win) return null;
  return (
    <div className="agent-top glass" role="status" aria-live="polite" aria-label="Assistente ouvindo">
      {call && <CallSection />}
      {win && <WindowSection />}
    </div>
  );
}

/**
 * Conversar por voz na janela do assistente: cada fala vira um pedido e a resposta é falada aqui. `onAsk(texto)`:
 * o pedido entendido (o balão mostra enquanto o assistente pensa). O estado também vai para o painel do topo.
 */
export function useAgentVoice({ onAsk } = {}) {
  const [st, setSt] = useState({ on: false, state: 'off', partial: '', error: null, ask: '', reply: '' });
  const ref = useRef(null);
  const set = (patch) => setSt((s) => ({ ...s, ...patch }));
  useEffect(() => {
    useStore.setState({ windowAgent: st.on ? { state: st.state, partial: st.partial, error: st.error, ask: st.ask, reply: st.reply } : null });
  }, [st]);
  const stop = (error = null) => {
    const cur = ref.current;
    ref.current = null;
    cur?.ctl?.stop();
    cur?.mic.getTracks().forEach((t) => t.stop());
    stopSpeech();
    setSt({ on: false, state: 'off', partial: '', error, ask: '', reply: '' });
    useStore.setState({ windowAgent: null });
    if (error) useStore.getState().notify(error, 'info');
  };
  const start = async () => {
    if (ref.current) return;
    const store = useStore.getState();
    const { base, token } = store.voiceLink();
    set({ on: true, state: 'connecting', error: null, partial: '' });
    let mic;
    try {
      mic = await openMic(store.prefs.devices?.mic);
    } catch (e) {
      return stop(e.name === 'NotAllowedError' ? 'O microfone foi bloqueado: libere nas permissões do navegador.' : `Microfone indisponível (${e.message}).`);
    }
    const session = { mic, ctl: null };
    ref.current = session;
    const onEvent = (ev) => {
      if (ref.current !== session) return;
      switch (ev.type) {
        case 'ready':
          return set({ state: 'listening' });
        case 'partial':
          return set({ partial: ev.text });
        case 'final':
          if (ev.command) {
            onAsk?.(ev.text);
            return set({ partial: '', state: 'thinking', ask: ev.text, reply: '', error: null });
          }
          return set({ partial: '' });
        case 'thinking':
          return set({ state: 'thinking' });
        case 'busy':
          return set({ error: 'O assistente ainda está cuidando do pedido anterior.' });
        case 'failed':
          return console.warn('[assistente]', ev.detail);
        case 'speak':
          set({ state: 'speaking', reply: ev.text });
          // o microfone não deve ouvir a própria resposta
          session.ctl.setPaused(true);
          return playSpeech(`${base}/api/agent/voice/speech/${encodeURIComponent(ev.id)}`, { token, volume: useStore.getState().prefs.agentVoiceVolume ?? 1 }).then(() => {
            if (ref.current !== session) return;
            setTimeout(() => ref.current === session && session.ctl.setPaused(false), 300);
            set({ state: 'listening', ask: '', reply: '' });
          });
        case 'error':
          return set({ error: ev.error, state: 'listening' });
        case 'down':
          return stop('Não deu para falar com o assistente agora.');
        case 'closed':
          return stop();
        default:
      }
    };
    session.ctl = startListening({ base, token, mode: 'window', stream: mic, context: requestContext, onEvent });
  };
  useEffect(() => () => stop(), []);
  return { ...st, start, stop: () => stop(), toggle: () => (ref.current ? stop() : start()) };
}

/** O botão de falar com o assistente (ao lado do mandar, na janela dele). */
export function AgentMicButton({ voice, disabled }) {
  return (
    <button
      type="button"
      className={`agent-mic round${voice.on ? ' on' : ''}`}
      onClick={voice.toggle}
      disabled={disabled && !voice.on}
      title={voice.on ? 'Parar de falar com o assistente' : 'Falar com o assistente'}
      aria-label={voice.on ? 'Parar de falar com o assistente' : 'Falar com o assistente'}
      aria-pressed={voice.on}
    >
      <Mic size={17} />
    </button>
  );
}
