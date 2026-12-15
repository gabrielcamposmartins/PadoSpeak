// Stickers: janela de escolha (padrão Aero + coleção própria com GIFs) e a exibição na conversa.
import { useEffect, useRef, useState } from 'react';
import { ImagePlus, X, LoaderCircle, BookmarkPlus, BookmarkCheck, Pencil } from 'lucide-react';
import { PointMenu, Item } from './VoiceMenus.jsx';
import { useStore, useStickerHome, STICKER_RE } from '../store.js';
import { EMOTES, Emote, Floating } from './Emotes.jsx';
import { useConn } from './conn.jsx';
import { StillImg, useWindowActive } from './StillImg.jsx';
import { magicEmoteKind, playMagic } from '../lib/magic.js';
import { stickerUrl, stickerUrlNow } from '../lib/stickerCache.js';

/** Tamanho máximo de um sticker se o servidor não disser (o administrador do app escolhe no painel). */
const MAX_BYTES = 2 * 1024 * 1024;
const mbText = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Nome de sticker: 2 a 10 letras ou números (o servidor confere de novo). */
export const STICKER_NAME_RE = /^[\p{L}\p{N}]{2,10}$/u;
/** Palavras dos comandos da caixa de mensagem (`/pin 3`, `/da 3`…), que não podem ser nome de sticker. */
export const STICKER_RESERVED = ['pin', 'da', 'nsfw', 'nfsw'];
/** O que falta no nome digitado (ou `null` se está bom). */
export function stickerNameError(name, list, id) {
  if (!STICKER_NAME_RE.test(name)) return 'Use de 2 a 10 letras ou números, sem espaços nem símbolos.';
  if (STICKER_RESERVED.includes(name.toLowerCase())) return 'Esse nome é de um comando: escolha outro.';
  if ((list || []).some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) return 'Você já tem um sticker com esse nome.';
  return null;
}

/** Trocar o nome de um sticker da minha coleção (embaixo da grade). */
function StickerRename({ sticker, list, onDone }) {
  const home = useStickerHome();
  const [name, setName] = useState(sticker.name);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const n = name.trim();
    if (n === sticker.name) return onDone();
    const e = stickerNameError(n, list, sticker.id);
    if (e) return setError(e);
    setBusy(true);
    try {
      await home.getState().renameSticker(sticker.id, n);
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="sticker-rename"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label>
        <span>Nome</span>
        <span className="sticker-rename-input">
          /
          <input
            autoFocus
            value={name}
            maxLength={10}
            aria-label="Nome do sticker"
            aria-invalid={Boolean(error)}
            onChange={(e) => {
              setName(e.target.value.replace(/[^\p{L}\p{N}]/gu, ''));
              setError(null);
            }}
            onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), onDone())}
          />
        </span>
      </label>
      <button type="submit" className="btn" disabled={busy}>
        Salvar
      </button>
      <button type="button" className="btn secondary" onClick={onDone}>
        Cancelar
      </button>
      <small className={error ? 'sticker-rename-error' : ''} role={error ? 'alert' : undefined}>
        {error || 'Digite /nome na caixa de mensagem para mandar este sticker.'}
      </small>
    </form>
  );
}

/** `{ emote }` ou `{ id }` (e o texto que foi junto) se a mensagem for um sticker. */
export function parseSticker(content) {
  const m = STICKER_RE.exec(content.trim());
  if (!m) return null;
  return m[1] ? { emote: m[2], caption: m[3] || '' } : { id: m[2], caption: m[3] || '' };
}

/**
 * Sticker dentro da conversa (a imagem é do servidor da conversa). `base`: outro endereço — a prévia de um
 * sticker da minha coleção antes de enviar, que mora onde a coleção mora (a conta no servidor; no app do
 * Windows sem o servidor, o perfil local).
 */
/**
 * Imagem de um sticker pelo cache deste aparelho (`lib/stickerCache.js`): na hora se já foi aberta nesta
 * sessão, logo depois se está guardada, e baixada só na primeira vez. `null` enquanto procura.
 */
