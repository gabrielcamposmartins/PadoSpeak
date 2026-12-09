// App do Android no carro (Android Auto; android/…/car/): as telas do carro pedem os dados e as ações por aqui,
// pela mesma ponte do app (android.js). O app cuida das telas do carro, do microfone do carro, da voz que lê as
// mensagens e da velocidade; a página responde com as conversas, os contatos e a chamada, e manda e liga.
//  - `car` {on}: o carro conectou (a página passa a mandar `carState` a cada mudança) ou desconectou;
//  - `carMessages` {dmId} → `carMessages` {dmId, items}; `carRead` {dmId};
//  - `carCall` {userId}, `carHangup`, `carMute`, `carAnswer`, `carDecline`;
//  - `carGuilds`: carrega os servidores que ainda não foram abertos (os canais de voz entram no `carState`);
//    `carJoin` {channelId}: entra no canal de voz (sai da chamada em que estiver);
//  - `carSend` {id, dmId, text} → `carDone` {id, ok, error};
//  - `carAudio` {id, purpose: reply|assistant, wav (base64)} → `carHeard` {id, text | error} e, para o
//    assistente, `carReply` {id, text, needsConfirm | error}; `carConfirm` {id, approve} → `carReply`;
//  - `driving` {activity | null}: "Dirigindo Onix 62 km/h" no status.
import { useSyncExternalStore } from 'react';
import { isAndroidApp } from './env.js';
import { androidPost, onAndroid } from './android.js';
import { plain } from './text.js';
import { TAB_ID } from './tab.js';

let carOn = false;
let prefs = null;
const prefSubs = new Set();

/** O carro (Android Auto) está conectado agora? */
export const carConnected = () => carOn;

const nameOf = (u) => plain(u?.displayName || '') || u?.username || 'Alguém';

/** Moldura de presença, como no app: em voz (na minha chamada), online, ausente, ocupado ou offline. */
const STATUS = { online: 'on', away: 'away', busy: 'busy', invisible: 'off' };
function presence(s, userId) {
  const mine = s.voice?.channelId;
  if (mine && s.voiceStates?.[mine]?.some((x) => x.user.id === userId)) return 'voice';
  if (!s.online?.[userId]) return 'off';
  return STATUS[s.statuses?.[userId]] || 'on';
}

/** Endereço completo da foto (as deste servidor vão com o login, como no app). */
function photo(s, u) {
  const url = u?.avatarUrl;
  if (!url) return null;
  if (/^https?:/.test(url)) return url;
  return s.withToken ? s.withToken(`${s.baseUrl || ''}${url}`) : `${s.baseUrl || ''}${url}`;
}

/** Uma pessoa para as telas do carro: nome, foto (ou a cor da letra) e a moldura. */
const personOf = (s, u, status) => ({ name: nameOf(u), avatar: photo(s, u), color: u?.avatarColor || null, status: status || presence(s, u?.id) });

/** Uma linha da mensagem para ouvir: o texto, ou o que foi mandado no lugar dele. */
function lineOf(m) {
  const text = plain(m.content || '').trim();
  if (text) return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  if (m.sticker) return 'mandou uma figurinha';
  if (m.attachments?.length) return m.attachments.length > 1 ? `mandou ${m.attachments.length} arquivos` : 'mandou um arquivo';
  return '';
}

const base64ToBlob = (b64, type) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
};

