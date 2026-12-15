/**
 * Módulo Assistente: o balão do agente (veja `server/src/agent.rs`). Abre pelo ícone no pé do trilho dos
 * servidores, por cima da tela que já está aberta, sem sair dela: cada pedido leva o que está na tela (o
 * servidor, o canal ou a conversa, quem está na voz, a chamada; `lib/agentContext.js`).
 *
 * Parece uma conversa: o que a pessoa pede, o que ele responde (com as fontes, quando pesquisou na internet)
 * e as ações que ele fez, com ✓ ou ✗. Ações que falam pelos outros (mensagem, notificação) ou mudam
 * o que é de todos aparecem num cartão para confirmar.
 *
 * O agente roda no servidor; enquanto ele trabalha, chega o que está fazendo (`agent:status`). Fechar o balão
 * não interrompe o pedido: ao abrir de novo, ele confere de tempos em tempos até o agente terminar.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Sparkles,
  SendHorizontal,
  RotateCcw,
  Check,
  X,
  CircleAlert,
  LoaderCircle,
  KeyRound,
  ShieldCheck,
  Eye,
  Globe,
  Settings,
  Zap,
  ChevronDown,
  MessageSquare,
  AudioLines,
  Cpu,
  CircleDashed,
  Brain,
  EyeOff,
} from 'lucide-react';
import { useStore } from '../store.js';
import { storage } from '../lib/api.js';
import { RichText } from './Emotes.jsx';
import { useLayout } from '../lib/layout.js';
import { requestContext, scopeLabel, scopeHidden, hideScope } from '../lib/agentContext.js';
import { useAgentVoice, AgentMicButton, HealthAlert, useModelsHealth } from './VoiceAgent.jsx';
import { DictateButton } from './Transcribe.jsx';
import './agent.css';

const SUGGESTIONS = [
  'Resuma o que falaram hoje neste servidor',
  'Por que a chamada está travando?',
  'Mande no #geral que a partida de hoje foi adiada',
  'Pesquise na internet as novidades da semana sobre IA',
];

/** O tamanho que a pessoa deu ao balão (puxando a borda de cima, a do lado ou o canto), neste aparelho. */
const SIZE_KEY = 'padospeak.agentSize';
const MIN_W = 320;
const MIN_H = 340;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function savedSize() {
  try {
    const v = JSON.parse(storage.get(SIZE_KEY) || 'null');
    return v?.w > 0 && v?.h > 0 ? { w: v.w, h: v.h } : null;
  } catch {
    return null;
  }
}

/**
 * Redimensionar: o balão fica preso embaixo, junto do ícone, então cresce para cima e para o lado livre: para a
 * direita no trilho, para a esquerda no canto inferior direito (`grows`: 'right' | 'left').
 * `edge`: 'x' (a borda do lado), 'y' (a de cima) ou 'xy' (o canto entre elas). Dois cliques voltam ao padrão.
 */
function useResize(boxRef, grows) {
  const [size, setSize] = useState(savedSize);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const start = (edge) => (e) => {
    if (e.button !== 0 || !boxRef.current) return;
    e.preventDefault();
    const box = boxRef.current.getBoundingClientRect();
    const from = { x: e.clientX, y: e.clientY, w: box.width, h: box.height };
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const move = (ev) => {
      const dx = grows === 'left' ? from.x - ev.clientX : ev.clientX - from.x;
      const room = grows === 'left' ? box.right - 8 : window.innerWidth - box.left - 8;
      const w = edge.includes('x') ? clamp(from.w + dx, MIN_W, room) : from.w;
      const h = edge.includes('y') ? clamp(from.h - (ev.clientY - from.y), MIN_H, box.bottom - 8) : from.h;
      // o último tamanho já fica na ref: ao soltar, o React pode ainda não ter desenhado o último movimento
      sizeRef.current = { w: Math.round(w), h: Math.round(h) };
      setSize(sizeRef.current);
    };
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      if (sizeRef.current) storage.set(SIZE_KEY, JSON.stringify(sizeRef.current));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };
  const reset = () => {
    setSize(null);
    storage.set(SIZE_KEY, null);
  };
  return { size, start, reset };
}

/**
 * Onde o balão fica, com a seta apontando para o ícone: ao lado do ícone do trilho (`rail`) ou logo acima do
 * botão flutuante do canto inferior direito (`float`). No celular (ou sem o ícone à vista), uma folha embaixo.
 */
