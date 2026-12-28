import { create } from 'zustand';
import { createApi, loadToken, saveToken, loadGuest, saveGuest, savedServerUrl, saveServerUrl, normalizeUrl, ApiError, storage } from './lib/api.js';
import { forgetSticker } from './lib/stickerCache.js';
import { Realtime } from './lib/realtime.js';
import { VoiceClient } from './lib/voice.js';
import { MusicPlayer } from './lib/music.js';
import { isPanel, isDesktop, isTauri, isAndroidApp, localNodeUrl } from './lib/env.js';
import { playSound, loopSound, setSoundsEnabled } from './lib/sounds.js';
import { haptic, stopHaptic } from './lib/haptics.js';
import { androidVisible, androidPost } from './lib/android.js';
import { playSoundboard, preloadSound, stopSoundboard, setSoundboardOutput } from './lib/soundboard.js';
import { shakeWindow, flashTaskbar } from './lib/attention.js';
import { systemNotify, showAppWindow, appHasFocus } from './lib/background.js';
import { syncShareDock } from './lib/shareDock.js';
import { syncGameOverlay } from './lib/gameOverlay.js';
import { currentLayout, isStandalone, isTouch } from './lib/layout.js';
import { plain, mentionsUser } from './lib/text.js';
import { syncPush, disablePush } from './lib/pwa.js';
import { applyHotkeys, hotkeysOf } from './lib/hotkeys.js';
import { NearbyProbe, deviceLabel } from './lib/nearby.js';
import { voiceOn, musicOn, rolesOn } from './modules.js';
import { GestureController } from './lib/gestures/controller.js';
import { showFx, GESTURE_FX } from './lib/callfx.js';
import { startListening, playSpeech, stopSpeech, setSpeechVolume, onSpeechChange } from './lib/voiceAgent.js';
import { TAB_ID } from './lib/tab.js';

/*
 * Conexões
 * --------
 * O app fala com até três tipos de servidor ao mesmo tempo, todos com a mesma lógica (`createConnStore`):
 *
 * - `server` (useStore): o servidor de comunidade — guilds, amigos, DMs e canais de voz. No navegador é
 *   o próprio servidor que serviu a página; no app desktop é padospeak.padoru.org (ou o escolhido em Hostear).
 *   Este store também guarda o estado da interface (janelas, avisos, preferências, tela aberta).
 * - `local` (só desktop): o nó local embutido no app, com o perfil deste PC — o login funciona offline.
 * - `peer:<endereço>` (só desktop): o nó local de outro PC da rede, onde ficam as conversas em que o
 *   outro perfil é o "dono" (o de menor id). Entramos lá como convidados.
 */

/** Último aviso de "ficou online" por pessoa (para quem desligou as notificações repetidas). */
const lastOnlineAlert = new Map();
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
/** Tempo tocando sem resposta antes de desistir da chamada 1 a 1. */
const CALL_TIMEOUT_MS = 45000;
/** Nova tentativa de falar com o servidor de comunidade quando ele está fora do ar. */
const SERVER_RETRY_MS = 60000;

/** Traduz os erros de getUserMedia da câmera para algo acionável. */
function cameraError(e) {
  if (e.name === 'NotReadableError' || e.name === 'TrackStartError' || e.name === 'AbortError')
    return 'A câmera está em uso por outro programa (ou outra janela do PadoSpeak). No Windows, uma webcam só pode ser usada por um programa por vez.';
  if (e.name === 'NotAllowedError') return 'Permissão para usar a câmera foi negada.';
  if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') return 'Nenhuma câmera encontrada.';
  return `Câmera: ${e.message}`;
}

const INSECURE_MSG =
  'Câmera e compartilhamento de tela exigem HTTPS no navegador. Peça ao host para ativar HTTPS ou use o app PadoSpeak.';

const loadPrefs = () => {
  try {
    return JSON.parse(localStorage.getItem('padospeak.prefs')) || {};
  } catch {
    return {};
  }
};
const savePrefs = (p) => {
  try {
    localStorage.setItem('padospeak.prefs', JSON.stringify(p));
  } catch {
    /* ignora */
  }
};

/** Tamanhos da fonte (Configurações → Aparência): multiplicador e nome. */
export const FONT_SCALES = [
  [0.9, 'Pequena'],
  [1, 'Normal'],
  [1.12, 'Grande'],
  [1.25, 'Maior'],
  [1.4, 'Enorme'],
];
export const fontScaleOf = (p) => (FONT_SCALES.some(([v]) => v === p.fontScale) ? p.fontScale : 1);

/** Fontes do app (Configurações → Formatação de texto): id, nome e a pilha do CSS (null = a padrão do styles.css).
 *  Para pôr outra fonte, acrescente uma linha aqui (e, se ela não vier no sistema, o `@font-face` em main.jsx).
 *  O id também vai na ferramenta de aparência do assistente (server/src/agent.rs). */
export const FONT_FAMILIES = [
  ['default', 'Padrão', null],
  // A do Windows primeiro; nos aparelhos sem ela (Android, Mac, Linux), a que vem com o app.
  ['cascadia-mono', 'Cascadia Mono', "'Cascadia Mono', 'Cascadia Mono Variable', Consolas, monospace"],
];
export const fontFamilyOf = (p) => (FONT_FAMILIES.some(([id]) => id === p.fontFamily) ? p.fontFamily : 'default');

/** Sons a partir da diferença entre dois estados da chamada (no máximo um por mudança). */
function voiceSounds(prev, next, notify) {
  if (!prev?.channelId && next?.channelId) return playSound('join');
  if (prev?.channelId && !next?.channelId) return playSound('leave');
  if (!prev || !next || prev.channelId !== next.channelId) return;
  // Pela chave local: quem volta depois de reconectar (id novo) não "entra" de novo.
  const before = new Map(prev.peers.map((p) => [p.key, p]));
  const after = new Map(next.peers.map((p) => [p.key, p]));
  if ([...after.keys()].some((id) => !before.has(id))) return playSound('join');
  if ([...before.keys()].some((id) => !after.has(id))) return playSound('leave');
  const streamer = next.peers.find((p) => p.screenAnnounced && before.get(p.key)?.screenAnnounced === false);
  if (streamer) notify(`${streamer.user.displayName} começou a transmitir.`, 'presence', streamer.user);
  if ((!prev.screen && next.screen) || streamer) return playSound('streamStart');
  const stopped =
    (prev.screen && !next.screen) ||
    next.peers.some((p) => !p.screenAnnounced && before.get(p.key)?.screenAnnounced);
  if (stopped) playSound('streamStop');
}

/**
 * Mensagem com sticker: `[sticker:<id>]` (da coleção) ou `[sticker:emote:<código>]` (padrão), com um
 * texto opcional na linha de baixo.
 */
export const STICKER_RE = /^\[sticker:(emote:)?([^\]\s]+)\](?:\n([\s\S]*))?$/;
/** Mensagem de voz: `[voz:<id>:<duração ms>:<tipo>]`. */
export const VOICE_RE = /^\[voz:([0-9a-f]{32}):(\d+):([^:\]]*)\]$/;

/** Como uma mensagem aparece num aviso ("diz: …", "enviou uma foto"…). */
/** Enquete: `[enquete]` e, na linha de baixo, `{"q": pergunta, "o": [opções], "m": várias, "e": fim (ms) ou null}`. */
export const POLL_TAG = '[enquete]';
export function parsePoll(content) {
  if (typeof content !== 'string' || !content.startsWith(POLL_TAG)) return null;
  try {
    const d = JSON.parse(content.slice(POLL_TAG.length).trim());
    if (typeof d?.q !== 'string' || !Array.isArray(d.o)) return null;
    return { question: d.q, options: d.o.map(String), multiple: Boolean(d.m), endsAt: typeof d.e === 'number' ? d.e : null };
  } catch {
    return null;
  }
}

/** Aviso de chamada 1 a 1 não atendida (o servidor grava como mensagem de quem ligou; veja `hub::MISSED_CALL`). */
export const MISSED_CALL = '[chamada:perdida]';

/**
 * Mensagem que chegou atrasada: o app ficou congelado em segundo plano (o Android para o app parado) e, ao voltar,
 * recebe de uma vez tudo o que ficou represado na conexão. Essas contam como não lidas, mas não tocam nem viram
 * notificação uma a uma. Também segura uma rajada: mais de 4 avisos de mensagem em 5 s, o resto fica quieto.
 */
const LATE_MS = 90_000;
let burst = [];
export function lateMessage(m, serverOffset = 0) {
  if (m?.createdAt && Date.now() + (serverOffset || 0) - m.createdAt > LATE_MS) return true;
  const now = Date.now();
  burst = burst.filter((t) => now - t < 5000);
  burst.push(now);
  return burst.length > 4;
}

export function messageSummary(content) {
  if (content === MISSED_CALL) return { verb: 'ligou (chamada não atendida)', text: '' };
  const poll = parsePoll(content);
  if (poll) return { verb: 'criou uma enquete', text: poll.question };
  const file = FILE_RE.exec(content);
  if (file) {
    const nsfw = file[3].startsWith(NSFW_PREFIX);
    const mime = nsfw ? file[3].slice(NSFW_PREFIX.length) : file[3];
    const what = mime.startsWith('image/') ? 'uma foto' : mime.startsWith('video/') ? 'um vídeo' : nsfw ? 'um arquivo' : `o arquivo ${file[4]}`;
    return { verb: `enviou ${what}${nsfw ? ' (NSFW)' : ''}`, text: file[5] || '' };
  }
  if (VOICE_RE.test(content)) return { verb: 'enviou uma mensagem de voz', text: '' };
  const sticker = STICKER_RE.exec(content);
  if (sticker) return { verb: 'enviou um sticker', text: sticker[3] || '' };
  return { verb: 'diz', text: content };
}

/** Texto do aviso de uma mensagem: "Ana diz: oi" / "Ana enviou uma foto: legenda". */
export function messageNotice(author, content) {
  if (content === MISSED_CALL) return `Chamada não atendida de ${author.displayName}`;
  const { verb, text } = messageSummary(content);
  const t = plain(text).trim();
  const cut = t.length > 80 ? `${t.slice(0, 80)}…` : t;
  return cut ? `${author.displayName} ${verb}: ${cut}` : `${author.displayName} ${verb}.`;
}

/** Notificações de cada servidor (iguais às do servidor quando ainda não foram mudadas). */
export const DEFAULT_NOTIFY = { messages: 'mentions', mutedChannels: [], channels: {}, voiceJoin: false, streams: false, members: false };

/**
 * O que um canal avisa (`all`, `mentions` ou `none`): a escolha própria do canal, ou a do servidor. Canal
 * silenciado do jeito antigo (lista `mutedChannels`, com o servidor em "todas") avisa só menções.
 */
export function channelNotifyLevel(n, channelId) {
  const own = n.channels?.[channelId];
  if (own) return own;
  if (n.messages === 'all' && n.mutedChannels?.includes(channelId)) return 'mentions';
  return n.messages;
}

/** Todas as conexões abertas (chave → store). A lista de chaves vive em `useStore.connKeys`. */
export const connRegistry = new Map();
/** O jogo em foco no app do Windows ({ type, name, since } ou null), contado a todas as conexões. */
let myActivity = null;

// ---------- Gestos da câmera (uma chamada por vez, em qualquer conexão) ----------
/** O reconhecedor (só existe com a opção ligada, numa chamada e com a câmera aberta). */
let gestureCtl = null;
/** A chamada atual: { snap, prefs, notify, onGesture, disable }. */
let gestureCall = null;
/** Falhou ou ficou lento nesta chamada: não tenta de novo até mudar a opção ou a chamada. */
let gestureBlocked = false;
const GESTURE_TIP_KEY = 'padospeak.gestureTip';

function syncGestures(call) {
  if (call !== undefined) {
    if (call?.snap?.channelId !== gestureCall?.snap?.channelId) gestureBlocked = false;
    gestureCall = call;
  }
  const c = gestureCall;
  const inCall = Boolean(c?.snap?.channelId);
  const camera = inCall && c.snap.localCamera;
  const want = Boolean(camera && c.prefs().gestures && !gestureBlocked);
  if (want) {
    gestureCtl ||= new GestureController({
      onGesture: (g) => gestureCall?.onGesture(g),
      onStatus: (st) => {
        if (st.loading === 0 && gestureCtl && !gestureCtl.announced) {
          gestureCtl.announced = true;
          gestureCall?.notify('Preparando os gestos da câmera…', 'info');
        }
        if (st.error) {
          gestureBlocked = true;
          if (st.tooSlow) gestureCall?.disable();
        }
      },
      onNotice: (t) => gestureCall?.notify(t, 'info'),
    });
    gestureCtl.start(camera);
    return;
  }
  if (gestureCtl) {
    if (inCall) gestureCtl.stop();
    else {
      gestureCtl.destroy();
      gestureCtl = null;
    }
  }
  // Câmera ligada e a opção nunca usada: uma dica, uma vez.
  if (camera && !c.prefs().gestures && !storage.get(GESTURE_TIP_KEY)) {
    storage.set(GESTURE_TIP_KEY, '1');
    c.notify('Dica: com “Reconhecer gestos da câmera” (Configurações → Funcionalidade), 👍, ✌️ e 🤟 com a mão viram efeitos na chamada.', 'info');
  }
}

/** Teste e diagnóstico: `__padospeak.simulateGesture('Victory')` e `__padospeak.metrics`. */
function gestureDebug() {
  let on = false;
  try {
    on = Boolean(import.meta.env?.DEV) || localStorage.getItem('padospeak.debug') === '1';
  } catch {}
  if (!on) return;
  globalThis.__padospeak = {
    ...(globalThis.__padospeak || {}),
    simulateGesture: (g) => (gestureCtl || new GestureController({ onGesture: (x) => gestureCall?.onGesture(x) })).simulate(g),
    get metrics() {
      return { gesture: gestureCtl ? { ...gestureCtl.metrics } : null };
    },
  };
}
/** Servidores cujos cargos estão sendo buscados (um pedido por vez). */
const rolesLoading = new Set();
/** Jogos já detectados que ficam guardados (para escolher nas listas sem digitar o nome). */
const SEEN_GAMES_MAX = 40;
export function setMyActivity(activity) {
  myActivity = activity;
  if (activity?.name && activity.type !== 'driving') rememberGame(activity.name);
  for (const c of connRegistry.values()) c.getState()._sendActivity();
}
/** Guarda o jogo detectado (o mais recente primeiro). */
function rememberGame(name) {
  const st = useStore.getState();
  const seen = st.prefs.seenGames || [];
  if (seen[0] === name) return;
  const next = [name, ...seen.filter((n) => n.toLowerCase() !== name.toLowerCase())].slice(0, SEEN_GAMES_MAX);
  st.setAppearance({ seenGames: next });
}
/** O jogo está na lista "não mostrar na atividade"? */
const activityHidden = (name) => Boolean(name) && (useStore.getState().prefs.activityBlocked || []).some((n) => n.toLowerCase() === name.toLowerCase());
const syncConnKeys = () => useStore?.setState({ connKeys: [...connRegistry.keys()] });

/**
 * Perfil local que está usando o app desktop. A sessão do servidor de comunidade é guardada por perfil:
 * ao trocar de perfil no mesmo PC, o servidor não continua logado na conta do anterior.
 */
let profileScope = null;
const tokenScope = (kind) => (isDesktop && kind === 'server' ? profileScope : null);

/**
 * Navegador e celular: o que a última abertura trouxe (perfil, servidores, amigos e conversas). Com ele o
 * app aparece na hora, sem esperar o servidor, e se atualiza assim que as respostas chegam.
 */
const SNAPSHOT_KEY = 'padospeak.snapshot';
/** Só a ponta do token: o que foi guardado é da sessão que está abrindo (não de outra conta). */
const tokenTag = (token) => String(token || '').slice(-12);
function readSnapshot(base, token) {
  try {
    const snap = JSON.parse(localStorage.getItem(SNAPSHOT_KEY));
    return snap?.base === base && snap.token === tokenTag(token) && snap.me && Array.isArray(snap.guilds) ? snap : null;
  } catch {
    return null;
  }
}
function saveSnapshot(base, token, me, [config, guilds, friends, dms]) {
  try {
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ base, token: tokenTag(token), me, config, guilds, friends, dms }));
  } catch {
    /* sem espaço: abre pelo caminho normal */
  }
}
function dropSnapshot() {
  try {
    localStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    /* nada guardado */
  }
}

