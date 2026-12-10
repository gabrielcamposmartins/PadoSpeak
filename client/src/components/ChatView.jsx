import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Hash,
  Pencil,
  Trash2,
  Send,
  PenLine,
  Vibrate,
  PhoneMissed,
  Sticker,
  CornerUpLeft,
  Paperclip,
  X,
  SmilePlus,
  Camera,
  Mic,
  Check,
  CheckCheck,
  Eye,
  EyeOff,
  LoaderCircle,
  Pin,
  PinOff,
  Star,
  ChartBar,
  Slash,
} from 'lucide-react';
import { useStore, sendSticker, sendFile, sendVoice, usePerms, parsePoll, MISSED_CALL, useStickerHome } from '../store.js';
import { parseSlash, parseChain, lastSlashToken, slashSuggestions, resolveEmote, unescapeSlash, findSticker, referenceNumbers } from '../lib/slash.js';
import { FileView, UploadList, parseFile, parseVoice, isBlockedFile, VoiceNote, ExpiresTag } from './Files.jsx';
import { StickerPicker, MessageSticker, parseSticker } from './Stickers.jsx';
import FormatTools from './FormatTools.jsx';
import RichInput from './RichInput.jsx';
import { DictateButton } from './Transcribe.jsx';
import { AttachTray, oversized, CAPTION_MAX, CameraCapture, VoiceRecorder, requestMic, fromPhoneCamera } from './Compose.jsx';
import AttachSheet from './AttachSheet.jsx';
import { PollView } from './Polls.jsx';
import { addRecent } from '../lib/recent.js';
import { magicOf, playMagic } from '../lib/magic.js';
import { useConn, useConnKey } from './conn.jsx';
import Avatar, { UserName, Orb, usePresence, useUser, colorClass, colorStyle } from './Avatar.jsx';
import { RichText, FormattedText, plain, EmojiText, EmojiPicker, Floating, EMOTES, Emote, mentionsUser } from './Emotes.jsx';
import { useLayout, isTouch, isAndroid } from '../lib/layout.js';
import { isAndroidApp } from '../lib/env.js';

/** Abre o perfil de alguém desta conexão (servidor ou PC da rede). */
function useOpenProfile() {
  const conn = useConnKey();
  return (userId) => useStore.getState().openModal({ type: 'profile', userId, conn });
}

const GROUP_MS = 5 * 60 * 1000;
/** Celular: quanto arrastar a mensagem para a direita até soltar responder a ela. */
const SWIPE_REPLY_PX = 64;
/** Computador, carregando a conversa: largura (%) das linhas de cada mensagem "fantasma". */
const SKELETON = [[62, 38], [45], [70, 55, 30], [40], [58, 26]];
const EMPTY = [];
const NOBODY = { id: null };
const MAX = 4000;
/** Mensagens desenhadas de uma vez; as de antes aparecem ao rolar para cima (conversa grande continua leve). */
const WINDOW = 150;
/** Quantas a mais aparecem cada vez que se chega no alto. */
const WINDOW_STEP = 100;

const hhmm = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Rótulo do separador de dia: HOJE, ONTEM ou a data. */
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'HOJE';
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'ONTEM';
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase();
}

/** Aviso local na conversa: "Fulano chamou a sua atenção!" */
function Notice({ n, dm, name }) {
  let text;
  if (n.kind === 'nudge-in') text = <><UserName user={n.author} className="author" /> chamou a sua atenção!</>;
  else if (dm && n.delivered) text = <>Você chamou a atenção de <FormattedText text={name} />.</>;
  else if (dm) text = <><FormattedText text={name} /> não está aceitando chamar atenção agora.</>;
  else if (n.delivered) text = `Você chamou a atenção de ${n.delivered} ${n.delivered === 1 ? 'pessoa' : 'pessoas'} aqui.`;
  else text = 'Você chamou a atenção, mas ninguém aqui está recebendo agora.';
  return (
    <div className="chat-notice nudge" role="status">
      <Vibrate size={14} />
      <span>{text}</span>
      <span className="time">{hhmm(n.createdAt)}</span>
    </div>
  );
}

/** Aviso de chamada 1 a 1 não atendida: "Você ligou para Ana" / "Chamada não atendida de Ana". */
function CallNotice({ m, me, name }) {
  const mine = m.author.id === me.id;
  return (
    <div className="chat-notice call" role="status">
      <PhoneMissed size={14} />
      <span>
        {mine ? (
          <>
            Você ligou para <FormattedText text={name} />.
          </>
        ) : (
          <>
            Chamada não atendida de <UserName user={m.author} className="author" />.
          </>
        )}
      </span>
      <span className="time">{hhmm(m.createdAt)}</span>
    </div>
  );
}

/** Reações rápidas: as 3 que eu mais uso (contadas neste aparelho); sem histórico, coração, risada e surpresa. */
const QUICK_DEFAULT = ['(L)', ':D', ':O'];
function quickReactions(use = {}) {
  const top = Object.entries(use)
    .sort((a, b) => b[1] - a[1])
    .map(([code]) => code);
  return [...new Set([...top, ...QUICK_DEFAULT])].slice(0, 3);
}
const emoteName = (code) => EMOTES.find((e) => e.code === code)?.name || code;
/** Conta uma reação minha (guarda as 20 mais usadas). */
function countReaction(code) {
  const st = useStore.getState();
  const use = { ...(st.prefs.reactionUse || {}) };
  use[code] = (use[code] || 0) + 1;
  st.setAppearance({ reactionUse: Object.fromEntries(Object.entries(use).sort((a, b) => b[1] - a[1]).slice(0, 20)) });
}

/** Barra acima da caixa de texto: formatação, cor, emoticons, arquivos, stickers, enquete (só nos canais de
 * servidor: `onPoll`) e chamar atenção. */
