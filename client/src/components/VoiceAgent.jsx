/**
 * Assistente por voz (veja server/src/voice_agent.rs e lib/voiceAgent.js):
 * - `GuildVoiceAgent`: as opções dos administradores (Configurações do servidor → Geral → Voz): o assistente do
 *   servidor nos canais de voz e no chat (@assistente), e a palavra de ativação;
 * - `AgentTopPanel`: na barra de cena do topo, um painel flutuante sempre que algum assistente está ouvindo (o da
 *   chamada ou o da janela): o estado, o que está sendo ouvido e o pedido em andamento com a resposta;
 * - `useAgentVoice` + `AgentMicButton`: conversar por voz na janela do assistente.
 */
import { useEffect, useRef, useState } from 'react';
import { Sparkles, Mic, MicOff, LoaderCircle, Volume2, Volume1, VolumeX, Pause, Play, Zap, X, Ban, AudioLines, History, Square, CircleAlert, MessagesSquare, ChevronDown, Check } from 'lucide-react';
import { useStore } from '../store.js';
import { startListening, playSpeech, stopSpeech, openMic } from '../lib/voiceAgent.js';
import { requestContext } from '../lib/agentContext.js';
import { plain } from '../lib/text.js';
import { SoundIcon } from './SoundIcons.jsx';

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
      return true;
    } catch (e) {
      st.notify(e.message);
      return false;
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
      {cfg.enabled && (
        <>
          <StopWordsEditor
            label="Frases para parar a fala"
            words={cfg.stopWords || []}
            defaults={cfg.stopWordsDefault || []}
            busy={busy}
            onSave={(list) => save({ stopWords: list })}
            hint="Enquanto o assistente responde na chamada, qualquer pessoa dela que fale uma destas frases (sozinha ou com até duas palavras a mais) faz ele parar de falar para todos. Também dá para parar no botão do painel do topo."
          />
        </>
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
function Card({ who, ask, state, text, stoppedBy, word }) {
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
        ) : state === 'stopped' ? (
          <>
            <Square size={11} aria-hidden="true" />{' '}
            <span>
              Parou de falar{stoppedBy ? ` (${plain(stoppedBy.displayName || 'alguém')}${word ? `: “${word}”` : ''})` : ''}
            </span>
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
function CallSection({ health }) {
  const guildId = useStore((s) => (s.voice?.dm ? null : s.voice?.guildId));
  const channelId = useStore((s) => s.voice?.channelId);
  const speaking = useStore((s) => s.agentSpeaking);
  const cfg = useStore((s) => (guildId ? s.voiceAgent[guildId] : null));
  const mine = useStore((s) => s.callAgent);
  const last = useStore((s) => s.callAgentLast);
  const floor = useStore((s) => s.callAgentFloor);
  const pausedAll = useStore((s) => s.callAgentPaused);
  const meId = useStore((s) => s.me?.id);
  const pausedMe = useStore((s) => Boolean(s.prefs.voiceAgentOff));
  const [now, setNow] = useState(Date.now());
  // o histórico das conversas por voz (recolhido; abre no botão da barra)
  const [histOpen, setHistOpen] = useState(false);
  useEffect(() => {
    if (!last) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [last]);
  const soundsOnly = !(cfg?.enabled && cfg.ownerReady);
  const histButton = <HistoryButton open={histOpen} onToggle={() => setHistOpen((o) => !o)} />;
  const histPanel = histOpen && <VoiceHistory guildId={guildId} />;
  if (!cfg?.available || (soundsOnly && !(cfg.triggerCount > 0) && !cfg.musicVoice)) return null;
  const st = useStore.getState();
  const word = mine?.word || cfg.word;
  if (soundsOnly) {
    // só os sons por palavra: a voz passa pelo reconhecimento de voz, mas ninguém fala com o assistente
    return (
      <div className="agent-top-sec">
        <div className="agent-top-row">
          <AudioLines size={15} className="agent-top-ico" aria-hidden="true" />
          <span className="agent-top-label">
            {(() => {
              const what = [cfg.triggerCount > 0 && 'Gatilhos falados', cfg.musicVoice && 'músicas por voz'].filter(Boolean).join(' e ');
              const cap = what.charAt(0).toUpperCase() + what.slice(1);
              // só as músicas: feminino; com os sons: masculino
              const end = cfg.triggerCount > 0 ? 'os' : 'as';
              return pausedMe ? `${cap} pausad${end} para você` : `${cap} ligad${end}`;
            })()}
          </span>
          <span className="agent-top-actions">
            {cfg.musicVoice && histButton}
            <HeardButton guildId={guildId} />
            <button
              type="button"
              className="agent-top-btn"
              onClick={() => st.setAppearance({ voiceAgentOff: !pausedMe })}
              title={pausedMe ? 'Voltar a mandar a sua voz para os sons por palavra' : 'Não mandar a sua voz para os sons por palavra'}
            >
              {pausedMe ? <Mic size={13} /> : <MicOff size={13} />}
              {pausedMe ? 'Voltar' : 'Pausar para mim'}
            </button>
          </span>
        </div>
        {!pausedMe && (
          <div className="agent-top-hint">{cfg.musicVoice ? `Diga “${cfg.musicWords?.[0]?.word || 'toque'} <música>”` : 'Falar a frase de um gatilho dispara o evento dele'}</div>
        )}
        {cfg.musicVoice && histPanel}
      </div>
    );
  }
  let label;
  if (cfg.blockedMe) label = 'Assistente ouvindo a chamada (você não fala com ele neste servidor)';
  else if (pausedAll) label = `Assistente pausado para todos${pausedAll.by ? ` por ${plain(pausedAll.by)}` : ''}`;
  else if (floor?.by) label = floor.by.id === meId ? 'Ouvindo só você: diga o pedido' : `Ouvindo só ${plain(floor.by.displayName)}…`;
  else if (pausedMe) label = 'Assistente pausado para você (não fala nem ouve as respostas)';
  else label = mine ? CALL_STATE[mine.state] || CALL_STATE.listening : 'Assistente na chamada';
  const showLast = last && (last.state === 'thinking' || now - last.at < 20000);
  // a resposta tocando agora: o botão de parar (para todos da chamada, como dizer "para de falar")
  const canStop = last?.state === 'speak' && speaking && !pausedMe && !cfg.blockedMe;
  const stopAll = () => {
    stopSpeech();
    st.api()
      .post(`/api/agent/voice/channels/${channelId}/stop-speech`, {})
      .catch(() => {});
  };
  const hint = !cfg.blockedMe && !pausedAll && !floor && !pausedMe && mine?.state !== 'off' ? `Diga “${word}” e o pedido` : null;
  return (
    <div className={`agent-top-sec${floor ? ' floor' : ''}${pausedAll ? ' paused' : ''}`}>
      <div className="agent-top-row">
        <Sparkles size={15} className="agent-top-ico" aria-hidden="true" />
        <span className="agent-top-label">{label}</span>
        <HealthAlert health={health} voice />
        <span className="agent-top-actions">
          {canStop && (
            <button type="button" className="agent-top-btn stop" onClick={stopAll} title="Parar a fala do assistente para todos (ou diga “para de falar”)">
              <Square size={11} fill="currentColor" />
              Parar
            </button>
          )}
          {histButton}
          <HeardButton guildId={guildId} />
          {!pausedMe && <SpeechVolume />}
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
      {hint && <div className="agent-top-hint">{hint}</div>}
      {mine?.partial && !pausedAll && <div className="agent-top-heard">“{mine.partial}”</div>}
      {mine?.error && <div className="agent-top-note">{mine.error}</div>}
      {showLast && <Card who={plain(last.by?.displayName || 'Alguém')} ask={last.ask} state={last.state} text={last.text} stoppedBy={last.stoppedBy} word={last.word} />}
      {histPanel}
    </div>
  );
}

/** O botão da barra que abre e recolhe o histórico das conversas por voz com o assistente. */
function HistoryButton({ open, onToggle }) {
  return (
    <button
      type="button"
      className={`agent-top-btn icon hist${open ? ' on' : ''}`}
      aria-expanded={open}
      aria-label={open ? 'Recolher o histórico da conversa por voz' : 'Histórico da conversa por voz'}
      title={open ? 'Recolher o histórico' : 'Histórico: as suas últimas 5 conversas por voz com o assistente'}
      onClick={onToggle}
    >
      <MessagesSquare size={13} />
      <ChevronDown size={11} className="hist-chev" />
    </button>
  );
}

/** Nomes curtos das ações que aparecem no histórico (o resto aparece pelo nome da ferramenta). */
const TOOL_LABEL = {
  music_search: 'buscou a música',
  music_add: 'pôs na fila',
  music_control: 'controlou a música',
  call_user: 'ligou',
  send_message: 'mandou mensagem',
  create_channel: 'criou canal',
  delete_channel: 'apagou canal',
  web_search: 'pesquisou na internet',
  search_internet: 'pesquisou na internet',
  schedule_message: 'agendou mensagem',
  schedule_action: 'agendou ação',
  schedule_task: 'agendou tarefa',
  update_channel: 'mudou o canal',
  send_notification: 'mandou aviso',
  voice_moderate: 'moderou a chamada',
  music_favorite: 'favoritou a música',
  music_move: 'mudou a fila',
};
/** As consultas (ler, listar) não aparecem como ações no histórico. */
const isLookup = (name) => /^(list_|get_|read_|search_messages$|voice_channels$|music_queue$|music_favorites$|call_quality$)/.test(name || '');

/**
 * As últimas 5 conversas por voz com o assistente do servidor (o pedido ou a ação e a resposta), só as de quem olha;
 * o dono do servidor escolhe de quem ver. Atualiza sozinho a cada conversa nova (`agent:server-log`).
 */
function VoiceHistory({ guildId }) {
  const meId = useStore((s) => s.me?.id);
  const tick = useStore((s) => s.agentLogTick?.[guildId] || 0);
  const [who, setWho] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    useStore
      .getState()
      .api()
      .get(`/api/agent/voice/guilds/${guildId}/history${who ? `?user=${encodeURIComponent(who)}` : ''}`)
      .then((d) => alive && (setData(d), setError(null)))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [guildId, who, tick]);
  const people = data?.people || [];
  const mineFirst = [{ id: meId, displayName: 'Você' }, ...people.filter((p) => p.id !== meId)];
  const entries = data?.entries || [];
  const time = (at) => new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="agent-hist" role="region" aria-label="Histórico da conversa por voz">
      <div className="agent-hist-head">
        <span>{data?.owner && who && who !== meId ? `Últimas conversas de ${plain(data.user?.displayName || '?')}` : 'Suas últimas conversas por voz'}</span>
        {data?.owner && mineFirst.length > 1 && (
          <select value={who || meId} onChange={(e) => setWho(e.target.value === meId ? '' : e.target.value)} aria-label="De quem ver o histórico">
            {mineFirst.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === meId ? 'Você' : plain(p.displayName)}
              </option>
            ))}
          </select>
        )}
      </div>
      {error && <div className="agent-top-note">{error}</div>}
      {!error && data && !entries.length && <div className="agent-hist-empty">Nenhuma conversa por voz com o assistente ainda.</div>}
      {!data && !error && <div className="agent-hist-empty">Carregando…</div>}
      <ol className="agent-hist-list">
        {entries.map((e) => {
          const acts = (e.tools || []).filter((t) => !isLookup(t.name));
          return (
          <li key={e.id} className={e.status === 'error' ? 'fail' : undefined}>
            <div className="agent-hist-q">
              <time>{time(e.at)}</time>
              <span>“{e.question}”</span>
            </div>
            {acts.length > 0 && (
              <div className="agent-hist-tools">
                {acts.map((t, i) => (
                  <span key={i} className={`agent-hist-tool${t.ok === false ? ' fail' : ''}`}>
                    {t.ok === false ? <X size={10} /> : <Check size={10} />}
                    {TOOL_LABEL[t.name] || t.name}
                  </span>
                ))}
              </div>
            )}
            <div className="agent-hist-a">{e.answer || '—'}</div>
          </li>
          );
        })}
      </ol>
    </div>
  );
}