/** Store de uma conexão. `primary`: o store principal (`server`), que também guarda a interface. */
export function createConnStore({ key, kind, base, primary = false }) {
  let rt = null;
  let voiceClient = null;
  let myPeerId = null;
  // Vistos: o que já recebi/li em cada conversa, mandado ao servidor com um pequeno atraso.
  const marks = new Map(); // channelId -> { delivered, read }
  const sentMarks = new Map();
  const markTimers = new Map();
  const flushMarks = (channelId) => {
    clearTimeout(markTimers.get(channelId));
    markTimers.set(
      channelId,
      setTimeout(() => {
        const m = marks.get(channelId);
        const sent = sentMarks.get(channelId) || { delivered: 0, read: 0 };
        if (!m || (m.delivered <= sent.delivered && m.read <= sent.read)) return;
        rt?.send('read:mark', { channelId, delivered: m.delivered, read: m.read || undefined });
        sentMarks.set(channelId, { ...m });
      }, 700),
    );
  };
  // Confirma (com uma conexão direta, sem servidor no meio) quem está mesmo na mesma rede local.
  const probe = new NearbyProbe({
    send: (to, data) => rt?.send('lan:signal', { to, data }),
    onResult: (peerId, ok) =>
      store.setState((s) => {
        const nearbyOk = { ...s.nearbyOk };
        if (ok) nearbyOk[peerId] = true;
        else delete nearbyOk[peerId];
        return { nearbyOk };
      }),
  });
  // Assistente nos canais de voz (veja server/src/voice_agent.rs): com o assistente ligado no servidor da chamada,
  // a minha voz vai à parte para ele (só quando há fala) e as respostas tocam para todos da chamada.
  let callListener = null; // { key, ctl, stream, dead }
  const voiceAgentAsked = new Set();
  const voiceAgentContext = () => {
    const now = new Date();
    return { localTime: now.toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short' }), tzOffset: -now.getTimezoneOffset() };
  };
  const setCallAgent = (patch) => store.setState((s) => (s.callAgent ? { callAgent: { ...s.callAgent, ...patch } } : {}));
  const onCallAgentEvent = (ev) => {
    switch (ev.type) {
      case 'ready':
        store.setState({ callAgentPaused: ev.paused ? { by: ev.paused } : null });
        callListener?.ctl.setPaused(Boolean(ev.paused));
        return setCallAgent({ state: 'listening', word: ev.word || store.getState().callAgent?.word, error: null });
      case 'partial':
        return setCallAgent({ partial: ev.text });
      case 'live':
        // tudo o que está sendo ouvido agora (o "ao vivo" de "O que o assistente ouviu")
        return store.setState({ callAgentLive: { text: ev.text, at: Date.now() } });
      case 'armed':
        return setCallAgent({ state: 'armed', partial: null });
      case 'final':
        store.setState({ callAgentLive: null });
        return setCallAgent({ partial: null, state: 'listening' });
      case 'busy':
        return notify('O assistente ainda está cuidando do seu pedido anterior.', 'info');
      case 'error':
        if (ev.text) return; // a resposta não virou voz: o texto já aparece na chamada
        return setCallAgent({ error: ev.error });
      case 'failed':
        // o assistente só diz que não conseguiu; o motivo fica no console de quem pediu
        return console.warn('[assistente do servidor]', ev.detail);
      case 'down':
      case 'closed':
        if (callListener) callListener.dead = true;
        return setCallAgent({ state: 'off', partial: null, error: ev.type === 'down' ? 'O assistente não está ouvindo agora (sem conexão com o servidor de modelos de voz).' : null });
      default:
    }
  };
  const syncCallAgent = () => {
    if (!primary) return;
    const s = store.getState();
    const v = s.voice;
    const gid = v?.channelId && !v.dm ? v.guildId : null;
    // todos da chamada veem quando o assistente está ouvindo (não só quem tem acesso a ele)
    if (gid && s.config?.agent === true && !(gid in s.voiceAgent) && !voiceAgentAsked.has(gid)) {
      voiceAgentAsked.add(gid);
      api
        .get(`/api/agent/voice/guilds/${gid}`)
        .then((d) => {
          store.setState((st) => ({ voiceAgent: { ...st.voiceAgent, [gid]: d } }));
          syncCallAgent();
        })
        .catch(() => voiceAgentAsked.delete(gid));
    }
    const g = gid && s.voiceAgent[gid];
    const mic = voiceClient?.mic;
    // o assistente da chamada é o do dono do servidor: qualquer pessoa da chamada fala com ele (menos quem pausou para si);
    // os sons por palavra falada também precisam da escuta (com os sons rápidos ligados no servidor)
    // os gatilhos falados (cada evento confere as permissões de quem falou)
    const sounds = g?.triggerCount > 0;
    const ask = g?.enabled && g?.ownerReady && !g?.blockedMe;
    // e "toque <música>" falado, para quem pode pôr músicas
    const music = g?.musicVoice && s.config?.modules?.music !== false && permsOf(s, gid)?.musicAdd;
    const key = gid && g?.available && (ask || sounds || music) && !prefs().voiceAgentOff && mic ? v.channelId : null;
    if (!key) {
      if (callListener) {
        callListener.ctl.stop();
        callListener = null;
      }
      if (s.callAgent) store.setState({ callAgent: null });
      return;
    }
    if (callListener?.key === key) {
      if (callListener.stream !== mic && !callListener.dead) {
        callListener.stream = mic;
        callListener.ctl.replaceStream(mic);
      }
      if (s.callAgent?.word !== g.word) setCallAgent({ word: g.word });
      return;
    }
    callListener?.ctl.stop();
    store.setState({ callAgent: { channelId: v.channelId, state: 'connecting', word: g.word, partial: null, error: null } });
    const ctl = startListening({ base: baseUrl, token, mode: 'call', channelId: v.channelId, stream: mic, context: voiceAgentContext, onEvent: onCallAgentEvent });
    callListener = { key, ctl, stream: mic, dead: false };
  };
  const typingTimers = new Map();
  // Perfis já abertos (userId -> resposta de /api/users/{id}): o perfil abre na hora e se atualiza por trás.
  const profiles = new Map();
  let baseUrl = base;
  // No desktop, o servidor só tem token depois que um perfil local entra (veja `reloadToken`).
  let token = isDesktop && kind === 'server' ? null : loadToken(baseUrl, tokenScope(kind));
  // O MCP do app do Windows (veja server/src/agent_mcp.rs): o login desta conta fica num arquivo para a ponte
  // `--mcp` só enquanto a pessoa deixa os outros programas usarem o assistente.
  const syncMcp = (on) =>
    import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('mcp_set', { on, base: baseUrl, token: token || null, tz: -new Date().getTimezoneOffset() }))
      .catch(() => {});
  // A abertura instantânea (veja `readSnapshot`) vale só para a conta do navegador e do celular.
  const snapshots = primary && kind === 'server' && !isDesktop;
  // Abriu com o que estava guardado e o servidor ainda não respondeu: a conexão recarrega as listas.
  let staleSession = false;
  const api = createApi(
    () => baseUrl,
    () => token,
  );
  const setToken = (t) => {
    token = t;
    profiles.clear();
    saveToken(baseUrl, t, tokenScope(kind));
    if (!t && snapshots) dropSnapshot();
  };
  /** As listas que a abertura busca: `[config, guilds, friends, dms]`. */
  const sessionRequests = () => [api.get('/api/config'), api.get('/api/guilds'), api.get('/api/friends'), api.get('/api/dms')];
  const sessionState = (me, [config, guilds, friends, dms]) => ({
    me,
    config,
    guilds,
    dms,
    friends: Object.fromEntries(friends.map((f) => [f.user.id, f])),
    statuses: Object.fromEntries(friends.filter((f) => f.presence).map((f) => [f.user.id, f.presence])),
  });
  /** Respostas novas do servidor: valem na hora e ficam guardadas para a próxima abertura. */
  const applySession = (me, lists) => {
    staleSession = false;
    const next = sessionState(me, lists);
    store.setState((s) => ({ ...next, statuses: { ...s.statuses, ...next.statuses } }));
    if (snapshots) saveSnapshot(baseUrl, token, me, lists);
  };
  let store = null;
  /** Store da interface (este mesmo, se for o principal). */
  const ui = () => (primary ? store : useStore);
  const prefs = () => ui().getState().prefs;
  /** Status "Ocupado": nenhum aviso (notificação, som, tremida), só as ligações. */
  const busy = () => store.getState().myStatus === 'busy';
  const notify = (text, kind2, user, url) => {
    if (kind2 === 'presence' && busy()) return;
    ui().getState().notify(text, kind2, user, baseUrl, url);
  };
  const alertSound = (kind2) => !busy() && ding(kind2);
  /** A tela aberta é da interface; nos stores secundários ela leva a chave da conexão. */
  const setView = (patch) => {
    if (primary) return store.setState(patch);
    useStore.setState({ ...patch, view: patch.view ? { ...patch.view, conn: key } : patch.view });
  };
  /** Celular: abre a tela cheia (conversa, canal, chamada ou música) por cima da lista. */
  const openPane = () => ui().setState({ mobilePane: 'detail' });
  const isViewing = (channelId) => {
    const v = ui().getState().view;
    return v?.channelId === channelId && (v.conn || 'server') === key;
  };
  /** Mais um aviso de um servidor (canal ou o servidor todo) para a bolinha vermelha. */
  const bumpAlert = (alertKey, guildId) =>
    store.setState((s) => ({ alerts: { ...s.alerts, [alertKey]: { g: guildId, n: (s.alerts[alertKey]?.n || 0) + 1 } } }));
  const clearAlert = (alertKey) =>
    store.getState().alerts[alertKey] && store.setState((s) => ({ alerts: { ...s.alerts, [alertKey]: undefined } }));
  const guildOfChannel = (channelId) =>
    Object.entries(store.getState().guildData).find(([, g]) => g.channels.some((c) => c.id === channelId))?.[0];

  store = create((set, get) => ({
    key,
    kind, // server | local | peer
    baseUrl,
    phase: isPanel ? 'host' : 'boot', // boot | auth | app | host (só no principal)
    bootText: null, // o que a tela de carregamento diz (abrindo o perfil, carregando mensagens…)
    serverUrl: baseUrl,
    /** Situação do servidor de comunidade no app desktop: off | connecting | online | unreachable | login | mismatch */
    serverStatus: 'off',
    connKeys: [],
    me: null,
    config: null,
    rtStatus: 'connecting',

    guilds: [],
    guildData: {}, // id -> { channels, members }
    guildRoles: {}, // guildId -> [{ id, name, color, perms, members: [userId] }] (veja roles.rs)
    currentGuildId: null,
    view: null, // { type: 'text' | 'voice' | 'dm' | 'friends', channelId, conn? }
    lastChannel: {},

    messages: {}, // channelId -> Message[]
    loadFailed: {}, // channelId -> true quando as mensagens não carregaram
    hasMore: {},
    online: {},
    statuses: {}, // userId -> online | away | busy (de quem está visível)
    activities: {}, // userId -> { type: "playing", name, since } (jogo em foco, contado pelo app do Windows)
    iceServers: null, // STUN/TURN do `ready` (com a senha temporária do TURN)
    myStatus: 'online', // online | away | busy | invisible
    nudgeSettings: null, // { allowNudges, nudgeBlocks: User[], blocks: User[], onlineNotifyDesktop, onlineNotifyPhone }
    marks: { hidden: {}, nsfw: {}, star: {} }, // só para mim: excluídas, fotos NSFW e favoritas (id -> true)
    pinsSeq: {}, // channelId -> muda a cada mensagem fixada/desafixada (o menu das fixadas recarrega)
    jumpTarget: null, // { id, channelId, createdAt }: a conversa leva até esta mensagem ao abrir
    voiceStates: {}, // channelId -> participantes (visão do servidor)
    voiceSince: {}, // channelId -> quando a chamada começou (relógio do servidor)
    typing: {}, // channelId -> { userId: { user, until } }
    lanPeers: [], // perfis da rede local (só no nó local)
    stickers: null, // minha coleção de stickers neste servidor (null = ainda não carregada)
    stickersFresh: false, // a lista já veio do servidor nesta sessão (antes disso, pode ser a guardada)
    sounds: null, // sons rápidos: { sounds, slots, rows, max } (null = ainda não carregados)
    soundLast: null, // último som que tocou na chamada: { by, sound, at }
    soundCooldowns: {}, // som -> { from, until }: espera para tocar o mesmo som de novo (contra spam)

    voice: null, // snapshot do VoiceClient
    selfMuted: false,
    selfDeafened: false,
    prefs: loadPrefs(),

    showMembers: true,
    // Celular: aba de baixo e se a tela mostra a lista ou o que foi aberto (conversa, canal, chamada).
    mobileTab: 'chats', // chats | friends | servers | me
    mobilePane: 'list', // list | detail
    membersOpen: false, // celular/tablet: lista de membros por cima da conversa
    voiceMembersOpen: false, // tela de voz: lista de membros aberta (começa recolhida)
    lastHomeView: null, // o que estava aberto no Início antes de ir para um servidor
    focusRequest: null, // { userId }: destacar a tela dessa pessoa ao abrir a chamada
    users: {}, // atualizações de perfil recebidas (id -> usuário)
    friends: {}, // userId -> { user, status: friend | incoming | outgoing }
    dms: [], // conversas diretas, mais recentes primeiro
    unread: {}, // dmId -> mensagens não lidas
    lastUnread: {}, // dmId -> última mensagem não lida da outra pessoa (a prévia na lista de conversas)
    // Avisos dos servidores ainda não vistos (a bolinha vermelha no ícone do servidor): por canal
    // (mensagens que avisaram, chamar atenção) e `g:<servidor>` (entrou na voz, transmissão, membro novo).
    alerts: {}, // chave -> { g: guildId, n }
    incomingCall: null, // { dmId, from, group?, members? }
    // Quem eu chamei para a chamada da conversa privada e ainda não entrou: [{ user, at }].
    callInvites: [],
    sidebarView: 'channels', // channels | music
    agentStatus: null, // o que o assistente está fazendo agora (texto), ou null
    agentAllowed: null, // o assistente está liberado para mim (o dono pode liberar só para algumas pessoas)
    agentOpen: false, // o balão do assistente aberto por cima da tela
    agentFocus: 0, // muda para o balão pôr o cursor na caixa de mensagem (atalho do assistente)
    // O texto que o assistente está escrevendo agora (a resposta chega em partes): { round, text }. Fica na loja para
    // continuar chegando com o balão fechado.
    agentLive: null,
    agentStepTick: 0, // muda a cada passo do assistente (uma resposta ou ferramentas guardadas): o balão recarrega
    agentSpeaking: false, // alguma resposta do assistente está tocando agora
    // Assistente nos canais de voz (veja server/src/voice_agent.rs): guildId -> { enabled, word, available }, e
    // na chamada de agora: a escuta (state: connecting | listening | armed | off; partial; word) e a última
    // resposta ({ by, state: thinking | speak | error, ask, text, at }).
    voiceAgent: {},
    callAgent: null,
    callAgentLast: null,
    callAgentFloor: null, // { by }: quem disse a palavra e está ditando o pedido (o assistente ouve só essa pessoa)
    callAgentPaused: null, // { by }: o dono do servidor pausou o assistente para todos nesta chamada
    windowAgent: null, // o assistente da janela ouvindo: { state, partial, error, ask, reply }
    music: {}, // canal de voz -> estado da fila (music:state)
    serverOffset: 0, // relógio do servidor − relógio local (ms)
    musicLibrary: { guildId: null, favorites: [], top: [] }, // favoritas e mais tocadas
    musicAdding: 0,
    guildNotify: {}, // guildId -> o que avisar nesse servidor (veja DEFAULT_NOTIFY)
    nearby: [], // aparelhos na mesma rede: { peerId, user, device, direct }
    nearbyOk: {}, // peerId -> true quando a conexão direta confirmou a mesma rede local
    reads: {}, // channelId -> { userId: { deliveredAt, readAt } } (os "vistos")
    myBackground: null, // imagem de fundo da tela de início (caminho no servidor)
    appAdmin: null, // { canView, owner }: painel do administrador do app
    friendsTab: 'online', // online | all | pending | add
    modal: null,
    sharePending: null, // compartilhado pelo celular: { files, text, target }
    toast: null,

    // ---------- Interface (só faz sentido no principal) ----------
    openModal: (modal) => ui().setState({ modal }),
    closeModal: () => ui().setState({ modal: null }),
    /** Aviso no canto. `kind`: error | info | presence (com a foto de `user`, servida por `base`). */
    /** `url`: para onde o aviso leva ao ser clicado (ex.: `/?dm=<id>`), aqui e na notificação do Windows. */
    notify(text, kind2 = 'error', user = null, base = null, url = null) {
      if (!primary) return notify(text, kind2, user, url);
      const id = Date.now() + Math.random();
      set({ toast: { text, kind: kind2, user, base: base || baseUrl, id, url } });
      // App fora de foco (atrás de outro programa, minimizado ou na bandeja): também avisa pelo Windows.
      if (kind2 === 'presence') systemNotify(text, user, url);
      setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null });
      }, 4500);
    },
    dismissToast: () => ui().setState({ toast: null }),
    setFriendsTab: (friendsTab) => ui().setState({ friendsTab }),
    /** Tema (system | light | dark) e cena do topo (0 Céu/Noite, 1 Aquário/Abismo, 2 Aurora). */
    setAppearance(patch) {
      const next = { ...prefs(), ...patch };
      ui().setState({ prefs: next });
      savePrefs(next);
      if ('agentVoiceVolume' in patch) setSpeechVolume(patch.agentVoiceVolume);
      if ('voiceAgentOff' in patch) {
        // pausar para mim: não manda a voz e para de ouvir as respostas na hora
        if (patch.voiceAgentOff) stopSpeech();
        syncCallAgent();
      }
    },
    goHost: () => ui().setState({ phase: 'host' }),
    leaveHost: () => ui().setState({ phase: 'app' }),
    /** Painel do administrador do app (só para quem tem acesso). */
    goAdmin: () => ui().setState({ phase: 'admin' }),
    leaveAdmin: () => ui().setState({ phase: 'app' }),
    adminOverview: (days) => api.get(`/api/admin/overview?days=${days}`),
    adminGuildMembers: (guildId) => api.get(`/api/admin/guilds/${guildId}/members`),
    adminGuildChannels: (guildId) => api.get(`/api/admin/guilds/${guildId}/channels`),
    adminGuildFiles: (guildId) => api.get(`/api/admin/guilds/${guildId}/files`),
    adminChannelMessages: (channelId, before) => api.get(`/api/admin/channels/${channelId}/messages${before ? `?before=${before}` : ''}`),
    adminViewers: () => api.get('/api/admin/viewers'),
    /** Regras dos arquivos (tamanhos e validades) e como está o disco. */
    adminFilePolicy: () => api.get('/api/admin/files'),
    saveFilePolicy: (policy, applyToGuilds = false) => api.put('/api/admin/files', { policy, applyToGuilds }),
    /** Módulos do app (painel → Módulos); a resposta já vem com as dependências aplicadas. */
    adminModules: () => api.get('/api/admin/modules'),
    saveModules: (modules) => api.put('/api/admin/modules', modules),
    grantAdmin: (username) => api.put('/api/admin/viewers', { username }),
    revokeAdmin: (userId) => api.del(`/api/admin/viewers/${userId}`),
    /** Nós de mídia (SFU das chamadas e token da música, veja server/src/media). */
    adminMedia: () => api.get('/api/admin/media'),
    saveMediaSettings: (settings) => api.put('/api/admin/media', settings),
    addMediaNode: (name) => api.post('/api/admin/media/nodes', { name, url: baseUrl || location.origin }),
    editMediaNode: (id, patch) => api.patch(`/api/admin/media/nodes/${id}`, patch),
    removeMediaNode: (id) => api.del(`/api/admin/media/nodes/${id}`),
    newMediaNodeCode: (id) => api.post(`/api/admin/media/nodes/${id}/code`, { url: baseUrl || location.origin }),

    // ---------- Sessão ----------
    /** Abertura do app (só no principal): no navegador entra no servidor; no desktop, no perfil local. */
    async boot() {
      if (isPanel) return;
      if (isDesktop) return bootDesktop();
      if (!token) return set({ phase: 'auth' });
      set({ bootText: 'Abrindo sua conta…' });
      // Tudo de uma vez: o perfil junto com as listas (antes eram duas idas e voltas ao servidor).
      const fresh = Promise.all([api.get('/api/me'), ...sessionRequests()]);
      const snap = snapshots ? readSnapshot(baseUrl, token) : null;
      if (snap) {
        fresh.catch(() => {});
        staleSession = true;
        await get().enterApp(snap.me, [snap.config, snap.guilds, snap.friends, snap.dms]);
        try {
          const [me, ...lists] = await fresh;
          applySession(me, lists);
        } catch (e) {
          // Sessão encerrada em outro aparelho (ou senha trocada): volta para a entrada.
          if (!(e instanceof ApiError && e.status === 401)) return;
          get().teardown();
          setToken(null);
          set({ phase: 'auth', me: null });
        }
        return;
      }
      try {
        const [me, ...lists] = await fresh;
        await get().enterApp(me, lists);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          if (loadGuest(baseUrl)?.token === token) saveGuest(baseUrl, null);
          setToken(null);
        }
        set({ phase: 'auth' });
      }
    },

    /** Convite aberto sem conta: o servidor, quantos membros e se aceita convidados. */
    inviteInfo: (code) => api.get(`/api/invites/${encodeURIComponent(code)}`),

    /** Entra pelo convite só com o nome (conta de convidado, guardada neste aparelho para voltar depois). */
    async enterAsGuest(code, name) {
      const res = await api.post(`/api/invites/${encodeURIComponent(code)}/guest`, { name });
      saveGuest(baseUrl, { token: res.token, id: res.user.id, name: res.user.displayName, guild: res.guildId });
      // o convite já foi usado: a abertura não tenta entrar no servidor de novo
      if (/^\/invite\//.test(location.pathname)) history.replaceState(null, '', '/');
      setToken(res.token);
      await get().enterApp(res.user);
      return res.user;
    },

    /** Volta como o convidado guardado neste aparelho. */
    async continueAsGuest() {
      const g = loadGuest(baseUrl);
      if (!g) return;
      setToken(g.token);
      await get().boot();
    },

    /** Esquece o convidado guardado neste aparelho (a sessão dele acaba). */
    async forgetGuest() {
      const g = loadGuest(baseUrl);
      saveGuest(baseUrl, null);
      if (!g) return;
      await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { authorization: `Bearer ${g.token}` } }).catch(() => {});
    },

    /** O convidado cria a conta (o @ e a senha): continua no servidor, com as conversas. */
    async upgradeGuest(form) {
      const me = await api.post('/api/me/upgrade', form);
      saveGuest(baseUrl, null);
      set({ me });
      return me;
    },

    /** Troca o endereço desta conexão (o token salvo passa a ser o do endereço novo). */
    setBase(url) {
      baseUrl = normalizeUrl(url);
      token = loadToken(baseUrl, tokenScope(kind));
      set({ baseUrl, serverUrl: baseUrl });
    },

    /** O perfil local mudou: passa a usar a sessão salva desse perfil (ou nenhuma). */
    reloadToken() {
      token = loadToken(baseUrl, tokenScope(kind));
    },

    /** Entra (ou cria a conta) nesta conexão. */
    async authenticate(mode, form) {
      const res = await api.post(`/api/auth/${mode}`, form);
      setToken(res.token);
      await get().enterApp(res.user);
      return res.user;
    },

    /** Entra com um token já obtido (convidado num PC da rede). */
    async enterWithToken(t, me) {
      setToken(t);
      await get().enterApp(me);
    },

    async logout() {
      // Este aparelho para de receber notificações da conta que saiu.
      if (primary && !isDesktop) await disablePush(store).catch(() => {});
      // e os outros programas do computador param de usar o assistente com esta conta
      if (primary && isTauri && kind === 'server') await syncMcp(false);
      // Convidado: a sessão continua guardada neste aparelho para voltar como a mesma pessoa ("Esquecer" encerra).
      const keepGuest = get().me?.guest && loadGuest(baseUrl)?.token === token;
      if (!keepGuest) await api.post('/api/auth/logout').catch(() => {});
      // a conversa com o assistente e o rascunho guardados neste aparelho saem junto com a conta
      if (primary) {
        try {
          const id = get().me?.id;
          for (const k of Object.keys(localStorage)) if (id && k.startsWith('padospeak.agent') && k.endsWith(`:${id}`)) localStorage.removeItem(k);
          for (const k of Object.keys(localStorage)) if (id && k.startsWith('padospeak.stickers:') && k.endsWith(`#${id}`)) localStorage.removeItem(k);
        } catch {
          /* sem armazenamento */
        }
      }
      get().teardown();
      setToken(null);
      if (primary && !isDesktop) set({ phase: 'auth', me: null });
      else set({ me: null });
    },

    /** Fecha a conexão sem sair da conta (o token continua salvo). */
    teardown() {
      voiceClient?.leave();
      voiceClient = null;
      rt?.close();
      rt = null;
      set({
        me: null,
        guilds: [],
        guildData: {},
        guildRoles: {},
        agentOpen: false,
        agentAllowed: null,
        messages: {},
        loadFailed: {},
        hasMore: {},
        online: {},
        statuses: {},
        activities: {},
        voiceStates: {},
        voiceSince: {},
        music: {},
        typing: {},
        voice: null,
        users: {},
        friends: {},
        dms: [],
        unread: {},
        lastUnread: {},
        alerts: {},
        incomingCall: null,
        callInvites: [],
        lanPeers: [],
        nudgeSettings: null,
        marks: { hidden: {}, nsfw: {}, star: {} },
        pinsSeq: {},
        jumpTarget: null,
      });
      if (primary) set({ currentGuildId: null, sidebarView: 'channels' });
      if (primary && (!get().view || get().view.conn == null) && get().view?.type !== 'dm') {
        if (get().view?.type !== 'friends') set({ view: isDesktop ? { type: 'friends' } : null });
      }
    },

    /** `lists`: `[config, guilds, friends, dms]` já buscados (ou os guardados da última abertura). */
    async enterApp(me, lists) {
      // Tela de carregamento (abrindo o app ou entrando): o passo que está acontecendo.
      if (ui().getState().phase !== 'app') ui().setState({ bootText: 'Carregando mensagens…' });
      const [, guilds] = lists || (lists = await Promise.all(sessionRequests()));
      setSoundsEnabled(prefs().sounds !== false);
      if (staleSession) set(sessionState(me, lists));
      else applySession(me, lists);
      api
        .get('/api/me/settings')
        .then((nudgeSettings) => set({ nudgeSettings, myBackground: nudgeSettings.backgroundUrl || null }))
        .catch(() => {});
      if (kind === 'server') {
        api
          .get('/api/me/notify')
          .then((guildNotify) => set({ guildNotify }))
          .catch(() => {});
        api
          .get('/api/admin/access')
          .then((appAdmin) => set({ appAdmin }))
          .catch(() => set({ appAdmin: null }));
      }
      if (kind === 'local') {
        api
          .get('/api/lan/peers')
          .then((lanPeers) => set({ lanPeers }))
          .catch(() => {});
      }
      get().connectRealtime();
      if (!primary) return;
      if (kind === 'server' && isDesktop) {
        set({ serverStatus: 'online' });
        return;
      }
      set({ phase: 'app' });
      syncPush(store);
      // Link de convite aberto no navegador: /invite/<código>
      const invite = location.pathname.match(/^\/invite\/([\w-]+)/);
      if (invite) {
        history.replaceState(null, '', '/');
        if (me.guest) {
          get().notify('Como convidado, você fica só no servidor do seu convite. Crie uma conta para entrar em outros.');
        } else {
          try {
            return await get().joinGuild(invite[1]);
          } catch (e) {
            get().notify(e.message);
          }
        }
      }
      if (guilds[0] && currentLayout() !== 'phone') get().selectGuild(guilds[0].id);
      else get().goHome();
      openFromUrl();
    },

    connectRealtime() {
      rt?.close();
      // `device`: o servidor conta aos amigos se a presença vem do celular (ver `presence:update`).
      rt = new Realtime(
        () => `${baseUrl.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(token || '')}&device=${appPlatform().device}`,
      );
      let firstReady = true;
      rt.on('status', (rtStatus) => set({ rtStatus }));
      rt.on('ready', (d) => {
        if (document.visibilityState !== 'visible') rt?.send('app:visibility', { visible: false });
        // Aparelhos na mesma rede (só no servidor de comunidade; o nó local tem a rede local própria).
        if (kind === 'server') {
          myPeerId = d.peerId;
          set({ nearby: [], nearbyOk: {} });
          get().lanHello();
          // Para o painel do administrador: onde o app está aberto.
          rt?.send('app:hello', appPlatform());
          // o app do Windows pesquisa na internet para o assistente pela internet do computador (versões que têm o comando)
          if (isTauri)
            import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('web_search_ok'))
              .then(() => rt?.send('app:search', {}), () => {});
        }
      });
      rt.on('lan:nearby', ({ peers }) => {
        set({ nearby: peers });
        probe.update(peers, myPeerId);
      });
      rt.on('lan:signal', ({ from, data }) => probe.signal(from, data));
      rt.on('read:mark', ({ channelId, userId, deliveredAt, readAt }) =>
        set((st) => ({ reads: { ...st.reads, [channelId]: { ...st.reads[channelId], [userId]: { deliveredAt, readAt } } } })),
      );
      rt.on('me:background', ({ url }) => set({ myBackground: url }));
      rt.on('admin:access', (appAdmin) => {
        set({ appAdmin });
        if (!appAdmin.canView && primary && get().phase === 'admin') set({ phase: 'app' });
      });
      // Moderação de voz.
      rt.on('voice:move', ({ channelId, by }) => {
        const ch = Object.values(get().guildData)
          .flatMap((g) => g.channels)
          .find((c) => c.id === channelId);
        notify(`${by.displayName} moveu você para 🔊 ${ch?.name || 'outro canal'}.`, 'info');
        get().joinVoice(channelId);
      });
      rt.on('voice:moderated', ({ action, by }) => {
        if (action === 'disconnect') notify(`${by.displayName} desconectou você do canal de voz.`, 'info');
      });
      rt.on('voice:moved', ({ user, from, to, by, sound }) => {
        const mine = get().voice?.channelId;
        const me = get().me?.id;
        // Som para quem está nos canais envolvidos (se o servidor deixou ligado).
        if (sound && (mine === from || mine === to || user.id === me)) playSound('moved');
        if (user.id !== me && (mine === from || mine === to)) notify(`${by.displayName} moveu ${user.displayName}.`, 'info');
      });
      rt.on('ready', (d) => {
        set({
          online: Object.fromEntries(d.online.map((id) => [id, true])),
          statuses: d.statuses || {},
          myStatus: d.selfStatus || 'online',
          voiceStates: d.voice || {},
          voiceSince: d.voiceSince || {},
          music: Object.fromEntries((d.music || []).map((m) => [m.channelId, m])),
          serverOffset: d.serverTime - Date.now(),
          activities: d.activities || {},
          // STUN/TURN com a senha temporária deste login (o TURN só vem aqui, nunca no /api/config).
          iceServers: d.iceServers || null,
        });
        get()._sendActivity();
        get().loadAgentAccess();
        get().loadMarks();
        get().loadSounds();
        // O que mudou entre o carregamento inicial e a conexão (ou durante uma queda) não chegou por evento.
        if (!firstReady || staleSession) get().resync();
        else {
          get().loadFriends();
          get().loadDms();
        }
        firstReady = false;
      });
      rt.on('retry', async () => {
        // Token revogado/expirado: pede login de novo em vez de tentar para sempre.
        try {
          await api.get('/api/me');
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 401)) return;
          get().teardown();
          setToken(null);
          if (kind === 'server' && isDesktop) set({ serverStatus: 'login' });
          else if (kind === 'server') set({ phase: 'auth', me: null });
          else if (kind === 'local') useStore.setState({ phase: 'auth' });
        }
      });
      rt.on('lan:peers', (lanPeers) => kind === 'local' && set({ lanPeers }));
      rt.on('presence:update', ({ userId, online, status, activity, mobile, notify: announce }) => {
        const s = get();
        const friend = s.friends[userId];
        // Ficou online (inclusive quem saiu do "aparecer offline"). Quem desligou as notificações
        // repetidas recebe no máximo um aviso por pessoa a cada 10 minutos. A própria pessoa escolhe
        // se os amigos são avisados pelo computador e/ou pelo celular (`notify`; servidor antigo: só
        // o computador avisa).
        const quiet = announce === false || (announce === undefined && mobile);
        if (online && !quiet && !s.online[userId] && friend?.status === 'friend' && userId !== s.me?.id) {
          const now = Date.now();
          const repeat = prefs().repeatAlerts !== false;
          if (repeat || now - (lastOnlineAlert.get(userId) || 0) > REPEAT_WINDOW_MS) {
            lastOnlineAlert.set(userId, now);
            const user = s.users[userId] || friend.user;
            notify(`${user.displayName} acabou de ficar online.`, 'presence', user);
            alertSound('message');
          }
        }
        set((st) => {
          const statuses = { ...st.statuses };
          if (online) statuses[userId] = status || 'online';
          else delete statuses[userId];
          const activities = { ...st.activities };
          if (online && activity) activities[userId] = activity;
          else delete activities[userId];
          return { online: { ...st.online, [userId]: online || undefined }, statuses, activities };
        });
      });
      rt.on('status:self', ({ status }) => set({ myStatus: status }));
      rt.on('nudge', ({ channelId, dm, from }) => {
        if (dm && !get().dms.some((d) => d.id === channelId)) get().loadDms();
        get().pushNotice(channelId, { kind: 'nudge-in', author: from });
        if (!dm && !(isViewing(channelId) && appHasFocus())) {
          const gid = guildOfChannel(channelId);
          if (gid) bumpAlert(channelId, gid);
        }
        if (!busy()) {
          ding('nudge');
          shakeWindow();
          flashTaskbar();
          haptic('nudge');
        }
        const nudgeUrl = dm ? `/?dm=${channelId}` : `/?channel=${channelId}`;
        // App do Android fora da tela: notificação de chamar atenção (vibra forte e acende a tela bloqueada).
        if (isAndroidApp && !androidVisible() && !busy() && androidPost('nudge', { name: from.displayName || from.username, url: nudgeUrl })) {
          ui().getState().notify(`${from.displayName} chamou a sua atenção!`, 'info');
          return;
        }
        notify(`${from.displayName} chamou a sua atenção!`, 'presence', from, nudgeUrl);
      });
      rt.on('user:updated', (u) =>
        set((s) => {
          profiles.delete(u.id);
          const friends = s.friends[u.id] ? { ...s.friends, [u.id]: { ...s.friends[u.id], user: u } } : s.friends;
          return {
            users: { ...s.users, [u.id]: u },
            me: s.me?.id === u.id ? u : s.me,
            friends,
            dms: s.dms.map((d) => (d.recipient.id === u.id ? { ...d, recipient: u } : d)),
            guildData: Object.fromEntries(
              Object.entries(s.guildData).map(([id, g]) => [
                id,
                g?.members?.some((m) => m.id === u.id) ? { ...g, members: g.members.map((m) => (m.id === u.id ? { ...m, ...u, guest: u.guest } : m)) } : g,
              ]),
            ),
          };
        }),
      );
      // A conta de convidado deixou de valer (um administrador tirou, o servidor parou de aceitar convidados ou venceu).
      rt.on('guest:ended', ({ reason }) => {
        if (!primary) return;
        saveGuest(baseUrl, null);
        get().teardown();
        setToken(null);
        set({ phase: 'auth', me: null });
        ui()
          .getState()
          .notify(
            reason === 'removed'
              ? 'Um administrador tirou você do servidor.'
              : reason === 'closed'
                ? 'O servidor deixou de aceitar convidados.'
                : 'Sua conta de convidado venceu.',
            'info',
          );
      });
      rt.on('friend:update', ({ user, status, online, presence }) => {
        const prev = get().friends[user.id]?.status;
        set((s) => {
          const friends = { ...s.friends };
          if (status) friends[user.id] = { user, status };
          else delete friends[user.id];
          const statuses = { ...s.statuses };
          if (presence) statuses[user.id] = presence;
          return { friends, online: { ...s.online, [user.id]: online || undefined }, statuses };
        });
        if (status === 'incoming' && prev !== 'incoming') {
          alertSound('message');
          notify(`${user.displayName} quer ser seu amigo.`, 'presence', user, '/?friends=pending');
        } else if (status === 'friend' && prev === 'outgoing') {
          notify(`${user.displayName} aceitou seu pedido de amizade.`, 'presence', user);
        }
      });
      rt.on('message:new', (m) => {
        const s = get();
        const isDm = s.dms.some((d) => d.id === m.channelId);
        // Mensagem de canal de servidor traz o `guildId` (o servidor pode ainda não ter sido aberto no app).
        const isGuild = Boolean(m.guildId) || Object.values(s.guildData).some((g) => g.channels.some((c) => c.id === m.channelId));
        if (!isDm && !isGuild) get().loadDms(); // primeira mensagem de uma conversa nova
        if (isDm || !isGuild) {
          // Só conta como lida se a pessoa está mesmo olhando: conversa aberta e janela em foco (com a
          // janela atrás de outro programa ou na bandeja, a mensagem avisa e fica como não lida).
          const viewing = isViewing(m.channelId) && appHasFocus();
          const counts = !viewing && m.author.id !== s.me?.id;
          set((st) => ({
            dms: st.dms
              .map((d) => (d.id === m.channelId ? { ...d, lastMessageAt: m.createdAt } : d))
              .sort((a, b) => b.lastMessageAt - a.lastMessageAt),
            unread: counts ? { ...st.unread, [m.channelId]: (st.unread[m.channelId] || 0) + 1 } : st.unread,
            lastUnread: counts ? { ...st.lastUnread, [m.channelId]: m } : st.lastUnread,
          }));
          if (!viewing && m.author.id !== s.me?.id && !lateMessage(m, s.serverOffset)) {
            alertSound('message');
            notify(messageNotice(m.author, m.content), 'presence', m.author, `/?dm=${m.channelId}`);
          }
        } else if (m.author.id !== s.me?.id && !(isViewing(m.channelId) && appHasFocus())) {
          // Canal de servidor: avisa conforme as notificações escolhidas para o servidor.
          const guildId = m.guildId || Object.entries(s.guildData).find(([, g]) => g.channels.some((c) => c.id === m.channelId))?.[0];
          // Canal privado em que não estou na lista (vejo por ser dono/admin): nunca avisa.
          if (outsiderOf(s, guildId, m.channelId)) return;
          const n = { ...DEFAULT_NOTIFY, ...s.guildNotify[guildId] };
          // @meu_usuario ou @everyone: avisa mesmo com "só menções" ou com o canal silenciado.
          const mentioned = mentionsUser(plain(m.content), s.me?.username);
          const level = channelNotifyLevel(n, m.channelId);
          const wants = level === 'all' || (level === 'mentions' && mentioned);
          if (wants) {
            const ch = s.guildData[guildId]?.channels.find((c) => c.id === m.channelId);
            const where = ch ? `#${ch.name}` : s.guilds.find((g) => g.id === guildId)?.name || 'um servidor';
            bumpAlert(m.channelId, guildId);
            if (lateMessage(m, s.serverOffset)) return;
            alertSound('message');
            notify(
              mentioned
                ? `${plain(m.author.displayName)} mencionou você em ${where}: ${plain(m.content).slice(0, 120)}`
                : `${messageNotice(m.author, m.content)} (${where})`,
              'presence',
              m.author,
              `/?channel=${m.channelId}&guild=${guildId}`,
            );
          }
        }
      });
      rt.on('message:expires', ({ id, channelId, expiresAt }) =>
        set((s) => {
          const list = s.messages[channelId];
          if (!list) return {};
          return { messages: { ...s.messages, [channelId]: list.map((m) => (m.id === id ? { ...m, expiresAt } : m)) } };
        }),
      );
      rt.on('call:ring', ({ dmId, from, group, members }) => {
        if (get().voice?.channelId === dmId) return;
        // `group`: chamaram você para a chamada de uma conversa (com quem já está nela).
        set({ incomingCall: { dmId, from, group: Boolean(group), members: members || [] } });
        showAppWindow();
        if (!get().dms.some((d) => d.id === dmId)) get().loadDms();
      });
      rt.on('call:declined', ({ dmId, by, guest }) => {
        const v = get().voice;
        // Quem foi chamado para a chamada recusou: ela continua.
        if (guest) {
          if (v?.channelId !== dmId) return;
          set((s) => ({ callInvites: s.callInvites.filter((i) => i.user.id !== by.id) }));
          notify(`${by.displayName} recusou o convite para a chamada`, 'info');
          return;
        }
        if (v?.channelId === dmId && v.peers.length === 0) {
          get().leaveVoice();
          playSound('callEnd');
          notify(`${by.displayName} recusou a chamada`, 'info');
        }
      });
      rt.on('message:new', (m) => {
        if (m.author.id !== get().me?.id) get().markReceived(m.channelId, m.createdAt);
      });
      rt.on('message:new', (m) =>
        set((s) => {
          const list = s.messages[m.channelId];
          if (!list || list.some((x) => x.id === m.id)) return {};
          const typing = { ...s.typing, [m.channelId]: { ...(s.typing[m.channelId] || {}) } };
          delete typing[m.channelId][m.author.id];
          return { messages: { ...s.messages, [m.channelId]: [...list, m] }, typing };
        }),
      );
      rt.on('message:updated', (u) =>
        set((s) => {
          const list = s.messages[u.channelId];
          const preview = s.lastUnread[u.channelId];
          const lastUnread = preview?.id === u.id ? { ...s.lastUnread, [u.channelId]: { ...preview, content: u.content } } : s.lastUnread;
          if (!list) return { lastUnread };
          return {
            lastUnread,
            messages: {
              ...s.messages,
              [u.channelId]: list.map((m) => (m.id === u.id ? { ...m, content: u.content, editedAt: u.editedAt } : m)),
            },
          };
        }),
      );
      rt.on('message:poll', ({ channelId, messageId, poll }) =>
        set((s) => {
          const list = s.messages[channelId];
          if (!list || !poll) return {};
          return { messages: { ...s.messages, [channelId]: list.map((m) => (m.id === messageId ? { ...m, poll } : m)) } };
        }),
      );
      rt.on('message:reactions', ({ channelId, messageId, reactions }) =>
        set((s) => {
          const list = s.messages[channelId];
          if (!list) return {};
          return {
            messages: { ...s.messages, [channelId]: list.map((m) => (m.id === messageId ? { ...m, reactions } : m)) },
          };
        }),
      );
      rt.on('pin:update', ({ channelId, messageId, on }) =>
        set((s) => {
          const pinsSeq = { ...s.pinsSeq, [channelId]: (s.pinsSeq[channelId] || 0) + 1 };
          const list = s.messages[channelId];
          if (!list) return { pinsSeq };
          return { pinsSeq, messages: { ...s.messages, [channelId]: list.map((m) => (m.id === messageId ? { ...m, pinned: on } : m)) } };
        }),
      );
      // O administrador do app mudou os limites dos arquivos: os avisos antes de enviar acompanham.
      rt.on('files:limits', (files) => set((s) => (s.config ? { config: { ...s.config, files } } : {})));
      // Assistente (veja agent.rs): ligado ou desligado pelo dono, o que ele está fazendo, a aparência que ele
      // mudou e as notificações que alguém mandou por ele.
      rt.on('app:agent', ({ enabled }) => {
        set((s) => (s.config ? { config: { ...s.config, agent: Boolean(enabled) } } : {}));
        get().loadAgentAccess();
        if (!enabled && primary && ui().getState().agentOpen) ui().setState({ agentOpen: false });
      });
      // O dono do app ligou ou desligou módulos (veja `modules.js`): o que saiu some da tela.
      rt.on('app:modules', (modules) => {
        const before = get();
        set((st) => (st.config ? { config: { ...st.config, modules, agent: modules.agent === true } } : {}));
        get().loadAgentAccess();
        const now = get();
        if (!primary) return;
        if (!musicOn(now) && ui().getState().sidebarView === 'music') get().toggleMusicPanel();
        if (!now.config?.agent && ui().getState().agentOpen) ui().setState({ agentOpen: false });
        // os cargos dão permissões: some com eles (ou voltam a ser buscados quando alguém pedir)
        if (rolesOn(before) !== rolesOn(now)) set({ guildRoles: {} });
        if (!voiceOn(now) && now.voice) get().leaveVoice?.();
      });
      rt.on('agent:access', () => {
        if (!primary) return;
        ui().setState((st) => ({ agentAccess: (st.agentAccess || 0) + 1 }));
        get().loadAgentAccess();
      });
      // uma tarefa agendada terminou e entrou na conversa com o assistente: o balão aberto busca de novo
      rt.on('agent:refresh', () => primary && ui().setState((st) => ({ agentAccess: (st.agentAccess || 0) + 1 })));
      // o servidor pede uma pesquisa no DuckDuckGo pela internet deste computador (veja server/src/agent_web.rs)
      rt.on('agent:web-search', async ({ id, q } = {}) => {
        if (!isTauri || !id) return;
        const answer = (body) => api.post(`/api/agent/web-search/${encodeURIComponent(id)}`, body).catch(() => {});
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          answer({ results: await invoke('web_search', { q: String(q || '') }) });
        } catch (e) {
          answer({ error: String(e?.message || e || 'erro') });
        }
      });
      // outro programa do computador (pelo MCP do app do Windows) quer fazer algo que pede confirmação
      rt.on('agent:mcp-confirm', (d) => {
        if (!primary || !d?.id) return;
        ui().setState((st) => ({ mcpAsks: [...(st.mcpAsks || []).filter((a) => a.id !== d.id), d] }));
        alertSound('message');
        if (document.visibilityState !== 'visible') systemNotify(`Outro app quer usar o assistente: ${d.label}`, null, '/');
      });
      rt.on('agent:mcp-done', ({ id } = {}) => primary && ui().setState((st) => ({ mcpAsks: (st.mcpAsks || []).filter((a) => a.id !== id) })));
      rt.on('agent:status', (d) => primary && ui().setState({ agentStatus: d.busy ? d.label || 'Pensando…' : null }));
      // o pedido terminou no servidor (ele roda em segundo plano): o balão busca a resposta
      // Assistente nos canais de voz: um administrador ligou ou desligou (ou trocou a palavra) neste servidor.
      rt.on('agent:voice', ({ guildId, enabled, text, word, auto, blocked, triggers, musicVoice } = {}) => {
        if (!primary || !guildId) return;
        const blockedMe = Array.isArray(blocked) && blocked.includes(get().me?.id);
        set((st) => ({
          voiceAgent: {
            ...st.voiceAgent,
            [guildId]: {
              available: true,
              ownerReady: true,
              ...st.voiceAgent[guildId],
              enabled: Boolean(enabled),
              text: Boolean(text),
              word,
              auto: Boolean(auto),
              blockedMe,
              triggerCount: Number(triggers) || 0,
              musicVoice: Boolean(musicVoice),
            },
          },
        }));
        // a lista com os nomes (para quem administra) vem pela rota
        if (get().voiceAgent[guildId]?.admin) api.get(`/api/agent/voice/guilds/${guildId}`).then((d) => set((st) => ({ voiceAgent: { ...st.voiceAgent, [guildId]: d } }))).catch(() => {});
        syncCallAgent();
      });
      // O dono do servidor pausou (ou voltou) o assistente para todos da chamada.
      rt.on('agent:voice-pause', ({ channelId, paused, by } = {}) => {
        if (!primary || get().voice?.channelId !== channelId) return;
        set({ callAgentPaused: paused ? { by } : null, callAgentFloor: null });
        callListener?.ctl.setPaused(Boolean(paused));
      });
      // Alguém da chamada falou com o assistente: o que pediu, e a resposta falada para todos (menos quem ensurdeceu).
      rt.on('agent:voice-call', ({ channelId, by, state, ask, text, id, word } = {}) => {
        if (!primary || get().voice?.channelId !== channelId) return;
        // alguém mandou o assistente parar de falar (o botão ou "para de falar"): para para todos
        if (state === 'stopped') {
          stopSpeech();
          return set((st) => ({ callAgentLast: st.callAgentLast ? { ...st.callAgentLast, state: 'stopped', stoppedBy: by, word, at: Date.now() } : null }));
        }
        // a vez de quem disse a palavra (o assistente ouve só essa pessoa até ela terminar o pedido)
        if (state === 'floor' || state === 'free') return set({ callAgentFloor: state === 'floor' ? { by } : null });
        set({ callAgentLast: { by, state, ask, text, at: Date.now() }, callAgentFloor: null });
        // todos da chamada ouvem a resposta, menos quem ensurdeceu ou pausou o assistente para si
        if (state !== 'speak' || !id || ui().getState().selfDeafened || prefs().voiceAgentOff) return;
        const p = prefs();
        playSpeech(`${baseUrl}/api/agent/voice/speech/${encodeURIComponent(id)}`, { token, volume: p.agentVoiceVolume ?? 1 });
      });
      rt.on('agent:done', () => primary && ui().setState((st) => ({ agentDone: (st.agentDone || 0) + 1, agentLive: null })));
      // a resposta em partes: cada pedaço continua o texto (ou o raciocínio, `agent:think`) da mesma volta (`at`: onde
      // ele começa)
      const liveMerge = (field) => ({ round, at, d } = {}) => {
        if (!primary || typeof d !== 'string') return;
        ui().setState((st) => {
          const cur = st.agentLive;
          if (cur && cur.round === round) {
            const old = cur[field] || '';
            const len = old.length;
            if (at === len) return { agentLive: { ...cur, [field]: old + d } };
            if (at < len) return at + d.length > len ? { agentLive: { ...cur, [field]: old + d.slice(len - at) } } : {};
            // faltou um pedaço: o balão busca o texto inteiro
            return { agentStepTick: (st.agentStepTick || 0) + 1 };
          }
          if (at === 0) return { agentLive: { round, text: '', thinking: '', [field]: d } };
          return { agentStepTick: (st.agentStepTick || 0) + 1 };
        });
      };
      rt.on('agent:delta', liveMerge('text'));
      rt.on('agent:think', liveMerge('thinking'));
      rt.on('agent:step', () => primary && ui().setState((st) => ({ agentStepTick: (st.agentStepTick || 0) + 1 })));
      rt.on('agent:action', (a) => {
        if (primary && a?.type === 'appearance' && a.patch) ui().getState().setAppearance(a.patch);
        // "ligue para o fulano": quem pediu numa chamada (o canal de voz do servidor) liga do aparelho que está nela, que
        // sai de lá; senão, só a aba que fez o pedido liga (sem a aba, a que está à vista)
        if (primary && a?.type === 'call' && a.userId) {
          if (a.inCall) {
            if (activeVoiceConn().getState().voice?.channelId !== a.inCall) return;
          } else if (a.tab ? a.tab !== TAB_ID : document.visibilityState !== 'visible') return;
          window.dispatchEvent(new CustomEvent('agent-call-started'));
          get()
            .callUser(a.userId)
            .catch((e) => notify(e.message || 'Não deu para ligar.'));
        }
      });
      rt.on('agent:notice', ({ title, body, from }) => {
        alertSound('message');
        notify(`🔔 ${title}: ${body}`, 'info', from);
        systemNotify(`${title}: ${body}`, from || null, '/');
      });
      rt.on('mark:update', ({ kind: mark, id, on }) =>
        set((s) => (s.marks[mark] ? { marks: { ...s.marks, [mark]: { ...s.marks[mark], [id]: on || undefined } } } : {})),
      );
      rt.on('message:deleted', ({ id, channelId }) =>
        set((s) => {
          const list = s.messages[channelId];
          const lastUnread = s.lastUnread[channelId]?.id === id ? { ...s.lastUnread, [channelId]: undefined } : s.lastUnread;
          if (!list) return { lastUnread };
          return { messages: { ...s.messages, [channelId]: list.filter((m) => m.id !== id) }, lastUnread };
        }),
      );
      rt.on('typing', ({ channelId, user }) => {
        const tkey = `${channelId}:${user.id}`;
        clearTimeout(typingTimers.get(tkey));
        set((s) => ({ typing: { ...s.typing, [channelId]: { ...(s.typing[channelId] || {}), [user.id]: user } } }));
        typingTimers.set(
          tkey,
          setTimeout(
            () =>
              set((s) => {
                const c = { ...(s.typing[channelId] || {}) };
                delete c[user.id];
                return { typing: { ...s.typing, [channelId]: c } };
              }),
            4000,
          ),
        );
      });
      rt.on('music:state', (m) =>
        set((s) => {
          const music = { ...s.music };
          if (m.current || m.queue.length || m.history?.length) music[m.channelId] = m;
          else delete music[m.channelId];
          // O atraso da rede só faz o offset parecer menor; o maior observado é o mais fiel.
          return { music, serverOffset: Math.max(s.serverOffset, m.serverTime - Date.now()) };
        }),
      );
      rt.on('music:notice', ({ text }) => notify(text, 'info'));
      // Som rápido na chamada: toca para quem está nela (menos quem ensurdeceu, mutou os efeitos ou
      // mutou os efeitos dessa pessoa).
      // Efeito de outra pessoa da chamada (gesto da câmera): o emoji no vídeo dela e, se for de tela toda e a opção
      // estiver ligada, o efeito na tela.
      rt.on('voice:fx', ({ channelId, by, kind }) => {
        if (get().voice?.channelId !== channelId || !by?.id) return;
        const p = prefs();
        if (p.soundMutes?.[by.id]) return;
        showFx({ userId: by.id, kind, screen: !p.callFxOff });
      });
      // leitura nova em "O que o assistente ouviu" (só o aviso: quem está com a janela aberta recarrega)
      rt.on('agent:heard', ({ guildId, userId } = {}) => {
        if (guildId) set((s) => ({ heardTick: { guildId, userId, n: (s.heardTick?.n || 0) + 1 } }));
      });
      // conversa nova no registro do assistente do servidor (só o aviso: quem está com o registro aberto recarrega)
      rt.on('agent:server-log', ({ guildId } = {}) => {
        if (guildId) set((s) => ({ agentLogTick: { ...s.agentLogTick, [guildId]: (s.agentLogTick?.[guildId] || 0) + 1 } }));
      });
      // um gatilho falado que não deu certo (sem permissão, nada tocando…): só quem falou fica sabendo
      rt.on('agent:trigger', ({ word, event, error } = {}) => {
        if (error) notify(`“${word}” (${event}): ${error}`);
      });
      // o assistente favoritou (ou tirou) uma música
      rt.on('music:favorites', ({ favorites } = {}) => {
        if (Array.isArray(favorites)) set((s) => ({ musicLibrary: { ...s.musicLibrary, favorites } }));
      });
      rt.on('sound:play', ({ channelId, by, sound, at }) => {
        if (get().voice?.channelId !== channelId) return;
        const p = prefs();
        if (p.soundMutes?.[by.id]) return;
        set({ soundLast: { by, sound, at: Date.now(), serverAt: at } });
        if (ui().getState().selfDeafened || (p.soundboardOff && by.id !== get().me?.id)) return;
        playSoundboard(`${baseUrl}${sound.url}`, p.soundboardVolume ?? 0.8).catch((e) => console.warn('[sons]', e));
      });
      rt.on('voice:channel', ({ guildId, channelId, dm, participants, since }) => {
        // Notificações do servidor: alguém entrou num canal de voz ou começou a transmitir.
        const s0 = get();
        const n = !dm && guildId && s0.guildNotify[guildId];
        const inThisCall = s0.voice?.channelId === channelId; // dentro da chamada já há sons próprios
        if (n && (n.voiceJoin || n.streams) && !inThisCall && !outsiderOf(s0, guildId, channelId)) {
          const before = new Map((s0.voiceStates[channelId] || []).map((p) => [p.peerId, p]));
          const ch = s0.guildData[guildId]?.channels.find((c) => c.id === channelId);
          for (const p of participants) {
            if (p.user.id === s0.me?.id) continue;
            const was = before.get(p.peerId) || (p.was && before.get(p.was));
            // Voltando para a chamada depois de a conexão cair (ou o servidor reiniciar): não "entrou" de novo.
            if (!was && p.was) continue;
            // O canal pode ter o aviso de entrada desligado pelos administradores.
            if (!was && n.voiceJoin && ch?.announceJoin !== false && !participants.some((o) => o !== p && o.user.id === p.user.id)) {
              notify(`${p.user.displayName} entrou em 🔊 ${ch?.name || 'um canal de voz'}.`, 'presence', p.user);
              bumpAlert(`g:${guildId}`, guildId);
            } else if (was && !was.screen && p.screen && n.streams) {
              notify(`${p.user.displayName} começou a transmitir em 🔊 ${ch?.name || 'um canal de voz'}.`, 'presence', p.user);
              bumpAlert(`g:${guildId}`, guildId);
            }
          }
        }
        set((s) => {
          const voiceStates = { ...s.voiceStates };
          const voiceSince = { ...s.voiceSince };
          if (participants.length) voiceStates[channelId] = participants;
          else delete voiceStates[channelId];
          if (participants.length && since) voiceSince[channelId] = since;
          else delete voiceSince[channelId];
          return { voiceStates, voiceSince };
        });
        const call = get().incomingCall;
        if (call?.dmId === channelId) {
          // Atendida em outro aparelho da mesma conta: para de tocar neste.
          if (participants.some((p) => p.user.id === get().me?.id)) set({ incomingCall: null });
          // Quem ligou desistiu antes de atender.
          else if (!participants.some((p) => p.user.id === call.from.id)) {
            set({ incomingCall: null });
            notify(`Chamada perdida de ${call.from.displayName}`, 'info');
          }
        }
      });
      rt.on('channel:created', (ch) =>
        set((s) => {
          const g = s.guildData[ch.guildId];
          if (!g || g.channels.some((c) => c.id === ch.id)) return {};
          return { guildData: { ...s.guildData, [ch.guildId]: { ...g, channels: [...g.channels, ch] } } };
        }),
      );
      rt.on('channel:deleted', ({ guildId, channelId }) => {
        set((s) => {
          const g = s.guildData[guildId];
          if (!g) return {};
          return {
            guildData: { ...s.guildData, [guildId]: { ...g, channels: g.channels.filter((c) => c.id !== channelId) } },
          };
        });
        if (primary && get().view?.channelId === channelId) get().selectGuild(guildId);
      });
      rt.on('member:joined', ({ guildId, user }) => {
        const s = get();
        if (user.id !== s.me?.id && s.guildNotify[guildId]?.members) {
          const g = s.guilds.find((x) => x.id === guildId);
          notify(`${user.displayName} entrou em ${g?.name || 'um servidor'}.`, 'presence', user);
          bumpAlert(`g:${guildId}`, guildId);
        }
        set((st) => {
          const g = st.guildData[guildId];
          if (!g || g.members.some((m) => m.id === user.id)) return {};
          return { guildData: { ...st.guildData, [guildId]: { ...g, members: [...g.members, user] } } };
        });
      });
      // Cargos (veja roles.rs): a lista inteira do servidor a cada mudança.
      rt.on('roles:update', ({ guildId, roles }) => set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: roles || [] } })));
      rt.on('member:left', ({ guildId, userId }) =>
        set((s) => {
          const g = s.guildData[guildId];
          if (!g) return {};
          return {
            guildData: { ...s.guildData, [guildId]: { ...g, members: g.members.filter((m) => m.id !== userId) } },
          };
        }),
      );
      rt.on('guild:updated', (g) => get().applyGuild(g));
      rt.on('channel:updated', (ch) => get()._upsertChannel(ch));
      rt.on('member:perms', ({ guildId, userId, perms, custom }) => get()._applyPerms(guildId, userId, perms, custom !== false));
      // Canais visíveis mudaram (canal privado, ou virei/deixei de ser admin): recarrega o servidor.
      rt.on('guild:refresh', async ({ guildId }) => {
        if (!get().guildData[guildId]) return;
        try {
          const data = await get().loadGuild(guildId);
          const ch = get().view?.channelId;
          const inGuild = get().currentGuildId === guildId;
          if (primary && inGuild && ch && get().view?.type !== 'dm' && !data.channels.some((c) => c.id === ch))
            get().selectGuild(guildId);
        } catch {
          /* sem acesso: o próprio servidor avisa */
        }
      });
      rt.on('guild:deleted', ({ guildId }) =>
        get().forgetGuild(guildId, 'Um servidor do qual você participava foi excluído'),
      );
    },

    /** Depois de reconectar: recarrega listas e o canal aberto. */
    async resync() {
      const guilds = await api.get('/api/guilds').catch(() => null);
      if (!guilds) return;
      staleSession = false;
      get().loadFriends();
      get().loadDms();
      if (kind === 'local') api.get('/api/lan/peers').then((lanPeers) => set({ lanPeers }), () => {});
      set({ guilds, guildData: {}, guildRoles: {}, messages: {}, hasMore: {} });
      const { currentGuildId } = get();
      const view = ui().getState().view;
      if (primary && currentGuildId && guilds.some((g) => g.id === currentGuildId)) {
        await get().loadGuild(currentGuildId);
        if (view?.type === 'text') get().loadMessages(view.channelId);
      } else if (primary && guilds[0] && currentGuildId) get().selectGuild(guilds[0].id);
      if (view?.type === 'dm' && (view.conn || 'server') === key) get().loadMessages(view.channelId);
    },

    // ---------- Início: amigos e conversas diretas ----------
    goHome() {
      ui().setState({ currentGuildId: null, view: { type: 'friends' }, sidebarView: 'channels', mobilePane: 'list' });
    },
    /** Pergunta ao servidor se o assistente está liberado para mim (sem ele, o assistente nem aparece). */
    async loadAgentAccess() {
      if (!primary) return;
      if (!get().config?.agent || !get().me) {
        if (isTauri && kind === 'server') syncMcp(false);
        return set({ agentAllowed: false });
      }
      let allowed = false;
      let mcp = false;
      try {
        const d = await api.get('/api/agent/access');
        allowed = d.allowed === true;
        mcp = allowed && d.mcp === true;
      } catch {
        allowed = false;
      }
      set({ agentAllowed: allowed });
      syncCallAgent();
      if (isTauri && kind === 'server') syncMcp(mcp);
      if (!allowed && ui().getState().agentOpen) ui().setState({ agentOpen: false });
    },
    /**
     * Abre (ou fecha) o balão do assistente por cima da tela aberta, sem sair dela: o que está na tela vai
     * junto de cada pedido (veja `lib/agentContext.js`). Só no servidor principal.
     */
    openAgent(on = true) {
      if (!primary || (on && !agentOn(get()))) return;
      // Celular: o assistente é uma aba com a página dele (ao lado de Conversas e Amigos), não um balão.
      if (currentLayout() === 'phone') {
        if (on) get().setMobileTab('agent');
        return;
      }
      ui().setState({ agentOpen: Boolean(on) });
    },
    toggleAgent() {
      if (currentLayout() === 'phone') return get().openAgent(true);
      get().openAgent(!ui().getState().agentOpen);
    },
    /** Abre o balão (se não estiver aberto) com o cursor na caixa de mensagem, para já digitar. */
    focusAgent() {
      if (!primary || !agentOn(get())) return;
      if (currentLayout() === 'phone') get().setMobileTab('agent');
      ui().setState((st) => ({ agentOpen: currentLayout() !== 'phone', agentFocus: (st.agentFocus || 0) + 1 }));
    },

    async loadFriends() {
      const list = await api.get('/api/friends').catch(() => null);
      if (list)
        set((s) => ({
          friends: Object.fromEntries(list.map((f) => [f.user.id, f])),
          statuses: {
            ...s.statuses,
            ...Object.fromEntries(list.filter((f) => f.presence).map((f) => [f.user.id, f.presence])),
          },
        }));
    },

    /** Minhas marcas (excluir para mim, NSFW para mim, favoritas). Servidor antigo, sem elas: fica tudo vazio. */
    async loadMarks() {
      try {
        const { hidden = [], nsfw = [], star = [] } = await api.get('/api/me/marks');
        const map = (ids) => Object.fromEntries(ids.map((id) => [id, true]));
        set({ marks: { hidden: map(hidden), nsfw: map(nsfw), star: map(star) } });
      } catch {
        /* servidor sem marcas */
      }
    },

    /** Marca (ou desmarca) uma mensagem só para mim: `hidden` (excluir para mim), `nsfw` ou `star` (favorita). */
    async setMark(mark, id, on) {
      const apply = (v) => set((s) => ({ marks: { ...s.marks, [mark]: { ...s.marks[mark], [id]: v || undefined } } }));
      apply(on);
      try {
        await (on ? api.put(`/api/me/marks/${mark}/${id}`) : api.del(`/api/me/marks/${mark}/${id}`));
      } catch (e) {
        apply(!on);
        notify(e instanceof ApiError && [404, 405].includes(e.status) ? 'Este servidor ainda não tem essa opção: atualize o servidor.' : e.message);
      }
    },

    /** Fixadas de uma conversa ou canal (com quem fixou e quando), da mais recente para a mais antiga. */
    loadPins: (channelId) => api.get(`/api/channels/${channelId}/pins`),

    /** Fixa (ou desafixa) uma mensagem para todos da conversa ou do canal. */
    async setPin(messageId, on) {
      try {
        await (on ? api.put(`/api/messages/${messageId}/pin`) : api.del(`/api/messages/${messageId}/pin`));
        notify(on ? 'Mensagem fixada: está no menu do alfinete para todos.' : 'Mensagem desafixada.', 'info');
      } catch (e) {
        notify(e instanceof ApiError && e.status === 405 ? 'Este servidor ainda não tem essa opção: atualize o servidor.' : e.message);
      }
    },

    /** Minhas favoritas (só eu vejo), com o lugar de cada uma. */
    loadStars: () => api.get('/api/me/stars'),

    /** Pesquisa nas mensagens de uma conversa ou canal (`channel`) ou de um servidor inteiro (`guild`). */
    searchMessages({ q, channel, guild, before }) {
      const params = new URLSearchParams({ q });
      if (channel) params.set('channel', channel);
      if (guild) params.set('guild', guild);
      if (before) params.set('before', before);
      return api.get(`/api/search?${params}`);
    },

    /** Carrega as mensagens anteriores até `createdAt` (para chegar a uma mensagem antiga). */
    async loadUntil(channelId, createdAt) {
      const current = get().messages[channelId] || [];
      if (current.length && current[0].createdAt <= createdAt) return;
      const before = current.length ? `&before=${current[0].createdAt}` : '';
      const list = await api.get(`/api/channels/${channelId}/messages?since=${createdAt}${before}`);
      // Junto vêm até 25 anteriores à procurada: menos que isso, é o começo da conversa.
      const older = list.filter((m) => m.createdAt < createdAt).length;
      set((s) => ({
        messages: { ...s.messages, [channelId]: [...list, ...(s.messages[channelId] || [])] },
        hasMore: { ...s.hasMore, [channelId]: older >= 25 },
      }));
    },

    /**
     * Abre a conversa ou o canal de uma mensagem e leva até ela (pesquisa, fixadas e favoritas).
     * `m`: a mensagem; `place`: `{ dm: true }` ou `{ guildId }`.
     */
    async jumpTo(m, place = {}) {
      set({ jumpTarget: { id: m.id, channelId: m.channelId, createdAt: m.createdAt } });
      if (isViewing(m.channelId)) return;
      if (place.dm) return get().selectDm(m.channelId);
      const guildId = place.guildId || guildOfChannel(m.channelId);
      if (!guildId) return;
      if (get().currentGuildId !== guildId || !get().guildData[guildId]) {
        set((s) => ({ lastChannel: { ...s.lastChannel, [guildId]: m.channelId } }));
        await get().selectGuild(guildId);
        if (get().currentGuildId !== guildId) return;
      }
      if (!isViewing(m.channelId)) get().selectTextChannel(m.channelId);
    },

    async loadDms() {
      const dms = await api.get('/api/dms').catch(() => null);
      if (dms) set({ dms });
    },

    async sendFriendRequest(username) {
      const res = await api.post('/api/friends', { username });
      notify(
        res.status === 'friend' ? `Agora você e ${res.user.displayName} são amigos` : 'Pedido de amizade enviado',
        'info',
      );
    },
    acceptFriend: (id) => api.post(`/api/friends/${id}/accept`).catch((e) => notify(e.message)),
    removeFriend: (id) => api.del(`/api/friends/${id}`).catch((e) => notify(e.message)),
    /** Bloquear: desfaz a amizade e ninguém dos dois manda pedido de amizade ao outro. */
    async setBlocked(userId, blocked) {
      try {
        const path = `/api/me/blocks/${userId}`;
        set({ nudgeSettings: blocked ? await api.put(path, {}) : await api.del(path) });
      } catch (e) {
        notify(e.message);
      }
    },

    /** Tira a conversa da lista (o X). Ela volta ao abrir de novo ("Mensagem") ou com mensagem nova. */
    async hideDm(dmId) {
      try {
        await api.del(`/api/dms/${dmId}`);
      } catch (e) {
        return notify(e.message);
      }
      set((s) => ({ dms: s.dms.filter((d) => d.id !== dmId), unread: { ...s.unread, [dmId]: 0 } }));
      if (isViewing(dmId)) ui().getState().goHome();
    },

    /** Abre (ou cria) a conversa direta com alguém. */
    async openDm(userId) {
      const dm = await api.post('/api/dms', { userId });
      set((s) => ({ dms: [dm, ...s.dms.filter((d) => d.id !== dm.id)] }));
      get().selectDm(dm.id);
      return dm;
    },

    selectDm(dmId) {
      set((s) => ({ unread: { ...s.unread, [dmId]: 0 } }));
      setView({ currentGuildId: null, sidebarView: 'channels', view: { type: 'dm', channelId: dmId } });
      openPane();
      if (!get().messages[dmId]) get().loadMessages(dmId);
    },

    async callUser(userId) {
      const dm = await get().openDm(userId);
      await get().joinVoice(dm.id);
    },

    /** Atende a chamada que está tocando (ou a da notificação, pelo `dmId`). */
    async answerCall(dmId) {
      const call = get().incomingCall || (dmId ? { dmId } : null);
      if (!call) return;
      set({ incomingCall: null });
      // Chamado para a chamada de uma conversa que não é minha: entro só na chamada.
      const member = get().dms.some((d) => d.id === call.dmId);
      if (member) get().selectDm(call.dmId);
      await get().joinVoice(call.dmId, { guest: !member });
    },

    /** Chama mais gente para a chamada desta conversa privada (amigos de quem chama). */
    async inviteToCall(users) {
      const v = get().voice;
      if (!v?.dm || !rt) throw new Error('Entre numa chamada privada para chamar mais gente');
      const res = await rt.request('call:invite', { dmId: v.channelId, userIds: users.map((u) => u.id) });
      if (res?.error) throw new Error(res.error);
      const at = Date.now();
      set((s) => ({ callInvites: [...s.callInvites.filter((i) => !users.some((u) => u.id === i.user.id)), ...users.map((user) => ({ user, at }))] }));
      return res;
    },

    declineCall(dmId) {
      const call = get().incomingCall || (dmId ? { dmId } : null);
      if (!call) return;
      rt?.send('call:decline', { dmId: call.dmId });
      set({ incomingCall: null });
    },

    // ---------- Perfil ----------
    async fetchProfile(userId) {
      const p = await api.get(`/api/users/${userId}`);
      profiles.set(userId, p);
      return p;
    },
    /** O perfil da última vez que foi aberto (ou nada). */
    cachedProfile: (userId) => profiles.get(userId) || null,

    async updateProfile(patch) {
      const res = await api.patch('/api/me/profile', patch);
      profiles.delete(res.user.id);
      set((s) => ({ me: res.user, users: { ...s.users, [res.user.id]: res.user } }));
      return res;
    },

    /** O @ está livre? ({ available, error }) */
    usernameAvailable: (username) => api.get(`/api/auth/username?u=${encodeURIComponent(username.trim())}`),
    /** Troca o @ (não pode repetir o de ninguém). */
    async changeUsername(username) {
      const user = await api.put('/api/me/username', { username: username.trim() });
      profiles.delete(user.id);
      set((s) => ({ me: user, users: { ...s.users, [user.id]: user } }));
      return user;
    },

    async uploadAvatar(blob) {
      const user = await api.put('/api/me/avatar', blob);
      set((s) => ({ me: user, users: { ...s.users, [user.id]: user } }));
      return user;
    },

    async removeAvatar() {
      const user = await api.del('/api/me/avatar');
      set((s) => ({ me: user, users: { ...s.users, [user.id]: user } }));
      return user;
    },

    // ---------- Conta: e-mail e Google ----------
    getAccount: () => api.get('/api/me/account'),
    startEmail: (email) => api.post('/api/me/email', { email }),
    verifyEmail: (code) => api.post('/api/me/email/verify', { code }),
    removeEmail: () => api.del('/api/me/email'),
    /** Troca a senha (o servidor confere a atual e encerra as sessões dos outros aparelhos). */
    changePassword: (current, newPassword) => api.put('/api/me/password', { current, newPassword }),
    unlinkGoogle: () => api.del('/api/me/google'),
    forgotPassword: (email) => api.post('/api/auth/forgot', { email }),
    sessionToken: () => token,

    // ---------- Sons rápidos ----------
    async loadSounds() {
      try {
        const lib = await api.get('/api/sounds');
        set({ sounds: lib });
        for (const id of lib.slots) {
          const snd = id && lib.sounds.find((x) => x.id === id);
          if (snd) preloadSound(`${baseUrl}${snd.url}`);
        }
      } catch (e) {
        console.warn('[sons]', e);
      }
    },
    /** Envia um som (até 5 MB) com nome, ícone e cor; entra no primeiro botão livre do atalho. */
    async uploadSound(file, { name, icon, tone, durationMs }) {
      const q = new URLSearchParams({ name, icon, tone, durationMs: String(Math.round(durationMs)) });
      const snd = await api.post(`/api/sounds?${q}`, file);
      await get().loadSounds();
      return snd;
    },
    async editSound(id, patch) {
      const snd = await api.patch(`/api/sounds/${id}`, patch);
      set((s) => (s.sounds ? { sounds: { ...s.sounds, sounds: s.sounds.sounds.map((x) => (x.id === id ? snd : x)) } } : {}));
    },
    async deleteSound(id) {
      await api.del(`/api/sounds/${id}`);
      await get().loadSounds();
    },
    /** Sons do atalho (ids; null = vazio). Ficam em sequência, e as linhas seguem a quantidade (1 a cada 3). */
    async setSoundBoard(slots) {
      const ids = [...new Set(slots.filter(Boolean))].slice(0, 9);
      const next = Array.from({ length: 9 }, (_, i) => ids[i] || null);
      const rows = Math.max(1, Math.ceil(ids.length / 3));
      const cur = get().sounds;
      if (cur) set({ sounds: { ...cur, slots: next, rows } });
      const saved = await api.put('/api/sounds/board', { slots: next, rows });
      set((s) => (s.sounds ? { sounds: { ...s.sounds, ...saved } } : {}));
    },
    /** Copia o som de outra pessoa para a minha biblioteca. */
    async copySound(id) {
      const snd = await api.post(`/api/sounds/${id}/copy`);
      await get().loadSounds();
      return snd;
    },
    userSounds: (userId) => api.get(`/api/users/${userId}/sounds`),
    soundUrl: (snd) => `${baseUrl}${snd.url}`,
    /** Toca um som da minha biblioteca para todos da chamada. */
    async playBoardSound(id) {
      const r = await rt?.request('sound:play', { soundId: id });
      // O servidor diz quanto falta para o mesmo som poder tocar de novo (vale em todos os aparelhos).
      const wait = r?.cooldownMs ?? r?.retryMs;
      if (wait > 0) {
        const now = Date.now();
        const prev = get().soundCooldowns[id];
        const from = r.retryMs && prev?.until > now ? prev.from : now;
        set((s) => ({ soundCooldowns: { ...s.soundCooldowns, [id]: { from, until: now + wait } } }));
      }
      if (r?.error) notify(r.error, 'info');
    },

    // ---------- Stickers ----------
    /** A coleção: a guardada neste aparelho aparece na hora, e a do servidor chega por trás. */
    async loadStickers() {
      const key = stickerListKey(get());
      if (get().stickers == null && key) {
        try {
          const saved = JSON.parse(storage.get(key) || 'null');
          if (Array.isArray(saved)) set({ stickers: saved });
        } catch {}
      }
      try {
        set({ stickers: await api.get('/api/stickers'), stickersFresh: true });
        saveStickerList(get());
      } catch (e) {
        if (get().stickers == null) notify(e.message);
      }
    },
    /** Envia uma imagem (PNG, JPEG, WebP ou GIF animado) para a coleção; o mesmo arquivo não duplica. */
    async uploadSticker(blob, name = '') {
      const st = await api.post(`/api/stickers?name=${encodeURIComponent(name)}`, blob);
      set((s) => (s.stickers && !s.stickers.some((x) => x.id === st.id) ? { stickers: [...s.stickers, st] } : {}));
      saveStickerList(get());
      return st;
    },
    async deleteSticker(id) {
      await api.del(`/api/stickers/${id}`);
      const st = (get().stickers || []).find((x) => x.id === id);
      set((s) => ({ stickers: (s.stickers || []).filter((x) => x.id !== id) }));
      saveStickerList(get());
      if (st?.url) forgetSticker(`${get().baseUrl}${st.url}`);
    },
    /** Nome do sticker (2 a 10 letras ou números, sem repetir): `/nome` na caixa de mensagem manda ele. */
    async renameSticker(id, name) {
      const st = await api.patch(`/api/stickers/${id}`, { name });
      set((s) => ({ stickers: (s.stickers || []).map((x) => (x.id === id ? { ...x, name: st.name } : x)) }));
      saveStickerList(get());
      return st;
    },
    stickerBlob: (id) => api.blob(`/api/stickers/${id}/image`),
    /** A coleção sem guardar no estado (para copiar de uma conexão para outra). */
    listStickers: () => api.get('/api/stickers'),

    /** Baixa a própria foto (para copiar o perfil local para outro servidor). */
    avatarBlob: () => {
      const me = get().me;
      return me?.avatarUrl ? api.blob(me.avatarUrl) : Promise.resolve(null);
    },

    // ---------- Status ----------
    async setMyStatus(status) {
      const prev = get().myStatus;
      set({ myStatus: status });
      const res = await rt?.request('status:set', { status });
      if (!res || res.error) {
        set({ myStatus: prev });
        return res?.error || 'Sem conexão com o servidor';
      }
      return null;
    },

    // ---------- Chamar atenção ----------
    /** Aviso local na conversa (não fica salvo): chamadas de atenção enviadas e recebidas. */
    pushNotice(channelId, notice) {
      set((s) => {
        const list = s.messages[channelId];
        if (!list) return {};
        const entry = { id: `notice-${Date.now()}-${Math.random()}`, notice: true, createdAt: Date.now(), ...notice };
        return { messages: { ...s.messages, [channelId]: [...list, entry] } };
      });
    },

    async sendNudge(channelId) {
      const res = await rt?.request('nudge:send', { channelId });
      if (!res || res.error) return notify(res?.error || 'Sem conexão com o servidor');
      get().pushNotice(channelId, { kind: 'nudge-out', delivered: res.delivered, refused: res.refused });
      playSound('nudge');
      shakeWindow();
      if (!res.delivered) {
        const dm = get().dms.find((d) => d.id === channelId);
        notify(
          res.refused
            ? dm
              ? `${dm.recipient.displayName} não está aceitando chamar atenção agora.`
              : 'Quem está aqui não aceita chamar atenção agora.'
            : 'Ninguém online para receber agora.',
          'info',
        );
      }
    },

    /** Avisar os amigos quando fico online pelo computador / pelo celular (`{ onlineNotifyDesktop, onlineNotifyPhone }`). */
    async setOnlineNotify(patch) {
      try {
        set({ nudgeSettings: await api.patch('/api/me/settings', patch) });
      } catch (e) {
        notify(e.message);
      }
    },
    async setAllowNudges(allowNudges) {
      try {
        set({ nudgeSettings: await api.patch('/api/me/settings', { allowNudges }) });
      } catch (e) {
        notify(e.message);
      }
    },

    async setNudgeBlocked(userId, blocked) {
      try {
        const path = `/api/me/nudge-blocks/${userId}`;
        set({ nudgeSettings: blocked ? await api.put(path, {}) : await api.del(path) });
      } catch (e) {
        notify(e.message);
      }
    },

    setRepeatAlerts(on) {
      get().setAppearance({ repeatAlerts: on });
    },

    setSounds(on) {
      setSoundsEnabled(on);
      get().setAppearance({ sounds: on });
    },

    // ---------- Servidores e canais ----------
    async loadGuild(guildId) {
      const full = await api.get(`/api/guilds/${guildId}`);
      const { guild, data } = splitGuild(full);
      // os cargos dão permissões: chegam junto com o servidor
      if (get().guildRoles[guildId] === undefined) get().loadRoles(guildId);
      set((s) => ({
        guildData: { ...s.guildData, [guildId]: data },
        guilds: s.guilds.some((g) => g.id === guildId)
          ? s.guilds.map((g) => (g.id === guildId ? guild : g))
          : [...s.guilds, guild],
      }));
      return data;
    },

    async selectGuild(guildId) {
      set({ currentGuildId: guildId, lastGuildId: guildId, mobilePane: 'list' });
      clearAlert(`g:${guildId}`);
      let data = get().guildData[guildId];
      if (!data) {
        try {
          data = await get().loadGuild(guildId);
        } catch (e) {
          return notify(e.message);
        }
      }
      if (get().currentGuildId !== guildId) return;
      // Em chamada num canal de voz deste servidor: volta para a tela da chamada.
      const voice = get().voice;
      if (voice && !voice.dm && voice.guildId === guildId && data.channels.some((c) => c.id === voice.channelId)) {
        set({ view: { type: 'voice', channelId: voice.channelId } });
        return;
      }
      const last = get().lastChannel[guildId];
      const target = data.channels.find((c) => c.id === last) || data.channels.find((c) => c.type === 'text');
      set({ view: target ? { type: 'text', channelId: target.id } : null });
      if (target) {
        clearAlert(target.id);
        get().loadMessages(target.id);
      }
    },

    selectTextChannel(channelId) {
      clearAlert(channelId);
      const guildId = get().currentGuildId;
      set((s) => ({ view: { type: 'text', channelId }, lastChannel: { ...s.lastChannel, [guildId]: channelId } }));
      openPane();
      if (!get().messages[channelId]) get().loadMessages(channelId);
    },

    async loadMessages(channelId, older = false) {
      const current = get().messages[channelId] || [];
      const before = older && current.length ? `&before=${current[0].createdAt}` : '';
      if (!older && get().loadFailed[channelId]) set((s) => ({ loadFailed: { ...s.loadFailed, [channelId]: undefined } }));
      try {
        const list = await api.get(`/api/channels/${channelId}/messages?limit=50${before}`);
        if (!older) {
          api
            .get(`/api/channels/${channelId}/reads`)
            .then((rows) => set((st) => ({ reads: { ...st.reads, [channelId]: Object.fromEntries(rows.map((r) => [r.userId, r])) } })))
            .catch(() => {});
          const last = [...list].reverse().find((m) => m.author.id !== get().me?.id);
          if (last) get().markReceived(channelId, last.createdAt);
        }
        set((s) => ({
          messages: { ...s.messages, [channelId]: older ? [...list, ...(s.messages[channelId] || [])] : list },
          hasMore: { ...s.hasMore, [channelId]: list.length === 50 },
          loadFailed: { ...s.loadFailed, [channelId]: undefined },
        }));
      } catch (e) {
        // A conversa mostra "tentar de novo" no lugar do carregando.
        if (!older) set((s) => ({ loadFailed: { ...s.loadFailed, [channelId]: true } }));
        notify(e.message);
      }
    },

    async createGuild(name) {
      const g = await api.post('/api/guilds', { name });
      const { guild, data } = splitGuild(g);
      set((s) => ({
        guilds: [...s.guilds.filter((x) => x.id !== g.id), guild],
        guildData: { ...s.guildData, [g.id]: data },
      }));
      get().selectGuild(g.id);
    },

    async joinGuild(code) {
      const g = await api.post('/api/guilds/join', { code });
      const { guild, data } = splitGuild(g);
      set((s) => ({
        guilds: [...s.guilds.filter((x) => x.id !== g.id), guild],
        guildData: { ...s.guildData, [g.id]: data },
      }));
      get().selectGuild(g.id);
    },

    async leaveGuild(guildId) {
      await api.post(`/api/guilds/${guildId}/leave`);
      get().forgetGuild(guildId);
    },

    async deleteGuild(guildId) {
      await api.del(`/api/guilds/${guildId}`);
      get().forgetGuild(guildId);
    },

    forgetGuild(guildId, message) {
      if (get().voice?.guildId === guildId) get().leaveVoice();
      set((s) => {
        const guildData = { ...s.guildData };
        delete guildData[guildId];
        return { guilds: s.guilds.filter((g) => g.id !== guildId), guildData };
      });
      if (get().currentGuildId === guildId) {
        const next = get().guilds[0];
        if (next) get().selectGuild(next.id);
        else get().goHome();
      }
      if (message) notify(message, 'info');
    },

    /** Cria um canal; `privateUsers` (lista de ids) cria já privado, só para essas pessoas (e admins). */
    /* ---- cargos (veja roles.rs) ---- */
    /** Os cargos do servidor (uma vez; depois chegam por `roles:update`). */
    async loadRoles(guildId) {
      if (!guildId || rolesLoading.has(guildId)) return;
      // módulo Cargos desligado: o servidor não tem cargos (nem as permissões deles)
      if (!rolesOn(get())) return set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: [] } }));
      rolesLoading.add(guildId);
      try {
        const roles = await api.get(`/api/guilds/${guildId}/roles`);
        set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: roles } }));
      } catch {
        /* sem acesso ou sem conexão: tenta de novo na próxima vez que alguém pedir */
      } finally {
        rolesLoading.delete(guildId);
      }
    },
    async createRole(guildId, role) {
      const roles = await api.post(`/api/guilds/${guildId}/roles`, role);
      set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: roles } }));
    },
    async updateRole(guildId, roleId, patch) {
      const roles = await api.patch(`/api/roles/${roleId}`, patch);
      set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: roles } }));
    },
    async deleteRole(guildId, roleId) {
      const roles = await api.del(`/api/roles/${roleId}`);
      set((st) => ({ guildRoles: { ...st.guildRoles, [guildId]: roles } }));
    },
    /**
     * Cria um canal; `privateUsers` (lista de ids) cria já privado, só para essas pessoas, para quem tem os
     * cargos de `privateRoles` (ids) e para os admins.
     */
    async createChannel(guildId, name, type, privateUsers = null, privateRoles = []) {
      const access = privateUsers ? { private: true, users: privateUsers, roles: privateRoles } : {};
      const ch = await api.post(`/api/guilds/${guildId}/channels`, { name, type, ...access });
      set((s) => {
        const g = s.guildData[guildId];
        if (!g || g.channels.some((c) => c.id === ch.id)) return {};
        return { guildData: { ...s.guildData, [guildId]: { ...g, channels: [...g.channels, ch] } } };
      });
    },

    deleteChannel: (channelId) => api.del(`/api/channels/${channelId}`).catch((e) => notify(e.message)),
    /** Nova ordem dos canais de um tipo (arrastando na lista): muda já aqui e salva no servidor. */
    async orderChannels(guildId, type, ids) {
      set((s) => {
        const g = s.guildData[guildId];
        if (!g) return {};
        const rank = new Map(ids.map((id, i) => [id, i]));
        const mine = g.channels.filter((c) => c.type === type).sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
        const channels = g.channels.map((c) => (c.type === type ? mine.shift() : c));
        return { guildData: { ...s.guildData, [guildId]: { ...g, channels } } };
      });
      try {
        await api.put(`/api/guilds/${guildId}/channel-order`, { type, ids });
      } catch (e) {
        notify(e.message);
        await get().loadGuild(guildId);
      }
    },
    /** Renomeia um canal. */
    async updateChannel(channelId, name) {
      get()._upsertChannel(await api.patch(`/api/channels/${channelId}`, { name }));
    },
    /** Canal de voz: avisa (ou não) os membros quando alguém entra. */
    async setChannelAnnounce(channelId, announceJoin) {
      get()._upsertChannel(await api.patch(`/api/channels/${channelId}`, { announceJoin }));
    },
    /**
     * Canal privado (só `users`, quem tem os `roles`, o dono e os admins veem) ou público. `roles` nulo deixa os
     * cargos como estão (módulo Cargos desligado).
     */
    async setChannelAccess(channelId, isPrivate, users, roles = null) {
      await api.put(`/api/channels/${channelId}/access`, { private: isPrivate, users, ...(roles ? { roles } : {}) });
      const guildId = Object.entries(get().guildData).find(([, g]) => g.channels.some((c) => c.id === channelId))?.[0];
      if (guildId) await get().loadGuild(guildId);
    },
    _upsertChannel(ch) {
      set((s) => {
        const g = s.guildData[ch.guildId];
        if (!g) return {};
        const channels = g.channels.some((c) => c.id === ch.id)
          ? g.channels.map((c) => (c.id === ch.id ? { ...c, ...ch } : c))
          : [...g.channels, ch];
        return { guildData: { ...s.guildData, [ch.guildId]: { ...g, channels } } };
      });
    },
    /**
     * Permissões personalizadas de um membro (bits de PERM). `custom = false` tira a pessoa da lista:
     * ela volta a ter as permissões padrão do servidor.
     */
    async setMemberPerms(guildId, userId, perms, custom = true) {
      const res = await api.patch(`/api/guilds/${guildId}/members/${userId}`, { perms, custom });
      get()._applyPerms(guildId, userId, res.perms, res.custom);
    },
    _applyPerms(guildId, userId, perms, custom = true) {
      set((s) => {
        const g = s.guildData[guildId];
        if (!g) return {};
        const next = { ...(g.perms || {}) };
        if (custom) next[userId] = perms;
        else delete next[userId];
        return { guildData: { ...s.guildData, [guildId]: { ...g, perms: next } } };
      });
    },
    /** O que avisar neste servidor (vale também para as notificações push). */
    async setGuildNotify(guildId, settings) {
      const saved = await api.put(`/api/guilds/${guildId}/notify`, settings);
      set((s) => ({ guildNotify: { ...s.guildNotify, [guildId]: saved } }));
    },
    /** Notificações de um canal: `all`, `mentions`, `none`, ou null para seguir o servidor. */
    async setChannelNotify(guildId, channelId, level) {
      const n = { ...DEFAULT_NOTIFY, ...get().guildNotify[guildId] };
      const channels = { ...(n.channels || {}) };
      if (level) channels[channelId] = level;
      else delete channels[channelId];
      try {
        await get().setGuildNotify(guildId, { ...n, channels, mutedChannels: n.mutedChannels.filter((c) => c !== channelId) });
      } catch (e) {
        notify(e.message);
      }
    },
    /** Recebi as mensagens até `at` (vira ✓✓ para quem mandou). */
    markReceived(channelId, at) {
      const mark = (marks.get(channelId) || { delivered: 0, read: 0 });
      if (at <= mark.delivered) return;
      mark.delivered = at;
      marks.set(channelId, mark);
      flushMarks(channelId);
    },
    /** Li a conversa até a última mensagem (vira o olho para quem mandou, se eu deixar). */
    markRead(channelId) {
      const list = get().messages[channelId];
      const last = list && [...list].reverse().find((m) => !m.notice && m.author.id !== get().me?.id);
      if (!last) return;
      const mark = marks.get(channelId) || { delivered: 0, read: 0 };
      const sendRead = prefs().receipts?.sendRead !== false;
      if (last.createdAt <= mark.delivered && (!sendRead || last.createdAt <= mark.read)) return;
      mark.delivered = Math.max(mark.delivered, last.createdAt);
      if (sendRead) mark.read = Math.max(mark.read, last.createdAt);
      marks.set(channelId, mark);
      flushMarks(channelId);
    },
    /** Moderação de voz: `mute`, `unmute`, `disconnect` ou `move` (com `channelId`). */
    async moderateVoice(peerId, action, channelId) {
      const res = await rt?.request('voice:moderate', { peerId, action, channelId });
      if (!res || res.error) notify(res?.error || 'Sem conexão');
    },
    /** Silenciar alguém só para mim (vale em todas as chamadas). */
    /** Mutar (para mim) os efeitos sonoros de uma pessoa. Guarda o nome para a lista de mutados. */
    toggleSoundMute(user) {
      const cur = { ...(prefs().soundMutes || {}) };
      if (cur[user.id]) delete cur[user.id];
      else cur[user.id] = { displayName: user.displayName, username: user.username };
      get().setAppearance({ soundMutes: cur });
    },
    /** Administrador: mutar os efeitos sonoros de uma pessoa para todos do servidor. */
    async setGuildSoundMute(guildId, userId, muted) {
      try {
        get().applyGuild(await api.put(`/api/guilds/${guildId}/sound-mutes/${userId}`, { muted }));
      } catch (e) {
        notify(e.message);
      }
    },
    toggleLocalMute(userId) {
      const cur = { ...(prefs().localMutes || {}) };
      if (cur[userId]) delete cur[userId];
      else cur[userId] = true;
      get().setAppearance({ localMutes: cur });
      for (const c of connRegistry.values()) c.getState()._applyLocalMutes();
    },
    _applyLocalMutes() {
      voiceClient?.setLocalMutes(Object.keys(prefs().localMutes || {}));
    },
    /** Fundo da tela de início (só eu vejo). `blob` já redimensionado; null tira. */
    async setMyBackground(blob) {
      const res = blob ? await api.put('/api/me/background', blob) : await api.del('/api/me/background');
      set({ myBackground: res?.url || null });
    },
    /** Fundo do servidor (administradores). */
    async setGuildBackground(guildId, blob) {
      get().applyGuild(blob ? await api.put(`/api/guilds/${guildId}/background`, blob) : await api.del(`/api/guilds/${guildId}/background`));
    },
    /** Registro do servidor com filtros (`kind`, `user`, `channel`, `q`, `before`, `since`). */
    guildLog(guildId, params = {}) {
      const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
      return api.get(`/api/guilds/${guildId}/log${q ? `?${q}` : ''}`);
    },
    /** Validade de um arquivo: ms a partir de agora, ou null (não expira). */
    setFileTtl: (fileId, ttlMs) => api.patch(`/api/files/${fileId}`, { ttlMs }),
    /** Aparecer (ou não) para quem está na mesma rede. */
    lanHello() {
      if (kind !== 'server') return;
      rt?.send('lan:hello', { visible: prefs().nearbyVisible !== false, device: deviceLabel() });
      if (prefs().nearbyVisible === false) {
        probe.update([], myPeerId);
        set({ nearby: [], nearbyOk: {} });
      }
    },
    /** Código de convite (só para quem pode convidar). */
    async fetchInvite(guildId) {
      const { code } = await api.get(`/api/guilds/${guildId}/invite`);
      set((s) => ({ guilds: s.guilds.map((g) => (g.id === guildId ? { ...g, inviteCode: code } : g)) }));
      return code;
    },

    // ---------- Mensagens ----------
    /** `replyTo`: id da mensagem respondida (aparece citada acima da resposta). */
    async sendMessage(channelId, content, replyTo) {
      const res = await rt?.request('message:send', replyTo ? { channelId, content, replyTo } : { channelId, content });
      if (!res || res.error) {
        notify(res?.error || 'Sem conexão');
        return false;
      }
      return true;
    },
    async editMessage(messageId, content) {
      const res = await rt?.request('message:edit', { messageId, content });
      if (res?.error) notify(res.error);
    },
    /** Reage com um emoticon (`on` = false tira a reação). */
    async reactMessage(messageId, emoji, on = true) {
      const res = await rt?.request('message:react', { messageId, emoji, on });
      if (res?.error) notify(res.error);
    },
    /** Enquete: o meu voto passa a ser `options` (índices; vazio tira o voto). */
    async votePoll(messageId, options) {
      const res = await rt?.request('poll:vote', { messageId, options });
      if (!res || res.error) notify(res?.error || 'Sem conexão');
    },
    async endPoll(messageId) {
      const res = await rt?.request('poll:end', { messageId });
      if (!res || res.error) notify(res?.error || 'Sem conexão');
    },
    async deleteMessage(messageId) {
      const res = await rt?.request('message:delete', { messageId });
      if (res?.error) notify(res.error);
    },
    sendTyping: (channelId) => rt?.send('typing', { channelId }),

    // ---------- Voz ----------
    async joinVoice(channelId, { guest = false } = {}) {
      if (get().voice?.channelId === channelId) {
        if (primary && !get().dms.some((d) => d.id === channelId)) get().showVoice();
        return;
      }
      // Uma chamada por vez, em qualquer conexão.
      for (const other of connRegistry.values()) if (other !== store && other.getState().voice) other.getState().leaveVoice();
      if (voiceClient) get().leaveVoice();
      if (!rt || rt.status !== 'connected') return notify('Sem conexão com o servidor');
      const client = new VoiceClient({
        rt,
        iceServers: get().iceServers || get().config?.iceServers || [],
        onNotice: (text) => notify(text, 'info'),
        onChange: (snap) => {
          if (voiceClient !== client) return;
          voiceSounds(get().voice, snap, notify);
          syncGestures(
            snap.channelId
              ? {
                  snap,
                  prefs,
                  notify,
                  onGesture: (g) => {
                    if (voiceClient !== client) return;
                    // ☝️ levanta ou abaixa a mão (fica no vídeo até abaixar)
                    if (g === 'Pointing_Up') return client.setHand(!client.state.hand);
                    const kind = GESTURE_FX[g];
                    if (!kind) return;
                    showFx({ userId: get().me?.id, kind, screen: true });
                    rt?.request('voice:fx', { kind });
                  },
                  disable: () => ui().getState().setAppearance({ gestures: false }),
                }
              : null,
          );
          if (!snap.channelId) {
            voiceClient = null;
            set({ voice: null });
            syncCallAgent();
            syncShareDock(null);
            if (snap.error) notify(snap.error, 'info');
            return;
          }
          set({ voice: snap });
          syncCallAgent();
          // Quem eu chamei entrou (ou não respondeu em 1 minuto): sai da lista de "chamando".
          const invites = get().callInvites;
          if (invites.length) {
            const left = invites.filter((i) => Date.now() - i.at < 60000 && !snap.peers.some((p) => p.user?.id === i.user.id));
            if (left.length !== invites.length) set({ callInvites: left });
          }
          // App do Windows: dock flutuante enquanto transmite (Trocar, Som, Parar, Ocultar).
          syncShareDock(snap, {
            switch: () => get().askSwitchScreen(),
            audio: () => get().setScreenAudioMuted(!get().voice?.screenAudioMuted),
            stop: () => get().toggleScreen(),
          });
        },
      });
      voiceClient = client;
      globalThis.__padospeakVoice = client; // diagnóstico pelo DevTools
      const isDm = get().dms.some((d) => d.id === channelId);
      if (guest) {
        // A chamada de uma conversa que não é minha: tela própria, só com a chamada.
        setView({ currentGuildId: null, sidebarView: 'channels', view: { type: 'call', channelId } });
        openPane();
      } else if (!isDm && primary) {
        set({ view: { type: 'voice', channelId } });
        openPane();
      }
      try {
        const { selfMuted, selfDeafened } = ui().getState();
        const p = prefs();
        client.setLocalMutes(Object.keys(p.localMutes || {}));
        await client.join(channelId, {
          muted: selfMuted,
          deafened: selfDeafened,
          devices: p.devices,
          noiseSuppression: p.noiseSuppression !== false,
          watch: watchPrefs(p),
        });
        if (!client.state.micAvailable) {
          notify(
            window.isSecureContext
              ? 'Microfone indisponível — você entrou só para ouvir.'
              : 'O navegador bloqueia microfone, câmera e tela sem HTTPS. Você entrou só para ouvir — peça ao host para ativar HTTPS ou use o app PadoSpeak.',
            'info',
          );
        }
      } catch (e) {
        if (voiceClient === client) voiceClient = null;
        set({ voice: null });
        notify(e.message);
      }
    },

    leaveVoice() {
      const ch = get().voice?.channelId;
      stopSoundboard();
      voiceClient?.leave();
      voiceClient = null;
      set({ voice: null, callInvites: [], callAgentLast: null, callAgentFloor: null, callAgentPaused: null });
      syncCallAgent();
      stopSpeech();
      const view = ui().getState().view;
      if (primary && view?.type === 'voice' && view.channelId === ch) get().selectGuild(get().currentGuildId);
      // A tela da chamada de uma conversa que não é minha acaba com ela.
      else if (view?.type === 'call' && view.channelId === ch) get().goHome();
    },

    showVoice() {
      const v = get().voice;
      if (!v) return;
      if (v.dm && get().dms.some((d) => d.id === v.channelId)) return get().selectDm(v.channelId);
      if (v.dm) {
        setView({ currentGuildId: null, sidebarView: 'channels', view: { type: 'call', channelId: v.channelId } });
        openPane();
        return;
      }
      if (get().currentGuildId !== v.guildId) set({ currentGuildId: v.guildId });
      set({ view: { type: 'voice', channelId: v.channelId } });
      openPane();
    },

    /** Mudo/surdo valem para a chamada em qualquer conexão (o estado fica no principal). */
    toggleMute() {
      const muted = !ui().getState().selfMuted;
      ui().setState({ selfMuted: muted, ...(muted ? {} : { selfDeafened: false }) });
      for (const c of connRegistry.values()) c.getState()._applyAudio();
    },
    toggleDeafen() {
      ui().setState({ selfDeafened: !ui().getState().selfDeafened });
      if (ui().getState().selfDeafened) {
        stopSoundboard();
        stopSpeech();
      }
      for (const c of connRegistry.values()) c.getState()._applyAudio();
    },
    _applyAudio() {
      if (!voiceClient) return;
      const { selfMuted, selfDeafened } = ui().getState();
      voiceClient.setMuted(selfMuted);
      voiceClient.setDeafened(selfDeafened);
    },
    async toggleCamera() {
      if (!voiceClient) return;
      if (!window.isSecureContext) return notify(INSECURE_MSG);
      try {
        await voiceClient.setCamera(!voiceClient.camera);
      } catch (e) {
        notify(cameraError(e));
      }
    },
    /** Levanta ou abaixa a mão na chamada (o gesto ☝️ da câmera também). */
    setHand(on) {
      voiceClient?.setHand(on);
    },
    /** Câmera frontal ↔ traseira (celular e tablet). */
    async flipCamera() {
      try {
        await voiceClient?.flipCamera();
      } catch (e) {
        notify(cameraError(e));
      }
    },
    async toggleScreen(preset) {
      if (!voiceClient) return;
      if (!window.isSecureContext) return notify(INSECURE_MSG);
      if (!voiceClient.screen && !navigator.mediaDevices?.getDisplayMedia)
        return notify(
          /iPhone|iPad|iPod/.test(navigator.userAgent)
            ? 'O iPhone e o iPad não deixam apps da web compartilharem a tela. Use o PadoSpeak no computador para transmitir (assistir funciona normalmente).'
            : / PadoSpeakAndroid\/\d/.test(navigator.userAgent)
              ? 'Atualize o app PadoSpeak para transmitir a tela pelo celular.'
              : 'Este navegador não oferece compartilhar a tela. No Android, use o Chrome atualizado; no computador, o Chrome, o Edge ou o app PadoSpeak.',
          'info',
        );
      try {
        await voiceClient.setScreen(!voiceClient.screen, preset);
      } catch (e) {
        if (e.name !== 'NotAllowedError') notify(`Compartilhamento de tela: ${e.message}`);
      }
    },
    /**
     * "Trocar" pelo dock do app do Windows: o seletor de tela só abre com um clique na própria janela do
     * PadoSpeak (o clique no dock, que é outra janela, não vale), então ela vem para a frente e pergunta.
     */
    async askSwitchScreen() {
      if (!voiceClient?.screen) return;
      await showAppWindow();
      ui().getState().openModal({
        type: 'confirm',
        title: 'Trocar a transmissão',
        text: 'Escolha outra janela ou a tela inteira. Quem está assistindo continua assistindo.',
        confirmLabel: 'Escolher',
        tone: '',
        action: () => get().switchScreen(),
      });
    },
    /** Transmitir outra janela (ou a tela inteira) sem parar a transmissão. */
    async switchScreen() {
      if (!voiceClient?.screen) return;
      // O seletor do Windows abre junto da janela do PadoSpeak: ela vem para a frente.
      await showAppWindow();
      try {
        await voiceClient.switchScreen();
      } catch (e) {
        if (e.name !== 'NotAllowedError') notify(`Trocar a transmissão: ${e.message}`);
      }
    },
    setScreenPreset: (preset) => voiceClient?.setScreenPreset(preset),
    setPeerVolume: (peerId, v) => voiceClient?.setPeerVolume(peerId, v),
    /** Vídeo de alguém preso na tela: vai para o histórico do diagnóstico (veja `VoiceView`). */
    noteVideo: (peerId, text) => voiceClient?.noteVideo(peerId, text),
    /** A qualidade da chamada medida neste aparelho (o assistente manda junto do pedido). */
    callQuality: () => voiceClient?.qualityReport() || null,
    /** Assistir (ou parar de assistir) a câmera ou a transmissão de alguém da chamada. */
    watchPeer: (peerId, kind, on) => voiceClient?.watch(peerId, kind, on),
    setStreamAudio: (peerId, opts) => voiceClient?.setStreamAudio(peerId, opts),
    setScreenAudioMuted: (muted) => voiceClient?.setScreenAudioMuted(muted),
    diagnostics: () => voiceClient?.diagnostics() || 'Fora de chamada.',
    /** Conta a esta conexão o jogo em foco (o app do Windows detecta; veja lib/activity.js). */
    _sendActivity() {
      if (rt?.status !== 'connected') return;
      const mine = prefs().shareActivity === false || activityHidden(myActivity?.name) ? null : myActivity;
      rt.send('activity:set', { activity: mine });
      const me = get().me?.id;
      if (me) set((st) => ({ activities: { ...st.activities, [me]: mine || undefined } }));
    },
    latencyHistory: () => voiceClient?.latencyHistory() || { samples: [], series: [] },

    // ---------- Música ----------
    toggleMusicPanel: () =>
      ui().setState((s) =>
        s.sidebarView === 'music' ? { sidebarView: 'channels', mobilePane: 'list' } : { sidebarView: 'music', mobilePane: 'detail' },
      ),
    /**
     * Botão Início: vindo de um servidor, volta para a conversa que estava aberta no Início; já no
     * Início, vai para a página de amigos.
     */
    homeButton() {
      const s = ui().getState();
      const last = s.lastHomeView;
      if (s.currentGuildId != null && last?.type === 'dm') {
        const conn = getConn(last.conn);
        if (conn.getState().dms.some((d) => d.id === last.channelId)) return conn.getState().selectDm(last.channelId);
      }
      s.goHome();
    },
    /** Clicar em quem está transmitindo: entra no canal de voz (se preciso) e destaca a tela da pessoa. */
    async watchStream(channelId, userId) {
      ui().setState({ focusRequest: { userId, at: Date.now() } });
      if (get().voice?.channelId === channelId) get().showVoice();
      else await get().joinVoice(channelId);
    },
    /** Celular: troca de aba (Conversas, Amigos, Servidores, Eu). */
    setMobileTab(tab) {
      const s = ui().getState();
      ui().setState({ mobileTab: tab, mobilePane: 'list', sidebarView: 'channels' });
      if (tab === 'chats' || tab === 'friends') {
        if (s.currentGuildId != null) s.goHome();
        if (tab === 'chats') ui().setState({ view: { type: 'friends' } });
      } else if (tab === 'servers' && s.currentGuildId == null && s.guilds.length) {
        s.selectGuild((s.guilds.find((g) => g.id === s.lastGuildId) || s.guilds[0]).id);
      }
    },
    /** Celular: botão "voltar" da tela cheia. */
    mobileBack() {
      const s = ui().getState();
      if (s.sidebarView === 'music') return s.toggleMusicPanel();
      ui().setState({ mobilePane: 'list' });
    },
    /** Notificações push deste aparelho (navegador / app instalado no celular). */
    pushKey: () => api.get('/api/push/key').then((r) => r.publicKey),
    pushSubscribe: (sub) => api.post('/api/push/subscribe', sub),
    pushUnsubscribe: (endpoint) => api.del('/api/push/subscribe', { endpoint }),
    /** O app foi para segundo plano ou voltou: o servidor decide se manda notificação push. */
    sendVisibility: (visible) => rt?.send('app:visibility', { visible }),

    /** Adiciona links à fila do canal de voz em que estou (cada link pode trazer várias músicas). */
    async addMusic(urls) {
      if (!rt) return;
      for (const url of urls) {
        set((s) => ({ musicAdding: s.musicAdding + 1 }));
        const res = await rt.request('music:add', { url }, 180000);
        set((s) => ({ musicAdding: s.musicAdding - 1 }));
        if (res.error) notify(res.error);
        else notify(res.added > 1 ? `${res.added} músicas adicionadas à fila` : `Na fila: ${res.title}`, 'info');
      }
    },

    /** Busca uma música pelo nome (YouTube e Spotify, sem o assistente): `{ results, spotify }` ou `{ error }`. */
    async searchMusic(q, lang = 'pt') {
      try {
        return await api.get(`/api/music/search?q=${encodeURIComponent(q)}&lang=${lang}`);
      } catch (e) {
        return { error: e.message, results: [] };
      }
    },

    /** Favoritas (minhas) e "Mais tocadas" do servidor nas últimas 2 semanas. */
    async loadMusicLibrary(guildId) {
      const res = await rt?.request('music:library', { guildId });
      if (res && !res.error) set({ musicLibrary: { guildId, favorites: res.favorites, top: res.top } });
    },
    /** Marca/desmarca uma música como favorita. */
    async toggleFavorite(track, on) {
      const { title, artist, pageUrl, thumbnail, durationMs } = track;
      const res = await rt?.request('music:favorite', { track: { title, artist, pageUrl, thumbnail, durationMs }, on });
      if (!res || res.error) return notify(res?.error || 'Sem conexão');
      set((s) => ({ musicLibrary: { ...s.musicLibrary, favorites: res.favorites } }));
    },

    async musicControl(op, trackId) {
      const res = await rt?.request(`music:${op}`, trackId ? { trackId } : {});
      if (res?.error) notify(res.error);
    },

    setMusicVolume(v) {
      get().setAppearance({ musicVolume: v });
    },

    /** Preferências de vídeo sob demanda (valem para as próximas pessoas/chamadas). */
    setWatchPrefs(patch) {
      get().setAppearance(patch);
      for (const c of connRegistry.values()) c.getState()._applyWatchPrefs();
    },
    _applyWatchPrefs() {
      if (voiceClient) Object.assign(voiceClient.watchPrefs, watchPrefs(prefs()));
    },
    async setNoiseSuppression(on) {
      get().setAppearance({ noiseSuppression: on });
      for (const c of connRegistry.values()) c.getState()._applyNoise(on);
    },
    async _applyNoise(on) {
      try {
        await voiceClient?.setNoiseSuppression(on);
      } catch (e) {
        notify(`Microfone: ${e.message}`);
      }
    },

    async setDevices(devices) {
      get().setAppearance({ devices: { ...(prefs().devices || {}), ...devices } });
      setSoundboardOutput(prefs().devices?.output);
      for (const c of connRegistry.values()) c.getState()._applyDevices();
    },
    async _applyDevices() {
      try {
        await voiceClient?.setDevices(prefs().devices);
      } catch (e) {
        notify(`Dispositivo: ${e.message}`);
      }
    },

    /** URL do áudio de uma faixa (o `<audio>` não manda cabeçalho, o token vai na query). */
    musicUrl: (id) => `${baseUrl}/api/music/stream/${id}?token=${encodeURIComponent(token || '')}`,
    /** Endereço deste servidor com o token (o `<img>` não manda cabeçalho): a foto de quem usa
     * "esconder meu perfil de" só sai para quem fez login. */
    /** O cliente da API desta conexão (com o login): a tela do assistente chama as rotas dela. */
    api: () => api,
    /** Muda as opções do assistente do servidor (administradores): `{ enabled, text, word, auto }`. */
    async setGuildAgent(guildId, patch) {
      try {
        const d = await api.put(`/api/agent/voice/guilds/${guildId}`, patch);
        set((st) => ({ voiceAgent: { ...st.voiceAgent, [guildId]: d } }));
        return d;
      } catch (e) {
        notify(e.message);
        return null;
      }
    },
    /** O dono do servidor pausa (ou volta) o assistente para todos da chamada. */
    async pauseCallAgentForAll(paused) {
      const ch = get().voice?.channelId;
      if (!ch) return;
      try {
        await api.put(`/api/agent/voice/channels/${ch}/pause`, { paused });
      } catch (e) {
        notify(e.message);
      }
    },
    /** Endereço e login desta conexão (o assistente por voz abre a escuta e busca as falas com eles). */
    voiceLink: () => ({ base: baseUrl, token }),
    withToken: (url) => (token && url ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url),
    /** "Esconder meu perfil de": quem está na lista não vê minha foto, mensagem pessoal nem banner. */
    listHidden: () => api.get('/api/me/hidden'),
    hideProfileFrom: (username) => api.post('/api/me/hidden', { username }),
    unhideProfileFrom: (userId) => api.del(`/api/me/hidden/${userId}`),
    /** Transcrição pelo reconhecimento de voz deste servidor (`components/Transcribe.jsx`). */
    transcribeStatus: () => api.get('/api/transcribe'),
    transcribe: (wav) => api.post('/api/transcribe', wav),
    /** Link de um arquivo enviado na conversa (imagens e vídeos não mandam cabeçalho: o token vai na URL). */
    fileUrl: (id, download = false) =>
      `${baseUrl}/api/files/${id}?token=${encodeURIComponent(token || '')}${download ? '&download=1' : ''}`,
    /**
     * Envia um arquivo para a conversa/canal e devolve { id, name, mime, size }. `onProgress(0..1)`.
     * Usa XHR para acompanhar o envio (o fetch não informa o progresso do upload).
     */
    async uploadFile(channelId, file, onProgress, { kind: fileKind, nsfw } = {}) {
      // Texto, documentos e afins vão comprimidos (gzip); o servidor guarda assim e o download volta
      // com Content-Encoding: gzip, que o navegador descomprime sozinho. Arquivo acima do limite
      // normal (grande, some em 10 min) vai como está.
      const { maxFile } = fileLimits(get().config, get().dms.some((d) => d.id === channelId));
      const packed = fileKind || (maxFile && file.size > maxFile) ? null : await gzipIfWorth(file);
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(
          'POST',
          `${baseUrl}/api/files?channel=${encodeURIComponent(channelId)}&name=${encodeURIComponent(file.name)}${packed ? '&encoding=gzip' : ''}${fileKind ? `&kind=${fileKind}` : ''}${nsfw ? '&nsfw=1' : ''}`,
        );
        if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
        xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
        xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
        xhr.onload = () => {
          let data = null;
          try {
            data = JSON.parse(xhr.responseText);
          } catch {
            /* sem corpo */
          }
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else
            reject(
              new Error(
                data?.error || (xhr.status === 413 ? 'Arquivo grande demais para este servidor' : `Erro ${xhr.status}`),
              ),
            );
        };
        xhr.onerror = () => reject(new Error(`Não foi possível enviar para ${baseUrl}`));
        xhr.send(packed || file);
      });
    },
    deleteFile: (id) => api.del(`/api/files/${id}`),
    guildFiles: (guildId) => api.get(`/api/guilds/${guildId}/files`),
    /** Um administrador tira um convidado do servidor (a conta temporária deixa de valer). */
    removeGuest: (guildId, userId) => api.del(`/api/guilds/${guildId}/guests/${userId}`),
    /** Configuração do servidor (dono): nome e ícone. */
    async updateGuild(guildId, patch) {
      get().applyGuild(await api.patch(`/api/guilds/${guildId}`, patch));
    },
    async uploadGuildIcon(guildId, blob) {
      get().applyGuild(await api.put(`/api/guilds/${guildId}/icon`, blob));
    },
    async removeGuildIcon(guildId) {
      get().applyGuild(await api.del(`/api/guilds/${guildId}/icon`));
    },
    applyGuild(g) {
      if (!g) return;
      set((s) => ({
        // O código de convite não vem nos avisos para todos: mantém o que já tinha.
        guilds: s.guilds.map((x) => (x.id === g.id ? { ...x, ...g, inviteCode: g.inviteCode || x.inviteCode } : x)),
        guildData: s.guildData[g.id] ? { ...s.guildData, [g.id]: { ...s.guildData[g.id], ...g } } : s.guildData,
      }));
    },
  }));

  connRegistry.set(key, store);
  syncConnKeys();

  // ---------- Player de música: segue o canal de voz em que estou ----------
  let player = null;
  store.subscribe((s) => {
    const state = s.voice ? s.music[s.voice.channelId] : null;
    if (!player && !state) return;
    player ||= new MusicPlayer();
    if (primary) globalThis.__padospeakMusic = player; // diagnóstico pelo DevTools
    const u = ui().getState();
    player.update({
      state,
      muted: u.selfDeafened,
      volume: u.prefs.musicVolume ?? 0.5,
      sinkId: u.prefs.devices?.output || '',
      streamUrl: s.musicUrl,
      serverNow: () => Date.now() + s.serverOffset,
    });
  });

  // ---------- Sobreposição nos jogos (app do Windows): quem está na chamada e a música ----------
  store.subscribe((s, prev) => {
    if (!s.voice && !prev.voice) return;
    if (s.voice === prev.voice && s.music === prev.music && s.me === prev.me) return;
    const v = s.voice;
    if (!v) return syncGameOverlay(null);
    const src = (url) => (url ? (/^https?:/.test(url) ? url : s.baseUrl + url) : null);
    const person = (id, u, speaking, muted, deafened) => ({
      id,
      name: plain(u?.displayName) || u?.username || '?',
      // Com os códigos dos emoticons do app (`:)`, `(L)`…): a sobreposição desenha cada um.
      display: u?.displayName || u?.username || '?',
      src: u?.avatarUrl && !/^https?:/.test(u.avatarUrl) ? s.withToken(src(u.avatarUrl)) : src(u?.avatarUrl),
      color: u?.avatarColor || null,
      speaking: Boolean(speaking),
      muted: Boolean(muted),
      deafened: Boolean(deafened),
    });
    const cur = s.music[v.channelId]?.current;
    syncGameOverlay({
      music: cur?.track ? { title: cur.track.title, artist: cur.track.artist || null, paused: cur.pausedAt != null } : null,
      people: [
        person('me', s.me, v.speaking?.me, v.muted, v.deafened),
        ...v.peers.map((p) => person(p.peerId, p.user, v.speaking?.[p.peerId], p.muted || p.serverMuted, p.deafened)),
      ],
    });
  });

  // ---------- Toques de chamada 1 a 1 ----------
  let stopRing = null;
  let stopRingback = null;
  let ringbackTimer = null;
  store.subscribe((s, prev) => {
    // Chamada recebida: toca até atender, recusar ou quem ligou desistir.
    if (s.incomingCall && !prev.incomingCall) {
      // No celular, vibra junto com o toque. App do Android fora da tela (ou com a tela bloqueada): quem toca
      // e vibra é a notificação de chamada do sistema, com o toque do celular — aqui fica em silêncio.
      const ring = () => {
        if (isAndroidApp && !androidVisible()) return;
        playSound('ring');
        haptic('ring');
      };
      ring();
      const loop = setInterval(ring, 2200);
      stopRing = () => {
        clearInterval(loop);
        stopHaptic();
      };
    }
    if (!s.incomingCall && prev.incomingCall) {
      stopRing?.();
      stopRing = null;
    }
    // Quem liga ouve o "chamando…" enquanto estiver sozinho na chamada 1 a 1.
    const waiting = Boolean(s.voice?.dm && s.voice.peers.length === 0);
    const wasWaiting = Boolean(prev.voice?.dm && prev.voice.peers.length === 0);
    if (waiting && !wasWaiting) {
      stopRingback = loopSound('ringback', 3000);
      const callId = s.voice.channelId;
      ringbackTimer = setTimeout(() => {
        const v = store.getState().voice;
        if (v?.channelId === callId && v.peers.length === 0) {
          store.getState().leaveVoice();
          notify('Ninguém atendeu a chamada', 'info');
        }
      }, CALL_TIMEOUT_MS);
    }
    if (!waiting && wasWaiting) {
      stopRingback?.();
      stopRingback = null;
      clearTimeout(ringbackTimer);
    }
  });

  // Perfis que já entraram neste PC: a tela de login mostra a foto de quem for digitado.
  if (kind === 'local' || (primary && !isDesktop)) {
    store.subscribe((s, prev) => s.me && s.me !== prev.me && rememberProfile(baseUrl, s.me));
  }

  return store;
}

