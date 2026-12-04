// Convidados (veja server/src/guests.rs): o link de convite aberto sem conta mostra o servidor e, se ele aceita
// convidados, deixa entrar só com o nome. A conta de convidado fica guardada neste aparelho para voltar depois.
import { useEffect, useState } from 'react';
import { UserRound, X, Sun, Moon } from 'lucide-react';
import { useStore } from '../store.js';
import { loadGuest } from '../lib/api.js';
import { HandleField, useHandleCheck } from './AccountAuth.jsx';
import { plain } from '../lib/text.js';
import { SURFACES } from '../lib/palettes.js';

/** Código do convite na barra de endereço (`/invite/<código>`), ou `null`. */
export const inviteCode = () => location.pathname.match(/^\/invite\/([\w-]+)/)?.[1] || null;

/** O convite aberto: `{ code, info }` (`info` = servidor, membros e se aceita convidados) ou `null`. */
export function useInvite() {
  const [state, setState] = useState(() => (inviteCode() ? { code: inviteCode(), info: null, error: '' } : null));
  useEffect(() => {
    if (!state?.code) return;
    let live = true;
    useStore
      .getState()
      .inviteInfo(state.code)
      .then(
        (info) => live && setState((s) => ({ ...s, info })),
        (e) => live && setState((s) => ({ ...s, error: e.message })),
      );
    return () => {
      live = false;
    };
  }, [state?.code]);
  return state;
}

const initials = (name) =>
  String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

/** "Convite para <servidor>": o ícone, o nome e quantos membros. */
export function InviteBanner({ invite, base }) {
  if (!invite) return null;
  if (invite.error) return <p className="invite-banner error-text">{invite.error}</p>;
  const g = invite.info?.guild;
  return (
    <div className="invite-banner" aria-live="polite">
      <span className="invite-icon" style={g?.iconUrl ? undefined : { background: g?.iconColor || 'var(--accent)' }} aria-hidden="true">
        {g?.iconUrl ? <img src={`${base}${g.iconUrl}`} alt="" /> : initials(g?.name)}
      </span>
      <span className="invite-text">
        <small>Você foi convidado para</small>
        <b>{g?.name || 'Carregando…'}</b>
        {invite.info && (
          <small>
            {invite.info.members} {invite.info.members === 1 ? 'membro' : 'membros'}
          </small>
        )}
      </span>
    </div>
  );
}

/** Tema e cor escolhidos na entrada valem na hora (a página toda vira a prévia) e ficam neste aparelho. */
function useLook() {
  const prefs = useStore((s) => s.prefs);
  const dark =
    prefs.theme === 'dark' || (prefs.theme === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
  return {
    theme: dark ? 'dark' : 'light',
    surface: prefs.surface || null,
    set: (patch) => useStore.getState().setAppearance(patch),
  };
}

/** Entrar sem conta: o nome, o tema e a cor favorita (valem na hora na página toda). */
export function GuestForm({ code }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const look = useLook();
  async function submit(e) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await useStore.getState().enterAsGuest(code, name.trim());
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="auth-form guest-form">
      <label className="field">
        <span>Seu nome</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder="Como quer ser chamado" required autoFocus />
      </label>
      <div className="guest-look">
        <div className="guest-look-row">
          <span className="guest-look-label">Tema</span>
          <div className="guest-seg" role="radiogroup" aria-label="Tema">
            {[
              ['light', 'Claro', Sun],
              ['dark', 'Escuro', Moon],
            ].map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={look.theme === id}
                className={look.theme === id ? 'on' : ''}
                onClick={() => look.set({ theme: id })}
              >
                <Icon size={13} aria-hidden="true" /> {label}
              </button>
            ))}
          </div>
        </div>
        <div className="guest-look-row">
          <span className="guest-look-label">Sua cor favorita</span>
          <div className="guest-dots" role="radiogroup" aria-label="Sua cor favorita">
            <button
              type="button"
              role="radio"
              aria-checked={!look.surface}
              aria-label="Aero (padrão)"
              title="Aero (padrão)"
              className={`guest-dot aero${!look.surface ? ' on' : ''}`}
              onClick={() => look.set({ surface: null })}
            />
            {SURFACES.map(([hex, label]) => (
              <button
                key={hex}
                type="button"
                role="radio"
                aria-checked={look.surface === hex}
                aria-label={label}
                title={label}
                className={`guest-dot${look.surface === hex ? ' on' : ''}`}
                style={{ '--dot': hex }}
                onClick={() => look.set({ surface: hex })}
              />
            ))}
          </div>
        </div>
      </div>
      {error && <p className="error-text">{error}</p>}
      <button className="go big-go" disabled={busy || !name.trim()}>
        {busy ? 'Aguarde…' : 'Entrar como convidado'}
      </button>
      <small className="guest-hint">Sem e-mail nem senha · dá para criar uma conta depois</small>
    </form>
  );
}