/** O assistente da janela ouvindo (a conversa por voz no balão do assistente; continua com o balão fechado). */
function WindowSection({ health }) {
  const w = useStore((s) => s.windowAgent);
  if (!w) return null;
  return (
    <div className="agent-top-sec">
      <div className="agent-top-row">
        {w.state === 'thinking' || w.state === 'connecting' ? <LoaderCircle size={15} className="spin agent-top-ico" /> : <Mic size={15} className="agent-top-ico" />}
        <span className="agent-top-label">{w.state === 'listening' && w.armed ? 'Pode falar o seu pedido' : WINDOW_STATE[w.state] || WINDOW_STATE.listening}</span>
        <HealthAlert health={health} />
        <span className="agent-top-actions">
          {w.state === 'speaking' && (
            <button type="button" className="agent-top-btn stop" onClick={stopWindowSpeech} title="Parar de falar (ou diga “para de falar”)">
              <Square size={11} fill="currentColor" />
              Parar
            </button>
          )}
          <SpeechVolume />
          <button type="button" className="agent-top-btn icon" onClick={() => stopWindowVoice()} title="Desligar a conversa por voz com o seu assistente" aria-label="Desligar a conversa por voz">
            <MicOff size={13} />
          </button>
        </span>
      </div>
      {w.wake && w.state === 'listening' && !w.armed && !w.partial && <div className="agent-top-hint">Diga “{w.word}” e o pedido</div>}
      {w.partial && <div className="agent-top-heard">“{w.partial}”</div>}
      {w.error && <div className="agent-top-note">{w.error}</div>}
      {w.ask && (w.state === 'thinking' || w.state === 'speaking') && <Card ask={w.ask} state={w.state === 'thinking' ? 'thinking' : 'speak'} text={w.reply} />}
    </div>
  );
}