const knownKey = (base) => `padospeak.knownProfiles:${base}`;

/** Guarda nome e foto de quem entrou (só neste PC), e quem foi o último. */
function rememberProfile(base, me) {
  // a conta de convidado não entra com usuário e senha (fica em `padospeak.guest:`)
  if (me.guest) return;
  const known = knownProfiles(base);
  // Trocou o @: some a entrada com o @ antigo.
  for (const [k, v] of Object.entries(known)) if (v?.id === me.id && k !== me.username.toLowerCase()) delete known[k];
  known[me.username.toLowerCase()] = {
    id: me.id,
    username: me.username,
    displayName: me.displayName,
    avatarUrl: me.avatarUrl || null,
    avatarColor: me.avatarColor,
  };
  storage.set(knownKey(base), JSON.stringify(known));
  storage.set(`padospeak.lastProfile:${base}`, me.username);
}

export function knownProfiles(base) {
  try {
    return JSON.parse(storage.get(knownKey(base))) || {};
  } catch {
    return {};
  }
}

/** Último perfil que entrou neste PC (para já vir preenchido no login). */
export const lastProfile = (base) => storage.get(`padospeak.lastProfile:${base}`) || '';

/**
 * Toque numa notificação: `/?dm=<id>` abre a conversa; `/?friends=pending` abre os pedidos de amizade.
 * Também chamada quando o service worker avisa um app que já estava aberto.
 */