function useAnchor(phone, place) {
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    const measure = () => {
      const btn = document.querySelector('[data-agent-toggle]');
      const r = btn?.getBoundingClientRect();
      if (phone || !r || !r.width) return setPos(null);
      if (place === 'float') {
        return setPos({ float: true, right: Math.max(8, window.innerWidth - r.right), bottom: window.innerHeight - r.top + 12, arrow: r.width / 2 - 7 });
      }
      const bottom = Math.max(8, window.innerHeight - r.bottom - 6);
      setPos({ left: r.right + 14, bottom, arrow: r.height / 2 + 6 - 7 });
    };
    measure();
    // o ícone pode mudar de lugar no mesmo quadro (trocou a posição nas Configurações)
    const raf = requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    window.addEventListener('agent-fab-moved', measure);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
      window.removeEventListener('agent-fab-moved', measure);
    };
  }, [phone, place]);
  return pos;
}

/**
 * A última conversa e o rascunho da caixa de mensagem, por pessoa, fora do balão: abrir de novo mostra na hora
 * o que já se sabia (e atualiza por trás), e o texto que estava sendo escrito não se perde ao fechar.
 */
const cacheKey = (kind) => `padospeak.agent${kind}:${useStore.getState().me?.id || ''}`;
const memory = { data: new Map(), draft: new Map() };
function loadCached(kind) {
  const key = cacheKey(kind);
  if (memory[kind === 'Cache' ? 'data' : 'draft'].has(key)) return memory[kind === 'Cache' ? 'data' : 'draft'].get(key);
  try {
    const raw = storage.get(key);
    if (kind === 'Cache') return raw ? JSON.parse(raw) : null;
    return raw || '';
  } catch {
    return kind === 'Cache' ? null : '';
  }
}
function saveCached(kind, value) {
  const key = cacheKey(kind);
  memory[kind === 'Cache' ? 'data' : 'draft'].set(key, value);
  try {
    if (kind === 'Cache') {
      // só o que a tela usa; sem as confirmações pendentes (podem ter mudado até a próxima abertura)
      const keep = value ? { ...value, pending: [], items: (value.items || []).slice(-60) } : null;
      const raw = keep ? JSON.stringify(keep) : null;
      storage.set(key, raw && raw.length < 400_000 ? raw : null);
    } else storage.set(key, value || null);
  } catch {
    /* sem armazenamento: vale só a memória */
  }
}

/** Junta o texto ao vivo que veio na conversa (`live`) com o que já chegou em partes: fica o mais completo da mesma volta. */
function syncLive(d) {
  useStore.setState((st) => {
    const cur = st.agentLive;
    const size = (l) => (l?.text?.length || 0) + (l?.thinking?.length || 0);
    if (d?.live) return { agentLive: cur && cur.round === d.live.round && size(cur) > size(d.live) ? cur : d.live };
    if (cur && (!d?.busy || cur.round <= (d?.roundDone || 0))) return { agentLive: null };
    return {};
  });
}