/** Liga a ponte do carro depois que o app (store) existe. */
export function initCar({ connRegistry, useStore, setMyActivity }) {
  if (!isAndroidApp) return;
  const conns = () => [...connRegistry.values()].filter((c) => c.getState().me);
  const connOfDm = (dmId) => conns().find((c) => c.getState().dms?.some((d) => d.id === dmId));
  const main = () => conns()[0] || useStore;

  /** O que as telas do carro mostram: conversas, contatos e a chamada. */
  const snapshot = () => {
    const conversations = [];
    const contacts = [];
    const guilds = [];
    let call = null;
    let unread = 0;
    for (const c of conns()) {
      const s = c.getState();
      const order = new Map();
      for (const d of s.dms || []) {
        const list = s.messages?.[d.id];
        const last = list && [...list].reverse().find((m) => !m.notice);
        const n = s.unread?.[d.id] || 0;
        unread += n;
        // não lida numa conversa que nunca foi aberta: busca as mensagens para o carro mostrar a última
        if (n && !list && !fetched.has(d.id)) {
          fetched.add(d.id);
          c.getState().loadMessages(d.id);
        }
        order.set(d.recipient?.id, order.size);
        conversations.push({
          ...personOf(s, d.recipient),
          id: d.id,
          userId: d.recipient?.id,
          name: nameOf(d.recipient),
          unread: n,
          online: Boolean(s.online?.[d.recipient?.id]),
          last: last ? `${last.author?.id === s.me?.id ? 'Você' : nameOf(last.author)}: ${lineOf(last)}` : '',
          at: last?.createdAt || d.lastMessageAt || 0,
        });
      }
      for (const f of Object.values(s.friends || {})) {
        if (f.status !== 'friend') continue;
        contacts.push({ ...personOf(s, f.user), id: f.user.id, online: Boolean(s.online?.[f.user.id]), recent: order.get(f.user.id) ?? 9999 });
      }
      const v = s.voice;
      if (v?.channelId && !call) {
        const dm = s.dms?.find((d) => d.id === v.channelId);
        const names = (v.peers || []).map((p) => nameOf(p.user)).filter(Boolean);
        const ch = !dm && v.guildId ? s.guildData?.[v.guildId]?.channels.find((c) => c.id === v.channelId) : null;
        call = {
          name: names.length ? names.join(', ') : dm ? nameOf(dm.recipient) : ch?.name || 'Canal de voz',
          channelId: v.channelId,
          channel: ch ? ch.name : null,
          guild: ch ? s.guilds?.find((g) => g.id === v.guildId)?.name || null : null,
          people: (v.peers || []).slice(0, 8).map((p) => ({ ...personOf(s, p.user, 'voice'), muted: Boolean(p.muted || p.serverMuted) })),
          waiting: Boolean(dm) && !names.length,
          muted: Boolean(v.muted),
          since: v.since || v.joinedAt || 0,
        };
      }
      // Servidores e canais de voz (de quem já foi carregado; `carGuilds` carrega o resto).
      for (const g of s.guilds || []) {
        if (guilds.length >= 30) break;
        const data = s.guildData?.[g.id];
        const channels = (data?.channels || [])
          .filter((c) => c.type === 'voice')
          .slice(0, 20)
          .map((c) => {
            const seen = new Set();
            const people = (s.voiceStates?.[c.id] || []).filter((p) => !seen.has(p.user.id) && seen.add(p.user.id));
            return { id: c.id, name: c.name, count: people.length, mine: v?.channelId === c.id, people: people.slice(0, 6).map((p) => personOf(s, p.user, 'voice')) };
          });
        guilds.push({
          id: g.id,
          name: g.name || 'Servidor',
          color: g.iconColor || null,
          icon: g.iconUrl ? `${s.baseUrl || ''}${g.iconUrl}` : null,
          loaded: Boolean(data),
          count: channels.reduce((n, c) => n + c.count, 0),
          channels,
        });
      }
    }
    conversations.sort((a, b) => b.unread - a.unread || b.at - a.at);
    contacts.sort((a, b) => Number(b.online) - Number(a.online) || a.recent - b.recent || a.name.localeCompare(b.name));
    guilds.sort((a, b) => b.count - a.count);
    return { conversations: conversations.slice(0, 40), contacts: contacts.slice(0, 40).map(({ recent, ...c }) => c), guilds, call, unread };
  };

  let last = '';
  let timer = 0;
  const fetched = new Set();
  const push = () => {
    timer = 0;
    if (!carOn) return;
    const st = snapshot();
    const key = JSON.stringify(st);
    if (key === last) return;
    last = key;
    androidPost('carState', st);
  };
  const schedule = () => {
    if (carOn && !timer) timer = setTimeout(push, 300);
  };
  const watched = new Set();
  const watch = () => {
    for (const c of connRegistry.values()) {
      if (watched.has(c)) continue;
      watched.add(c);
      c.subscribe(schedule);
    }
  };
  useStore.subscribe((s, prev) => s.connKeys !== prev.connKeys && watch());
  watch();

  onAndroid('car', (d) => {
    carOn = Boolean(d.value ?? d.on);
    last = '';
    fetched.clear();
    if (carOn) push();
  });

  onAndroid('carMessages', async ({ dmId }) => {
    const c = connOfDm(dmId);
    if (!c) return androidPost('carMessages', { dmId, items: [] });
    if (!c.getState().messages?.[dmId]) await c.getState().loadMessages(dmId);
    const s = c.getState();
    const items = (s.messages?.[dmId] || [])
      .filter((m) => !m.notice)
      .slice(-12)
      .map((m) => ({ author: m.author?.id === s.me?.id ? 'Você' : nameOf(m.author), mine: m.author?.id === s.me?.id, text: lineOf(m), at: m.createdAt }))
      .filter((m) => m.text);
    androidPost('carMessages', { dmId, items });
  });

  onAndroid('carRead', ({ dmId }) => {
    const c = connOfDm(dmId);
    if (!c) return;
    c.setState((s) => ({ unread: { ...s.unread, [dmId]: 0 } }));
    c.getState().markRead(dmId);
  });

  onAndroid('carCall', async ({ userId }) => {
    const c = conns().find((x) => x.getState().friends?.[userId]) || main();
    try {
      await c.getState().callUser(userId);
    } catch (e) {
      androidPost('carError', { text: e.message || 'Não deu para ligar' });
    }
  });
  // Canais de voz: carrega os servidores que ainda não foram abertos no app (um de cada vez).
  let loading = false;
  onAndroid('carGuilds', async () => {
    if (loading) return;
    loading = true;
    try {
      for (const c of conns()) {
        for (const g of (c.getState().guilds || []).slice(0, 30)) {
          if (!carOn) return;
          if (!c.getState().guildData?.[g.id]) await c.getState().loadGuild(g.id).catch(() => null);
        }
      }
    } finally {
      loading = false;
      schedule();
    }
  });
  onAndroid('carJoin', async ({ channelId }) => {
    const c = conns().find((x) => Object.values(x.getState().guildData || {}).some((g) => g?.channels?.some((ch) => ch.id === channelId)));
    if (!c) return androidPost('carError', { text: 'Canal não encontrado' });
    try {
      await c.getState().joinVoice(channelId);
      if (!c.getState().voice) androidPost('carError', { text: 'Não deu para entrar no canal' });
    } catch (e) {
      androidPost('carError', { text: e.message || 'Não deu para entrar no canal' });
    }
  });

  const inCall = () => conns().find((c) => c.getState().voice);
  onAndroid('carHangup', () => inCall()?.getState().leaveVoice());
  onAndroid('carMute', () => inCall()?.getState().toggleMute());
  onAndroid('carAnswer', () => conns().find((c) => c.getState().incomingCall)?.getState().answerCall());
  onAndroid('carDecline', () => conns().find((c) => c.getState().incomingCall)?.getState().declineCall());

  onAndroid('carSend', async ({ id, dmId, text }) => {
    const c = connOfDm(dmId);
    const msg = String(text || '').trim();
    const ok = c && msg ? await c.getState().sendMessage(dmId, msg) : false;
    androidPost('carDone', { id, ok: Boolean(ok), error: ok ? null : 'Não deu para mandar' });
  });

  const spoken = (body) => main().getState().api().post('/api/agent/spoken', body);
  const now = () => {
    const d = new Date();
    return { localTime: d.toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short' }), tzOffset: -d.getTimezoneOffset(), tab: TAB_ID };
  };

  onAndroid('carAudio', async ({ id, purpose, wav }) => {
    let text = '';
    try {
      const res = await main().getState().transcribe(base64ToBlob(wav, 'audio/wav'));
      text = String(res?.text || '').trim();
      if (!text) throw new Error('Não ouvi nada');
      androidPost('carHeard', { id, text });
    } catch (e) {
      return androidPost('carHeard', { id, error: e.message || 'Não deu para entender' });
    }
    if (purpose !== 'assistant') return;
    try {
      const r = await spoken({ text, ...now() });
      androidPost('carReply', { id, text: r.text || 'Pronto.', needsConfirm: Boolean(r.needsConfirm) });
    } catch (e) {
      androidPost('carReply', { id, error: e.message || 'O assistente não respondeu' });
    }
  });

  onAndroid('carConfirm', async ({ id, approve }) => {
    try {
      const r = await spoken({ approve: Boolean(approve), ...now() });
      androidPost('carReply', { id, text: r.text || (approve ? 'Pronto.' : 'Tudo bem, não fiz.'), needsConfirm: Boolean(r.needsConfirm) });
    } catch (e) {
      androidPost('carReply', { id, error: e.message || 'O assistente não respondeu' });
    }
  });

  onAndroid('driving', (d) => {
    const a = d.value;
    setMyActivity(a ? { type: 'driving', name: a.name || undefined, speed: Number.isFinite(a.speed) ? Math.round(a.speed) : undefined, since: a.since } : null);
  });

  onAndroid('carPrefs', (d) => {
    prefs = { read: d.read !== false, status: d.status !== false, name: d.name || '' };
    prefSubs.forEach((f) => f());
  });
}

/** Opções do carro guardadas no app ({ read, status, name } ou null fora do app do Android). */
export function useCarPrefs() {
  return useSyncExternalStore(
    (f) => {
      prefSubs.add(f);
      androidPost('carPrefs');
      return () => prefSubs.delete(f);
    },
    () => prefs,
    () => null,
  );
}

/** Troca uma opção do carro (`read`: ler as mensagens; `status`: "Dirigindo" no status; `name`: nome do carro). */
export function setCarPref(key, value) {
  prefs = { ...(prefs || {}), [key]: value };
  prefSubs.forEach((f) => f());
  androidPost('carPrefs', { set: { [key]: value } });
}