function useStickerSrc(src) {
  const [state, setState] = useState(() => ({ src, url: src ? stickerUrlNow(src) : null, broken: false }));
  const current = state.src === src ? state : { src, url: src ? stickerUrlNow(src) : null, broken: false };
  useEffect(() => {
    if (!src || stickerUrlNow(src)) return;
    let alive = true;
    stickerUrl(src).then(
      (url) => alive && setState({ src, url, broken: false }),
      () => alive && setState({ src, url: null, broken: true }),
    );
    return () => {
      alive = false;
    };
  }, [src]);
  return current;
}

/** Imagem de sticker (da coleção ou de uma mensagem) vinda do cache. */
function CachedImg({ src, className, alt = '', onBroken }) {
  const { url, broken } = useStickerSrc(src);
  // sticker animado: anima com a janela em foco; fora dela, fica no primeiro quadro
  const active = useWindowActive();
  useEffect(() => {
    if (broken) onBroken?.();
  }, [broken]);
  if (broken) return null;
  // enquanto procura no cache: um espaço do tamanho do sticker, para a conversa não pular
  if (!url) return <span className={`${className} sticker-wait`} aria-hidden="true" />;
  return <StillImg className={className} src={url} alt={alt} play={active} />;
}

export function StickerView({ sticker, base: fromBase }) {
  const connBase = useConn()((s) => s.baseUrl);
  const base = fromBase || connBase;
  const [broken, setBroken] = useState(false);
  if (sticker.emote) {
    return (
      <span className="sticker" role="img" aria-label="Sticker">
        <Emote code={sticker.emote} size={96} />
      </span>
    );
  }
  if (broken) return <span className="sticker-missing">Sticker indisponível</span>;
  return (
    <CachedImg className="sticker sticker-img" src={`${base}/api/stickers/${sticker.id}/image`} alt="Sticker" onBroken={() => setBroken(true)} />
  );
}

/**
 * Sticker numa mensagem: clicar (ou botão direito) abre o menu para salvar na minha coleção. A imagem
 * vem do servidor da conversa e é enviada para a minha coleção (o servidor não duplica o mesmo sticker).
 */
export function MessageSticker({ sticker }) {
  const conn = useConn();
  const home = useStickerHome();
  const mine = home((s) => s.stickers);
  const [menu, setMenu] = useState(null); // { x, y }
  if (sticker.emote) {
    // Sticker de efeito (estrelas, bolhas, confete, arco-íris): passar o mouse solta o efeito.
    const fx = magicEmoteKind(sticker.emote);
    return fx ? (
      <span className="magic-emote" onMouseEnter={() => playMagic(fx)}>
        <StickerView sticker={sticker} />
      </span>
    ) : (
      <StickerView sticker={sticker} />
    );
  }
  const sameServer = conn === home;
  const already = sameServer && Boolean(mine?.some((x) => x.id === sticker.id));
  const open = (e) => {
    e.preventDefault();
    if (mine == null) home.getState().loadStickers().catch(() => {});
    const r = e.currentTarget.getBoundingClientRect();
    setMenu(e.type === 'contextmenu' || e.detail > 0 ? { x: e.clientX, y: e.clientY } : { x: r.left, y: r.bottom + 4 });
  };
  const save = async () => {
    setMenu(null);
    const notify = useStore.getState().notify;
    try {
      const st = home.getState();
      const before = st.stickers ?? (await st.loadStickers().then(() => home.getState().stickers)) ?? [];
      const blob = await conn.getState().stickerBlob(sticker.id);
      const saved = await home.getState().uploadSticker(blob, 'Sticker salvo');
      if (before.some((x) => x.id === saved?.id)) notify('Esse sticker já está nos seus stickers.', 'info');
      else notify('Sticker salvo em “Meus stickers”.', 'info');
    } catch (err) {
      notify(`Sticker: ${err.message}`);
    }
  };
  return (
    <>
      <button
        type="button"
        className="sticker-btn"
        onClick={open}
        onContextMenu={open}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        aria-label="Sticker (opções)"
        title="Sticker: clique para salvar nos seus stickers"
      >
        <StickerView sticker={sticker} />
      </button>
      {menu && (
        <PointMenu x={menu.x} y={menu.y} label="Sticker" onClose={() => setMenu(null)}>
          {mine == null ? (
            <Item icon={LoaderCircle} disabled>
              Carregando…
            </Item>
          ) : already ? (
            <Item icon={BookmarkCheck} disabled>
              Já está nos seus stickers
            </Item>
          ) : (
            <Item icon={BookmarkPlus} onClick={save}>
              Salvar em meus stickers
            </Item>
          )}
        </PointMenu>
      )}
    </>
  );
}

