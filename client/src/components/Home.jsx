import { useEffect, useRef, useState } from 'react';
import {
  Plus,
  MessageSquare,
  Phone,
  Video,
  Check,
  X,
  UserPlus,
  AtSign,
  UserRound,
  Wifi,
  Server,
  LogIn,
  CircleAlert,
  Smartphone,
  Monitor,
  Globe,
  MessageSquareText,
} from 'lucide-react';
import { useStore, connRegistry, openLanDm, changeServer, messageSummary } from '../store.js';
import { isDesktop } from '../lib/env.js';
import Avatar, { Orb, useUser, usePresence, useActivity, UserName, STATUS_INFO, colorClass, colorStyle } from './Avatar.jsx';
import { useUserMenu } from './ContextMenus.jsx';
import ChatView from './ChatView.jsx';
import ChatMenus from './MessageMenus.jsx';
import VoiceView from './VoiceView.jsx';
import { FormattedText } from './Emotes.jsx';
import { useLayout } from '../lib/layout.js';
import { MobileBack } from './Mobile.jsx';
import { InviteButton, PendingInvites } from './CallInvite.jsx';
import { plain } from '../lib/text.js';
import { voiceOn } from '../modules.js';
import { storage } from '../lib/api.js';
import { ConnProvider, useConn, useConnKey } from './conn.jsx';
import { GroupHeader, useCollapsed } from './Group.jsx';
import { LATEST_NOTES } from './Modals.jsx';
import { GuestNotice } from './GuestEntry.jsx';

/** Referência estável: seletores do zustand não podem devolver um array novo a cada leitura. */
const NOBODY = [];
const EMPTY_PEERS = [];

const openProfile = (userId, conn) => useStore.getState().openModal({ type: 'profile', userId, conn });

/** Etiqueta dos perfis da rede local. */
export function LanTag() {
  return (
    <span className="lan-tag" title="Perfil de outro PC da rede local">
      LAN
    </span>
  );
}

/** Mensagem pessoal com a cor escolhida pela pessoa (ou um texto qualquer, sem cor). */
function Bio({ user, text, size = 14 }) {
  return (
    <span className={colorClass(text ? null : user?.bioColor, 'pm')} style={text ? undefined : colorStyle(user?.bioColor)}>
      <FormattedText text={text ?? user?.bio} size={size} />
    </span>
  );
}

/** Entra no servidor que outro PC da rede está hospedando. */
async function joinHostedServer(peer) {
  const ui = useStore.getState();
  await changeServer(peer.hosting.url);
  const status = useStore.getState().serverStatus;
  if (status === 'login' || status === 'mismatch') ui.openModal({ type: 'serverLogin' });
  else if (status === 'unreachable') ui.notify(`Não foi possível conectar a ${peer.hosting.url}`);
}

// ---------- Barra lateral do Início: abas, pedidos, conversas, rede local e amigos ----------

const TABS = [
  ['online', 'Online'],
  ['all', 'Todos'],
  ['pending', 'Pendentes'],
];

export function FriendTabs() {
  const tab = useStore((s) => s.friendsTab);
  const pending = useStore((s) => Object.values(s.friends).filter((f) => f.status === 'incoming').length);
  const { setFriendsTab, goHome } = useStore.getState();
  const pick = (id) => {
    setFriendsTab(id);
    goHome();
  };
  return (
    <div className="tabs-wrap">
      <div className="aero-tabs friend-tabs" role="tablist" aria-label="Amigos">
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`tab${tab === id ? ' on' : ''}`} onClick={() => pick(id)}>
            {label}
            {id === 'pending' && pending > 0 && <span className="badge small">{pending}</span>}
          </button>
        ))}
        <button
          role="tab"
          aria-selected={tab === 'add'}
          className={`tab add${tab === 'add' ? ' on' : ''}`}
          title="Adicionar amigo"
          aria-label="Adicionar amigo"
          onClick={() => pick('add')}
        >
          <UserPlus size={15} />
        </button>
      </div>
    </div>
  );
}