function ComposerTools({ inputRef, text, setText, channelId, target, onFiles, onSticker, onCamera, onPoll }) {
  const phone = useLayout() === 'phone';
  const [sheet, setSheet] = useState(false); // celular: menu rápido do clipe (recentes, galeria, câmera, arquivos)
  // Celular: o "Chamar atenção" ocupa o resto da linha; o nome encolhe conforme o espaço.
  const nudgeRef = useRef(null);
  const [nudgeFit, setNudgeFit] = useState('full'); // full | short | icon
  useLayoutEffect(() => {
    const el = nudgeRef.current;
    if (!phone || !el || typeof ResizeObserver === 'undefined') return setNudgeFit('full');
    const ro = new ResizeObserver(([entry]) => {
      // O espaço que cada nome pede cresce com a letra (tamanho da fonte escolhido e botões do celular).
      const w = entry.contentRect.width;
      const fs = parseFloat(getComputedStyle(el).fontSize) || 12;
      setNudgeFit(w >= fs * 11 ? 'full' : w >= fs * 7 ? 'short' : 'icon');
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [phone]);
  const [open, setOpen] = useState(false);
  const useC = useConn();
  const stickerBtn = useRef(null);
  const fileInput = useRef(null);
  return (
    <FormatTools inputRef={inputRef} phone={phone}>
      <button
        type="button"
        className="gloss tool-sq"
        title="Enviar arquivo (imagem, vídeo, texto, .zip…)"
        aria-label="Enviar arquivo"
        aria-haspopup={phone ? 'dialog' : undefined}
        onClick={() => (phone ? setSheet(true) : fileInput.current?.click())}
      >
        <Paperclip size={15} className="ico-blue" />
      </button>
      {sheet && <AttachSheet target={target} onFiles={onFiles} onCamera={onCamera} onClose={() => setSheet(false)} />}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onFiles([...e.target.files]);
          e.target.value = '';
        }}
      />
      <span className="tool-wrap">
        <button
          ref={stickerBtn}
          type="button"
          className={`gloss tool-sq${open ? ' pressed' : ''}`}
          title="Stickers"
          aria-label="Stickers"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Sticker size={15} className="ico-purple" />
        </button>
        {open && (
          <StickerPicker
            anchorRef={stickerBtn}
            onClose={() => setOpen(false)}
            onPick={(st) => {
              setOpen(false);
              onSticker(st);
            }}
          />
        )}
      </span>
      {onPoll && (
        <button type="button" className="gloss tool-sq" title="Criar enquete" aria-label="Criar enquete" aria-haspopup="dialog" onClick={onPoll}>
          <ChartBar size={15} className="ico-green" />
        </button>
      )}
      <button
        ref={nudgeRef}
        type="button"
        className="gloss tool-nudge"
        data-fit={nudgeFit}
        title="Chamar atenção: faz a janela de quem está aqui tremer (até 3 vezes por minuto)"
        aria-label="Chamar atenção"
        onClick={() => useC.getState().sendNudge(channelId)}
      >
        <Vibrate size={15} />
        {nudgeFit !== 'icon' && <span className="tool-label">{nudgeFit === 'short' ? 'Atenção' : 'Chamar atenção'}</span>}
      </button>
    </FormatTools>
  );
}

/** Trecho da mensagem respondida, acima da resposta; clicar leva até ela. */
function ReplyQuote({ m }) {
  if (!m.reply)
    return (
      <div className="reply-quote gone">
        <CornerUpLeft size={13} /> Mensagem original apagada
      </div>
    );
  const jump = () => {
    const el = document.getElementById(`msg-${m.reply.id}`);
    if (!el) return useStore.getState().notify('A mensagem original é mais antiga: carregue as anteriores para vê-la.', 'info');
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
  };
  return (
    <button type="button" className="reply-quote" onClick={jump} title="Ir para a mensagem respondida">
      <CornerUpLeft size={13} />
      <b>{m.reply.authorName}</b>
      <span>{m.reply.preview}</span>
    </button>
  );
}

/** Reações embaixo da mensagem: clicar numa soma/tira a sua; o "+" escolhe outra. */
function Reactions({ m, me, onPick }) {
  const useC = useConn();
  const users = useC((s) => s.users);
  const friends = useC((s) => s.friends);
  const members = useC((s) => s.guildData[s.currentGuildId]?.members);
  const addBtn = useRef(null);
  const [open, setOpen] = useState(false);
  if (!m.reactions?.length) return null;
  const nameOf = (id) => {
    if (id === me.id) return 'Você';
    const u = users[id] || friends[id]?.user || members?.find((x) => x.id === id) || (m.author.id === id ? m.author : null);
    return u ? plain(u.displayName) || u.username : 'alguém';
  };
  return (
    <div className="reactions">
      {m.reactions.map((r) => {
        const mine = r.users.includes(me.id);
        return (
          <button
            key={r.emoji}
            type="button"
            className={`reaction${mine ? ' mine' : ''}`}
            aria-pressed={mine}
            title={`${r.users.map(nameOf).join(', ')} reagiu com ${r.emoji}`}
            onClick={() => {
              if (!mine) countReaction(r.emoji);
              useC.getState().reactMessage(m.id, r.emoji, !mine);
            }}
          >
            <EmojiText text={r.emoji} size={16} />
            <span>{r.users.length}</span>
          </button>
        );
      })}
      <button ref={addBtn} type="button" className="reaction add" title="Reagir" aria-label="Reagir" onClick={() => setOpen(!open)}>
        <SmilePlus size={14} />
      </button>
      {open && (
        <EmojiPicker
          anchorRef={addBtn}
          onClose={() => setOpen(false)}
          onPick={(code) => {
            setOpen(false);
            onPick(code);
          }}
        />
      )}
    </div>
  );
}

/**
 * Vistos das minhas mensagens: ✓ enviada, ✓✓ recebida, olho quando alguém viu. Num canal de
 * servidor, clicar no olho mostra quem viu.
 */
function Receipt({ state, viewers, guild }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  if (state === 'read')
    return (
      <span className="tool-wrap receipt-wrap">
        <button
          ref={ref}
          type="button"
          className="receipt read"
          title={guild ? 'Ver quem visualizou' : 'Visualizada'}
          aria-label={guild ? `Visualizada por ${viewers.length}` : 'Visualizada'}
          onClick={(e) => {
            e.stopPropagation();
            if (guild) setOpen(!open);
          }}
        >
          <Eye size={13} />
          {guild && viewers.length > 1 && <small>{viewers.length}</small>}
        </button>
        {open && (
          <Floating anchorRef={ref} onClose={() => setOpen(false)} align="right" className="seen-pop" role="dialog" aria-label="Quem visualizou">
            <div className="popover-title">Visualizada por</div>
            {viewers.map((v) => (
              <div className="seen-row" key={v.user.id}>
                <Avatar user={v.user} size={22} frame={false} />
                <UserName user={v.user} />
                <small>{hhmm(v.at)}</small>
              </div>
            ))}
          </Floating>
        )}
      </span>
    );
  return (
    <span className={`receipt ${state}`} title={state === 'delivered' ? 'Recebida' : 'Enviada'} aria-label={state === 'delivered' ? 'Recebida' : 'Enviada'}>
      {state === 'delivered' ? <CheckCheck size={13} /> : <Check size={13} />}
    </span>
  );
}

/** Cor padrão das mensagens: a da pessoa e/ou a do servidor, conforme o servidor escolheu. */
function messageColor(author, guild) {
  const mine = /^#[0-9a-f]{6}$/i.test(author?.messageColor || '') ? author.messageColor : null;
  if (!guild) return mine;
  const server = /^#[0-9a-f]{6}$/i.test(guild.msgColor || '') ? guild.msgColor : null;
  if (guild.msgColorMode === 'server') return server || mine;
  if (guild.msgColorMode === 'user_first') return mine || server;
  return mine;
}

function MessageRow({ m, head, canEdit: canEditText, canDelete, canPin, onReply, me, receipt, color, guildId, num }) {
  const sticker = parseSticker(m.content);
  const parsedFile = !sticker && parseFile(m.content);
  const voice = !sticker && !parsedFile && parseVoice(m.content);
  const poll = !sticker && !parsedFile && !voice && (m.poll || parsePoll(m.content));
  const caption = sticker?.caption || parsedFile?.caption || '';
  const canEdit = canEditText && !sticker && !parsedFile && !voice && !poll;
  // Mensagem de outra pessoa que fala comigo (@meu_usuario ou @everyone): fica destacada.
  const mentionsMe = m.author?.id !== me?.id && mentionsUser(plain(m.content), me?.username);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.content);
  const useC = useConn();
  const openProfile = useOpenProfile();
  const { editMessage, deleteMessage, setMark } = useC.getState();
  // Foto/vídeo que eu marquei como NSFW (só para mim) aparece borrado como os marcados por quem enviou.
  const nsfwMine = useC((s) => Boolean(s.marks.nsfw[m.id]));
  // Favorita: só eu vejo (no menu da estrela, no alto da conversa).
  const starred = useC((s) => Boolean(s.marks.star?.[m.id]));
  const file = parsedFile && (nsfwMine && !parsedFile.nsfw ? { ...parsedFile, nsfw: true } : parsedFile);
  const canMarkNsfw = parsedFile && !parsedFile.nsfw && /^(image|video)\//.test(parsedFile.mime);
  const mine = m.author.id === me.id;
  const { openModal } = useStore.getState();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const reactBtn = useRef(null);
  const reactionUse = useStore((s) => s.prefs.reactionUse);
  const quick = quickReactions(reactionUse);
  const reacted = (code) => Boolean(m.reactions?.find((r) => r.emoji === code)?.users.includes(me.id));
  const react = (code) => {
    const mine = reacted(code);
    if (!mine) countReaction(code);
    useC.getState().reactMessage(m.id, code, !mine);
  };
  const rowRef = useRef(null);
  const press = useRef(null);
  const hasTools = true; // responder vale para todas as mensagens
  // Toque: segurar a mensagem mostra "editar" e "excluir"; tocar fora esconde.
  useEffect(() => {
    if (!toolsOpen) return;
    const close = (e) => !rowRef.current?.contains(e.target) && setToolsOpen(false);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [toolsOpen]);
  // Toque: arrastar a mensagem para a direita (e soltar depois da seta) responde a ela.
  const swipe = useRef(null); // { x, y, dx, on, armed }
  const held = useRef(false); // o toque atual já abriu a barra (segurou)
  const endSwipe = () => {
    const sw = swipe.current;
    swipe.current = null;
    const el = rowRef.current;
    if (!sw?.on || !el) return;
    el.style.transition = 'transform 0.18s ease-out';
    el.style.transform = '';
    el.style.removeProperty('--swipe');
    el.classList.remove('swiping', 'swipe-armed');
    setTimeout(() => el && (el.style.transition = ''), 200);
    if (sw.armed) onReply(m);
  };
  const longPress =
    isTouch && hasTools
      ? {
          onTouchStart: (e) => {
            held.current = false;
            // Editando: o toque é da caixa de texto (cursor, seleção, colar).
            if (editing) return (swipe.current = null);
            const t = e.touches[0];
            swipe.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, dx: 0, on: false, armed: false } : null;
            press.current = setTimeout(() => {
              held.current = true;
              setToolsOpen(true);
              navigator.vibrate?.(12);
            }, 450);
          },
          onTouchEnd: (e) => {
            clearTimeout(press.current);
            // Soltar depois de segurar não vira toque: a barra aparece embaixo do dedo, e o clique caía num
            // botão dela (uma reação) e fechava a barra antes de dar para tocar em "Editar".
            if (held.current) e.preventDefault();
            held.current = false;
            endSwipe();
          },
          onTouchCancel: () => {
            clearTimeout(press.current);
            if (swipe.current) swipe.current.armed = false;
            endSwipe();
          },
          onTouchMove: (e) => {
            clearTimeout(press.current);
            const sw = swipe.current;
            const el = rowRef.current;
            if (!sw || !el) return;
            const t = e.touches[0];
            const dx = t.clientX - sw.x;
            const dy = t.clientY - sw.y;
            if (!sw.on) {
              // Rolando a conversa (ou arrastando para a esquerda): não é resposta.
              if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) return (swipe.current = null);
              if (dx < 12 || dx < Math.abs(dy) * 1.5) return;
              sw.on = true;
              el.classList.add('swiping');
            }
            sw.dx = Math.max(0, Math.min(dx - 12, SWIPE_REPLY_PX * 1.5));
            el.style.transform = `translateX(${sw.dx}px)`;
            el.style.setProperty('--swipe', Math.min(1, sw.dx / SWIPE_REPLY_PX).toFixed(2));
            const armed = sw.dx >= SWIPE_REPLY_PX;
            if (armed !== sw.armed) {
              sw.armed = armed;
              el.classList.toggle('swipe-armed', armed);
              if (armed) navigator.vibrate?.(10);
            }
          },
          onContextMenu: (e) => !editing && e.preventDefault(),
        }
      : {};

  const save = () => {
    const c = draft.trim();
    if (c && c !== m.content) editMessage(m.id, c);
    setEditing(false);
  };

  return (
    <div
      ref={rowRef}
      id={`msg-${m.id}`}
      className={`msg${head ? ' head' : ''}${toolsOpen ? ' tools-open' : ''}${mentionsMe ? ' mentioned' : ''}`}
      {...longPress}
    >
      {num != null && (
        <span className="msg-num" title={`Mensagem ${num} (use nos comandos: /r ${num}, /f ${num}…)`}>
          {num}
        </span>
      )}
      {isTouch && (
        <span className="swipe-reply" aria-hidden="true">
          <CornerUpLeft size={16} />
        </span>
      )}
      {/* A fotinha de quem escreveu, nos canais e nas conversas privadas. */}
      <div className="msg-pic">
        {head && <Avatar user={m.author} size={30} guildId={guildId} onClick={() => openProfile(m.author.id)} />}
      </div>
      <div className="body">
        {m.replyTo && <ReplyQuote m={m} />}
        {head && (
          <div className="meta">
            <span className="say">
              <UserName user={m.author} className="author" onClick={() => openProfile(m.author.id)} /> diz:
            </span>
            <span className="time">{hhmm(m.createdAt)}</span>
          </div>
        )}
        {editing ? (
          <div className="edit-box">
            <RichInput
              autoFocus
              multiline
              rows={Math.min(8, draft.split('\n').length)}
              maxLength={MAX}
              aria-label="Editar a mensagem"
              value={draft}
              onChange={setDraft}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  save();
                } else if (e.key === 'Escape') setEditing(false);
              }}
            />
            {isTouch ? (
              // Celular: não há Esc, e o Enter do teclado pode ser a quebra de linha.
              <div className="edit-actions">
                <DictateButton className="gloss compose-ico" onText={(t) => setDraft((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')} ${t}` : t))} />
                <button type="button" className="btn secondary" onClick={() => setEditing(false)}>
                  Cancelar
                </button>
                <button type="button" className="btn" onClick={save}>
                  Salvar
                </button>
              </div>
            ) : (
              <div className="edit-hint">
                <DictateButton className="gloss compose-ico" onText={(t) => setDraft((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')} ${t}` : t))} />
                <small>Esc para cancelar · Enter para salvar</small>
              </div>
            )}
          </div>
        ) : (
          <div className="content" title={head ? undefined : hhmm(m.createdAt)}>
            {sticker ? (
              <MessageSticker sticker={sticker} />
            ) : file ? (
              <FileView file={file} />
            ) : voice ? (
              <VoiceNote voice={voice} />
            ) : poll ? (
              <PollView m={m} me={me} canEnd={canDelete} />
            ) : color ? (
              <span className="tc msg-color" style={{ '--tc': color }}>
                <RichText text={m.content} me={me?.username} />
              </span>
            ) : (
              <RichText text={m.content} me={me?.username} />
            )}
            {caption && (
              <div className={`caption${color ? ' tc msg-color' : ''}`} style={color ? { '--tc': color } : undefined}>
                <RichText text={caption} me={me?.username} />
              </div>
            )}
            {m.editedAt && <span className="edited">(editado)</span>}
            {m.pinned && (
              <span className="msg-flag pinned" title="Fixada: está no menu do alfinete para todos">
                <Pin size={11} /> fixada
              </span>
            )}
            {starred && (
              <span className="msg-flag starred" title="Favorita (só você vê)">
                <Star size={11} fill="currentColor" />
              </span>
            )}
            {m.expiresAt && <ExpiresTag at={m.expiresAt} />}
            {receipt && <Receipt {...receipt} />}
          </div>
        )}
        <Reactions m={m} me={me} onPick={react} />
      </div>
      {!editing && (
        <div className="tools">
          {quick.map((code) => (
            <button
              key={code}
              type="button"
              className={`icon-btn quick-react${reacted(code) ? ' on' : ''}`}
              title={reacted(code) ? `Tirar a reação ${emoteName(code)}` : `Reagir com ${emoteName(code)}`}
              aria-label={reacted(code) ? `Tirar a reação ${emoteName(code)}` : `Reagir com ${emoteName(code)}`}
              aria-pressed={reacted(code)}
              onClick={() => {
                setToolsOpen(false);
                react(code);
              }}
            >
              <EmojiText text={code} size={17} />
            </button>
          ))}
          <span className="tools-sep" aria-hidden="true" />
          <button
            ref={reactBtn}
            className="icon-btn"
            title="Reagir"
            aria-label="Reagir"
            onClick={() => setPicking((v) => !v)}
          >
            <SmilePlus size={14} />
          </button>
          {picking && (
            <EmojiPicker
              anchorRef={reactBtn}
              align="right"
              onClose={() => setPicking(false)}
              onPick={(code) => {
                setPicking(false);
                setToolsOpen(false);
                react(code);
              }}
            />
          )}
          <button
            className="icon-btn"
            title="Responder"
            aria-label="Responder"
            onClick={() => {
              setToolsOpen(false);
              onReply(m);
            }}
          >
            <CornerUpLeft size={14} />
          </button>
          <button
            className={`icon-btn star-btn${starred ? ' on' : ''}`}
            title={starred ? 'Tirar das favoritas' : 'Favoritar (só você vê, no menu da estrela)'}
            aria-label={starred ? 'Tirar das favoritas' : 'Favoritar'}
            aria-pressed={starred}
            onClick={() => {
              setToolsOpen(false);
              setMark('star', m.id, !starred);
            }}
          >
            <Star size={14} fill={starred ? 'currentColor' : 'none'} />
          </button>
          {canPin && (
            <button
              className={`icon-btn${m.pinned ? ' on' : ''}`}
              title={m.pinned ? 'Desafixar' : 'Fixar para todos (fica no menu do alfinete)'}
              aria-label={m.pinned ? 'Desafixar' : 'Fixar'}
              aria-pressed={Boolean(m.pinned)}
              onClick={() => {
                setToolsOpen(false);
                useC.getState().setPin(m.id, !m.pinned);
              }}
            >
              {m.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
          )}
          {canEdit && (
            <button
              className="icon-btn"
              title="Editar"
              onClick={() => (setDraft(m.content), setEditing(true), setToolsOpen(false))}
            >
              <Pencil size={14} />
            </button>
          )}
          {canMarkNsfw && (
            <button
              className={`icon-btn nsfw-mark${nsfwMine ? ' on' : ''}`}
              title={nsfwMine ? 'Tirar a marca NSFW (só para você)' : 'Marcar como NSFW: fica borrado só para você'}
              aria-label={nsfwMine ? 'Tirar a marca NSFW' : 'Marcar como NSFW para mim'}
              aria-pressed={nsfwMine}
              onClick={() => {
                setToolsOpen(false);
                setMark('nsfw', m.id, !nsfwMine);
              }}
            >
              NSFW
            </button>
          )}
          {!mine && (
            <button
              className="icon-btn"
              title="Excluir para mim"
              aria-label="Excluir para mim"
              onClick={(e) => {
                setToolsOpen(false);
                if (e.shiftKey) return setMark('hidden', m.id, true);
                openModal({
                  type: 'confirm',
                  title: 'Excluir para você?',
                  text: 'A mensagem some só para você, em todos os seus aparelhos; as outras pessoas continuam vendo. Dica: segure Shift ao clicar para excluir sem confirmar.',
                  action: () => setMark('hidden', m.id, true),
                });
              }}
            >
              <EyeOff size={14} />
            </button>
          )}
          {canDelete && (
            <button
              className="icon-btn danger"
              title={mine ? 'Excluir' : 'Excluir para todos'}
              onClick={(e) =>
                e.shiftKey
                  ? deleteMessage(m.id)
                  : openModal({
                      type: 'confirm',
                      title: mine ? 'Excluir mensagem?' : 'Excluir para todos?',
                      text: 'Dica: segure Shift ao clicar para excluir sem confirmar.',
                      action: () => deleteMessage(m.id),
                    })
              }
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DmHeader({ recipient }) {
  const user = useUser(recipient);
  const status = usePresence(user.id);
  const openProfile = useOpenProfile();
  return (
    <div className="panel-head to-line">
      <span className="to-label">Para:</span>
      <button className="to-name" onClick={() => openProfile(user.id)}>
        <UserName user={user} />
      </button>
      <Orb status={status} />
      {user.lan && <span className="lan-tag">LAN</span>}
      {user.bio && (
        <span className={colorClass(user.bioColor, 'pm')} style={colorStyle(user.bioColor)}>
          <FormattedText text={user.bio} size={14} />
        </span>
      )}
    </div>
  );
}

/**
 * Cada mensagem só se desenha de novo quando ela (ou o que muda nela) muda: digitar na caixa redesenha a
 * conversa, e com milhares de mensagens cada letra ficava lenta. `onReply` é sempre a mesma função.
 */
const receiptKey = (r) => (r ? `${r.state}|${(r.viewers || []).map((v) => `${v.user.id}:${v.at}:${v.user.displayName}`).join(',')}` : '');
const sameMessage = (a, b) =>
  a.m === b.m &&
  a.head === b.head &&
  a.canEdit === b.canEdit &&
  a.canDelete === b.canDelete &&
  a.canPin === b.canPin &&
  a.me === b.me &&
  a.color === b.color &&
  a.guildId === b.guildId &&
  a.num === b.num &&
  receiptKey(a.receipt) === receiptKey(b.receipt);
const Message = memo(MessageRow, sameMessage);

/**
 * Conversa de um canal de texto ou de uma DM.
 * `variant="dm"`: painéis separados (mensagens / escrita), sem fotos nas mensagens, como a janela do Messenger.
 */
export default function ChatView({ channel, variant = 'channel' }) {
  const phone = useLayout() === 'phone';
  const [fmtOpen, setFmtOpen] = useState(false);
  const aaBtn = phone && (
    <button
      type="button"
      className={`gloss aa-btn${fmtOpen ? ' pressed' : ''}`}
      aria-label="Formatação, emoticons e stickers"
      aria-expanded={fmtOpen}
      onClick={() => setFmtOpen((v) => !v)}
    >
      Aa
    </button>
  );
  const showTools = !phone || fmtOpen;
  const useC = useConn();
  const allMessages = useC((s) => s.messages[channel.id]) || EMPTY;
  const hiddenForMe = useC((s) => s.marks.hidden);
  const messages = useMemo(() => allMessages.filter((m) => !hiddenForMe[m.id]), [allMessages, hiddenForMe]);
  // Número de cada mensagem (1 = a mais antiga carregada; avisos e chamadas perdidas não contam): aparece no
  // começo da linha com "Numerar as mensagens" e é o dos comandos (/r 12, /f 12…).
  const lineNumbers = useStore((s) => Boolean(s.prefs.lineNumbers));
  // "real": 1 = a mais antiga carregada; "ref": a última (enviada ou recebida) é a 0, crescendo para cima
  // (lib/slash.js `referenceNumbers`). Enquanto um comando é digitado, a 0 fica sendo a última de quando ele
  // começou (`refAnchor`, logo abaixo da caixa de texto).
  const lineMode = useStore((s) => (s.prefs.lineNumberMode === 'ref' ? 'ref' : 'real'));
  const numbered = useMemo(() => messages.filter((m) => !m.notice && m.content !== MISSED_CALL), [messages]);
  const [refAnchor, setRefAnchor] = useState(null);
  const numOf = useMemo(
    () =>
      lineMode === 'ref'
        ? referenceNumbers(
            numbered.map((m) => m.id),
            refAnchor,
          )
        : new Map(numbered.map((m, i) => [m.id, i + 1])),
    [numbered, lineMode, refAnchor],
  );
  const msgOfNum = useMemo(() => {
    const byId = new Map(numbered.map((m) => [m.id, m]));
    return new Map([...numOf].map(([id, n]) => [n, byId.get(id)]));
  }, [numOf, numbered]);
  const loaded = useC((s) => channel.id in s.messages);
  const loadFailed = useC((s) => Boolean(s.loadFailed[channel.id]));
  const hasMore = useC((s) => s.hasMore[channel.id]);
  const typing = useC((s) => s.typing[channel.id]);
  const me = useC((s) => s.me) || NOBODY;
  const perms = usePerms(useC, channel.guildId);
  const isAdmin = perms.admin;
  // Nas conversas privadas os dois fixam; nos servidores, quem tem a permissão.
  const canPin = !channel.guildId || perms.pin;
  const users = useC((s) => s.users);
  const reads = useC((s) => s.reads[channel.id]);
  const guild = useC((s) => (channel.guildId ? s.guilds.find((g) => g.id === channel.guildId) : null));
  const members = useC((s) => (channel.guildId ? s.guildData[channel.guildId]?.members : null));
  const receiptPrefs = useStore((s) => s.prefs.receipts) || {};
  const showReceipts = receiptPrefs.show !== false;
  // Quem não manda confirmação de leitura também não vê a dos outros (como no WhatsApp).
  const seeReads = receiptPrefs.sendRead !== false;
  /** Estado de uma mensagem minha: sent | delivered | read (com quem viu). */
  const receiptOf = (m) => {
    if (!showReceipts || m.author.id !== me.id) return null;
    const others = Object.entries(reads || {}).filter(([id]) => id !== me.id);
    const viewers = seeReads
      ? others
          .filter(([, r]) => r.readAt >= m.createdAt)
          .map(([id, r]) => ({
            at: r.readAt,
            user: users[id] || members?.find((x) => x.id === id) || (channel.recipient?.id === id ? channel.recipient : { id, displayName: 'alguém', username: '' }),
          }))
      : [];
    if (viewers.length) return { state: 'read', viewers, guild: Boolean(channel.guildId) };
    if (others.some(([, r]) => r.deliveredAt >= m.createdAt)) return { state: 'delivered' };
    return { state: 'sent' };
  };
  const [text, setText] = useState('');
  const [reply, setReply] = useState(null); // mensagem sendo respondida
  const [uploads, setUploads] = useState([]); // arquivos sendo enviados
  const [dragging, setDragging] = useState(false);
  const [attach, setAttach] = useState([]); // anexos esperando o envio (arquivos e sticker), acima da caixa
  // Marca (ou desmarca) um anexo como NSFW antes de enviar: chega borrado para todos, no privado e nos canais.
  const toggleNsfw = (i) => setAttach((a) => a.map((it, j) => (j === i ? { ...it, nsfw: !it.nsfw } : it)));
  const [camera, setCamera] = useState(false);
  const cameraInput = useRef(null);
  // iPhone, iPad e o app do Android: a câmera do próprio aparelho (com o zoom, o flash e a tela cheia dele).
  // No navegador do Android o seletor do sistema abria a galeria em vez da câmera, então lá (e no
  // computador) é a câmera do PadoSpeak; o app do Android abre a câmera do celular direto (MainActivity.kt).
  const nativeCamera = isTouch && (!isAndroid || isAndroidApp);
  const openCamera = () => (nativeCamera ? cameraInput.current?.click() : setCamera(true));
  const [recording, setRecording] = useState(false);
  const connKey = useConnKey();
  const listRef = useRef(null);
  const stickToBottom = useRef(true);
  const prevHeight = useRef(0);
  const lastId = useRef(null);
  const firstId = useRef(null);
  const lastTyping = useRef(0);
  const inputRef = useRef(null);
  const dm = variant === 'dm';

  // Só as últimas mensagens ficam desenhadas (`WINDOW`): `startId` é a primeira desenhada quando ela fica
  // parada (lendo mais acima, ou depois de mostrar as anteriores); sem ela, são as últimas `WINDOW`.
  const [startId, setStartId] = useState(null);
  const expanding = useRef(false); // mostrou (ou carregou) as anteriores: mantém a posição de leitura
  const wasBottom = useRef(true); // na última rolagem a conversa estava no fim
  let startIdx = startId ? messages.findIndex((x) => x.id === startId) : -1;
  if (startIdx < 0) startIdx = Math.max(0, messages.length - WINDOW);
  const shown = useMemo(() => (startIdx ? messages.slice(startIdx) : messages), [messages, startIdx]);
  const showOlder = () => {
    if (!startIdx) return;
    expanding.current = true;
    stickToBottom.current = false;
    setStartId(messages[Math.max(0, startIdx - WINDOW_STEP)].id);
  };

  useEffect(() => {
    stickToBottom.current = true;
    wasBottom.current = true;
    expanding.current = false;
    setStartId(null);
    setText('');
    setAttach([]);
    setReply(null);
    // No celular, focar a caixa abriria o teclado por cima da conversa recém-aberta.
    if (!isTouch) inputRef.current?.focus();
  }, [channel.id]);

  // Abriu a conversa e uma das 10 últimas mensagens tem efeito (lib/magic.js): toca cada efeito uma vez.
  const magicDone = useRef(null);
  useEffect(() => {
    if (!loaded || magicDone.current === channel.id) return;
    magicDone.current = channel.id;
    const kinds = new Set();
    for (const m of messages.slice(-10)) {
      for (const k of magicOf(m.content)) kinds.add(k);
    }
    kinds.forEach((k, i) => setTimeout(() => playMagic(k), 250 + i * 400));
  }, [loaded, channel.id]);

  // Chegou agora uma mensagem com efeito (palavra, emoticon ou sticker), mandada por mim ou por outra
  // pessoa, com a conversa aberta: toca na hora.
  const lastMagic = useRef(null);
  const newest = messages[messages.length - 1];
  useEffect(() => {
    if (!newest || newest.id === lastMagic.current) return;
    const first = lastMagic.current === null;
    lastMagic.current = newest.id;
    if (first || Date.now() - newest.createdAt > 15000) return;
    const kinds = magicOf(newest.content);
    [...kinds].forEach((k, i) => setTimeout(() => playMagic(k), i * 400));
  }, [newest?.id]);
  useEffect(() => {
    lastMagic.current = null;
  }, [channel.id]);

  // Li o que está na tela (só com a janela em foco e visível).
  useEffect(() => {
    const read = () => document.visibilityState === 'visible' && document.hasFocus() && useC.getState().markRead(channel.id);
    read();
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [channel.id, messages]);

  // Compartilhado pelo celular para esta conversa: arquivos vão para a prévia; só texto/link, para a caixa.
  const shareTarget = useStore((s) => s.sharePending?.target);
  useEffect(() => {
    if (!shareTarget || shareTarget !== channel.id) return;
    const shared = useStore.getState().sharePending;
    useStore.setState({ sharePending: null });
    if (shared.files.length) {
      sendFiles(shared.files);
      addRecent(shared.files, 'compartilhado');
    }
    setText(shared.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shareTarget, channel.id]);

  /** Põe anexos acima da caixa de mensagem (um sticker novo troca o anterior). */
  const addAttach = (items) => {
    const keyed = items.map((it) => ({ ...it, key: `${Date.now()}-${Math.random()}` }));
    setAttach((a) => [...(keyed.some((i) => i.kind === 'sticker') ? a.filter((i) => i.kind !== 'sticker') : a), ...keyed]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** Arquivos escolhidos (botão, arrastar, colar ou câmera): ficam acima da caixa até enviar. */
  function sendFiles(files) {
    const ok = files.filter((file) => {
      if (!isBlockedFile(file.name)) return true;
      useStore.getState().notify(`"${file.name}" é um programa: coloque dentro de um .zip para enviar.`);
      return false;
    });
    if (ok.length) addAttach(ok.map((file) => ({ kind: 'file', file })));
  }

  /** Envia os anexos (um de cada vez; o texto vai junto com o primeiro). */
  async function sendAttachments(items, caption, replyTo = reply?.id) {
    setReply(null);
    stickToBottom.current = true;
    let text = caption;
    for (const it of items) {
      if (it.kind === 'sticker') {
        await sendSticker(connKey, channel.id, it.sticker, { caption: text, replyTo });
        text = '';
        continue;
      }
      const { file } = it;
      const key = `${Date.now()}-${Math.random()}`;
      setUploads((u) => [...u, { key, name: file.name, progress: 0 }]);
      try {
        await sendFile(connKey, channel.id, file, {
          replyTo,
          caption: text,
          nsfw: it.nsfw,
          onProgress: (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))),
        });
        text = '';
      } catch (e) {
        useStore.getState().notify(`${file.name}: ${e.message}`);
      } finally {
        setUploads((u) => u.filter((x) => x.key !== key));
      }
    }
  }

  /** Mensagem de voz gravada: sobe e manda. */
  async function sendRecording(blob, ms) {
    setRecording(false);
    const key = `${Date.now()}-${Math.random()}`;
    const replyTo = reply?.id;
    setReply(null);
    stickToBottom.current = true;
    setUploads((u) => [...u, { key, name: 'Mensagem de voz', progress: 0 }]);
    try {
      await sendVoice(connKey, channel.id, blob, ms, {
        replyTo,
        onProgress: (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress: p } : x))),
      });
    } catch (e) {
      useStore.getState().notify(`Mensagem de voz: ${e.message}`);
    } finally {
      setUploads((u) => u.filter((x) => x.key !== key));
    }
  }

  const startReply = useCallback((m) => {
    setReply(m);
    inputRef.current?.focus();
  }, []);

  // Mantém o fim da conversa visível; ao carregar antigas, preserva a posição de leitura.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    // Mensagem (ou sticker) nova que eu mesmo mandei: leva ao fim. Reação, edição ou visto numa
    // mensagem que já estava ali não mexe na posição.
    const last = messages[messages.length - 1];
    if (last?.id !== lastId.current && last?.author?.id === me?.id) stickToBottom.current = true;
    lastId.current = last?.id ?? null;
    const olderLoaded = shown[0]?.id !== firstId.current;
    firstId.current = shown[0]?.id ?? null;
    if (stickToBottom.current) el.scrollTop = el.scrollHeight;
    else if (olderLoaded && prevHeight.current && (expanding.current || el.scrollTop < 50)) el.scrollTop += el.scrollHeight - prevHeight.current;
    if (olderLoaded) expanding.current = false;
    prevHeight.current = el.scrollHeight;
  }, [shown]);

  // Pesquisa, fixadas e favoritas: leva até a mensagem (carregando as anteriores, se precisar) e pisca.
  const jump = useC((s) => (s.jumpTarget?.channelId === channel.id ? s.jumpTarget : null));
  const jumpTried = useRef(null);
  const [jumpTick, setJumpTick] = useState(0);
  useEffect(() => {
    if (!jump || !loaded) return;
    const clear = () => useC.setState((s) => (s.jumpTarget === jump ? { jumpTarget: null } : {}));
    // Já carregada, mas acima das que estão desenhadas: desenha a partir dela (o efeito roda de novo).
    const at = messages.findIndex((x) => x.id === jump.id);
    if (at >= 0 && at < startIdx) {
      stickToBottom.current = false;
      setStartId(messages[Math.max(0, at - 20)].id);
      return;
    }
    const el = document.getElementById(`msg-${jump.id}`);
    if (el) {
      stickToBottom.current = false;
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('flash');
      requestAnimationFrame(() => el.classList.add('flash'));
      setTimeout(() => el.classList.remove('flash'), 1800);
      return clear();
    }
    if (jumpTried.current === jump) {
      clear();
      return useStore.getState().notify('Essa mensagem não está mais na conversa.', 'info');
    }
    jumpTried.current = jump;
    stickToBottom.current = false;
    useC
      .getState()
      .loadUntil(channel.id, jump.createdAt)
      .then(
        () => setJumpTick((t) => t + 1),
        (e) => {
          clear();
          useStore.getState().notify(e.message);
        },
      );
  }, [jump, loaded, messages, jumpTick, startIdx]);

  // Stickers e imagens terminam de carregar depois e aumentam a conversa: continua no fim.
  const onMediaLoad = () => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
    if (el) prevHeight.current = el.scrollHeight;
  };

  // Números de referência: começou a digitar um comando, a 0 fica parada na última mensagem de agora.
  const commandStarted = text.startsWith('/');
  useEffect(() => {
    setRefAnchor(commandStarted ? numbered[numbered.length - 1]?.id ?? null : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandStarted, channel.id]);

  const onScroll = () => {
    const el = listRef.current;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // Voltou agora ao fim (rolando): pular para uma mensagem antiga também mexe na rolagem, mas não conta.
    const reached = atBottom && !wasBottom.current;
    wasBottom.current = atBottom;
    stickToBottom.current = atBottom;
    prevHeight.current = el.scrollHeight;
    // Lendo mais acima: as desenhadas param de andar (uma mensagem nova não tira a de cima do lugar).
    // (várias rolagens chegam antes de desenhar de novo: não passa por cima de "mostrar as anteriores")
    if (!atBottom && !startId && shown.length) setStartId((cur) => cur ?? shown[0].id);
    // De volta ao fim depois de ver as antigas: volta a desenhar só as últimas.
    else if (reached && startId && messages.length - startIdx > WINDOW + WINDOW_STEP / 2) setStartId(null);
    // Chegou perto do alto: mostra as anteriores que já estão carregadas.
    if (el.scrollTop < 300 && startIdx > 0 && !expanding.current) showOlder();
  };

  /** Busca no servidor as mensagens de antes e desenha a partir da mais antiga que chegou. */
  const loadOlder = async () => {
    expanding.current = true;
    stickToBottom.current = false;
    await useC.getState().loadMessages(channel.id, true);
    const list = useC.getState().messages[channel.id];
    // Chegaram mais antigas: desenha a partir da primeira (sem mudança, a marca não pode ficar presa).
    if (list?.length && list[0].id !== firstId.current) {
      expanding.current = true;
      setStartId(list[0].id);
    } else expanding.current = false;
  };

  async function send() {
    let content = text.trim();
    if (content.startsWith('/')) {
      // os stickers precisam estar carregados para saber se "/palavra" é um sticker
      const home = stickerHomeConn.getState();
      const list = home.stickers ?? (await home.loadStickers().then(() => stickerHomeConn.getState().stickers).catch(() => null)) ?? [];
      const chain = parseChain(content, (w) => Boolean(findSticker(w, list, EMOTES)));
      if (chain && (await runSlash(chain))) return;
    }
    content = unescapeSlash(content);
    if (attach.length) {
      const big = oversized(attach, useC.getState().config, dm);
      if (big.length) return useStore.getState().notify(`${big.map((f) => f.name).join(', ')} é grande demais para enviar.`);
      if (content.length > CAPTION_MAX)
        return useStore.getState().notify(`O texto junto com um anexo pode ter até ${CAPTION_MAX} caracteres.`);
      const items = attach;
      setAttach([]);
      setText('');
      return sendAttachments(items, content);
    }
    if (!content) return;
    setText('');
    stickToBottom.current = true;
    const replyTo = reply?.id;
    setReply(null);
    const ok = await useC.getState().sendMessage(channel.id, content, replyTo);
    if (!ok) setText(content);
  }

  // ---------- Comandos com "/" ----------
  const stickerHomeConn = useStickerHome();
  const myStickers = stickerHomeConn((s) => s.stickers);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashOff, setSlashOff] = useState(false); // Esc fechou a lista (até apagar a barra)
  const stickerUse = useStore((s) => s.prefs.stickerUse);
  const slashItems = useMemo(
    () => (slashOff ? [] : slashSuggestions(text, { mine: myStickers, builtins: EMOTES, use: stickerUse })),
    [text, myStickers, slashOff, stickerUse],
  );
  useEffect(() => {
    setSlashIndex(0);
    if (!text.startsWith('/')) setSlashOff(false);
    // a coleção de stickers chega ao digitar a barra (para /nome)
    if (text === '/' && stickerHomeConn.getState().stickers == null) stickerHomeConn.getState().loadStickers().catch(() => {});
  }, [text, stickerHomeConn]);
  const isStickerWord = (w) => Boolean(findSticker(w, myStickers || [], EMOTES));
  /** Dica do comando que está sendo escrito ("/r 3 …", também o segundo de "/gato /r "): o que ele faz. */
  const slashHint = useMemo(() => {
    if (!text.startsWith('/')) return null;
    const segs = text.split(/(?=(?:^|\s)\/)/);
    const last = segs[segs.length - 1].trimStart();
    const p = /^\/(\S+)\s/.test(last) ? parseSlash(last) : null;
    return p?.action ? `/${p.action.cmd} ${p.action.args} · ${p.action.label}` : null;
  }, [text]);
  const notify = (msg, kind) => useStore.getState().notify(msg, kind);
  /**
   * Escolheu na lista: completa o comando (falta o número) ou o sticker. Sticker sozinho vai para cima da
   * caixa; depois de outro comando (`/r 3 /ga…`), o nome entra no texto para os dois irem juntos.
   */
  const pickSlash = (item) => {
    if (!item) return;
    const tok = lastSlashToken(text, isStickerWord);
    if (item.sticker && !tok?.prefix) {
      setText('');
      addAttach([{ kind: 'sticker', sticker: item.sticker }]);
      return;
    }
    const el = inputRef.current;
    const typed = tok ? tok.query.length + 1 : text.length;
    const word = item.sticker ? `/${item.name} ` : `/${item.action.cmd} `;
    if (el?.replaceBeforeCaret) el.replaceBeforeCaret(typed, word);
    else setText(text.slice(0, text.length - typed) + word);
    requestAnimationFrame(() => el?.focus?.());
  };
  const slashKey = (e) => {
    // Esc fecha a lista (e a dica do comando) até apagar a barra
    if (e.key === 'Escape' && !slashOff && (slashItems.length || slashHint)) {
      e.preventDefault();
      e.stopPropagation();
      setSlashOff(true);
      return true;
    }
    if (!slashItems.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setSlashIndex((i) => (i + d + slashItems.length) % slashItems.length);
      return true;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      // Enter com o nome inteiro de um sticker já digitado manda direto (o envio cuida); senão, completa.
      const tok = lastSlashToken(text, isStickerWord);
      if (e.key === 'Enter' && tok?.query && isStickerWord(tok.query)) return false;
      e.preventDefault();
      pickSlash(slashItems[slashIndex] || slashItems[0]);
      return true;
    }
    return false;
  };
  const missing = (n) =>
    notify(
      `Não há a mensagem ${n} nesta conversa${lineNumbers ? '' : ' (ligue “Numerar as mensagens” em Configurações → Funcionalidade para ver os números)'}.`,
      'info',
    );
  /**
   * Faz um ou mais comandos seguidos (`/r 3 /gato legenda`: responde à 3 com o sticker). Confere tudo antes
   * (números, permissões, emoticons) e só então faz: as ações nas mensagens, e por último a mensagem — os
   * stickers (o texto vai de legenda no primeiro) ou o texto, respondendo se houver `/r`. `true`: era comando.
   */
  async function runSlash(chain) {
    if (chain.error) {
      notify(chain.error, 'info');
      return true;
    }
    const st = useC.getState();
    const plan = [];
    let replyTarget = null;
    const stickers = [];
    for (const c of chain.cmds) {
      if (c.word) {
        const found = findSticker(c.word, stickerHomeConn.getState().stickers || [], EMOTES);
        if (found) stickers.push(found);
        continue;
      }
      const target = msgOfNum.get(c.n);
      if (!target) return missing(c.n), true;
      const cmd = c.action.cmd;
      if (cmd === 'r') replyTarget = target;
      else if (cmd === 'p' && !canPin) return notify('Você não tem permissão para fixar mensagens neste canal.'), true;
      else if (cmd === 'da' && target.author.id !== me.id && !isAdmin)
        return notify('Só quem escreveu (ou um administrador) pode excluir para todos.'), true;
      else if (cmd === 'nsfw') {
        const f = parseFile(target.content);
        if (!f || !/^(image|video)\//.test(f.mime)) return notify('Só fotos e vídeos podem ser marcados como NSFW.', 'info'), true;
        if (f.nsfw) return notify('Quem enviou já marcou essa mensagem como NSFW.', 'info'), true;
      } else if (cmd === 'e') {
        const code = resolveEmote(c.emote, EMOTES);
        if (!code) return notify(`Emoticon “${c.emote}” não encontrado: use o código (:) (y) (L)…), o nome ou um emoji.`, 'info'), true;
        plan.push({ cmd, n: c.n, target, code });
        continue;
      }
      if (cmd !== 'r') plan.push({ cmd, n: c.n, target });
    }
    const original = text;
    setText('');
    for (const a of plan) {
      const { target, n } = a;
      if (a.cmd === 'f') {
        const on = !st.marks.star?.[target.id];
        await st.setMark('star', target.id, on);
        notify(on ? `Mensagem ${n} nas favoritas.` : `Mensagem ${n} tirada das favoritas.`, 'info');
      } else if (a.cmd === 'p') await st.setPin(target.id, !target.pinned);
      else if (a.cmd === 'nsfw') await st.setMark('nsfw', target.id, !st.marks.nsfw[target.id]);
      else if (a.cmd === 'd') {
        await st.setMark('hidden', target.id, true);
        notify(`Mensagem ${n} excluída para você.`, 'info');
      } else if (a.cmd === 'da') await st.deleteMessage(target.id);
      else if (a.cmd === 'e') {
        const had = Boolean(target.reactions?.find((r) => r.emoji === a.code)?.users.includes(me.id));
        if (!had) countReaction(a.code);
        await st.reactMessage(target.id, a.code, !had);
      }
    }
    const body = unescapeSlash(chain.text);
    const replyTo = replyTarget?.id ?? reply?.id;
    // Com anexos acima da caixa: os stickers dos comandos vão junto, e o texto é a legenda.
    if (attach.length) {
      const items = [...attach, ...stickers.map((sticker) => ({ kind: 'sticker', sticker }))];
      setAttach([]);
      await sendAttachments(items, body, replyTo);
      return true;
    }
    if (stickers.length || body) {
      setReply(null);
      stickToBottom.current = true;
      let caption = body;
      let ok = true;
      for (const sticker of stickers) {
        ok = (await sendSticker(connKey, channel.id, sticker, { caption, replyTo })) !== false && ok;
        caption = '';
      }
      if (!stickers.length) ok = await st.sendMessage(channel.id, body, replyTo);
      if (!ok && !plan.length) setText(original);
      return true;
    }
    // só "/r 3": abre "Respondendo a" para escrever (ou mandar um anexo)
    if (replyTarget) startReply(replyTarget);
    return true;
  }

  // Menção: "@" seguido do começo do nome, logo antes do cursor, abre a lista de membros.
  const [mention, setMention] = useState(null); // { start, query, index }
  const mentionItems = useMemo(() => {
    if (!mention || !members) return [];
    const q = mention.query.toLowerCase();
    const list = members
      .filter((u) => u.id !== me.id)
      .filter((u) => !q || u.username.toLowerCase().startsWith(q) || plain(u.displayName).toLowerCase().includes(q))
      .sort((a, b) => a.username.localeCompare(b.username))
      .slice(0, 7)
      .map((u) => ({ key: u.id, username: u.username, user: u }));
    if ('everyone'.startsWith(q)) list.unshift({ key: 'everyone', username: 'everyone' });
    return list;
  }, [mention, members, me.id]);
  /** O que está antes do cursor termina num "@algo": abre a lista de menções. */
  const findMention = () => {
    if (!members) return setMention(null);
    const before = inputRef.current?.textBeforeCaret() || '';
    const m = /(^|[^\w.@])@([A-Za-z0-9_.]{0,32})$/.exec(before);
    setMention(m ? { query: m[2], index: 0 } : null);
  };
  /** Troca o "@algo" antes do cursor pela menção escolhida. */
  const pickMention = (item) => {
    const el = inputRef.current;
    if (!el || !mention || !item) return;
    el.replaceBeforeCaret(mention.query.length + 1, `@${item.username} `);
    setMention(null);
  };
  /** Teclas da lista de menções: setas escolhem, Enter/Tab colocam, Esc fecha. */
  const mentionKey = (e) => {
    if (!mention || !mentionItems.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setMention((m) => ({ ...m, index: (m.index + d + mentionItems.length) % mentionItems.length }));
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pickMention(mentionItems[mention.index] || mentionItems[0]);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setMention(null);
      return true;
    }
    return false;
  };

  function onChange(value) {
    setText(value);
    findMention();
    const now = Date.now();
    if (now - lastTyping.current > 3000 && value) {
      lastTyping.current = now;
      useC.getState().sendTyping(channel.id);
    }
  }

  // Nome atual (o evento de digitação pode trazer o nome de quando a pessoa conectou).
  const typers = Object.values(typing || {})
    .filter((u) => u.id !== me.id)
    .map((u) => users[u.id] || u);
  const typingLine = typers.length > 0 && (
    <>
      <PenLine size={13} className="typing-ico" />
      <span>
        <b>{typers.map((u) => plain(u.displayName)).join(', ')}</b>{' '}
        {typers.length > 1 ? 'estão digitando uma mensagem...' : 'está digitando uma mensagem...'}
      </span>
    </>
  );
  const tools = (
    <ComposerTools
      inputRef={inputRef}
      text={text}
      setText={setText}
      channelId={channel.id}
      target={dm ? channel.name : `#${channel.name}`}
      onFiles={sendFiles}
      onCamera={openCamera}
      onSticker={(sticker) => addAttach([{ kind: 'sticker', sticker }])}
      onPoll={
        dm
          ? undefined
          : () => useStore.getState().openModal({ type: 'poll', channelId: channel.id, channelName: channel.name, conn: connKey })
      }
    />
  );
  const lastReceived = useMemo(() => messages.findLast((m) => !m.notice && m.author.id !== me.id), [messages, me.id]);
  const placeholder = dm ? `Conversar com ${channel.name}` : `Conversar em #${channel.name}`;

  const log = (
    <div className={`messages${lineNumbers ? ' numbered' : ''}`} ref={listRef} onScroll={onScroll} onLoadCapture={onMediaLoad}>
      {startIdx > 0 ? (
        <button className="btn secondary load-more" onClick={showOlder}>
          Mostrar mensagens anteriores
        </button>
      ) : hasMore ? (
        <button className="btn secondary load-more" onClick={loadOlder}>
          Carregar mensagens anteriores
        </button>
      ) : (
        loaded && (
          <div className="welcome">
            {dm ? (
              <p>
                Este é o começo da sua conversa com <b>{channel.name}</b> (@{channel.recipient.username}).
              </p>
            ) : (
              <>
                <span className="welcome-ico" aria-hidden="true">
                  <Hash size={22} />
                </span>
                <div>
                  <b>Bem-vindo(a) a #{channel.name}!</b>
                  <p>Este é o começo do canal #{channel.name}.</p>
                </div>
              </>
            )}
          </div>
        )
      )}
      {!loaded &&
        (loadFailed ? (
          <div className="msgs-loading failed" role="alert">
            <span>Não foi possível carregar as mensagens.</span>
            <button className="btn secondary" onClick={() => useC.getState().loadMessages(channel.id)}>
              Tentar de novo
            </button>
          </div>
        ) : phone ? (
          <div className="msgs-loading" role="status" aria-label="Carregando mensagens">
            <LoaderCircle size={30} className="spin" />
          </div>
        ) : (
          // Computador: o contorno das mensagens no lugar delas enquanto chegam.
          <div className="msgs-skeleton" role="status" aria-label="Carregando mensagens">
            {SKELETON.map((widths, i) => (
              <div key={i} className="sk-msg">
                <span className="sk-pic" />
                <span className="sk-lines">
                  <i className="sk-name" />
                  {widths.map((w, j) => (
                    <i key={j} style={{ width: `${w}%` }} />
                  ))}
                </span>
              </div>
            ))}
          </div>
        ))}
      {shown.map((m, i) => {
        const prev = i ? shown[i - 1] : messages[startIdx - 1];
        const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
        if (m.notice)
          return (
            <Fragment key={m.id}>
              {newDay && (
                <div className="day-sep" role="separator">
                  <span>{dayLabel(m.createdAt)}</span>
                </div>
              )}
              <Notice n={m} dm={dm} name={channel.name} />
            </Fragment>
          );
        if (m.content === MISSED_CALL)
          return (
            <Fragment key={m.id}>
              {newDay && (
                <div className="day-sep" role="separator">
                  <span>{dayLabel(m.createdAt)}</span>
                </div>
              )}
              <CallNotice m={m} me={me} name={channel.name} />
            </Fragment>
          );
        const head =
          newDay ||
          prev.notice ||
          prev.content === MISSED_CALL ||
          prev.author.id !== m.author.id ||
          m.createdAt - prev.createdAt > GROUP_MS;
        return (
          <Fragment key={m.id}>
            {newDay && (
              <div className="day-sep" role="separator">
                <span>{dayLabel(m.createdAt)}</span>
              </div>
            )}
            <Message
              m={m}
              head={head || Boolean(m.replyTo)}
              canEdit={m.author.id === me.id}
              canDelete={m.author.id === me.id || isAdmin}
              canPin={canPin}
              onReply={startReply}
              me={me}
              receipt={receiptOf(m)}
              color={messageColor(users[m.author.id] || m.author, guild)}
              guildId={guild?.id}
              num={lineNumbers ? numOf.get(m.id) : undefined}
            />
          </Fragment>
        );
      })}
    </div>
  );

  const textarea = (
    <RichInput
      ref={inputRef}
      multiline
      className="compose-input"
      aria-label={dm ? `Mensagem para ${channel.name}` : `Mensagem para #${channel.name}`}
      placeholder={placeholder}
      value={text}
      maxLength={MAX}
      onChange={onChange}
      onKeyDown={(e) => {
        if (mentionKey(e)) return;
        if (slashKey(e)) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          send();
        } else if (e.key === 'Escape' && reply) setReply(null);
      }}
      onClick={findMention}
      onBlur={() => setTimeout(() => setMention(null), 150)}
      onPaste={(e) => {
        // Colar uma imagem (print) ou arquivos copiados envia como arquivo.
        const files = [...(e.clipboardData?.files || [])];
        if (files.length) {
          e.preventDefault();
          sendFiles(files);
        }
      }}
    />
  );
  // Respondendo: o trecho da mensagem acima da caixa (Esc ou × cancela).
  const replyBar = reply && (
    <div className="reply-bar">
      <CornerUpLeft size={14} />
      <span>
        Respondendo a <b>{plain(reply.author.displayName) || reply.author.username}</b>
      </span>
      <span className="reply-bar-text">
        {parseFile(reply.content)?.name ||
          (parseVoice(reply.content) && 'Mensagem de voz') ||
          (parseSticker(reply.content) && 'Sticker') ||
          (parsePoll(reply.content) && `📊 Enquete: ${parsePoll(reply.content).question}`) ||
          plain(reply.content).slice(0, 120)}
      </span>
      <button className="gloss mini" onClick={() => setReply(null)} title="Cancelar resposta" aria-label="Cancelar resposta">
        <X size={13} />
      </button>
    </div>
  );
  // Arrastar arquivos para a conversa envia.
  const dropProps = {
    onDragOver: (e) => {
      if (![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragging(true);
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false);
    },
    onDrop: (e) => {
      if (!e.dataTransfer.files?.length) return;
      e.preventDefault();
      setDragging(false);
      sendFiles([...e.dataTransfer.files]);
    },
  };
  const dropHint = dragging && <div className="drop-overlay">Solte para enviar à conversa</div>;
  // Celular: com a caixa vazia, o microfone; com algo escrito (ou um anexo), o enviar no lugar dele.
  const hasDraft = Boolean(text.trim()) || attach.length > 0;
  const sendBtn = (
    <>
      <button
        type="button"
        className="gloss compose-ico"
        title="Câmera: tirar foto ou gravar vídeo"
        aria-label="Câmera"
        onClick={openCamera}
      >
        <Camera size={17} className="ico-blue" />
      </button>
      <DictateButton
        onText={(t) => {
          setText((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')} ${t}` : t));
          requestAnimationFrame(() => inputRef.current?.focus?.());
        }}
      />
      {!(phone && hasDraft) && (
        <button
          type="button"
          className="gloss compose-ico"
          title="Gravar mensagem de voz"
          aria-label="Gravar mensagem de voz"
          onClick={() => {
            requestMic();
            setRecording(true);
          }}
        >
          <Mic size={17} className="ico-green" />
        </button>
      )}
      {(!phone || hasDraft) && (
        <button className="go send-btn" onClick={send} disabled={!hasDraft}>
          <Send size={16} />
          Enviar
        </button>
      )}
    </>
  );
  // Gravando áudio: o gravador fica no lugar da caixa de texto.
  const composeRow = recording ? (
    <div className="compose-row">
      <VoiceRecorder onSend={sendRecording} onCancel={() => setRecording(false)} />
    </div>
  ) : (
    <div className="compose-row">
      {mention && mentionItems.length > 0 && (
        <div className="mention-pick" role="listbox" aria-label="Mencionar">
          <div className="mention-pick-head">Mencionar</div>
          {mentionItems.map((it, i) => (
            <button
              key={it.key}
              type="button"
              role="option"
              aria-selected={i === mention.index}
              className={i === mention.index ? 'on' : ''}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setMention((m) => ({ ...m, index: i }))}
              onClick={() => pickMention(it)}
            >
              {it.user ? (
                <>
                  <Avatar user={it.user} size={22} frame={false} />
                  <span className="mp-name">
                    <UserName user={it.user} />
                  </span>
                  <small>@{it.username}</small>
                </>
              ) : (
                <>
                  <span className="mp-all" aria-hidden="true">
                    @
                  </span>
                  <span className="mp-name">@everyone</span>
                  <small>avisa todos que veem este canal</small>
                </>
              )}
            </button>
          ))}
        </div>
      )}
      {!mention && slashItems.length > 0 && (
        <div className="mention-pick slash-pick" role="listbox" aria-label="Comandos e stickers">
          <div className="mention-pick-head">Comandos e stickers</div>
          {slashItems.map((it, i) => (
            <button
              key={it.key}
              type="button"
              role="option"
              aria-selected={i === slashIndex}
              className={i === slashIndex ? 'on' : ''}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setSlashIndex(i)}
              onClick={() => pickSlash(it)}
            >
              {it.sticker ? (
                <>
                  {it.sticker.emote ? (
                    <span className="sp-sticker" aria-hidden="true">
                      <Emote code={it.sticker.emote} size={24} />
                    </span>
                  ) : (
                    <img className="sp-sticker" src={`${stickerHomeConn.getState().baseUrl}${it.sticker.url}`} alt="" />
                  )}
                  <span className="mp-name">/{it.name}</span>
                  <small className={it.top ? 'sp-top' : ''}>{it.top ? '★ mais usado' : it.sticker.emote ? 'sticker padrão' : 'sticker'}</small>
                </>
              ) : (
                <>
                  <span className="mp-all sp-cmd" aria-hidden="true">
                    <Slash size={12} />
                  </span>
                  <span className="mp-name">
                    /{it.action.cmd}
                    {it.action.aliases ? ` (/${it.action.aliases.join(', /')})` : ''} <i className="sp-args">{it.action.args}</i>
                  </span>
                  <small>{it.action.label}</small>
                </>
              )}
            </button>
          ))}
          {!lineNumbers && <div className="slash-tip">O nº é o da mensagem: ligue “Numerar as mensagens” em Configurações → Funcionalidade.</div>}
        </div>
      )}
      {!mention && !slashItems.length && !slashOff && slashHint && (
        <div className="slash-hint" aria-live="polite">
          {slashHint}
        </div>
      )}
      {aaBtn}
      {textarea}
      {sendBtn}
    </div>
  );
  const sheets = (
    <>
      {camera && (
        <CameraCapture
          rear={isAndroid}
          fullScreen={isAndroid && phone}
          onClose={() => setCamera(false)}
          onDone={(file) => {
            setCamera(false);
            addAttach([{ kind: 'file', file }]);
            addRecent([file], 'câmera');
          }}
        />
      )}
      {nativeCamera && (
        <input
          ref={cameraInput}
          type="file"
          accept="image/*,video/*"
          capture="environment"
          hidden
          onChange={(e) => {
            const files = [...(e.target.files || [])].map(fromPhoneCamera);
            e.target.value = '';
            if (!files.length) return;
            addAttach(files.map((file) => ({ kind: 'file', file })));
            addRecent(files, 'câmera');
          }}
        />
      )}
    </>
  );

  if (dm) {
    return (
      <section className="chat dm" {...dropProps}>
        <div className="panel log-panel">
          <DmHeader recipient={channel.recipient} />
          {log}
          {dropHint}
        </div>
        <div className="panel composer">
          <UploadList uploads={uploads} />
          {replyBar}
          <AttachTray
            items={attach}
            onRemove={(i) => setAttach((a) => a.filter((_, j) => j !== i))}
            onClear={() => setAttach([])}
            onNsfw={toggleNsfw}
            dm
          />
          {showTools && (
            <div className="panel-head tools-head">
              {tools}
              <span className="count">
                {text.length} / {MAX}
              </span>
            </div>
          )}
          {composeRow}
          <div className={`panel-foot${typers.length ? ' typing-foot' : ''}`} aria-live="polite">
            {typers.length
              ? typingLine
              : lastReceived
                ? `Última mensagem recebida ${dayLabel(lastReceived.createdAt) === 'HOJE' ? 'hoje' : `em ${new Date(lastReceived.createdAt).toLocaleDateString('pt-BR')}`} às ${hhmm(lastReceived.createdAt)}.`
                : 'Nenhuma mensagem recebida ainda.'}
          </div>
        </div>
        {sheets}
      </section>
    );
  }

  return (
    <section className="chat" {...dropProps}>
      {log}
      {dropHint}
      <div className="composer">
        <div className="typing" aria-live="polite">
          {typingLine}
        </div>
        <UploadList uploads={uploads} />
        {replyBar}
        <AttachTray
          items={attach}
          onRemove={(i) => setAttach((a) => a.filter((_, j) => j !== i))}
          onClear={() => setAttach([])}
          onNsfw={toggleNsfw}
        />
        {showTools && tools}
        {composeRow}
        <div className="count">
          {text.length} / {MAX}
        </div>
      </div>
      {sheets}
    </section>
  );
}