/** Abre "O que o assistente ouviu": as últimas leituras da voz e o que cada uma ativou. */
function HeardButton({ guildId }) {
  return (
    <button
      type="button"
      className="agent-top-btn icon"
      aria-label="O que o assistente ouviu"
      title="O que o assistente ouviu (as últimas falas e o que ativaram)"
      onClick={() => useStore.getState().openModal({ type: 'agentHeard', guildId })}
    >
      <History size={13} />
    </button>
  );
}

const HEARD_KIND = {
  assistant: ['Assistente', 'ok'],
  armed: ['Palavra de ativação', 'ok'],
  sound: ['Som', 'sound'],
  event: ['Gatilho', 'sound'],
  music: ['Música', 'music'],
  stop: ['Parar a fala', 'ok'],
  filtered: ['Filtro', 'warn'],
  ignored: ['Ignorada', 'warn'],
  none: ['Sem ativação', 'none'],
};

/**
 * "O que o assistente ouviu" (botão na barra do agente), no estilo do diagnóstico da chamada: as 5 últimas leituras
 * do reconhecimento de voz de quem olha (ou, para administradores do servidor, de outra pessoa) e o que cada uma
 * ativou. Em tempo real: o que está sendo ouvido agora aparece na hora, e cada leitura nova chega por aviso do servidor
 * (`agent:heard`).
 */