/** Janela de stickers: abas (embaixo) "Padrão" (emoticons Aero grandes) e "Meus" (coleção, com GIFs). */
export function StickerPicker({ anchorRef, onPick, onClose }) {
  const home = useStickerHome();
  const maxBytes = home((s) => s.config?.files?.stickerMax) || MAX_BYTES;
  const mine = home((s) => s.stickers);
  const base = home((s) => s.baseUrl);
  const [tab, setTab] = useState('padrao');
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(null); // id do sticker com o nome sendo trocado
  const fileRef = useRef(null);
  const renamingSticker = renaming && (mine || []).find((x) => x.id === renaming);

  // A lista guardada aparece na hora; a do servidor chega por trás (uma vez por sessão).
  useEffect(() => {
    if (tab === 'meus' && !home.getState().stickersFresh) home.getState().loadStickers();
  }, [tab, home]);

  async function add(e) {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    setBusy(true);
    try {
      for (const f of files) {
        if (f.size > maxBytes) {
          useStore.getState().notify(`${f.name}: o sticker deve ter até ${mbText(maxBytes)}`);
          continue;
        }
        await home.getState().uploadSticker(f, f.name.replace(/\.[^.]+$/, ''));
      }
    } catch (err) {
      useStore.getState().notify(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Floating anchorRef={anchorRef} onClose={onClose} className="sticker-picker" role="dialog" aria-label="Stickers">
      {tab === 'padrao' ? (
        <div className="sticker-grid">
          {EMOTES.map((e) => (
            <button key={e.code} type="button" className="sticker-tile" title={e.name} aria-label={`Sticker ${e.name}`} onClick={() => onPick({ emote: e.code })}>
              <Emote code={e.code} size={44} />
            </button>
          ))}
        </div>
      ) : (
        <div className="sticker-grid mine">
          <button
            type="button"
            className="sticker-tile add"
            title={`Adicionar sticker (PNG, JPEG, WebP ou GIF animado, até ${mbText(maxBytes)})`}
            aria-label="Adicionar sticker"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
          >
            {busy ? <LoaderCircle size={22} className="spin" /> : <ImagePlus size={22} />}
          </button>
          {mine == null && <span className="sticker-hint">Carregando…</span>}
          {(mine || []).map((st) => (
            <div key={st.id} className="sticker-tile-wrap">
              <button type="button" className="sticker-tile" title={`/${st.name}`} aria-label={`Sticker ${st.name}`} onClick={() => onPick(st)}>
                <CachedImg className="sticker-thumb" src={`${base}${st.url}`} />
                <span className="sticker-name">/{st.name}</span>
              </button>
              <button
                type="button"
                className="sticker-ren"
                title="Trocar o nome"
                aria-label={`Trocar o nome de ${st.name}`}
                onClick={() => setRenaming(st.id)}
              >
                <Pencil size={10} />
              </button>
              <button
                type="button"
                className="sticker-del"
                title="Tirar da coleção"
                aria-label={`Tirar ${st.name} da coleção`}
                onClick={() => home.getState().deleteSticker(st.id)}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={add}
          />
        </div>
      )}
      {tab === 'meus' && renamingSticker && (
        <StickerRename key={renamingSticker.id} sticker={renamingSticker} list={mine} onDone={() => setRenaming(null)} />
      )}
      <div className="popover-hint">
        {tab === 'padrao' ? 'Clique para escolher (dá para escrever algo junto antes de mandar).' : `Digite /nome na conversa para mandar · o lápis troca o nome · GIF animado também · até ${mbText(maxBytes)}.`}
      </div>
      {/* Abas embaixo: no celular ficam ao alcance do polegar. */}
      <div className="aero-tabs bottom" role="tablist" aria-label="Stickers">
        <button type="button" role="tab" aria-selected={tab === 'padrao'} className={`tab${tab === 'padrao' ? ' on' : ''}`} onClick={() => setTab('padrao')}>
          Padrão
        </button>
        <button type="button" role="tab" aria-selected={tab === 'meus'} className={`tab${tab === 'meus' ? ' on' : ''}`} onClick={() => setTab('meus')}>
          Meus stickers
        </button>
      </div>
    </Floating>
  );
}