function RequestRow({ entry }) {
  const user = useUser(entry.user);
  const { acceptFriend, removeFriend } = useStore.getState();
  return (
    <div className="request-row">
      <Avatar user={user} size={28} onClick={() => openProfile(user.id)} />
      <div className="request-text">
        <b>
          <UserName user={user} />
        </b>
        <span>quer ser seu amigo</span>
      </div>
      <button
        className="go mini"
        title="Aceitar"
        aria-label={`Aceitar pedido de ${plain(user.displayName)}`}
        onClick={() => acceptFriend(user.id)}
      >
        <Check size={14} />
      </button>
      <button
        className="gloss mini danger-ico"
        title="Recusar"
        aria-label={`Recusar pedido de ${plain(user.displayName)}`}
        onClick={() => removeFriend(user.id)}
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** Prévia da última mensagem não lida (no lugar da mensagem pessoal): o texto, ou "Enviou uma foto". */
function UnreadPreview({ content }) {
  const { verb, text } = messageSummary(content);
  const said = plain(text).replace(/\s+/g, ' ').trim().slice(0, 140);
  const what = verb === 'diz' ? '' : `${verb[0].toUpperCase()}${verb.slice(1)}`;
  return (
    <span className="pm dm-preview">
      <FormattedText text={what && said ? `${what}: ${said}` : what || said} size={14} />
    </span>
  );
}

function DmRow({ dm, active }) {
  const useC = useConn();
  const lan = useC((s) => s.kind !== 'server');
  const recipient = useUser(dm.recipient);
  const unread = useC((s) => s.unread[dm.id] || 0);
  const preview = useC((s) => (s.unread[dm.id] ? s.lastUnread[dm.id] : null));
  const phone = useLayout() === 'phone';
  const inCall = useC((s) => Boolean(s.voiceStates[dm.id]?.length));
  const activity = useActivity(recipient.id);
  const status = usePresence(recipient.id);
  const userMenu = useUserMenu(recipient);
  const name = plain(recipient.displayName) || recipient.username;
  return (
    <>
    {userMenu.menu}
    <button
      className={`row dm-row${active ? ' sel active' : ''}${status === 'off' ? ' offline' : ''}`}
      onClick={() => useC.getState().selectDm(dm.id)}
      onContextMenu={userMenu.onContextMenu}
    >
      {/* Celular: foto e nome maiores, para achar a conversa de relance. */}
      <Avatar user={recipient} size={phone ? 51 : 30} />
      <span className="member-text">
        <span className="member-name">
          <UserName user={recipient} className="nm label-text" />
          {lan && <LanTag />}
          {inCall && <Phone size={13} className="dm-call-icon" aria-label="em chamada" />}
        </span>
        {preview ? (
          <UnreadPreview content={preview.content} />
        ) : activity ? (
          <Bio text={activity} />
        ) : recipient.bio ? (
          <Bio user={recipient} />
        ) : null}
      </span>
      {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
      <span
        className="dm-close"
        role="button"
        tabIndex={0}
        title="Tirar da lista (volta ao abrir a conversa de novo)"
        aria-label={`Tirar a conversa com ${name} da lista`}
        onClick={(e) => {
          e.stopPropagation();
          useC.getState().hideDm(dm.id);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          useC.getState().hideDm(dm.id);
        }}
      >
        <X size={14} />
      </span>
    </button>
    </>
  );
}

/** Conversas diretas de uma conexão (servidor, perfil local ou PC da rede). */
function ConnDms({ collapsed }) {
  const useC = useConn();
  const conn = useConnKey();
  const dms = useC((s) => s.dms);
  const view = useStore((s) => s.view);
  const isActive = (dm) => view?.type === 'dm' && view.channelId === dm.id && (view.conn || 'server') === conn;
  // Recolhida: só a conversa aberta continua na lista.
  return (collapsed ? dms.filter(isActive) : dms).map((dm) => <DmRow key={dm.id} dm={dm} active={isActive(dm)} />);
}

function FriendOrbRow({ entry }) {
  const user = useUser(entry.user);
  const status = usePresence(user.id);
  const label = { voice: 'em voz', live: 'ao vivo', away: 'ausente', busy: 'ocupado' }[status];
  const userMenu = useUserMenu(user);
  return (
    <>
    {userMenu.menu}
    <button
      className="row orb-row"
      onClick={() => useStore.getState().openDm(user.id)}
      onContextMenu={userMenu.onContextMenu}
      title={`Conversar com ${plain(user.displayName)}`}
    >
      <Orb status={status} />
      <UserName user={user} className="nm" />
      {label && <span className={`orb-note ${status}`}>{label}</span>}
    </button>
    </>
  );
}

function LanPeerRow({ peer }) {
  const status = STATUS_INFO[peer.status]?.cls || 'on';
  return (
    <div className="lan-row">
      <button className="row lan-open" onClick={() => openLanDm(peer)} title={`Conversar com ${plain(peer.displayName)}`}>
        <Avatar user={peer} size={30} status={status} />
        <span className="member-text">
          <span className="member-name">
            <UserName user={peer} className="nm" />
            <LanTag />
          </span>
          {peer.hosting ? <Bio text={`Hospedando “${peer.hosting.name}”`} /> : peer.bio ? <Bio user={peer} /> : null}
        </span>
      </button>
      {peer.hosting && (
        <button
          className="gloss mini"
          title={`Entrar no servidor ${peer.hosting.name}`}
          aria-label={`Entrar no servidor ${peer.hosting.name}`}
          onClick={() => joinHostedServer(peer)}
        >
          <LogIn size={13} />
        </button>
      )}
    </div>
  );
}

/** Perfis da rede local (do nó local), ou nada no navegador. */
function useLanPeers() {
  const hasLocal = useStore((s) => s.connKeys.includes('local'));
  const local = hasLocal ? connRegistry.get('local') : useStore;
  const peers = local((s) => (hasLocal ? s.lanPeers : EMPTY_PEERS));
  return hasLocal ? peers : null;
}

/**
 * Aparelhos na mesma rede vistos pelo servidor de comunidade (navegador e app no celular, que não
 * enxergam a rede local): só os confirmados por conexão direta, sem quem já aparece na LAN do PC
 * nem os amigos.
 */
function useNearby() {
  const nearby = useStore((s) => s.nearby);
  const ok = useStore((s) => s.nearbyOk);
  const friends = useStore((s) => s.friends);
  const lanPeers = useLanPeers();
  const seen = new Set();
  return nearby.filter((p) => {
    if (!(p.direct || ok[p.peerId]) || seen.has(p.user.id)) return false;
    // Amigos (e pedidos de amizade) já aparecem nas listas deles.
    if (friends[p.user.id]) return false;
    if (lanPeers?.some((l) => l.username === p.user.username)) return false;
    seen.add(p.user.id);
    return true;
  });
}

const DEVICE_ICON = { Celular: Smartphone, Tablet: Smartphone, 'PadoSpeak no PC': Monitor };

function NearbyRow({ peer }) {
  const user = useUser(peer.user);
  const Icon = DEVICE_ICON[peer.device] || Globe;
  return (
    <button className="row lan-open nearby-row" onClick={() => useStore.getState().openDm(user.id)} title={`Conversar com ${plain(user.displayName)}`}>
      <Avatar user={user} size={30} />
      <span className="member-text">
        <span className="member-name">
          <UserName user={user} className="nm" />
        </span>
        <span className="pm nearby-device">
          <Icon size={12} /> {peer.device || 'Aparelho'}
        </span>
      </span>
    </button>
  );
}

/** Quem está na mesma rede (pelo servidor de comunidade). */
function NearbySection() {
  const peers = useNearby();
  const online = useStore((s) => Boolean(s.me));
  const visible = useStore((s) => s.prefs.nearbyVisible !== false);
  if (!online || !visible || peers.length === 0) return null;
  return (
    <>
      <div className="grp">
        <Wifi size={12} />
        <span className="grp-title">Na sua rede ({peers.length})</span>
      </div>
      {peers.map((p) => (
        <NearbyRow key={p.peerId} peer={p} />
      ))}
    </>
  );
}

/** Botão "!" das notas de atualização (com um ponto enquanto a versão nova não foi vista). */
/** Abre "Adicionar amigo" (na aba Amigos, no celular). */
function openAddFriend() {
  const st = useStore.getState();
  st.setFriendsTab('add');
  if (useStore.getState().mobileTab !== 'friends') st.setMobileTab('friends');
  st.goHome();
}

/** O botão verde grande de adicionar amigo (como o "Adicionar servidor"). */
function AddFriendButton({ label = 'Adicionar amigo' }) {
  return (
    <button type="button" className="btn add-friend-btn" onClick={openAddFriend}>
      <UserPlus size={18} /> {label}
    </button>
  );
}

/** Celular, Conversas: quem ainda não tem nenhum amigo vê o convite para adicionar. */
function NoFriendsCard() {
  return (
    <div className="no-guilds no-friends">
      <div>
        <b>Você ainda não tem amigos adicionados</b>
        <span>Adicione pelo nome de usuário para conversar e ligar.</span>
      </div>
      <AddFriendButton />
    </div>
  );
}

export function NotesButton({ className = '' }) {
  const seen = useStore((s) => s.prefs.notesSeen);
  const fresh = LATEST_NOTES && seen !== LATEST_NOTES;
  return (
    <button
      type="button"
      className={`gloss notes-btn ${className}${fresh ? ' fresh' : ''}`}
      title="Notas de atualização"
      aria-label={fresh ? 'Notas de atualização (novidades)' : 'Notas de atualização'}
      onClick={() => useStore.getState().openModal({ type: 'changelog' })}
    >
      <CircleAlert size={18} />
    </button>
  );
}

/** Perfis encontrados na rede local (só no app desktop). */
function LanSection() {
  const peers = useLanPeers();
  if (!peers) return null;
  return (
    <>
      <div className="grp">
        <Wifi size={12} />
        <span className="grp-title">Na rede local ({peers.length})</span>
      </div>
      {peers.length === 0 && <p className="home-empty-dm">Ninguém com o PadoSpeak aberto nesta rede agora.</p>}
      {peers.map((p) => (
        <LanPeerRow key={p.id} peer={p} />
      ))}
    </>
  );
}

export function HomeSidebar() {
  const connKeys = useStore((s) => s.connKeys);
  // Muda quando qualquer conexão ganha ou perde conversas.
  const dmCount = useStore(() => [...connRegistry.values()].reduce((n, c) => n + c.getState().dms.length, 0));
  const tab = useStore((s) => s.friendsTab);
  const friends = useStore((s) => s.friends);
  const online = useStore((s) => s.online);
  const all = Object.values(friends).sort((a, b) => plain(a.user.displayName).localeCompare(plain(b.user.displayName)));
  const incoming = all.filter((f) => f.status === 'incoming');
  const mates = all.filter((f) => f.status === 'friend');
  const shown = tab === 'online' ? mates.filter((f) => online[f.user.id]) : mates;
  const [reqCollapsed, toggleReq] = useCollapsed('friend-requests');
  const [dmsCollapsed, toggleDms] = useCollapsed('dms');
  const [savedFriendsCollapsed, toggleSavedFriends] = useCollapsed('friends');
  const phone = useLayout() === 'phone';
  // Celular: os amigos online ficam acima das conversas, sempre começando recolhidos (a escolha não fica
  // guardada); sem nenhuma conversa, ficam abertos.
  const [phoneFriendsCollapsed, setPhoneFriendsCollapsed] = useState(true);
  const friendsLocked = phone && dmCount === 0;
  const friendsCollapsed = phone ? !friendsLocked && phoneFriendsCollapsed : savedFriendsCollapsed;
  const toggleFriends = friendsLocked ? null : phone ? () => setPhoneFriendsCollapsed((v) => !v) : toggleSavedFriends;
  const friendsList = (
    <>
      <GroupHeader
        title={`${tab === 'online' ? 'Amigos online' : 'Amigos'} (${shown.length})`}
        collapsed={friendsCollapsed}
        onToggle={toggleFriends}
      />
      {!friendsCollapsed && shown.length === 0 && (
        <p className="home-empty-dm">{tab === 'online' ? 'Nenhum amigo online agora.' : 'Nenhum amigo ainda.'}</p>
      )}
      {!friendsCollapsed && shown.map((f) => (
        <FriendOrbRow key={f.user.id} entry={f} />
      ))}
    </>
  );
  return (
    <>
      <FriendTabs />
      <div className="channel-list home-list">
        {phone && mates.length === 0 && incoming.length === 0 && useStore.getState().me && <NoFriendsCard />}
        {incoming.length > 0 && (
          <>
            <GroupHeader title={`Pedidos de amizade (${incoming.length})`} collapsed={reqCollapsed} onToggle={toggleReq} />
            {!reqCollapsed && incoming.map((f) => (
              <RequestRow key={f.user.id} entry={f} />
            ))}
          </>
        )}
        {phone && friendsList}
        <GroupHeader title={`Conversas (${dmCount})`} collapsed={dmsCollapsed} onToggle={toggleDms}>
          <button
            className="grp-add"
            title="Nova conversa"
            aria-label="Nova conversa"
            onClick={() => useStore.getState().openModal({ type: 'newDm' })}
          >
            <Plus size={14} />
          </button>
        </GroupHeader>
        {dmCount === 0 && !dmsCollapsed && <p className="home-empty-dm">Suas conversas aparecem aqui.</p>}
        {connKeys.map((k) => (
          <ConnProvider key={k} conn={k}>
            <ConnDms collapsed={dmsCollapsed} />
          </ConnProvider>
        ))}
        <LanSection />
        <NearbySection />
        {!phone && friendsList}
      </div>
    </>
  );
}

// ---------- Página de amigos (Início sem conversa aberta) ----------

function FriendRow({ entry }) {
  const user = useUser(entry.user);
  const status = usePresence(user.id);
  const activity = useActivity(user.id);
  const { openDm, callUser, acceptFriend, removeFriend, openModal } = useStore.getState();
  const voiceMod = useStore(voiceOn);
  const label = {
    friend: activity || STATUS_INFO[{ on: 'online', away: 'away', busy: 'busy' }[status]]?.label || 'Offline',
    incoming: 'Pedido de amizade recebido',
    outgoing: 'Pedido de amizade enviado',
  }[entry.status];
  const act = (fn) => (e) => {
    e.stopPropagation();
    fn();
  };
  const userMenu = useUserMenu(user);
  return (
    <div className="friend-row" onClick={() => openProfile(user.id)} onContextMenu={userMenu.onContextMenu}>
      {userMenu.menu}
      <Avatar user={user} size={36} />
      <div className="friend-text">
        <b>
          <UserName user={user} />
        </b>
        <span>
          @{user.username} · {label}
        </span>
        {user.bio && <Bio user={user} />}
      </div>
      <div className="friend-actions">
        {entry.status === 'friend' && (
          <>
            <button className="gloss mini" title="Mensagem" aria-label="Mensagem" onClick={act(() => openDm(user.id))}>
              <MessageSquare size={16} />
            </button>
            {voiceMod && (
              <button className="gloss mini" title="Ligar" aria-label="Ligar" onClick={act(() => callUser(user.id))}>
                <Phone size={16} />
              </button>
            )}
            <button
              className="gloss mini danger-ico"
              title="Desfazer amizade"
              aria-label="Desfazer amizade"
              onClick={act(() =>
                openModal({
                  type: 'confirm',
                  title: `Desfazer amizade com ${plain(user.displayName)}?`,
                  text: '',
                  action: () => removeFriend(user.id),
                }),
              )}
            >
              <X size={16} />
            </button>
          </>
        )}
        {entry.status === 'incoming' && (
          <>
            <button className="go mini" title="Aceitar" aria-label="Aceitar" onClick={act(() => acceptFriend(user.id))}>
              <Check size={16} />
            </button>
            <button
              className="gloss mini danger-ico"
              title="Recusar"
              aria-label="Recusar"
              onClick={act(() => removeFriend(user.id))}
            >
              <X size={16} />
            </button>
          </>
        )}
        {entry.status === 'outgoing' && (
          <button
            className="gloss mini danger-ico"
            title="Cancelar pedido"
            aria-label="Cancelar pedido"
            onClick={act(() => removeFriend(user.id))}
          >
            <X size={16} />
          </button>
        )}
      </div>
    </div>
  );
}

/** Cartão de quem está na mesma rede (pelo servidor de comunidade). */
function NearbyCard({ peer }) {
  const user = useUser(peer.user);
  const { openDm, callUser } = useStore.getState();
  const Icon = DEVICE_ICON[peer.device] || Globe;
  return (
    <div className="friend-row" onClick={() => openProfile(user.id)}>
      <Avatar user={user} size={36} />
      <div className="friend-text">
        <b>
          <UserName user={user} />
        </b>
        <span>
          @{user.username} · <Icon size={12} /> {peer.device || 'Aparelho'} na sua rede
        </span>
        {user.bio && <Bio user={user} />}
      </div>
      <div className="friend-actions" onClick={(e) => e.stopPropagation()}>
        <button className="gloss mini" title="Mensagem" aria-label={`Mensagem para ${plain(user.displayName)}`} onClick={() => openDm(user.id)}>
          <MessageSquare size={16} />
        </button>
        <button className="gloss mini" title="Ligar" aria-label={`Ligar para ${plain(user.displayName)}`} onClick={() => callUser(user.id)}>
          <Phone size={16} />
        </button>
      </div>
    </div>
  );
}

/** Cartão de um perfil da rede local na página de amigos. */
function LanCard({ peer }) {
  const status = STATUS_INFO[peer.status]?.cls || 'on';
  return (
    <div className="friend-row" onClick={() => openLanDm(peer)}>
      <Avatar user={peer} size={36} status={status} />
      <div className="friend-text">
        <b>
          <UserName user={peer} /> <LanTag />
        </b>
        <span>
          @{peer.username} · {STATUS_INFO[peer.status]?.label || 'Online'} · {peer.nodeUrl.replace(/^https?:\/\//, '')}
        </span>
        {peer.hosting ? <Bio text={`Hospedando o servidor “${peer.hosting.name}”`} /> : peer.bio && <Bio user={peer} />}
      </div>
      <div className="friend-actions" onClick={(e) => e.stopPropagation()}>
        <button className="gloss mini" title="Mensagem" aria-label={`Mensagem para ${plain(peer.displayName)}`} onClick={() => openLanDm(peer)}>
          <MessageSquare size={16} />
        </button>
        <button
          className="gloss mini"
          title="Ligar"
          aria-label={`Ligar para ${plain(peer.displayName)}`}
          onClick={() => openLanDm(peer, { call: true })}
        >
          <Phone size={16} />
        </button>
        {peer.hosting && (
          <button className="go mini wide" title={`Entrar no servidor ${peer.hosting.name}`} onClick={() => joinHostedServer(peer)}>
            <LogIn size={14} /> Entrar
          </button>
        )}
      </div>
    </div>
  );
}

function AddFriend() {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const online = useStore((s) => Boolean(s.me));
  const guest = useStore((s) => Boolean(s.me?.guest));
  if (guest)
    return (
      <div className="add-friend">
        <h3>Adicionar amigo</h3>
        <GuestNotice text="Convidados não têm amigos, mas conversam no privado com quem está no servidor. Crie uma conta para adicionar amigos." />
      </div>
    );
  return (
    <div className="add-friend">
      <h3>Adicionar amigo</h3>
      <p>
        {online
          ? 'Você pode adicionar amigos pelo nome de usuário (o que vem depois do @).'
          : 'Amigos ficam no servidor de comunidade: conecte-se a um para adicionar alguém. Quem está na sua rede local aparece sozinho, sem precisar adicionar.'}
      </p>
      <form
        className={`add-friend-box${error ? ' error' : ''}`}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await useStore.getState().sendFriendRequest(name);
            setName('');
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <AtSign size={18} />
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="nome_de_usuario"
          aria-label="Nome de usuário"
          disabled={!online}
        />
        <button className="btn" disabled={busy || !name.trim() || !online}>
          Enviar pedido
        </button>
      </form>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

/** No app desktop: situação do servidor de comunidade (amigos e servidores moram nele). */
export function ServerNotice() {
  const status = useStore((s) => s.serverStatus);
  const url = useStore((s) => s.baseUrl);
  if (!isDesktop || status === 'online') return null;
  const host = url.replace(/^https?:\/\//, '');
  const text = {
    off: 'Sem servidor de comunidade.',
    connecting: `Conectando a ${host}…`,
    unreachable: `${host} não respondeu. Você está no modo local: conversas e chamadas com a rede local funcionam normalmente.`,
    login: `Entre na sua conta de ${host} para ver amigos e servidores.`,
    mismatch: `Seu perfil local não tem conta em ${host} com a mesma senha. Entre com a conta de lá (ou crie uma).`,
  }[status];
  return (
    <div className="no-guilds server-notice">
      <div>
        <b>
          <Server size={15} /> Servidor: {host}
        </b>
        <span>{text}</span>
      </div>
      {(status === 'login' || status === 'mismatch') && (
        <button className="btn" onClick={() => useStore.getState().openModal({ type: 'serverLogin' })}>
          <LogIn size={16} /> Entrar
        </button>
      )}
      <button className="btn secondary" onClick={() => useStore.getState().goHost()}>
        Configurar
      </button>
    </div>
  );
}

export function FriendsPage() {
  const tab = useStore((s) => s.friendsTab);
  const phone = useLayout() === 'phone';
  const friends = useStore((s) => s.friends);
  const online = useStore((s) => s.online);
  const noGuilds = useStore((s) => s.guilds.length === 0);
  const serverOnline = useStore((s) => Boolean(s.me));
  const guestMe = useStore((s) => Boolean(s.me?.guest));
  const lanPeers = useLanPeers();
  const all = Object.values(friends).sort((a, b) => plain(a.user.displayName).localeCompare(plain(b.user.displayName)));
  const list = {
    online: all.filter((f) => f.status === 'friend' && online[f.user.id]),
    all: all.filter((f) => f.status === 'friend'),
    pending: all.filter((f) => f.status !== 'friend'),
    add: [],
  }[tab];
  const empty = {
    online: 'Nenhum amigo online agora.',
    all: 'Você ainda não adicionou ninguém. Use a aba “Adicionar amigo” (o ícone com +).',
    pending: 'Nenhum pedido de amizade pendente.',
  }[tab];
  const title = { online: 'Amigos online', all: 'Todos os amigos', pending: 'Pedidos pendentes', add: 'Adicionar amigo' }[
    tab
  ];
  const showLan = lanPeers && (tab === 'online' || tab === 'all');
  const nearby = useNearby();
  const showNearby = useStore((s) => s.prefs.nearbyVisible !== false) && nearby.length > 0 && (tab === 'online' || tab === 'all');

  return (
    <main className="main glass">
      <header className="main-header">
        <UserRound size={20} className="head-ico" />
        <div className="head-text">
          <b>{title}</b>
          <span>Amigos, conversas e chamadas 1 a 1</span>
        </div>
        {phone && tab !== 'add' && <AddFriendButton label="Adicionar" />}
        <NotesButton />
      </header>
      <div className="friends-body">
        <ServerNotice />
        {guestMe && tab !== 'add' && <GuestNotice />}
        {serverOnline && noGuilds && tab !== 'add' && (
          <div className="no-guilds">
            <div>
              <b>Você ainda não está em nenhum servidor</b>
              <span>Crie um servidor para seus amigos ou entre com um convite.</span>
            </div>
            <button className="btn" onClick={() => useStore.getState().openModal({ type: 'guild' })}>
              <Plus size={18} /> Adicionar servidor
            </button>
          </div>
        )}
        {showLan && lanPeers.length > 0 && (
          <>
            <div className="section-title">
              <Wifi size={14} /> Na rede local
            </div>
            {lanPeers.map((p) => (
              <LanCard key={p.id} peer={p} />
            ))}
            {!showNearby && <div className="section-title">Amigos</div>}
          </>
        )}
        {showNearby && (
          <>
            <div className="section-title">
              <Wifi size={14} /> Na sua rede
            </div>
            {nearby.map((p) => (
              <NearbyCard key={p.peerId} peer={p} />
            ))}
            <div className="section-title">Amigos</div>
          </>
        )}
        {tab === 'add' ? (
          <AddFriend />
        ) : list.length === 0 ? (
          <div className="friends-empty">{empty}</div>
        ) : (
          list.map((f) => <FriendRow key={f.user.id} entry={f} />)
        )}
      </div>
    </main>
  );
}

// ---------- Conversa direta, como a janela do Messenger ----------

function PhotoCard({ user, label, onClick }) {
  const pic = <Avatar user={user} size={150} />;
  return (
    <div className="photo-card">
      {onClick ? (
        <button className="photo-btn" onClick={onClick} aria-label={`Ver perfil de ${plain(user.displayName)}`}>
          {pic}
        </button>
      ) : (
        pic
      )}
      <span>
        <FormattedText text={label} size={14} />
      </span>
    </div>
  );
}

export function DmView({ dmId, conn }) {
  return (
    <ConnProvider conn={conn}>
      <DmWindow dmId={dmId} />
    </ConnProvider>
  );
}

// Chamada na conversa privada: a divisa embaixo do palco muda a altura dele. Puxada até sobrar pouco
// espaço para a conversa, as mensagens e a caixa de escrever somem e o palco ocupa a janela toda.
const SPLIT_KEY = 'padospeak.dmCallSplit';
const CALL_MIN = 200; // altura mínima do palco
const CHAT_MIN = 200; // abaixo disso, a conversa sai
const HANDLE = 12; // altura da divisa

function useCallSplit(active) {
  const mainRef = useRef(null);
  const callRef = useRef(null);
  // Fração da altura disponível (do topo do palco ao fim da janela); null = o tamanho padrão.
  const [frac, setFrac] = useState(() => {
    const v = Number(storage.get(SPLIT_KEY));
    return v > 0 && v <= 1 ? v : null;
  });
  const [avail, setAvail] = useState(0);
  const drag = useRef(null);

  const measure = () => {
    const main = mainRef.current;
    const call = callRef.current;
    if (!main || !call) return 0;
    const pad = parseFloat(getComputedStyle(main).paddingBottom) || 0;
    const h = Math.max(0, main.getBoundingClientRect().bottom - pad - call.getBoundingClientRect().top - HANDLE);
    setAvail(h);
    return h;
  };
  useEffect(() => {
    if (!active || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(mainRef.current);
    measure();
    return () => ro.disconnect();
  }, [active]);

  const save = (v) => {
    setFrac(v);
    storage.set(SPLIT_KEY, v == null ? null : String(Math.round(v * 1000) / 1000));
  };
  const full = frac != null && avail > 0 && avail * (1 - frac) < CHAT_MIN;
  const height = frac != null && avail > 0 && !full ? Math.max(CALL_MIN, Math.round(avail * frac)) : null;

  const handleProps = {
    role: 'separator',
    'aria-orientation': 'horizontal',
    'aria-label': 'Altura da chamada',
    tabIndex: 0,
    title: full ? 'Arraste para cima para ver a conversa' : 'Arraste para mudar a altura da chamada (duplo clique volta ao padrão)',
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      const total = measure();
      if (!total) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      drag.current = { y: e.clientY, h: callRef.current.offsetHeight, total };
    },
    onPointerMove: (e) => {
      const d = drag.current;
      if (!d) return;
      const h = Math.min(d.total, Math.max(CALL_MIN, d.h + e.clientY - d.y));
      setFrac(h / d.total);
    },
    onPointerUp: () => {
      if (!drag.current) return;
      drag.current = null;
      setFrac((v) => {
        storage.set(SPLIT_KEY, v == null ? null : String(Math.round(v * 1000) / 1000));
        return v;
      });
    },
    onPointerCancel: () => (drag.current = null),
    onDoubleClick: () => save(null),
    onKeyDown: (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const total = measure();
      if (!total) return;
      const cur = full ? 1 : (callRef.current?.offsetHeight || CALL_MIN) / total;
      const step = e.key === 'ArrowUp' ? -0.05 : 0.05;
      save(Math.min(1, Math.max(CALL_MIN / total, cur + step)));
    },
  };
  return { mainRef, callRef, full, height, handleProps, reset: () => save(null) };
}

function DmWindow({ dmId }) {
  const useC = useConn();
  const conn = useConnKey();
  const dm = useC((s) => s.dms.find((d) => d.id === dmId));
  // Só o que esta janela usa da chamada: o snapshot inteiro muda a cada fala e a cada 2 s (estatísticas),
  // e re-renderizar a conversa toda por isso gasta processador à toa.
  const inCall = useC((s) => s.voice?.channelId === dmId);
  const alone = useC((s) => s.voice?.channelId === dmId && s.voice.peers.length === 0);
  const me = useC((s) => s.me);
  const recipient = useUser(dm?.recipient);
  const othersInCall = useC((s) => s.voiceStates[dmId]) || NOBODY;
  const phone = useLayout() === 'phone';
  const split = useCallSplit(inCall && !phone && Boolean(dm && me));
  if (!dm || !me)
    return (
      <main className="main glass">
        <div className="empty">Carregando conversa…</div>
      </main>
    );

  const channel = { id: dm.id, name: plain(recipient.displayName), guildId: null, dm: true, recipient };
  const { joinVoice, toggleCamera } = useC.getState();
  const voiceMod = useC(voiceOn);
  const ringing = !inCall && othersInCall.length > 0;

  return (
    <main ref={split.mainRef} className={`main glass dm-window${inCall && split.full ? ' call-full' : ''}`}>
      <div className="dm-actions">
        {phone && <MobileBack />}
        {!inCall && voiceMod && (
          <>
            <button
              className={`${ringing ? 'go' : 'gloss'} tool`}
              title={ringing ? 'Entrar na chamada' : 'Iniciar chamada de voz'}
              onClick={() => joinVoice(dmId)}
            >
              <Phone size={20} className={ringing ? '' : 'ico-green'} />
              {ringing ? 'Entrar' : 'Ligar'}
            </button>
            <button
              className="gloss tool"
              title="Iniciar chamada de vídeo"
              onClick={async () => {
                await joinVoice(dmId);
                if (useC.getState().voice?.channelId === dmId) toggleCamera();
              }}
            >
              <Video size={20} className="ico-blue" />
              Vídeo
            </button>
          </>
        )}
        {inCall && conn === 'server' && <InviteButton className="gloss tool" label />}
        <button className="gloss tool" title="Ver perfil" onClick={() => openProfile(recipient.id, conn)}>
          <UserRound size={20} className="ico-purple" />
          Perfil
        </button>
        <ChatMenus channel={channel} canPin align="left" />
        {ringing && (
          <span className="dm-ringing">
            <Phone size={14} /> <UserName user={recipient} /> está numa chamada com você.
          </span>
        )}
      </div>
      {inCall && (
        <div ref={split.callRef} className="dm-call" style={split.height ? { height: split.height } : undefined}>
          <VoiceView channel={channel} />
          {alone && <div className="dm-calling">
              Chamando <UserName user={recipient} />…
            </div>}
          <PendingInvites />
        </div>
      )}
      {inCall && !phone && (
        <div className="dm-split" {...split.handleProps}>
          <span className="grip" />
          {split.full && (
            <button
              className="gloss dm-split-show"
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={split.reset}
            >
              <MessageSquareText size={14} /> Mostrar conversa
            </button>
          )}
        </div>
      )}
      <div className="dm-grid">
        <ChatView channel={channel} variant="dm" />
        <div className="dm-photos">
          <PhotoCard user={recipient} label={recipient.displayName} onClick={() => openProfile(recipient.id, conn)} />
          <PhotoCard user={me} label="Você" />
        </div>
      </div>
    </main>
  );
}