export function AgentHeardModal({ guildId, close }) {
  const meId = useStore((s) => s.me?.id);
  const tick = useStore((s) => s.heardTick);
  const live = useStore((s) => s.callAgentLive);
  const listening = useStore((s) => Boolean(s.callAgent && s.callAgent.state !== 'off'));
  const [who, setWho] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);
  const [, setNow] = useState(0);
  const target = who || meId;
  const load = () =>
    useStore
      .getState()
      .api()
      .get(`/api/agent/voice/guilds/${guildId}/heard${who ? `?user=${encodeURIComponent(who)}` : ''}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(e.message));
  useEffect(() => {
    load();
  }, [guildId, who]);
  // leitura nova desta pessoa (ou de alguém, para a lista de pessoas do administrador)
  useEffect(() => {
    if (tick?.guildId === guildId && (tick.userId === target || data?.admin)) load();
  }, [tick?.n]);
  // o "ao vivo" some sozinho depois de uns segundos sem fala
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const people = data?.people || [];
  const options = [{ id: '', displayName: 'Eu' }, ...people.filter((p) => p.id !== meId)];
  const mine = !who || who === meId;
  const liveText = mine && live && Date.now() - live.at < 4000 ? live.text : null;
  const entries = data?.entries || [];
  const report = entries
    .map((h) => `${new Date(h.at).toLocaleTimeString('pt-BR')}  "${h.text}"  → ${h.activation.map((a) => `${(HEARD_KIND[a.kind] || [a.kind])[0]}${a.detail ? `: ${a.detail}` : ''}`).join(', ')}`)
    .join('\n');
  return (
    <>
      <div className="modal-body">
        <h2>O que o assistente ouviu</h2>
        <p className="sub">As últimas falas que o reconhecimento de voz entendeu nesta chamada e o que cada uma ativou (só na memória, por 30 min).</p>
        {data?.admin && options.length > 1 && (
          <label className="field heard-who">
            <span>De quem</span>
            <select value={who} onChange={(e) => setWho(e.target.value)}>
              {options.map((p) => (
                <option key={p.id || 'eu'} value={p.id}>
                  {p.id ? plain(p.displayName) : 'Eu'}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="latency-chart heard-panel">
          <div className="lc-title">
            <b>{mine ? 'Você' : plain(data?.user?.displayName || '')}</b>
            <span>
              {mine ? (listening ? 'ao vivo · cada fala aparece assim que termina' : 'o assistente não está ouvindo você agora') : 'atualiza a cada fala'}
            </span>
          </div>
          {mine && (
            <div className={`heard-live${liveText ? ' on' : ''}`} aria-live="polite">
              <span className="heard-dot" aria-hidden="true" />
              {liveText ? `“${liveText}”` : listening ? 'Esperando fala…' : '—'}
            </div>
          )}
          {error && <div className="lc-empty heard-empty">{error}</div>}
          {!error && data && !entries.length && <div className="lc-empty heard-empty">Nenhuma fala entendida ainda (ou faz mais de 30 minutos).</div>}
          {entries.length > 0 && (
            <table className="lc-table heard-table">
              <thead>
                <tr>
                  <th>Hora</th>
                  <th>Fala</th>
                  <th>Ativação</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((h) => (
                  <tr key={`${h.at}-${h.text}`}>
                    <td>{new Date(h.at).toLocaleTimeString('pt-BR')}</td>
                    <td className="heard-text">“{h.text}”</td>
                    <td>
                      {h.activation.map((a, i) => {
                        const [label, tone] = HEARD_KIND[a.kind] || [a.kind, 'none'];
                        return (
                          <span key={i} className={`heard-tag ${tone}`} title={a.detail || ''}>
                            <span className="lc-key" />
                            {label}
                            {a.detail && a.kind !== 'assistant' ? `: ${a.detail}` : ''}
                          </span>
                        );
                      })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn ghost" onClick={close}>
          Fechar
        </button>
        <button
          className={`btn${copied ? ' green' : ''}`}
          disabled={!entries.length}
          onClick={() => {
            navigator.clipboard?.writeText(report).catch(() => {});
            setCopied(true);
          }}
        >
          {copied ? 'Copiado' : 'Copiar'}
        </button>
      </div>
    </>
  );
}

/**
 * Configurações do servidor → Geral → Voz: músicas por voz. "toque <música>" (ou outra palavra da lista) no começo da
 * fala busca a música e põe a primeira na fila, sem o assistente; a voz avisa a todos.
 */
export function GuildMusicVoice({ guildId }) {
  const agent = useStore((s) => s.config?.agent === true);
  const musicOn = useStore((s) => s.config?.modules?.music !== false);
  const cfg = useStore((s) => s.voiceAgent[guildId]);
  const [word, setWord] = useState('');
  const [lang, setLang] = useState('pt');
  const [busy, setBusy] = useState(false);
  const st = useStore.getState();
  if (!agent || !musicOn || !cfg) return null;
  const words = cfg.musicWords || [];
  const save = async (patch) => {
    setBusy(true);
    try {
      const d = await st.api().put(`/api/agent/voice/guilds/${guildId}`, patch);
      useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } }));
      return true;
    } catch (e) {
      st.notify(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field voice-triggers music-voice">
      <label className="checkbox">
        <input type="checkbox" checked={Boolean(cfg.musicVoice)} disabled={busy} onChange={(e) => save({ musicVoice: e.target.checked })} />
        <span>
          Tocar músicas por voz
          <small className="check-hint">
            Quem pode pôr músicas fala, no começo da frase, uma palavra da lista e o nome da música (“toque Evidências”, “play Shape of You”): a
            música é buscada no YouTube e no Spotify, sem o assistente, a primeira entra na fila e uma voz avisa a todos. O idioma de cada palavra
            ajusta a busca.{!cfg.available && ' O servidor de modelos de voz não está ligado agora.'}
          </small>
        </span>
      </label>
      {cfg.musicVoice && (
        <>
          <ul className="voice-triggers-list">
            {words.map((m) => (
              <li key={m.word}>
                <span className="voice-trigger-word">“{m.word} …”</span>
                <span className="voice-trigger-sound">{m.lang === 'en' ? 'busca em inglês' : 'busca em português'}</span>
                <button
                  type="button"
                  className="ico-btn"
                  disabled={busy || words.length <= 1}
                  aria-label={`Tirar a palavra ${m.word}`}
                  title={words.length <= 1 ? 'Deixe pelo menos uma palavra (ou desligue a opção)' : 'Tirar'}
                  onClick={() => save({ musicWords: words.filter((x) => x.word !== m.word) })}
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
          <form
            className="voice-triggers-add"
            onSubmit={async (e) => {
              e.preventDefault();
              if (word.trim() && (await save({ musicWords: [...words, { word: word.trim(), lang }] }))) setWord('');
            }}
          >
            <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="palavra (ex.: bota)" maxLength={24} aria-label="Nova palavra de música" disabled={busy} />
            <select value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Idioma da busca" disabled={busy}>
              <option value="pt">Português</option>
              <option value="en">Inglês</option>
            </select>
            <button className="btn small-btn" disabled={busy || !word.trim()}>
              Adicionar
            </button>
          </form>
        </>
      )}
    </div>
  );
}

/**
 * O volume da voz do assistente (vale para o da chamada e o da janela, na hora): fica recolhido no ícone e abre ao
 * clicar nele.
 */
function SpeechVolume() {
  const volume = useStore((s) => s.prefs.agentVoiceVolume ?? 1);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    // fecha ao clicar fora
    const away = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const Icon = volume === 0 ? VolumeX : volume < 0.6 ? Volume1 : Volume2;
  const pct = Math.round(volume * 100);
  return (
    <span ref={ref} className={`agent-vol${open ? ' open' : ''}`}>
      <button
        type="button"
        className="agent-top-btn icon"
        aria-expanded={open}
        aria-label={`Volume da voz do assistente: ${pct}%`}
        title={`Volume da voz do assistente: ${pct}%`}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon size={13} />
      </button>
      {open && (
        <span className="agent-vol-pop">
          <input
            type="range"
            min="0"
            max="150"
            step="5"
            value={pct}
            aria-label="Volume da voz do assistente"
            onChange={(e) => useStore.getState().setAppearance({ agentVoiceVolume: Number(e.target.value) / 100 })}
          />
          <small>{pct}%</small>
        </span>
      )}
    </span>
  );
}

/** Na barra de cena do topo: flutua ao lado das opções de áudio, sem empurrar nada, enquanto algum assistente ouve. */
export function AgentTopPanel() {
  // 'on': ouvindo a chamada; 'down': o servidor tem o assistente (ou gatilhos), mas a voz não está ao alcance
  const call = useStore((s) => {
    const g = s.voice && !s.voice.dm ? s.voiceAgent[s.voice.guildId] : null;
    if (!g || !((g.enabled && g.ownerReady) || g.triggerCount > 0 || g.musicVoice)) return null;
    return g.available ? 'on' : 'down';
  });
  const win = useStore((s) => Boolean(s.windowAgent));
  if (!call && !win) return null;
  return <TopPanel call={call} win={win} />;
}

function TopPanel({ call, win }) {
  const health = useModelsHealth();
  const down = call === 'down' && healthProblems(health, { voice: true }).length > 0;
  if (call !== 'on' && !down && !win) return null;
  return (
    <div className="agent-top glass" role="status" aria-live="polite" aria-label="Assistente ouvindo">
      {call === 'on' && <CallSection health={health} />}
      {down && (
        <div className="agent-top-sec">
          <div className="agent-top-row">
            <MicOff size={15} className="agent-top-ico" aria-hidden="true" />
            <span className="agent-top-label">Assistente sem ouvir a chamada</span>
            <HealthAlert health={health} voice />
          </div>
          <div className="agent-top-hint">O servidor de modelos de voz está fora do ar</div>
        </div>
      )}
      {win && <WindowSection health={health} />}
    </div>
  );
}

/**
 * Conversar por voz na janela do assistente: cada fala vira um pedido e a resposta é falada aqui. A conversa fica fora
 * do balão (na loja, `windowAgent`): fechar o balão não para de ouvir nem de responder; o painel do topo mostra o
 * estado. Enquanto a resposta toca, o microfone continua ligado só para as frases de parar ("para de falar", "ok"…),
 * que o servidor reconhece (`stop`); o botão de parar faz o mesmo.
 */
let winSession = null; // { mic, ctl, endAfterSpeech }

// O assistente ligou para alguém: a conversa por voz com ele desliga depois da resposta (senão ele ouviria a ligação
// e cada frase viraria um pedido).
if (typeof window !== 'undefined') {
  window.addEventListener('agent-call-started', () => {
    const s = winSession;
    if (!s) return;
    s.endAfterSpeech = true;
    setTimeout(() => winSession === s && stopWindowVoice(), 60_000);
  });
}

function setWin(patch) {
  useStore.setState((s) => ({ windowAgent: { ...(s.windowAgent || { state: 'off', partial: '', error: null, ask: '', reply: '' }), ...patch } }));
}

export function stopWindowVoice(error = null) {
  const cur = winSession;
  winSession = null;
  cur?.ctl?.stop();
  cur?.mic.getTracks().forEach((t) => t.stop());
  stopSpeech();
  useStore.setState({ windowAgent: null });
  if (error) useStore.getState().notify(error, 'info');
}

/** Para só a resposta que está tocando (a conversa por voz continua ouvindo). */
export function stopWindowSpeech() {
  stopSpeech();
}

export async function startWindowVoice() {
  if (winSession) return;
  const store = useStore.getState();
  const { base, token } = store.voiceLink();
  setWin({ state: 'connecting', error: null, partial: '', ask: '', reply: '' });
  let mic;
  try {
    mic = await openMic(store.prefs.devices?.mic);
  } catch (e) {
    return stopWindowVoice(e.name === 'NotAllowedError' ? 'O microfone foi bloqueado: libere nas permissões do navegador.' : `Microfone indisponível (${e.message}).`);
  }
  const session = { mic, ctl: null };
  winSession = session;
  const mine = () => winSession === session;
  const onEvent = (ev) => {
    if (!mine()) return;
    switch (ev.type) {
      case 'ready':
        // `wake`: só com a palavra de ativação (Configurações → Assistente), como no canal de voz
        return setWin({ state: 'listening', wake: Boolean(ev.wake), word: ev.word || 'assistente', armed: false });
      case 'wake':
        return setWin({ wake: Boolean(ev.wake), word: ev.word || 'assistente', armed: false });
      case 'armed':
        // disse só a palavra: a próxima fala (em até 8 s, como no servidor) vira o pedido
        clearTimeout(session.armTimer);
        session.armTimer = setTimeout(() => mine() && setWin({ armed: false }), 8000);
        return setWin({ armed: true });
      case 'partial':
        return setWin({ partial: ev.text });
      case 'final':
        if (ev.command) return setWin({ partial: '', state: 'thinking', ask: ev.text, reply: '', error: null, armed: false });
        return setWin({ partial: '' });
      case 'thinking':
        return setWin({ state: 'thinking' });
      case 'busy':
        return setWin({ error: 'O assistente ainda está cuidando do pedido anterior.' });
      case 'failed':
        return console.warn('[assistente]', ev.detail);
      case 'stop':
        // falou uma frase de parar: corta a resposta (o servidor já sabe)
        return stopSpeech();
      case 'speak':
        setWin({ state: 'speaking', reply: ev.text, error: null });
        session.ctl.send({ type: 'speaking', on: true });
        return playSpeech(`${base}/api/agent/voice/speech/${encodeURIComponent(ev.id)}`, { token, volume: useStore.getState().prefs.agentVoiceVolume ?? 1 }).then(() => {
          if (!mine()) return;
          if (session.endAfterSpeech) return stopWindowVoice();
          session.ctl.send({ type: 'speaking', on: false });
          setWin({ state: 'listening', ask: '', reply: '' });
        });
      case 'error':
        if (session.endAfterSpeech) return stopWindowVoice();
        return setWin({ error: ev.error, state: 'listening' });
      case 'down':
        return stopWindowVoice('Não deu para falar com o assistente agora.');
      case 'closed':
        return stopWindowVoice();
      default:
    }
  };
  session.ctl = startListening({ base, token, mode: 'window', stream: mic, context: requestContext, onEvent });
}

/** O estado da conversa por voz da janela e os comandos (para o balão e o botão do microfone). */
export function useAgentVoice() {
  const w = useStore((s) => s.windowAgent);
  return {
    on: Boolean(w),
    state: w?.state || 'off',
    partial: w?.partial || '',
    error: w?.error || null,
    ask: w?.ask || '',
    reply: w?.reply || '',
    start: startWindowVoice,
    stop: () => stopWindowVoice(),
    stopSpeaking: stopWindowSpeech,
    toggle: () => (winSession ? stopWindowVoice() : startWindowVoice()),
  };
}

/** O botão de falar com o assistente (ao lado do mandar, na janela dele); enquanto a resposta toca, para a fala. */
export function AgentMicButton({ voice, disabled }) {
  if (voice.state === 'speaking') {
    return (
      <button type="button" className="agent-mic round on stop" onClick={voice.stopSpeaking} title="Parar de falar (ou diga “para de falar”)" aria-label="Parar de falar">
        <Square size={14} fill="currentColor" />
      </button>
    );
  }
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

/* ------------------------------------------------------------------ servidor de modelos fora do ar */

/** O estado do LLM, do ASR e do TTS (`/api/agent/voice/health`), conferido a cada 30 s enquanto alguém mostra. */
const health = { value: null, at: 0, subs: new Set(), timer: null, loading: null };

function loadHealth() {
  if (health.loading) return health.loading;
  health.loading = useStore
    .getState()
    .api()
    .get('/api/agent/voice/health')
    .then((v) => {
      health.value = v;
      health.at = Date.now();
      health.subs.forEach((f) => f(v));
    })
    .catch(() => {})
    .finally(() => {
      health.loading = null;
    });
  return health.loading;
}

/** `initial`: o que já veio junto de outra resposta (`GET /api/agent`). */
export function useModelsHealth(initial = null) {
  const [v, setV] = useState(health.value || initial);
  useEffect(() => {
    if (initial && !health.value) setV(initial);
  }, [initial]);
  useEffect(() => {
    health.subs.add(setV);
    if (Date.now() - health.at > 25_000) loadHealth();
    if (!health.timer) health.timer = setInterval(loadHealth, 30_000);
    return () => {
      health.subs.delete(setV);
      if (!health.subs.size) {
        clearInterval(health.timer);
        health.timer = null;
      }
    };
  }, []);
  return v;
}

/** O que está fora do ar, em frases (vazio: tudo certo ou não usado). `voice`: só o que importa para a voz. */
export function healthProblems(h, { voice = false } = {}) {
  if (!h) return [];
  const out = [];
  if (h.llm === false && h.llmUsed) out.push('O LLM do servidor de modelos está fora do ar: o assistente usa outra chave do app, se houver.');
  if (h.asr === false) out.push(voice ? 'O reconhecimento de voz (ASR) está fora do ar: o assistente não ouve a chamada.' : 'O reconhecimento de voz (ASR) está fora do ar: falar com o assistente e transcrever áudios não funcionam.');
  if (h.tts === false) out.push('A voz do assistente (TTS) está fora do ar: as respostas não são faladas.');
  return out;
}

/** O ponto de exclamação vermelho: aparece quando algo do servidor de modelos está fora do ar; o aviso diz o quê. */
export function HealthAlert({ health: h, voice = false, className = '' }) {
  const problems = healthProblems(h, { voice });
  if (!problems.length) return null;
  const text = problems.join('\n');
  return (
    <span className={`health-alert ${className}`} role="img" aria-label={text} title={text} tabIndex={0} data-tip={text}>
      <CircleAlert size={15} aria-hidden="true" />
    </span>
  );
}

/* ------------------------------------------------------------------ frases de parar a fala */

/**
 * As frases que, faladas enquanto o assistente responde, fazem ele parar de falar. `words`: a lista atual; `defaults`:
 * as de sempre; `onSave(lista)`: guarda (lista vazia = as de sempre).
 */
export function StopWordsEditor({ words = [], defaults = [], busy, onSave, hint, label }) {
  const [text, setText] = useState('');
  const same = words.length === defaults.length && words.every((w, i) => w === defaults[i]);
  return (
    <div className="field stop-words">
      {label && <label>{label}</label>}
      <small>
        {hint ||
          'Falar uma destas frases enquanto o assistente responde faz ele parar de falar na hora (sozinha ou com até duas palavras a mais, como “ok, obrigado”). Maiúsculas, acentos e pontuação não importam.'}
      </small>
      <ul className="banned-words">
        {words.map((w) => (
          <li key={w}>
            {w}
            <button type="button" className="ico-btn" disabled={busy || words.length <= 1} aria-label={`Tirar ${w}`} title={words.length <= 1 ? 'Deixe pelo menos uma frase' : 'Tirar'} onClick={() => onSave(words.filter((x) => x !== w))}>
              <X size={12} />
            </button>
          </li>
        ))}
      </ul>
      <form
        className="gs-name-row"
        onSubmit={async (e) => {
          e.preventDefault();
          const extra = text
            .split(/[,\n]/)
            .map((w) => w.trim())
            .filter(Boolean);
          if (extra.length && (await onSave([...words, ...extra]))) setText('');
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="frases separadas por vírgula (ex.: valeu, pode parar)" maxLength={200} aria-label="Frases para parar a fala" disabled={busy} />
        <button className="btn small-btn" disabled={busy || !text.trim()}>
          Adicionar
        </button>
        {!same && defaults.length > 0 && (
          <button type="button" className="btn ghost small-btn" disabled={busy} onClick={() => onSave([])} title={`Voltar a: ${defaults.join(', ')}`}>
            Restaurar
          </button>
        )}
      </form>
    </div>
  );
}

/** Busca (e guarda na loja) as opções do assistente do servidor. */
function useGuildAgent(guildId) {
  const cfg = useStore((s) => s.voiceAgent[guildId]);
  useEffect(() => {
    useStore
      .getState()
      .api()
      .get(`/api/agent/voice/guilds/${guildId}`)
      .then((d) => useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } })))
      .catch(() => {});
  }, [guildId]);
  return cfg;
}

/**
 * Configurações do servidor → Sons e gatilhos: os gatilhos falados. Cada gatilho liga uma frase a um evento (tocar um
 * som, pausar a música, pôr uma música na fila…); quando alguém da chamada fala a frase, o evento roda com as permissões
 * de quem falou, sem chamar o assistente. O catálogo de eventos (e os argumentos de cada um) vem do servidor
 * (`server/src/voice_agent.rs`, EVENTS).
 */
export function GuildTriggers({ guildId, soundsOff }) {
  const agent = useStore((s) => s.config?.agent === true);
  const cfg = useGuildAgent(guildId);
  const [mine, setMine] = useState(null);
  const [word, setWord] = useState('');
  const [event, setEvent] = useState('');
  const [args, setArgs] = useState({});
  const [busy, setBusy] = useState(false);
  const st = useStore.getState();
  useEffect(() => {
    st.api()
      .get('/api/sounds')
      .then((d) => setMine(d.sounds || []))
      .catch(() => setMine([]));
  }, []);
  if (!agent || !cfg) return null;
  const list = cfg.triggers || [];
  const events = cfg.events || [];
  const def = events.find((e) => e.id === event);
  const groups = [...new Set(events.map((e) => e.group))];
  const save = async (triggers) => {
    setBusy(true);
    try {
      const d = await st.api().put(`/api/agent/voice/guilds/${guildId}`, { triggers: triggers.map((t) => ({ word: t.word, event: t.event, args: t.args || {} })) });
      useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } }));
      return true;
    } catch (e) {
      st.notify(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const pickEvent = (id) => {
    setEvent(id);
    // a primeira opção de cada escolha já vem marcada
    const d = events.find((e) => e.id === id);
    setArgs(Object.fromEntries((d?.args || []).filter((a) => a.kind === 'choice').map((a) => [a.key, a.options[0]?.value || ''])));
  };
  const ready = def && word.trim() && def.args.every((a) => String(args[a.key] || '').trim());
  const add = async (e) => {
    e.preventDefault();
    if (!ready) return;
    if (await save([...list, { word: word.trim(), event, args }])) {
      setWord('');
      setEvent('');
      setArgs({});
    }
  };
  const reserved = [...new Set([cfg.word, ...(cfg.reserved || [])])].join(', ');
  return (
    <div className="field voice-triggers">
      <small>
        Quando alguém da chamada fala a frase de um gatilho, o evento dele acontece na hora, sem chamar o assistente antes (“parar música” →
        pausar a música; “suspeito” → tocar o som “suspeito”). Vale com as permissões de quem falou. A voz passa pelo servidor de modelos de voz
        só quando há fala, e nada é gravado. Não dá para usar: {reserved}.{!cfg.available && ' O servidor de modelos de voz não está ligado agora.'}
      </small>
      {list.length > 0 && (
        <ul className="voice-triggers-list">
          {list.map((t) => (
            <li key={t.word}>
              <span className="voice-trigger-word">“{t.word}”</span>
              <span className="voice-trigger-arrow" aria-hidden="true">→</span>
              <span className="voice-trigger-sound">
                {t.event === 'play_sound' ? (
                  t.sound ? (
                    <>
                      <SoundIcon icon={t.sound.icon} className="snd-ico voice-trigger-ico" /> Tocar o som {t.sound.name}
                    </>
                  ) : (
                    <em>Tocar um som (o som foi apagado)</em>
                  )
                ) : (
                  t.label
                )}
                {t.event === 'play_sound' && soundsOff && <em> · os sons rápidos estão desligados</em>}
                <code className="voice-trigger-id">{t.event}</code>
              </span>
              <button
                type="button"
                className="ico-btn"
                disabled={busy}
                aria-label={`Tirar o gatilho ${t.word}`}
                title="Tirar"
                onClick={() => save(list.filter((x) => x.word !== t.word))}
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="voice-triggers-add trigger-form" onSubmit={add}>
        <input value={word} onChange={(e) => setWord(e.target.value)} placeholder="frase falada (ex.: parar música)" maxLength={40} aria-label="Frase do gatilho" disabled={busy} />
        <select value={event} onChange={(e) => pickEvent(e.target.value)} aria-label="Evento" disabled={busy}>
          <option value="">Escolha o evento…</option>
          {groups.map((g) => (
            <optgroup key={g} label={g}>
              {events
                .filter((e) => e.group === g)
                .map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.label} ({e.id})
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {def?.args.map((a) =>
          a.kind === 'sound' ? (
            <select key={a.key} value={args[a.key] || ''} onChange={(e) => setArgs({ ...args, [a.key]: e.target.value })} aria-label={a.label} disabled={busy || !mine}>
              <option value="">{mine && !mine.length ? 'Você ainda não tem sons rápidos' : `${a.label}: escolha um dos seus sons…`}</option>
              {(mine || []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          ) : a.kind === 'choice' ? (
            <select key={a.key} value={args[a.key] || ''} onChange={(e) => setArgs({ ...args, [a.key]: e.target.value })} aria-label={a.label} disabled={busy}>
              {a.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {a.label}: {o.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              key={a.key}
              value={args[a.key] || ''}
              onChange={(e) => setArgs({ ...args, [a.key]: e.target.value })}
              placeholder={a.label}
              maxLength={200}
              aria-label={a.label}
              disabled={busy}
            />
          ),
        )}
        <button className="btn small-btn" disabled={busy || !ready}>
          Adicionar
        </button>
      </form>
      {def?.args.some((a) => a.kind === 'sound') && mine && !mine.length && (
        <p className="kv">
          Este evento usa um dos seus sons rápidos, e você ainda não tem nenhum.{' '}
          <button type="button" className="btn small-btn" onClick={() => st.openModal({ type: 'sounds' })}>
            Abrir a biblioteca de sons
          </button>
        </p>
      )}
    </div>
  );
}

/** Configurações do servidor → Registro do assistente: o filtro de palavrões e as conversas com o assistente. */
export function GuildAgentLog({ guildId }) {
  const cfg = useGuildAgent(guildId);
  const st = useStore.getState();
  const [entries, setEntries] = useState(null);
  const [more, setMore] = useState(false);
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const tick = useStore((s) => s.agentLogTick?.[guildId] || 0);
  const load = async (before) => {
    const q = new URLSearchParams({ limit: '40' });
    if (before) q.set('before', String(before));
    if (status) q.set('status', status);
    const d = await st.api().get(`/api/agent/voice/guilds/${guildId}/log?${q}`);
    setEntries((cur) => (before ? [...(cur || []), ...d.entries] : d.entries));
    setMore(d.more);
  };
  // carrega de novo ao mudar o filtro e quando chega conversa nova (`agentLogTick`, veja a loja)
  useEffect(() => {
    load().catch((e) => st.notify(e.message));
  }, [guildId, status, tick]);
  useEffect(() => {
    if (!confirming) return undefined;
    const t = setTimeout(() => setConfirming(false), 5000);
    return () => clearTimeout(t);
  }, [confirming]);
  // apagar tudo pede um segundo clique (o aviso de confirmação fecharia as configurações)
  const clearAll = async () => {
    if (!confirming) return setConfirming(true);
    setConfirming(false);
    try {
      await st.api().del(`/api/agent/voice/guilds/${guildId}/log`);
      setEntries([]);
      setMore(false);
    } catch (e) {
      st.notify(e.message);
    }
  };
  const remove = async (id) => {
    try {
      await st.api().del(`/api/agent/voice/guilds/${guildId}/log/${id}`);
      setEntries((cur) => cur.filter((e) => e.id !== id));
    } catch (e) {
      st.notify(e.message);
    }
  };
  return (
    <>
      {cfg && <BannedWords guildId={guildId} cfg={cfg} />}
      <div className="settings-sec agent-log-head">
        Conversas com o assistente
        <span className="agent-log-tools">
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Mostrar">
            <option value="">Todas</option>
            <option value="ok">Respondidas</option>
            <option value="error">Com erro</option>
            <option value="filtered">Barradas pelo filtro</option>
          </select>
          {entries?.length > 0 && (
            <button type="button" className={`btn small-btn${confirming ? ' red' : ''}`} onClick={clearAll}>
              {confirming ? 'Clique de novo para apagar tudo' : 'Apagar tudo'}
            </button>
          )}
        </span>
      </div>
      <small className="kv">
        Cada pedido ao assistente do servidor (na chamada e com @assistente): quem pediu, onde, o que respondeu e as ferramentas que usou. Ficam
        as últimas 2.000 conversas, por até 90 dias.
      </small>
      {entries === null ? (
        <p className="kv">Carregando…</p>
      ) : entries.length === 0 ? (
        <p className="kv agent-log-empty">Nenhuma conversa registrada{status ? ' com esse filtro' : ''}.</p>
      ) : (
        <ul className="agent-log">
          {entries.map((e) => (
            <li key={e.id} className={`agent-log-item ${e.status}`}>
              <button type="button" className="agent-log-sum" aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
                <span className="agent-log-meta">
                  <b>{plain(e.user?.displayName || e.user?.username || 'Alguém')}</b>
                  <span>
                    {e.source === 'voice' ? '🔊' : '#'} {plain(e.channelName || 'canal apagado')}
                  </span>
                  <time dateTime={new Date(e.at).toISOString()}>{new Date(e.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</time>
                  <span className={`agent-log-badge ${e.status}`}>
                    {e.status === 'ok' ? `${e.tools.length ? `${e.tools.length} ferramenta${e.tools.length > 1 ? 's' : ''}` : 'respondida'}` : e.status === 'error' ? 'erro' : 'filtro'}
                  </span>
                </span>
                <span className="agent-log-q">{e.question}</span>
              </button>
              {open === e.id && (
                <div className="agent-log-detail">
                  {e.answer && (
                    <p className="agent-log-a">
                      <Sparkles size={13} aria-hidden="true" /> {e.answer}
                    </p>
                  )}
                  {e.detail && <p className="agent-log-err">{e.detail}</p>}
                  {e.tools.length > 0 && (
                    <ol className="agent-log-tools-list">
                      {e.tools.map((t, i) => (
                        <li key={i} className={t.ok ? '' : 'bad'}>
                          <code>{t.name}</code> <span className="agent-log-args">{t.input}</span>
                          {!t.ok && <span className="agent-log-err"> — {t.error}</span>}
                        </li>
                      ))}
                    </ol>
                  )}
                  <div className="agent-log-foot">
                    <small>{(e.ms / 1000).toFixed(1)} s</small>
                    <button type="button" className="btn small-btn" onClick={() => remove(e.id)}>
                      Apagar esta
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {more && (
        <button type="button" className="btn small-btn agent-log-more" onClick={() => load(entries[entries.length - 1]?.at).catch((e) => st.notify(e.message))}>
          Mostrar mais antigas
        </button>
      )}
    </>
  );
}

/** O filtro de palavrões do assistente do servidor: com uma palavra da lista, o pedido nem chega ao modelo. */
function BannedWords({ guildId, cfg }) {
  const st = useStore.getState();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const words = cfg.banned || [];
  const save = async (patch) => {
    setBusy(true);
    try {
      const d = await st.api().put(`/api/agent/voice/guilds/${guildId}`, patch);
      useStore.setState((s) => ({ voiceAgent: { ...s.voiceAgent, [guildId]: d } }));
      return true;
    } catch (e) {
      st.notify(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async (e) => {
    e.preventDefault();
    const extra = text
      .split(/[,\n]/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (extra.length && (await save({ banned: [...words, ...extra] }))) setText('');
  };
  return (
    <>
      <div className="settings-sec">Filtro de palavrões</div>
      <label className="checkbox">
        <input type="checkbox" checked={cfg.filter !== false} disabled={busy} onChange={(e) => save({ filter: e.target.checked })} />
        <span>
          Barrar pedidos com palavras de baixo calão
          <small className="check-hint">
            Um pedido com uma palavra da lista nem chega ao modelo (não gasta nada): o assistente só responde que não atende esse tipo de pedido.
            Vale na chamada e no @assistente. Maiúsculas e acentos não importam; um * no fim vale para o começo da palavra (fod* barra foda,
            fodase…).
          </small>
        </span>
      </label>
      {cfg.filter !== false && (
        <div className="field">
          <ul className="banned-words">
            {words.map((w) => (
              <li key={w}>
                {w}
                <button type="button" className="ico-btn" disabled={busy} aria-label={`Tirar ${w} da lista`} title="Tirar" onClick={() => save({ banned: words.filter((x) => x !== w) })}>
                  <X size={12} />
                </button>
              </li>
            ))}
            {!words.length && <li className="empty">A lista está vazia.</li>}
          </ul>
          <form className="gs-name-row" onSubmit={add}>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="palavras separadas por vírgula" maxLength={400} aria-label="Palavras para barrar" />
            <button className="btn small-btn" disabled={busy || !text.trim()}>
              Adicionar
            </button>
          </form>
        </div>
      )}
    </>
  );
}