/** `page`: a aba do assistente no celular (ocupa a tela; não fecha com Esc nem com toque fora). */
export default function AgentPopover({ page = false }) {
  const [data, setDataState] = useState(() => loadCached('Cache'));
  // aceita uma função (o estado mais novo), para dois ajustes seguidos não desfazerem um ao outro
  const setData = (d) =>
    setDataState((prev) => {
      const next = typeof d === 'function' ? d(prev) : d;
      saveCached('Cache', next);
      return next;
    });
  const [text, setTextState] = useState(() => loadCached('Draft'));
  const setText = (t) => {
    saveCached('Draft', t);
    setTextState(t);
  };
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState(null); // o que acabou de ser mandado, enquanto a resposta não vem
  // conversar por voz: a conversa fica na loja (continua com o balão fechado); o pedido falado aparece como o mandado
  const voice = useAgentVoice();
  // o texto que o assistente está escrevendo agora (chega em partes, `agent:delta`)
  const live = useStore((s) => s.agentLive);
  const stepTick = useStore((s) => s.agentStepTick);
  const [error, setError] = useState(null);
  const [picking, setPicking] = useState(false); // o seletor do modelo (conversa e voz) aberto
  const status = useStore((s) => s.agentStatus);
  const isOwner = useStore((s) => Boolean(s.appAdmin?.owner));
  const scope = useStore(scopeLabel);
  const scopeOff = useStore(scopeHidden);
  const phone = useLayout() === 'phone';
  const place = useStore((s) => (s.prefs?.agentPlace === 'float' ? 'float' : 'rail'));
  const focusTick = useStore((s) => s.agentFocus);
  const pos = useAnchor(phone || page, place);
  const boxRef = useRef(null);
  const resize = useResize(boxRef, pos?.float ? 'left' : 'right');
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const api = () => useStore.getState().api();
  const close = () => useStore.getState().openAgent(false);

  // `finished`: o pedido acabou de terminar (mostra o erro dele, se houve)
  const load = (finished = false) =>
    api()
      .get('/api/agent')
      .then((d) => {
        setData(d);
        syncLive(d);
        if (finished && !d?.busy && d?.error) setError(d.error);
        return d;
      })
      .catch((e) => setError(e.message));

  // cada passo guardado (uma resposta, ferramentas feitas): busca a conversa, que já tem o texto e as ferramentas
  useEffect(() => {
    if (stepTick) load();
  }, [stepTick]);

  // O pedido roda no servidor em segundo plano: quando ele termina, chega `agent:done` e a resposta é buscada.
  const doneTick = useStore((s) => s.agentDone);
  useEffect(() => {
    if (!doneTick) return;
    load(true);
  }, [doneTick]);

  // o dono mudou quem usa a chave do app: confere de novo se dá para pedir
  const accessTick = useStore((s) => s.agentAccess);
  useEffect(() => {
    load();
  }, [accessTick]);

  // O cursor vai para a caixa de mensagem ao abrir e a cada atalho do assistente (a caixa só aceita o foco
  // depois que o estado do assistente chega).
  useEffect(() => {
    if (data?.ready) inputRef.current?.focus();
  }, [data?.ready, focusTick]);

  // Fecha como uma dica: Esc, ou um clique fora (o ícone do trilho abre e fecha sozinho). A página não fecha.
  useEffect(() => {
    if (page) return undefined;
    const onKey = (e) => e.key === 'Escape' && !e.defaultPrevented && close();
    const onDown = (e) => {
      if (boxRef.current?.contains(e.target) || e.target.closest?.('[data-agent-toggle]')) return;
      // um menu, uma janela ou uma notificação por cima não contam como "fora"
      if (e.target.closest?.('.overlay, .ctx-menu, .toast')) return;
      close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, []);

  // o agente no meio de um pedido: confere até ele terminar (caso o aviso de fim se perca)
  useEffect(() => {
    if (!data?.busy || sending) return undefined;
    const t = setInterval(() => load(true), 2500);
    return () => clearInterval(t);
  }, [data?.busy, sending]);

  // acompanha o fim da conversa (enquanto o texto chega, só se a pessoa já estava lá embaixo)
  const stick = useRef(true);
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [data, draft, status, live?.text, voice.state]);

  const act = async (fn, shown = null) => {
    setError(null);
    setSending(true);
    setDraft(shown);
    try {
      const res = await fn();
      setData(res);
      if (res?.error) setError(res.error);
    } catch (e) {
      setError(e.message);
      // o pedido não foi: o texto volta para a caixa (se nada novo foi escrito nela), para mandar de novo
      if (shown) {
        setTextState((cur) => {
          if (cur.trim()) return cur;
          saveCached('Draft', shown);
          return shown;
        });
      }
      load();
    } finally {
      setSending(false);
      setDraft(null);
      inputRef.current?.focus();
    }
  };

  const send = (value = text) => {
    const msg = value.trim();
    if (!msg || sending) return;
    setText('');
    act(() => api().post('/api/agent/messages', { text: msg, ...requestContext() }), msg);
  };
  // O cartão sai na hora: a decisão foi tomada, e o que foi aprovado passa a rodar no servidor.
  const confirm = (approve) => {
    if (sending || data?.busy) return;
    setData((d) => ({ ...d, pending: [], busy: true }));
    act(() => api().post('/api/agent/confirm', { approve }));
  };
  const setAuto = (on) =>
    api()
      .put('/api/agent/settings', { auto: on })
      .then((d) => {
        setData((cur) => ({ ...cur, auto: Boolean(d?.auto) }));
        useStore.getState().notify(on ? 'Modo automático ligado: o assistente faz as ações sem perguntar' : 'Modo automático desligado', 'info');
      })
      .catch((e) => setError(e.message));
  const reset = () => act(() => api().del('/api/agent'));
  // as configurações abrem numa janela: o balão sai da frente
  const openKeys = () => {
    close();
    useStore.getState().openModal({ type: 'settings', tab: 'assistente' });
  };

  const items = data?.items || [];
  const pending = data?.pending || [];
  const working = sending || data?.busy || voice.state === 'thinking' || Boolean(status);
  const health = useModelsHealth(data?.health || null);
  // o que aparece: a conversa guardada, o pedido que acabou de ir (escrito ou falado) e o texto que está chegando
  const lastUser = [...items].reverse().find((m) => m.role === 'user');
  const spoken = voice.state === 'thinking' && voice.ask && lastUser?.text !== voice.ask ? voice.ask : null;
  const view = [...items];
  if (draft || spoken) view.push({ role: 'user', text: draft || spoken });
  const streaming = Boolean(live?.text || live?.thinking) && working;
  if (streaming) {
    // o raciocínio desta volta (enquanto pensa) e o texto que já começou a chegar
    const more = [];
    if (live.thinking) more.push({ kind: 'thinking', text: live.thinking, live: !live.text });
    if (live.text) more.push({ kind: 'text', text: live.text, live: true });
    const last = view[view.length - 1];
    if (last?.role === 'assistant') view[view.length - 1] = { ...last, parts: [...partsOf(last), ...more] };
    else view.push({ role: 'assistant', parts: more });
  }
  // o tamanho escolhido, sem passar da tela (no celular, só a altura)
  const sz = resize.size;
  const style = page
    ? undefined
    : pos
    ? {
        ...(pos.float ? { right: pos.right } : { left: pos.left }),
        bottom: pos.bottom,
        '--arrow': `${pos.arrow}px`,
        ...(sz
          ? {
              width: Math.min(sz.w, window.innerWidth - (pos.float ? pos.right : pos.left) - 8),
              height: Math.min(sz.h, window.innerHeight - pos.bottom - 8),
            }
          : null),
      }
    : sz
      ? { height: Math.min(sz.h, window.innerHeight - 16) }
      : undefined;
  const grip = (edge, label) => (
    <div
      className={`agent-resize ${edge}`}
      onPointerDown={resize.start(edge)}
      onDoubleClick={resize.reset}
      title={`${label} (dois cliques voltam ao tamanho padrão)`}
      aria-hidden="true"
    />
  );

  return (
    <div
      ref={boxRef}
      className={page ? 'agent-pop agent-page' : `agent-pop${pos ? ` anchored${pos.float ? ' float' : ''}` : ' sheet'}`}
      style={style}
      role={page ? 'region' : 'dialog'}
      aria-label="Assistente"
    >
      {!page && grip('y', 'Arraste para mudar a altura')}
      {!page && pos && grip('x', 'Arraste para mudar a largura')}
      {!page && pos && grip('xy', 'Arraste para mudar o tamanho')}
      <header className="agent-head">
        <span className="agent-avatar" aria-hidden="true">
          <Sparkles size={18} />
        </span>
        <div className="agent-title">
          <b>
            Assistente
            <HealthAlert health={health} />
          </b>
          <small>
            {data?.model ? (
              <button
                type="button"
                className={`agent-model-chip${picking ? ' open' : ''}`}
                data-model-chip
                onClick={() => setPicking((v) => !v)}
                aria-expanded={picking}
                aria-haspopup="dialog"
                title="Escolher o modelo da conversa e o das chamadas de voz"
              >
                {data.local && <Cpu size={11} aria-hidden="true" />}
                {data.model}
                {data.local ? ' · local' : data.ownKey ? ' · sua chave' : ''}
                <ChevronDown size={11} aria-hidden="true" />
              </button>
            ) : (
              'Só com o acesso que você já tem'
            )}
          </small>
        </div>
        {data?.ready && (
          <button
            type="button"
            className={`agent-auto${data.auto ? ' on' : ''}`}
            onClick={() => setAuto(!data.auto)}
            aria-pressed={Boolean(data.auto)}
            title={
              data.auto
                ? 'Modo automático: o assistente faz as ações sem pedir confirmação. Clique para voltar a confirmar.'
                : 'Ligar o modo automático: o assistente faz as ações sem pedir confirmação'
            }
          >
            <Zap size={13} aria-hidden="true" />
            Auto
          </button>
        )}
        {data?.ready && <ContextRing ctx={data.context} />}
        <button className="gloss round mini" onClick={reset} disabled={working || !items.length} title="Nova conversa (apaga esta)" aria-label="Nova conversa">
          <RotateCcw size={15} className="ico-blue" />
        </button>
        <button className="gloss round mini" onClick={openKeys} title="Configurações do assistente (sua chave e modelo)" aria-label="Configurações do assistente">
          <Settings size={15} className="ico-purple" />
        </button>
        {!page && (
          <button className="gloss round mini" onClick={close} title="Fechar (Esc)" aria-label="Fechar o assistente">
            <X size={15} />
          </button>
        )}
        {picking && (
          <ModelPicker
            onClose={() => setPicking(false)}
            onChanged={() => load()}
            onMore={() => {
              setPicking(false);
              openKeys();
            }}
          />
        )}
      </header>
      {scope &&
        (scopeOff ? (
          <div className="agent-scope off" title="O que está na tela não vai junto dos pedidos (volta ao mudar de página)">
            <EyeOff size={13} aria-hidden="true" />
            <span>Sem o que está na tela</span>
            <button type="button" className="agent-scope-btn" onClick={() => hideScope(false)} title="Mandar de novo o que está na tela">
              Mostrar
            </button>
          </div>
        ) : (
          <div className="agent-scope" title="O que vai junto do seu pedido">
            <Eye size={13} aria-hidden="true" />
            <span>Vendo: {scope}</span>
            <button
              type="button"
              className="agent-scope-x"
              onClick={() => hideScope(true)}
              title="Não mandar o que está na tela (volta ao mudar de página)"
              aria-label="Não mandar o que está na tela"
            >
              <X size={12} />
            </button>
          </div>
        ))}

      <div
        className="agent-list"
        ref={listRef}
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {data && !data.ready && (
          <div className="agent-card">
            <KeyRound size={20} className="ico-purple" />
            <div>
              <b>{data.appBlocked ? 'O assistente não está liberado para você' : 'O assistente ainda não foi configurado'}</b>
              <p>
                {data.appBlocked
                  ? 'Quem usa o assistente é escolhido pelo administrador do app. Para usar, peça a liberação.'
                  : isOwner
                    ? 'Configure uma chave da API no painel do administrador, na aba Assistente.'
                    : 'O administrador do app ainda não configurou o assistente.'}
              </p>
              <div className="agent-confirm-actions">
                {isOwner && (
                  <button
                    className="btn"
                    onClick={() => {
                      close();
                      useStore.getState().goAdmin();
                    }}
                  >
                    Abrir o painel
                  </button>
                )}
                <button className="btn ghost" onClick={openKeys}>
                  Configurações do assistente
                </button>
              </div>
            </div>
          </div>
        )}
        {data?.ready && !items.length && !draft && !working && (
          <div className="agent-empty">
            <Sparkles size={28} className="ico-purple" />
            <p>
              Peça em português, como pediria a um amigo. Ele vê o que está na sua tela, lê os canais do servidor, analisa a
              chamada, pesquisa na internet e faz o que você pedir no app.
            </p>
            <p className="agent-note">
              <ShieldCheck size={14} /> Mensagens, notificações, remoções e mudanças que afetam os outros só acontecem depois
              que você confirma.
            </p>
            <div className="agent-suggest">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="gloss" onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {view.map((m, i) => (
          <Bubble key={i} item={m} working={working && i === view.length - 1} />
        ))}
        {pending.length > 0 && !working && (
          <div className="agent-confirm" role="alertdialog" aria-label="Confirmar as ações do assistente">
            <b>O assistente quer:</b>
            <ul>
              {pending.map((p) => (
                <li key={p.id}>
                  <span>{p.label}</span>
                  {p.detail && <pre>{p.detail}</pre>}
                </li>
              ))}
            </ul>
            <div className="agent-confirm-actions">
              <button className="btn" onClick={() => confirm(true)}>
                <Check size={16} /> Confirmar
              </button>
              <button className="btn ghost" onClick={() => confirm(false)}>
                <X size={16} /> Recusar
              </button>
            </div>
            <button type="button" className="agent-confirm-auto" onClick={() => setAuto(true).then(() => confirm(true))}>
              Confirmar e não perguntar mais (modo automático)
            </button>
          </div>
        )}
        {working && !(streaming && (!status || status === 'Pensando…')) && (
          <div className="agent-status">
            <LoaderCircle size={16} className="spin" />
            {status || 'Pensando…'}
          </div>
        )}
        {error && (
          <div className="agent-error">
            <CircleAlert size={16} /> {error}
          </div>
        )}
      </div>

      <form
        className="agent-compose"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          ref={inputRef}
          value={text}
          rows={1}
          maxLength={8000}
          disabled={!data?.ready || data?.full}
          placeholder={data?.full ? 'Esta conversa ficou longa: comece uma nova' : pending.length ? 'Ou peça outra coisa (as ações acima não serão feitas)' : 'Peça alguma coisa…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          aria-label="Mensagem para o assistente"
        />
        {data?.ready && !data?.full && (
          <DictateButton
            className="agent-mic round agent-dictate"
            onText={(t) => {
              setText(text.trim() ? `${text.replace(/\s+$/, '')} ${t}` : t);
              inputRef.current?.focus();
            }}
          />
        )}
        {data?.voice && <AgentMicButton voice={voice} disabled={!data?.ready || data?.full} />}
        <button className="go round" type="submit" disabled={!text.trim() || working} title="Mandar" aria-label="Mandar">
          <SendHorizontal size={17} />
        </button>
      </form>
    </div>
  );
}

/**
 * O botão do modelo, no topo do balão: o que o assistente usa nesta conversa (a janela) e nas chamadas de voz (o pedido
 * falado e o assistente do servidor nos canais de voz, quando é o seu). As escolhas são o padrão do app, o servidor de
 * modelos (o LLM da máquina do nó de mídia, quando responde) e as suas chaves; numa chave sua, dá para trocar o modelo.
 * Fica guardado no servidor (`/api/agent/choices` e `/api/agent/settings`).
 */
function ModelPicker({ onClose, onChanged, onMore }) {
  const [info, setInfo] = useState(null);
  const [models, setModels] = useState({}); // id da chave → lista de modelos
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ref = useRef(null);
  const api = () => useStore.getState().api();
  const load = () =>
    api()
      .get('/api/agent/choices')
      .then(setInfo)
      .catch((e) => setErr(e.message));
  useEffect(() => {
    load();
  }, []);
  // Esc e um clique fora fecham só o seletor (o balão continua aberto)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onDown = (e) => {
      if (ref.current?.contains(e.target) || e.target.closest?.('[data-model-chip]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, []);
  const options = info?.options || [];
  const own = (id) => options.find((o) => o.id === id && o.kind === 'own');
  // os modelos de uma chave sua (para trocar ali mesmo)
  const ownChosen = [...new Set([info?.chat, info?.voice].filter((id) => own(id)))];
  useEffect(() => {
    for (const id of ownChosen) {
      if (models[id]) continue;
      api()
        .get(`/api/agent/models?key=${encodeURIComponent(id)}`)
        .then((d) => setModels((m) => ({ ...m, [id]: d.models || [] })))
        .catch(() => setModels((m) => ({ ...m, [id]: [] })));
    }
  }, [ownChosen.join()]);
  const save = async (body) => {
    setBusy(true);
    setErr('');
    try {
      await api().put('/api/agent/settings', body);
      await load();
      onChanged();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const label = (o) => `${o.label}${o.sub ? ` — ${o.sub}` : ''}`;
  const kTokens = (n) => (n >= 1024 ? `${Math.round(n / 1024)} mil` : String(n));
  // o raciocínio e o contexto de um uso (a conversa ou a voz)
  const tuningRow = (target) => {
    const t = info.tuning?.[target] || { thinking: 'auto', context: 0 };
    const caps = info[`${target}Caps`] || {};
    const server = caps.serverCtx;
    return (
      <div className="agent-pick-tuning">
        <label>
          <span>Raciocínio</span>
          <select
            value={caps.thinking ? t.thinking : 'auto'}
            disabled={busy || !caps.thinking}
            onChange={(e) => save({ tuning: { target, thinking: e.target.value } })}
            title={caps.thinking ? 'Pensar antes de responder: mais certeiro, mais lento' : 'Neste provedor, quem decide é o modelo escolhido'}
            aria-label={`Raciocínio ${target === 'chat' ? 'da conversa' : 'da voz'}`}
          >
            <option value="auto">{caps.thinking ? 'Automático' : 'Do modelo'}</option>
            {caps.thinking && <option value="on">Ligado</option>}
            {caps.thinking && <option value="off">Desligado</option>}
          </select>
        </label>
        <label>
          <span>Contexto</span>
          <select
            value={t.context}
            disabled={busy}
            onChange={(e) => save({ tuning: { target, context: Number(e.target.value) } })}
            title="O máximo de tokens em cada pedido: o começo de uma conversa longa fica de fora para caber"
            aria-label={`Contexto ${target === 'chat' ? 'da conversa' : 'da voz'}`}
          >
            {(info.contexts || [0]).map((c) => (
              <option key={c} value={c} disabled={Boolean(server) && c > server}>
                {c === 0 ? (server ? `Automático (${kTokens(server)} tokens)` : 'Automático') : `${kTokens(c)} tokens`}
              </option>
            ))}
          </select>
        </label>
      </div>
    );
  };
  const modelSelect = (id) => {
    const o = own(id);
    if (!o) return null;
    const list = models[id] || [];
    const all = o.model && !list.some((m) => m.id === o.model) ? [{ id: o.model, name: o.model }, ...list] : list;
    if (!all.length) return null;
    return (
      <label className="agent-pick-model">
        <span>Modelo de “{o.label}”</span>
        <select value={o.model || ''} disabled={busy} onChange={(e) => save({ model: e.target.value, modelKey: id })} aria-label={`Modelo da chave ${o.label}`}>
          {!o.model && <option value="">modelo do app</option>}
          {all.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
            </option>
          ))}
        </select>
      </label>
    );
  };
  return (
    <div className="agent-pick" ref={ref} role="dialog" aria-label="Modelo do assistente">
      {!info ? (
        <p className="agent-pick-note">{err || 'Carregando…'}</p>
      ) : (
        <>
          <div className="agent-pick-row">
            <span className="agent-pick-title">
              <MessageSquare size={14} aria-hidden="true" /> Nesta conversa
            </span>
            <select value={info.chat} disabled={busy} onChange={(e) => save({ active: e.target.value })} aria-label="Modelo da conversa">
              {options.map((o) => (
                <option key={o.id || 'app'} value={o.id} disabled={!o.available && o.id !== info.chat}>
                  {label(o)}
                </option>
              ))}
            </select>
            {info.chatUsing && <small className="agent-pick-using">Usando agora: {info.chatUsing}</small>}
            {modelSelect(info.chat)}
            {tuningRow('chat')}
          </div>
          <div className="agent-pick-row">
            <span className="agent-pick-title">
              <AudioLines size={14} aria-hidden="true" /> Nas chamadas de voz
            </span>
            <select value={info.voice} disabled={busy} onChange={(e) => save({ voiceKey: e.target.value })} aria-label="Modelo das chamadas de voz">
              <option value="">O mesmo da conversa</option>
              {options.map((o) => (
                <option key={o.id || 'app'} value={o.id || 'app'} disabled={!o.available && (o.id || 'app') !== info.voice}>
                  {label(o)}
                </option>
              ))}
            </select>
            {info.voiceUsing && <small className="agent-pick-using">Usando agora: {info.voiceUsing}</small>}
            {info.voice !== info.chat && modelSelect(info.voice)}
            {tuningRow('voice')}
            <small className="agent-pick-note">
              Vale para o que você pede falando e, nos servidores em que o assistente é o seu, para o assistente dos canais de voz.
            </small>
          </div>
          {err && <p className="agent-pick-error">{err}</p>}
          <button type="button" className="agent-pick-more" onClick={onMore}>
            <Settings size={13} aria-hidden="true" /> Pôr uma chave sua ou mudar o resto
          </button>
        </>
      )}
    </div>
  );
}

/** O texto e as ferramentas de uma resposta, na ordem (as conversas de antes só tinham `text` e `actions`). */
function partsOf(item) {
  if (Array.isArray(item.parts)) return item.parts;
  return [...(item.actions || []).map((a) => ({ kind: 'tool', ...a })), ...(item.text ? [{ kind: 'text', text: item.text }] : [])];
}

/**
 * A fatia do contexto que a conversa ocupa, num anel (o último pedido, como a API contou; ou uma estimativa). Perto do
 * limite, as mensagens mais antigas começam a ficar de fora dos pedidos.
 */
function ContextRing({ ctx }) {
  if (!ctx?.max) return null;
  const pct = Math.max(0, Math.min(1, ctx.used / ctx.max));
  const r = 7;
  const c = 2 * Math.PI * r;
  const tone = pct >= 0.85 ? 'high' : pct >= 0.6 ? 'mid' : 'low';
  // em "mil" de 1024, como o seletor de contexto (32768 = 32 mil)
  const k = (n) => (n >= 1024 ? `${(n / 1024).toLocaleString('pt-BR', { maximumFractionDigits: n >= 10240 ? 0 : 1 })} mil` : String(n));
  const lines = [`Contexto usado: ${ctx.exact ? '' : 'cerca de '}${k(ctx.used)} de ${ctx.known ? '' : '~'}${k(ctx.max)} tokens (${Math.round(pct * 100)}%)`];
  if (pct >= 0.85) lines.push('Perto do limite: as mensagens mais antigas começam a ficar de fora. Comece uma nova conversa para o assistente lembrar de tudo.');
  if (!ctx.known) lines.push('Limite aproximado do modelo (para fixar, escolha o contexto no botão do modelo).');
  const tip = lines.join('\n');
  return (
    <span className={`agent-ctx ${tone}`} title={tip} aria-label={tip} role="img" tabIndex={0}>
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r={r} className="track" />
        <circle cx="10" cy="10" r={r} className="fill" strokeDasharray={c} strokeDashoffset={c * (1 - pct)} transform="rotate(-90 10 10)" />
      </svg>
    </span>
  );
}

/** Uma ferramenta que o assistente usou: uma pílula com o resultado (✓, ✗, rodando ou esperando confirmação). */
function ToolPill({ tool, working }) {
  const state = tool.ok === false ? 'fail' : tool.ok ? 'ok' : working ? 'run' : 'wait';
  const Icon = { ok: Check, fail: X, run: LoaderCircle, wait: CircleDashed }[state];
  const what = { ok: 'feito', fail: 'deu erro', run: 'fazendo agora', wait: 'não foi feito' }[state];
  return (
    <li className={`agent-tool ${state}`} title={`${tool.label} (${what})`}>
      <span className="agent-tool-ico" aria-hidden="true">
        <Icon size={11} strokeWidth={2.6} className={state === 'run' ? 'spin' : undefined} />
      </span>
      <span className="agent-tool-label">{tool.label}</span>
    </li>
  );
}

/**
 * O raciocínio do assistente (o resumo do pensamento que o modelo manda): uma linha do tempo discreta, diferente das
 * pílulas das ferramentas. Aberta enquanto ele pensa; depois, recolhida numa linha ("Pensou em 3 passos") que abre.
 */
function ThinkingPart({ text, live }) {
  const [open, setOpen] = useState(false);
  const steps = text
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!steps.length) return null;
  const shown = live || open;
  const label = live ? 'Pensando…' : `Pensou em ${steps.length} ${steps.length === 1 ? 'passo' : 'passos'}`;
  return (
    <div className={`agent-think${live ? ' pondering' : ''}${shown ? ' open' : ''}`}>
      <button type="button" className="agent-think-head" onClick={() => !live && setOpen((o) => !o)} aria-expanded={shown} title={live ? 'O que o assistente está pensando' : shown ? 'Recolher o raciocínio' : 'Ver o raciocínio'}>
        <Brain size={13} aria-hidden="true" />
        <span>{label}</span>
        {!live && <ChevronDown size={12} className="agent-think-chev" aria-hidden="true" />}
      </button>
      {shown && (
        <ol className="agent-think-steps">
          {steps.map((s, i) => (
            <li key={i} className={live && i === steps.length - 1 ? 'now' : undefined}>
              <RichText text={s} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Bubble({ item, working = false }) {
  const me = useStore((s) => s.me);
  if (item.role === 'user') {
    return (
      <div className="agent-msg mine">
        <div className="agent-bubble">
          <RichText text={item.text} me={me?.username} />
        </div>
      </div>
    );
  }
  // as ferramentas seguidas ficam juntas numa linha de pílulas, entre os trechos de texto
  const groups = [];
  for (const p of partsOf(item)) {
    const last = groups[groups.length - 1];
    if (p.kind === 'tool') {
      if (last?.kind === 'tools') last.list.push(p);
      else groups.push({ kind: 'tools', list: [p] });
    } else if (p.kind === 'thinking' && last?.kind === 'thinking' && p.text) {
      groups[groups.length - 1] = { ...last, text: `${last.text}\n\n${p.text}`, live: p.live };
    } else if (p.text) groups.push(p);
  }
  return (
    <div className="agent-msg">
      <span className="agent-avatar small" aria-hidden="true">
        <Sparkles size={13} />
      </span>
      <div className="agent-body">
        {groups.map((g, i) =>
          g.kind === 'thinking' ? (
            <ThinkingPart key={i} text={g.text} live={Boolean(g.live) && working} />
          ) : g.kind === 'tools' ? (
            <ul key={i} className="agent-tools" aria-label="O que o assistente fez">
              {g.list.map((t, j) => (
                <ToolPill key={j} tool={t} working={working} />
              ))}
            </ul>
          ) : (
            <div key={i} className={`agent-bubble${g.live ? ' streaming' : ''}`}>
              <RichText text={g.text} me={me?.username} />
              {g.live && <span className="agent-caret" aria-hidden="true" />}
            </div>
          ),
        )}
        {item.sources?.length > 0 && (
          <ul className="agent-sources" aria-label="Fontes">
            {item.sources.map((s) => (
              <li key={s.url}>
                <a href={s.url} target="_blank" rel="noopener noreferrer" title={s.url}>
                  <Globe size={12} aria-hidden="true" />
                  <span>{s.title || hostOf(s.url)}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