/** Som do aviso e, no celular, a vibração. */
function ding(kind) {
  playSound(kind);
  haptic(kind);
}

/**
 * Tocou em "Atender" ou "Recusar" na notificação da chamada (app fechado ou em segundo plano): espera
 * a conexão com o servidor e entra na chamada (ou avisa quem ligou que foi recusada).
 */
function callFromNotification(store, dmId, action) {
  const run = () => {
    const st = store.getState();
    if (action === 'answer') {
      if (st.voice?.channelId === dmId) return;
      st.answerCall(dmId);
    } else {
      st.declineCall(dmId);
    }
  };
  if (store.getState().rtStatus === 'connected') return run();
  const stop = store.subscribe((s) => {
    if (s.rtStatus !== 'connected') return;
    stop();
    run();
  });
  setTimeout(stop, 30000);
}

export function openFromUrl(url = location.href) {
  const q = new URL(url, location.origin).searchParams;
  const dm = q.get('dm');
  const friends = q.get('friends');
  const channel = q.get('channel');
  const call = q.get('call');
  if (!dm && !friends && !channel) return;
  if (new URL(url, location.origin).href === location.href) history.replaceState(null, '', '/');
  const ui = useStore.getState();
  if (dm) {
    const store = [...connRegistry.values()].find((c) => c.getState().dms.some((d) => d.id === dm));
    if (store) store.getState().selectDm(dm);
    else
      useStore
        .getState()
        .loadDms?.()
        .then(() => useStore.getState().dms.some((d) => d.id === dm) && useStore.getState().selectDm(dm))
        .catch(() => {});
    if (call === 'answer' || call === 'decline') callFromNotification(store || useStore, dm, call);
  } else if (friends) {
    ui.setFriendsTab(friends === 'pending' ? 'pending' : 'online');
    ui.goHome();
    ui.setMobileTab('friends');
  } else if (channel) {
    const guildId = Object.entries(ui.guildData).find(([, g]) => g.channels.some((c) => c.id === channel))?.[0] || q.get('guild');
    if (guildId)
      ui.selectGuild(guildId).then(() => {
        useStore.getState().selectTextChannel(channel);
      });
  }
}