/** O convidado guardado neste aparelho: voltar como ele, ou esquecer. */
export function SavedGuest({ serverUrl }) {
  const [guest, setGuest] = useState(() => loadGuest(serverUrl));
  const [busy, setBusy] = useState(false);
  if (!guest) return null;
  return (
    <div className="saved-guest">
      <button
        type="button"
        className="btn secondary block"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await useStore.getState().continueAsGuest();
          setBusy(false);
          setGuest(loadGuest(serverUrl));
        }}
      >
        <UserRound size={16} aria-hidden="true" /> {busy ? 'Entrando…' : `Continuar como ${guest.name} (convidado)`}
      </button>
      <button
        type="button"
        className="gloss round mini"
        title="Esquecer este convidado neste aparelho"
        aria-label={`Esquecer ${guest.name} neste aparelho`}
        onClick={async () => {
          await useStore.getState().forgetGuest();
          setGuest(null);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** Convidado: o que fica de fora (amigos, outros servidores…) com o botão de criar a conta. */
export function GuestNotice({ text }) {
  return (
    <div className="guest-notice" role="note">
      <UserRound size={18} aria-hidden="true" />
      <span>{text || 'Você está como convidado: fica só no servidor do convite e conversa com quem está nele.'}</span>
      <button type="button" className="btn small-btn" onClick={() => useStore.getState().openModal({ type: 'upgrade' })}>
        Criar conta
      </button>
    </div>
  );
}

/** O convidado cria a conta: escolhe o @ e a senha (o nome continua; as conversas e o servidor também). */
export function UpgradeForm({ onDone }) {
  const me = useStore((s) => s.me);
  const [form, setForm] = useState({ username: '', password: '', confirm: '', displayName: plain(me?.displayName || '') });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const check = useHandleCheck(form.username);
  const update = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function submit(e) {
    e.preventDefault();
    setError('');
    if (form.password !== form.confirm) return setError('As duas senhas não são iguais.');
    if (check.state === 'taken') return setError(check.error);
    setBusy(true);
    try {
      await useStore.getState().upgradeGuest({ username: form.username.replace(/^@/, ''), password: form.password, displayName: form.displayName });
      useStore.getState().notify('Conta criada! Agora você entra com o seu @ e a senha.', 'info');
      onDone?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="upgrade-form" onSubmit={submit}>
      <label className="field">
        <span>Nome de exibição</span>
        <input value={form.displayName} onChange={update('displayName')} maxLength={32} />
      </label>
      <HandleField value={form.username} onChange={(v) => setForm((f) => ({ ...f, username: v }))} check={check} required placeholder="seu_usuario" />
      <label className="field">
        <span>Senha</span>
        <input type="password" value={form.password} onChange={update('password')} autoComplete="new-password" minLength={6} placeholder="Pelo menos 6 caracteres" required />
      </label>
      <label className="field">
        <span>Repita a senha</span>
        <input type="password" value={form.confirm} onChange={update('confirm')} autoComplete="new-password" minLength={6} required />
      </label>
      {error && <p className="error-text">{error}</p>}
      <button className="btn green" disabled={busy || !form.username.trim()}>
        {busy ? 'Criando…' : 'Criar conta'}
      </button>
    </form>
  );
}