/**
 * Celular e tablet: o "voltar" do sistema (Android e app instalado) volta uma tela — fecha a janela
 * aberta ou sai da conversa — em vez de sair do PadoSpeak. Cada tela por cima vira uma entrada no
 * histórico do navegador, e o histórico acompanha quando ela é fechada pelos botões do app.
 */
export function initBackNavigation() {
  let depth = 0; // entradas que o app colocou no histórico
  let expectPop = false; // o próprio app voltou o histórico (não é o botão do sistema)
  let applying = false;
  const layers = (s) =>
    currentLayout() === 'desktop' ? 0 : (s.mobilePane === 'detail' && currentLayout() === 'phone' ? 1 : 0) + (s.modal ? 1 : 0);
  useStore.subscribe((s) => {
    if (applying) return;
    const want = layers(s);
    if (want > depth) {
      for (; depth < want; depth++) history.pushState({ padospeak: depth + 1 }, '');
    } else if (want < depth) {
      expectPop = true;
      history.go(want - depth);
      depth = want;
    }
  });
  window.addEventListener('popstate', () => {
    if (expectPop) {
      expectPop = false;
      return;
    }
    if (depth === 0) return;
    depth -= 1;
    applying = true;
    const s = useStore.getState();
    if (s.modal) s.closeModal();
    else if (s.mobilePane === 'detail') s.mobileBack();
    applying = false;
  });
}

/** Voltou para a janela: a conversa que está aberta foi lida (some o número vermelho). */
function markViewedRead() {
  const v = useStore.getState().view;
  if (!appHasFocus()) return;
  // Canal de servidor aberto: os avisos dele somem ao voltar para a janela.
  if (v?.type === 'text' && useStore.getState().alerts[v.channelId]) {
    useStore.setState((s) => ({ alerts: { ...s.alerts, [v.channelId]: undefined } }));
    return;
  }
  if (v?.type !== 'dm') return;
  const store = getConn(v.conn);
  if (store.getState().unread[v.channelId]) store.setState((s) => ({ unread: { ...s.unread, [v.channelId]: 0 } }));
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    for (const c of connRegistry.values()) c.getState().sendVisibility(visible);
    if (visible && appHasFocus()) markViewedRead();
  });
  window.addEventListener('focus', markViewedRead);
  // App do Windows: a janela voltou ao foco (aviso do Tauri; o WebView nem sempre dispara "focus").
  window.addEventListener('padospeak:focus', markViewedRead);
}

/** Fecha e esquece uma conexão secundária. */
export function dropConn(key) {
  const store = connRegistry.get(key);
  if (!store || key === 'server') return;
  store.getState().teardown();
  connRegistry.delete(key);
  syncConnKeys();
  const v = useStore.getState().view;
  if (v?.conn === key) useStore.getState().goHome();
}

/** O servidor de comunidade (e a interface). */
/** O assistente está ligado no servidor (o dono liga no painel do administrador). */
/** O assistente aparece para mim: ligado no app, e liberado para mim pelo dono (veja `loadAgentAccess`). */
// o convidado (conta temporária pelo convite) não usa o assistente
export const agentOn = (s) => s.config?.agent === true && Boolean(s.me) && !s.me.guest && s.agentAllowed === true;

export const useStore = createConnStore({ key: 'server', kind: 'server', base: savedServerUrl(), primary: true });
// o ícone do assistente e o botão de parar sabem quando alguma resposta está tocando
onSpeechChange((on) => useStore.getState().agentSpeaking !== on && useStore.setState({ agentSpeaking: on }));
syncConnKeys();

/** App do Windows: traz a janela para a frente (minimizada, na bandeja ou atrás de outra). */
async function bringAppToFront() {
  if (!isTauri) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const w = getCurrentWindow();
    await w.unminimize();
    await w.show();
    await w.setFocus();
  } catch (e) {
    console.warn('[atalhos] trazer a janela', e);
  }
}

// Atalhos de silenciar/ensurdecer e do assistente (globais no app do Windows), refeitos quando a pessoa muda
// nas Configurações (o do assistente só vale com ele ligado).
if (!isPanel) {
  const hotkeyActions = {
    mute: () => {
      useStore.getState().toggleMute();
      playSound(useStore.getState().selfMuted ? 'muteOn' : 'muteOff');
    },
    deafen: () => {
      useStore.getState().toggleDeafen();
      playSound(useStore.getState().selfDeafened ? 'muteOn' : 'muteOff');
    },
    // Abre o assistente pronto para digitar; com ele aberto e o cursor já na caixa, fecha.
    agent: () => {
      const s = useStore.getState();
      if (!agentOn(s)) return;
      bringAppToFront();
      if (s.phase === 'admin') s.leaveAdmin();
      const input = document.querySelector('.agent-pop textarea');
      if (s.agentOpen && input && document.activeElement === input && document.hasFocus()) return s.openAgent(false);
      s.focusAgent();
    },
  };
  const hotkeyMap = (s) => {
    const map = hotkeysOf(s.prefs);
    if (!agentOn(s)) delete map.agent;
    return map;
  };
  applyHotkeys(hotkeyMap(useStore.getState()), hotkeyActions);
  useStore.subscribe((s, prev) => {
    if (s.prefs.hotkeys !== prev.prefs.hotkeys || agentOn(s) !== agentOn(prev)) applyHotkeys(hotkeyMap(s), hotkeyActions);
  });
}

// App desktop: o perfil mudou no servidor (editado no site, no celular…) → a cópia local acompanha.
if (isDesktop) {
  let pullTimer;
  useStore.subscribe((s, prev) => {
    if (!s.me || !prev.me || s.me === prev.me || s.me.id !== prev.me.id) return;
    clearTimeout(pullTimer);
    pullTimer = setTimeout(() => pullProfileFrom(useStore), 400);
  });
}

// Ao sair do Início para um servidor, lembra o que estava aberto (o botão Início volta para lá).
useStore.subscribe((s, prev) => {
  if (prev.currentGuildId == null && s.currentGuildId != null && prev.view) useStore.setState({ lastHomeView: prev.view });
});

/** Vídeo sob demanda: o que abrir sozinho ao entrar numa chamada (por padrão só a câmera em chamada direta). */
const watchPrefs = (p) => ({
  camera: Boolean(p.autoWatchCamera),
  screen: Boolean(p.autoWatchScreen),
  dmCamera: p.autoWatchDmCamera !== false,
});

/** Onde o app está aberto: app do Windows, app instalado (PWA) ou navegador; aparelho e sistema. */
function appPlatform() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '';
  const layout = currentLayout();
  const device = isTauri ? 'computador' : isTouch ? (layout === 'phone' ? 'celular' : 'tablet') : 'computador';
  return { platform: isTauri ? 'app' : isAndroidApp ? 'android' : isStandalone ? 'pwa' : 'navegador', device, os };
}

/** Formatos que já vêm comprimidos (imagem, vídeo, áudio, compactados, Office): não vale comprimir. */
const PACKED_EXT =
  /\.(zip|rar|7z|gz|tgz|bz2|xz|zst|docx|xlsx|pptx|odt|ods|odp|epub|jar|apk|png|jpe?g|gif|webp|avif|heic|mp3|mp4|m4a|aac|ogg|opus|webm|mkv|mov|avi|flac|woff2?)$/i;

/** Comprime o arquivo em gzip antes do envio, se o navegador souber e se economizar pelo menos 10%. */
async function gzipIfWorth(file) {
  if (typeof CompressionStream === 'undefined' || file.size < 2048 || file.size > 200 * 1024 * 1024) return null;
  if (/^(image|video|audio)\//.test(file.type) || PACKED_EXT.test(file.name)) return null;
  try {
    const blob = await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    return blob.size * 10 < file.size * 9 ? blob : null;
  } catch {
    return null;
  }
}

/** Bits de permissão dentro de um servidor (iguais aos do servidor). */
export const PERM = {
  ADMIN: 1,
  INVITE: 2,
  CHANNELS: 4,
  MUTE: 8,
  DISCONNECT: 16,
  MOVE: 32,
  // Música: pausar, pular, tirar da fila e recomeçar a música que a própria pessoa pôs sempre pode.
  MUSIC_ADD: 64,
  MUSIC_PAUSE_OTHERS: 128,
  MUSIC_SKIP_OTHERS: 256,
  MUSIC_REMOVE_OTHERS: 512,
  MUSIC_PREVIOUS: 1024,
  MUSIC_RESTART_OTHERS: 2048,
  MUSIC_CLEAR: 4096,
  // Tocar efeitos sonoros (sons rápidos) nos canais de voz.
  SOUNDS: 8192,
  // Fixar e desafixar mensagens nos canais de texto.
  PIN: 16384,
  // Criar, editar e apagar os cargos do servidor.
  ROLES: 32768,
};
const ALL_PERMS = 65535;

/** Bits de um membro: os da lista personalizada, ou o padrão do servidor, mais os dos cargos dele. */
export function memberBits(s, guildId, userId) {
  const guild = s.guilds.find((g) => g.id === guildId);
  if (guild && guild.ownerId === userId) return ALL_PERMS;
  const custom = s.guildData[guildId]?.perms?.[userId];
  return (custom ?? guild?.defaultPerms ?? PERM.INVITE) | roleBits(s, guildId, userId);
}

/** As permissões que os cargos da pessoa dão (nunca administrador; nada com o módulo desligado). */
export function roleBits(s, guildId, userId) {
  if (!rolesOn(s)) return 0;
  let bits = 0;
  for (const r of s.guildRoles?.[guildId] || []) if (r.perms && r.members.includes(userId)) bits |= r.perms;
  return bits & ~PERM.ADMIN;
}

/**
 * Canal privado que eu vejo só por ser dono ou admin (não estou na lista dele, nem tenho um cargo dele): os
 * avisos dele não são para mim. A lista (`channelAccess`) e os cargos (`channelRoles`) só chegam para quem
 * administra; para os outros o canal privado já é da lista.
 */
function outsiderOf(s, guildId, channelId) {
  const g = s.guildData[guildId];
  const ch = g?.channels.find((c) => c.id === channelId);
  const list = g?.channelAccess?.[channelId];
  if (!ch?.private || !Array.isArray(list) || list.includes(s.me?.id)) return false;
  const roles = g.channelRoles?.[channelId] || [];
  return !(s.guildRoles?.[guildId] || []).some((r) => roles.includes(r.id) && r.members.includes(s.me?.id));
}

/** O que eu posso fazer num servidor: dono e admin podem tudo. */
export function permsOf(s, guildId) {
  const guild = s.guilds.find((g) => g.id === guildId);
  const owner = Boolean(guild && s.me && guild.ownerId === s.me.id);
  const bits = s.me ? memberBits(s, guildId, s.me.id) : 0;
  return permFlags(owner, bits, s.me?.guest);
}

/** `guest`: a conta de convidado nunca convida ninguém (o servidor também recusa). */
const permFlags = (owner, bits, guest = false) => {
  const admin = owner || (bits & PERM.ADMIN) !== 0;
  const has = (b) => admin || (bits & b) !== 0;
  return {
    owner,
    admin,
    invite: !guest && has(PERM.INVITE),
    channels: has(PERM.CHANNELS),
    mute: has(PERM.MUTE),
    disconnect: has(PERM.DISCONNECT),
    move: has(PERM.MOVE),
    musicAdd: has(PERM.MUSIC_ADD),
    musicPauseOthers: has(PERM.MUSIC_PAUSE_OTHERS),
    musicSkipOthers: has(PERM.MUSIC_SKIP_OTHERS),
    musicRemoveOthers: has(PERM.MUSIC_REMOVE_OTHERS),
    musicPrevious: has(PERM.MUSIC_PREVIOUS),
    musicRestartOthers: has(PERM.MUSIC_RESTART_OTHERS),
    musicClear: has(PERM.MUSIC_CLEAR),
    sounds: has(PERM.SOUNDS),
    pin: has(PERM.PIN),
    roles: has(PERM.ROLES),
  };
};

/**
 * Limites dos arquivos numa conversa privada (`dm`) ou num servidor, como o administrador do app
 * escolheu: `maxFile` (acima disso o arquivo é "grande"), `maxSize` (o maior aceito), `bigTtlMs`
 * (validade dos grandes; `null` = não somem), `maxCount` e `pool` (quantos grandes e quanto somam).
 */
export function fileLimits(config, dm) {
  const f = config?.files || {};
  const side = (dm ? f.dm : f.guild) || {};
  return {
    maxFile: side.maxFile ?? f.maxFile ?? 25 * 1024 ** 2,
    maxSize: side.maxSize ?? f.bigMaxTotal ?? 3 * 1024 ** 3,
    bigTtlMs: 'bigTtlMs' in side ? side.bigTtlMs : (f.bigTtlMs ?? 10 * 60 * 1000),
    maxCount: f.bigMaxCount ?? 3,
    pool: f.bigPool ?? f.bigMaxTotal ?? 3 * 1024 ** 3,
  };
}

/** Hook: minhas permissões no servidor, a partir de um store de conexão (`useStore` ou `useConn()`). */
export function usePerms(useC, guildId) {
  const owner = useC((s) => Boolean(s.me && s.guilds.find((g) => g.id === guildId)?.ownerId === s.me.id));
  const bits = useC((s) => (s.me ? memberBits(s, guildId, s.me.id) : 0));
  const guest = useC((s) => Boolean(s.me?.guest));
  return permFlags(owner, bits, guest);
}

/** Separa a resposta de /api/guilds/{id} em dados do servidor e o resto (canais, membros, permissões). */
function splitGuild(full) {
  const { channels, members, perms = {}, channelAccess = {}, channelRoles = {}, ...guild } = full;
  return { guild, data: { channels, members, perms, channelAccess, channelRoles } };
}

/** Conexão com uma chamada em andamento (só uma por vez), ou o servidor. */
export const activeVoiceConn = () => [...connRegistry.values()].find((c) => c.getState().voice) || useStore;

/** Store de uma conexão pela chave (o servidor quando não há outra). */
export const getConn = (key) => (key && connRegistry.get(key)) || useStore;

/** Onde mora o meu perfil: o nó local no app desktop, o servidor no navegador. */
export const primaryConn = () => (isDesktop ? connRegistry.get('local') || useStore : useStore);

/**
 * Meu perfil (clicar na própria foto). No app do Windows a foto é a do perfil deste PC, mas o perfil
 * completo (com os sons) é o da conta no servidor; sem conexão com o servidor, abre o deste PC.
 */
export function openMyProfile() {
  const server = useStore.getState();
  const prim = primaryConn().getState();
  if (server.me) server.openModal({ type: 'profile', userId: server.me.id, conn: server.key });
  else if (prim.me) server.openModal({ type: 'profile', userId: prim.me.id, conn: prim.key });
}

// Exposto para diagnóstico pelo DevTools.
globalThis.__padospeakStore = useStore;
// Ligar ou desligar os gestos no meio da chamada vale na hora.
useStore.subscribe((st, prev) => {
  if (st.prefs?.gestures !== prev.prefs?.gestures) {
    gestureBlocked = false;
    syncGestures();
  }
});
globalThis.__padospeakConns = connRegistry;
globalThis.__padospeak = {
  changeServer: (...a) => changeServer(...a),
  openLanDm: (...a) => openLanDm(...a),
  connectServer: (...a) => connectServer(...a),
  syncProfileEverywhere: () => syncProfileEverywhere(),
  setMyActivity: (a) => setMyActivity(a),
  NearbyProbe,
};
gestureDebug();

// =====================================================================
// App desktop: perfil local, rede local e servidor de comunidade
// =====================================================================

/** Chave secreta deste PC, apresentada aos outros nós da rede (fixada por eles na primeira vez). */
function lanKey() {
  let k = storage.get('padospeak.lanKey');
  if (!k) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    k = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    storage.set('padospeak.lanKey', k);
  }
  return k;
}

let serverRetry = null;
/**
 * Senha do perfil local digitada nesta sessão, só na memória (nunca no disco): permite entrar em silêncio
 * no servidor de comunidade quando o endereço muda. Abrindo o app pelo token salvo, ela não existe.
 */
let localPassword = null;
/** Sessão do servidor já obtida (login com o Google no app do Windows), para o connectServer usar. */
let pendingServerToken = null;

async function bootDesktop() {
  let url;
  try {
    url = await localNodeUrl();
  } catch (e) {
    useStore.setState({ phase: 'auth', localError: e?.message || String(e) });
    return;
  }
  const local = connRegistry.get('local') || createConnStore({ key: 'local', kind: 'local', base: url });
  if (local.getState().baseUrl !== url) local.getState().setBase(url);
  try {
    useStore.setState({ bootText: 'Abrindo seu perfil…' });
    const me = await createApi(
      () => url,
      () => loadToken(url),
    ).get('/api/me');
    await enterLocal(local, me);
  } catch {
    useStore.setState({ phase: 'auth' });
  }
}

/** Passa a usar a sessão do servidor de comunidade deste perfil local (cada perfil tem a sua). */
async function useProfileSession(me) {
  useStore.getState().teardown();
  profileScope = me.id;
  const url = useStore.getState().baseUrl;
  // Até a 1.2.0 havia uma sessão só por PC: ela passa para este perfil apenas se for a conta dele.
  const legacy = url && loadToken(url);
  if (legacy && !loadToken(url, me.id)) {
    try {
      const owner = await createApi(
        () => url,
        () => legacy,
      ).get('/api/me');
      // De outro perfil: fica guardada (sem uso) até o dono dela entrar.
      if (owner.username.toLowerCase() === me.username.toLowerCase()) {
        saveToken(url, legacy, me.id);
        saveToken(url, null);
      }
    } catch (e) {
      // Servidor fora do ar: decide na próxima vez. Sessão expirada: descarta.
      if (e instanceof ApiError) saveToken(url, null);
    }
  }
  useStore.getState().reloadToken();
}

async function enterLocal(local, me, password, token) {
  if (token) await local.getState().enterWithToken(token, me);
  else await local.getState().enterApp(me);
  await useProfileSession(me);
  useStore.setState({ phase: 'app', view: { type: 'friends' }, currentGuildId: null });
  startLanMesh();
  connectServer({ username: me.username, password });
}

/** Login ou criação do perfil local (funciona sem internet). */
export async function localAuthenticate(mode, form) {
  const local = connRegistry.get('local');
  if (!local) throw new Error(useStore.getState().localError || 'O perfil local ainda não iniciou');
  const res = await createApi(
    () => local.getState().baseUrl,
    () => null,
  ).post(`/api/auth/${mode}`, form);
  localPassword = form.password;
  await enterLocal(local, res.user, form.password, res.token);
}

/**
 * App desktop, senha do perfil local esquecida: confere usuário e senha (ou o código de redefinição) no
 * servidor de comunidade. Devolve `{ needsNew: true }` se for o código (falta escolher a senha nova);
 * senão entra, com o perfil local já usando a senha do servidor. Senha errada lá também: `{ wrong }`.
 */
export async function localRecover({ username, password, newPassword }) {
  const local = connRegistry.get('local');
  const server = useStore.getState().baseUrl;
  if (!local || !server) return null;
  const remote = createApi(
    () => server,
    () => null,
  );
  let res;
  try {
    res = newPassword
      ? await remote.post('/api/auth/new-password', { username, password, newPassword })
      : await remote.post('/api/auth/login', { username, password });
  } catch (e) {
    if (e instanceof ApiError && e.status === 428) return { needsNew: true };
    if (e instanceof ApiError && e.status === 401 && !newPassword) return { wrong: e };
    throw e;
  }
  const finalPassword = newPassword || password;
  // Entrou com o e-mail: o perfil local usa o nome de usuário da conta.
  const done = await createApi(
    () => local.getState().baseUrl,
    () => null,
  ).post('/api/auth/recover', { username: res.user?.username || username, newPassword: finalPassword, server, token: res.token });
  localPassword = finalPassword;
  await enterLocal(local, done.user, finalPassword, done.token);
  return { ok: true };
}

/** Sai do perfil local (e de tudo o que veio com ele). */
export async function localLogout() {
  localPassword = null;
  stopLanMesh();
  for (const key of [...connRegistry.keys()]) if (key.startsWith('peer:')) dropConn(key);
  useStore.getState().teardown();
  useStore.setState({ serverStatus: 'off' });
  clearTimeout(serverRetry);
  profileScope = null;
  useStore.getState().reloadToken();
  await connRegistry.get('local')?.getState().logout();
  useStore.setState({ phase: 'auth', view: null });
}

/**
 * Conecta ao servidor de comunidade sem incomodar: usa o token salvo; sem token, tenta as credenciais do
 * perfil local. Se a conta não existir lá (ou a senha for outra), fica só no local até a pessoa entrar
 * pela página Hostear. Servidor fora do ar: tenta de novo a cada minuto.
 */
export async function connectServer({ username, password = localPassword } = {}) {
  clearTimeout(serverRetry);
  const st = useStore.getState();
  const url = st.baseUrl;
  if (!url) return;
  useStore.setState({ serverStatus: 'connecting' });
  const api = createApi(
    () => url,
    () => loadToken(url, profileScope),
  );
  if (pendingServerToken) {
    saveToken(url, pendingServerToken, profileScope);
    pendingServerToken = null;
    // A conexão do servidor passa a usar essa sessão (ela leu o token antes de ele existir).
    st.reloadToken();
  }
  try {
    if (loadToken(url, profileScope)) {
      try {
        const me = await api.get('/api/me');
        await st.enterApp(me);
        await pullProfileFrom(useStore);
        return;
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 401)) throw e;
        saveToken(url, null, profileScope);
        if (!password) return useStore.setState({ serverStatus: 'login' });
      }
    }
    if (!username || !password) return useStore.setState({ serverStatus: 'login' });
    try {
      await st.authenticate('login', { username, password });
      await pullProfileFrom(useStore);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return useStore.setState({ serverStatus: 'mismatch' });
      // Senha redefinida no servidor: a pessoa entra pela janela de login e cria a senha nova.
      if (e instanceof ApiError && e.status === 428) return useStore.setState({ serverStatus: 'login' });
      throw e;
    }
  } catch {
    useStore.setState({ serverStatus: 'unreachable' });
    serverRetry = setTimeout(() => {
      if (useStore.getState().serverStatus === 'unreachable') connectServer({ username, password });
    }, SERVER_RETRY_MS);
  }
}

/**
 * Entra no servidor com outra conta (ou cria uma), pela janela de login do servidor. Conta que já
 * existia: o perfil dela vale também neste PC. Conta recém-criada: começa com o perfil deste PC.
 */
/**
 * App do Windows: entrou no servidor pelo Google ({ token, user } do servidor). O perfil local deste PC
 * passa a ser o da conta, com uma senha local sorteada (para entrar de novo, é o Google outra vez) e a
 * mesma sessão do servidor.
 */
export async function localFromServer(res) {
  const local = connRegistry.get('local');
  const server = useStore.getState().baseUrl;
  if (!local || !server) throw new Error('O perfil local ainda não iniciou');
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const password = btoa(String.fromCharCode(...bytes));
  const done = await createApi(
    () => local.getState().baseUrl,
    () => null,
  ).post('/api/auth/recover', { username: res.user.username, newPassword: password, server, token: res.token });
  localPassword = password;
  pendingServerToken = res.token;
  await enterLocal(local, done.user, password, done.token);
}

/** Janela "Entrar no servidor" do app do Windows: entrou pelo Google com a sessão já pronta. */
export async function serverEnterWithToken(res) {
  clearTimeout(serverRetry);
  await useStore.getState().enterWithToken(res.token, res.user);
  if (res.created) await syncProfileTo(useStore);
  else await pullProfileFrom(useStore);
}

export async function serverAuthenticate(mode, form) {
  clearTimeout(serverRetry);
  await useStore.getState().authenticate(mode, form);
  if (mode === 'register') await syncProfileTo(useStore);
  else await pullProfileFrom(useStore);
}

/** Troca o endereço do servidor de comunidade (página Hostear) e tenta conectar. */
export async function changeServer(url) {
  clearTimeout(serverRetry);
  useStore.getState().teardown();
  saveServerUrl(url);
  useStore.getState().setBase(url);
  const me = connRegistry.get('local')?.getState().me;
  await connectServer({ username: me?.username });
}

export function disconnectServer() {
  clearTimeout(serverRetry);
  useStore.getState().logout();
  useStore.setState({ serverStatus: 'login' });
}

const PROFILE_KEYS = ['displayName', 'bio', 'nameColor', 'bioColor', 'bannerColor', 'messageColor'];

/**
 * O servidor de comunidade manda no perfil: ao conectar (mesmo usuário), nome, mensagem pessoal, cores
 * e foto de lá passam para o perfil local, que é só uma cópia para entrar sem internet. Depois a cópia
 * segue para os PCs da rede.
 */
export async function pullProfileFrom(target) {
  const local = connRegistry.get('local');
  const mine = local?.getState().me;
  const theirs = target.getState().me;
  if (!mine || !theirs || target === local) return;
  if (theirs.username.toLowerCase() !== mine.username.toLowerCase()) return;
  try {
    const patch = {};
    for (const k of PROFILE_KEYS) if ((mine[k] || '') !== (theirs[k] || '')) patch[k] = theirs[k] || '';
    if (Object.keys(patch).length) await local.getState().updateProfile(patch);
    // Foto: só baixa de novo quando a do servidor mudou (a URL leva a versão).
    const base = target.getState().baseUrl;
    const pulledKey = `padospeak.avatarPull:${base}#${theirs.id}`;
    const want = theirs.avatarUrl || '';
    const hasLocal = Boolean(local.getState().me?.avatarUrl);
    if (want !== storage.get(pulledKey) || Boolean(want) !== hasLocal) {
      if (want) {
        const blob = await target.getState().avatarBlob();
        if (blob) await local.getState().uploadAvatar(blob);
      } else if (hasLocal) await local.getState().removeAvatar();
      storage.set(pulledKey, want);
      // A foto local agora é a do servidor: não precisa mandar de volta.
      storage.set(`padospeak.avatarSync:${base}#${theirs.id}`, local.getState().me?.avatarUrl || '');
    }
    for (const [key, store] of connRegistry) if (key.startsWith('peer:')) syncProfileTo(store);
    if (target === useStore) syncLocalStickers();
  } catch (e) {
    console.warn('[perfil] cópia do servidor', e);
  }
}

/**
 * Leva o perfil local para outra conexão (mesmo usuário): os PCs da rede, e o servidor de comunidade
 * logo depois de a pessoa editar o perfil (ou ao criar a conta lá pelo app).
 */
export async function syncProfileTo(target) {
  const local = connRegistry.get('local');
  const mine = local?.getState().me;
  const theirs = target.getState().me;
  if (!mine || !theirs || target === local) return;
  if (target.getState().kind === 'server' && theirs.username.toLowerCase() !== mine.username.toLowerCase()) return;
  try {
    const patch = {};
    for (const k of PROFILE_KEYS) if ((mine[k] || '') !== (theirs[k] || '')) patch[k] = mine[k] || '';
    if (Object.keys(patch).length) await target.getState().updateProfile(patch);
    const syncKey = `padospeak.avatarSync:${target.getState().baseUrl}#${theirs.id}`;
    const synced = storage.get(syncKey);
    const want = mine.avatarUrl || '';
    if (want !== synced || (!!want !== !!theirs.avatarUrl)) {
      if (want) {
        const blob = await local.getState().avatarBlob();
        if (blob) await target.getState().uploadAvatar(blob);
      } else if (theirs.avatarUrl) await target.getState().removeAvatar();
      storage.set(syncKey, want);
      // A foto que acabou de ir para o servidor já é a do perfil local: não precisa baixar de volta.
      if (target.getState().kind === 'server') storage.set(`padospeak.avatarPull:${target.getState().baseUrl}#${theirs.id}`, target.getState().me?.avatarUrl || '');
    }
  } catch (e) {
    console.warn('[perfil] sincronização', e);
  }
}

/** Depois de editar o perfil local: leva a mudança para o servidor e para os PCs da rede. */
export function syncProfileEverywhere() {
  for (const [key, store] of connRegistry) if (key !== 'local') syncProfileTo(store);
}

/** Status escolhido vale em todas as conexões. */
export async function setStatusEverywhere(status) {
  const errors = [];
  for (const store of connRegistry.values()) {
    if (store.getState().rtStatus !== 'connected') continue;
    const e = await store.getState().setMyStatus(status);
    if (e) errors.push(e);
  }
  if (errors.length) useStore.getState().notify(errors[0]);
}

// ---------- Malha da rede local ----------
// Cada conversa entre dois PCs fica no nó de quem tem o menor id. Então este app se conecta, como
// convidado, aos nós dos perfis com id menor que o seu; os de id maior se conectam ao nó dele.

let meshUnsub = null;
const peerSessions = new Map(); // nodeUrl -> Promise

export function startLanMesh() {
  stopLanMesh();
  const local = connRegistry.get('local');
  if (!local) return;
  const reconcile = () => {
    const { lanPeers, me } = local.getState();
    if (!me) return;
    const owners = new Set(lanPeers.filter((p) => p.id < me.id).map((p) => p.nodeUrl));
    for (const nodeUrl of owners) if (!connRegistry.has(`peer:${nodeUrl}`) && !peerSessions.has(nodeUrl)) openPeer(nodeUrl);
    for (const key of [...connRegistry.keys()]) {
      if (key.startsWith('peer:') && !owners.has(key.slice(5))) dropConn(key);
    }
  };
  meshUnsub = local.subscribe((s, prev) => (s.lanPeers !== prev.lanPeers || s.me !== prev.me) && reconcile());
  reconcile();
}

function stopLanMesh() {
  meshUnsub?.();
  meshUnsub = null;
}

/** Entra como convidado no nó de outro PC da rede. */
function openPeer(nodeUrl) {
  const job = (async () => {
    const me = connRegistry.get('local')?.getState().me;
    if (!me) return;
    const res = await createApi(
      () => nodeUrl,
      () => null,
    ).post('/api/lan/session', {
      userId: me.id,
      username: me.username,
      displayName: me.displayName,
      avatarColor: me.avatarColor,
      bio: me.bio,
      nameColor: me.nameColor,
      bioColor: me.bioColor,
      bannerColor: me.bannerColor,
      key: lanKey(),
    });
    const key = `peer:${nodeUrl}`;
    const store = connRegistry.get(key) || createConnStore({ key, kind: 'peer', base: nodeUrl });
    await store.getState().enterWithToken(res.token, res.user);
    await syncProfileTo(store);
    const st = connRegistry.get('local')?.getState().myStatus;
    if (st && st !== 'online') store.getState().setMyStatus(st);
  })()
    .catch((e) => console.warn('[rede local]', nodeUrl, e?.message || e))
    .finally(() => peerSessions.delete(nodeUrl));
  peerSessions.set(nodeUrl, job);
  return job;
}

/** Abre a conversa com um perfil da rede, no nó de quem é o "dono" dela. */
export async function openLanDm(peer, { call = false } = {}) {
  const local = connRegistry.get('local');
  const me = local?.getState().me;
  if (!me) return;
  let store = local;
  if (peer.id < me.id) {
    store = connRegistry.get(`peer:${peer.nodeUrl}`);
    if (!store) {
      await openPeer(peer.nodeUrl);
      store = connRegistry.get(`peer:${peer.nodeUrl}`);
    }
    if (!store) return useStore.getState().notify(`Não foi possível conectar ao PC de ${peer.displayName}`);
  }
  try {
    if (call) await store.getState().callUser(peer.id);
    else await store.getState().openDm(peer.id);
  } catch (e) {
    useStore
      .getState()
      .notify(
        e instanceof ApiError && e.status === 404
          ? `${peer.displayName} ainda está se conectando. Tente de novo em alguns segundos.`
          : e.message,
      );
  }
}

// ---------- Stickers ----------

/**
 * Onde mora a minha coleção de stickers: a conta no servidor, a mesma no celular, no navegador e no app do
 * Windows. No app do Windows sem a conta conectada (servidor fora do ar), a do perfil local deste PC.
 */
/** Onde fica guardada neste aparelho a lista da minha coleção (por servidor e conta). */
function stickerListKey(st) {
  return st.me?.id && st.baseUrl != null ? `padospeak.stickers:${st.baseUrl}#${st.me.id}` : null;
}
function saveStickerList(st) {
  const key = stickerListKey(st);
  if (key && Array.isArray(st.stickers)) storage.set(key, JSON.stringify(st.stickers));
}

export const stickerHome = () => (useStore.getState().me ? useStore : primaryConn());

/** Hook de `stickerHome()`: troca de coleção quando a conta do servidor conecta ou cai. */
export function useStickerHome() {
  const online = useStore((s) => Boolean(s.me));
  return online ? useStore : primaryConn();
}

/**
 * App do Windows: leva para a conta do servidor os stickers que só estão no perfil local (os de antes da
 * coleção ficar na conta, e os adicionados com o servidor fora do ar). Cada um vai uma vez só (fica
 * anotado), então apagar no celular não traz o sticker de volta. O servidor não duplica a mesma imagem.
 */
let stickerSync = null;
export function syncLocalStickers() {
  const local = isDesktop && connRegistry.get('local');
  const server = useStore.getState();
  const mine = local?.getState().me;
  if (!local || local === useStore || !mine || !server.me) return Promise.resolve();
  if (server.me.username.toLowerCase() !== mine.username.toLowerCase()) return Promise.resolve();
  stickerSync ||= (async () => {
    const key = `padospeak.stickerSync:${server.baseUrl}#${server.me.id}`;
    let done;
    try {
      done = new Set(JSON.parse(storage.get(key) || '[]'));
    } catch {
      done = new Set();
    }
    const list = await local.getState().listStickers();
    for (const st of list) {
      if (done.has(st.id)) continue;
      const blob = await local.getState().stickerBlob(st.id);
      await useStore.getState().uploadSticker(blob, st.name);
      done.add(st.id);
      storage.set(key, JSON.stringify([...done]));
    }
  })()
    .catch((e) => console.warn('[stickers] cópia para a conta', e))
    .finally(() => (stickerSync = null));
  return stickerSync;
}

/**
 * Manda um sticker numa conversa de qualquer conexão. Se a conversa for em outro servidor (ou num PC
 * da rede), a imagem é copiada para lá antes — cada servidor guarda os stickers que circulam nele.
 */
/**
 * Envia um arquivo numa conversa/canal: sobe para o servidor da conversa e manda a mensagem
 * `[arquivo:<id>:<tamanho>:<tipo>:<nome>]`. Programas e scripts só dentro de um .zip.
 * Marcado como NSFW (`nsfw`), o tipo vai como `nsfw;<tipo>` e o arquivo aparece borrado até clicar
 * (versões antigas do app mostram só o cartão do arquivo, sem a imagem).
 */
export const FILE_RE = /^\[arquivo:([0-9a-f]{32}):(\d+):([^:\]]*):([^\]]*)\](?:\n([\s\S]*))?$/;
export const NSFW_PREFIX = 'nsfw;';
/** `caption`: texto que vai junto, na mesma mensagem (linha de baixo). */
const withCaption = (tag, caption) => (caption?.trim() ? `${tag}\n${caption.trim()}` : tag);
export async function sendFile(connKey, channelId, file, { onProgress, replyTo, caption, nsfw } = {}) {
  const target = getConn(connKey);
  const info = await target.getState().uploadFile(channelId, file, onProgress, { nsfw });
  const name = info.name.replace(/[\]\n:]/g, '_');
  const mime = nsfw ? `${NSFW_PREFIX}${info.mime}` : info.mime;
  return target.getState().sendMessage(channelId, withCaption(`[arquivo:${info.id}:${info.size}:${mime}:${name}]`, caption), replyTo);
}

/** Mensagem de voz gravada no app (`blob` de áudio, `durationMs`). */
export async function sendVoice(connKey, channelId, blob, durationMs, { onProgress, replyTo } = {}) {
  const target = getConn(connKey);
  const ext = /mp4|aac/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : 'weba';
  const file = new File([blob], `mensagem-de-voz.${ext}`, { type: blob.type || 'audio/webm' });
  const info = await target.getState().uploadFile(channelId, file, onProgress, { kind: 'voice' });
  return target.getState().sendMessage(channelId, `[voz:${info.id}:${Math.round(durationMs)}:${info.mime}]`, replyTo);
}

/** Conta um sticker mandado (os 3 mais usados ficam no alto da lista do "/"; guarda os 30 mais usados). */
function countSticker(sticker) {
  const key = sticker.emote ? `emote:${sticker.emote}` : sticker.id ? `id:${sticker.id}` : null;
  if (!key) return;
  const st = useStore.getState();
  const use = { ...(st.prefs.stickerUse || {}) };
  use[key] = (use[key] || 0) + 1;
  st.setAppearance({ stickerUse: Object.fromEntries(Object.entries(use).sort((a, b) => b[1] - a[1]).slice(0, 30)) });
}

export async function sendSticker(connKey, channelId, sticker, { caption, replyTo } = {}) {
  const target = getConn(connKey);
  countSticker(sticker);
  try {
    if (sticker.emote)
      return await target.getState().sendMessage(channelId, withCaption(`[sticker:emote:${sticker.emote}]`, caption), replyTo);
    const home = stickerHome();
    let id = sticker.id;
    if (home !== target) {
      const blob = await home.getState().stickerBlob(sticker.id);
      id = (await target.getState().uploadSticker(blob, sticker.name)).id;
    }
    return await target.getState().sendMessage(channelId, withCaption(`[sticker:${id}]`, caption), replyTo);
  } catch (e) {
    useStore.getState().notify(`Sticker: ${e.message}`);
    return false;
  }
}

// ---------- Aparência: tema e cena aplicados na raiz do documento ----------
/** Tom (0–360) e saturação (0–1) de uma cor #rrggbb. */
export function hueOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return { h: 0, s: 0 };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = Math.round(h * 60);
  return { h: h < 0 ? h + 360 : h, s: Math.min(1, s) };
}

function applyAppearance(p) {
  const root = document.documentElement;
  // Padrão: tema claro (Aero). "system" segue o Windows.
  const choice = p.theme || 'light';
  const theme = choice === 'light' || choice === 'dark' ? choice : null;
  if (theme) root.dataset.theme = theme;
  else delete root.dataset.theme;
  root.dataset.scene = String(p.scene ?? 0);
  // Tamanho da fonte escolhido (o CSS multiplica todos os tamanhos de letra por ele; veja vite.config.js).
  root.style.setProperty('--fs-user', String(fontScaleOf(p)));
  // Fonte escolhida: troca a `--font` de todo o app (a `--mono` dos códigos continua a mesma).
  const family = FONT_FAMILIES.find(([id]) => id === fontFamilyOf(p))[2];
  if (family) root.style.setProperty('--font', family);
  else root.style.removeProperty('--font');
  // Cena do perfil desligada: a imagem de fundo cobre também o topo.
  root.toggleAttribute('data-scene-off', p.sceneOn === false);
  // Cor do sistema: o CSS deriva dela os tons de seleção, abas, links e a cena "Sistema".
  if (/^#[0-9a-f]{6}$/i.test(p.accent || '')) {
    root.style.setProperty('--accent', p.accent);
    root.dataset.accent = '1';
  } else {
    root.style.removeProperty('--accent');
    delete root.dataset.accent;
  }
  // Cor dos painéis: só o tom da cor escolhida vai para o CSS (a claridade é a de cada tema). A saturação é
  // contida para o vidro continuar suave: até 85% no claro e 65% no escuro.
  if (/^#[0-9a-f]{6}$/i.test(p.surface || '')) {
    const { h, s } = hueOf(p.surface);
    root.style.setProperty('--sf-h', String(h));
    root.style.setProperty('--sf-s', `${Math.round(Math.min(s, 0.85) * 100)}%`);
    root.style.setProperty('--sf-sd', `${Math.round(Math.min(s, 0.65) * 100)}%`);
    root.dataset.surface = '1';
  } else {
    for (const k of ['--sf-h', '--sf-s', '--sf-sd']) root.style.removeProperty(k);
    delete root.dataset.surface;
  }
}
applyAppearance(useStore.getState().prefs);
useStore.subscribe((s, prev) => s.prefs !== prev.prefs && applyAppearance(s.prefs));
