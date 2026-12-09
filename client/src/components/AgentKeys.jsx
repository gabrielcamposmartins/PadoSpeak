/**
 * Chaveiro do assistente (veja `server/src/agent.rs`, "Chaves e modelo"): as chaves da API guardadas, a que
 * está em uso e o modelo.
 *
 * - `scope="admin"` (painel do administrador): as chaves do app, que valem para todo mundo. Só o dono muda.
 * - `scope="me"` (Configurações → Assistente): as chaves da própria pessoa. Sem escolher uma, vale a do app;
 *   o modelo só se escolhe com chave própria (com a do app, é o dono quem paga e escolhe).
 *
 * Cada chave é de um provedor (Anthropic, OpenAI, Gemini, DeepSeek, Qwen, Mistral…; `server/src/agent_llm.rs`) e
 * tem o seu modelo. Ao adicionar, escolher o provedor e colar a chave busca a lista de modelos dele.
 *
 * As chaves aparecem escondidas (início e fim); o olho busca a chave inteira no servidor.
 */
import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Trash2, Copy, Plus, KeyRound, Building2, Server, Cpu, Users, UserPlus, X, Repeat, CalendarClock, RefreshCw, Coins, Loader2, Globe, AudioLines } from 'lucide-react';
import { isTauri } from '../lib/env.js';
import Avatar, { UserName } from './Avatar.jsx';
import { plain } from '../lib/text.js';
import { useStore } from '../store.js';
import { StopWordsEditor } from './VoiceAgent.jsx';
import './agent.css';

const PATHS = {
  admin: { view: '/api/admin/agent', keys: '/api/admin/agent/keys', models: '/api/admin/agent/models' },
  me: { view: '/api/agent/settings', keys: '/api/agent/keys', models: '/api/agent/models' },
};

const modelLabel = (m) => (m.name === m.id ? m.id : `${m.name} (${m.id})`);

export default function AgentKeys({ scope = 'me' }) {
  const paths = PATHS[scope];
  const admin = scope === 'admin';
  const [info, setInfo] = useState(null);
  const [models, setModels] = useState([]);
  const [modelsError, setModelsError] = useState('');
  const [shown, setShown] = useState({}); // id -> chave inteira
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [custom, setCustom] = useState(false); // digitando um modelo fora da lista
  const st = useStore.getState();
  const api = () => st.api();

  // o modelo em uso: no painel, o do app; com chave própria, o da chave (as de antes guardavam à parte)
  const currentOf = (d) => {
    if (admin) return d.model || '';
    const own = (d.keys || []).find((k) => k.active);
    return own ? own.model || d.model || '' : '';
  };
  const apply = (d) => {
    setInfo(d);
    setModel(currentOf(d));
  };
  const loadModels = () =>
    api()
      .get(paths.models)
      .then(
        (d) => {
          setModels(d.models || []);
          setModelsError(d.error || '');
        },
        () => {},
      );
  useEffect(() => {
    api()
      .get(paths.view)
      .then((d) => {
        apply(d);
        setModels(d.models || []);
      }, () => setInfo(null));
    loadModels();
  }, [scope]);

  if (!info) return null;
  const canEdit = admin ? info.canEdit : true;
  const keys = info.keys || [];
  const localActive = !admin && info.active === 'local';
  const ownActive = !admin && Boolean(info.active) && !localActive;
  const activeKey = keys.find((k) => k.active);
  // o provedor de onde vem o modelo (a chave em uso)
  const provider = admin ? info.provider || 'anthropic' : activeKey?.provider || 'anthropic';

  const run = async (fn, done) => {
    setBusy(true);
    try {
      apply(await fn());
      if (done) st.notify(done, 'info');
      return true;
    } catch (e) {
      st.notify(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const choose = async (id) => {
    if (await run(() => api().put(paths.view, { active: id }))) loadModels();
  };
  const remove = (k) => run(() => api().del(`${paths.keys}/${encodeURIComponent(k.id)}`), 'Chave apagada');
  const toggleShow = async (k) => {
    if (shown[k.id]) return setShown(({ [k.id]: _, ...rest }) => rest);
    try {
      const d = await api().get(`${paths.keys}/${encodeURIComponent(k.id)}/reveal`);
      setShown((s) => ({ ...s, [k.id]: d.key }));
    } catch (e) {
      st.notify(e.message);
    }
  };
  const copy = async (k) => {
    try {
      const full = shown[k.id] || (await api().get(`${paths.keys}/${encodeURIComponent(k.id)}/reveal`)).key;
      await navigator.clipboard.writeText(full);
      st.notify('Chave copiada', 'info');
    } catch (e) {
      st.notify(e.message || 'Não deu para copiar');
    }
  };
  const saveModel = (value) => {
    const m = value.trim();
    if (m === currentOf(info)) return;
    run(() => api().put(paths.view, { model: m }), m ? `Modelo: ${m}` : 'Modelo padrão');
  };

  // o servidor de modelos serve só o modelo que ele carregou
  const modelEditable = canEdit && (admin || ownActive) && !activeKey?.local;
  const name = `agent-key-${scope}`;
  // a lista do seletor: os modelos da chave, mais o atual se ele não estiver nela
  const current = admin ? info.model : model;
  const options = current && !models.some((m) => m.id === current) ? [...models, { id: current, name: current }] : models;
  // "igual ao do app" só tem sentido numa chave própria da Anthropic de antes (sem modelo guardado)
  const sameAsApp = !admin && (!ownActive || (provider === 'anthropic' && !activeKey?.model));
  const providerName = admin ? info.providerName : activeKey?.providerName || info.appProvider;

  return (
    <div className="agent-keys">
      <h3>{admin ? 'Assistente' : 'Chave e modelo'}</h3>
      {admin && (
        <label className="checkbox">
          <input
            type="checkbox"
            checked={Boolean(info.enabled)}
            disabled={!canEdit || busy}
            onChange={(e) => run(() => api().put(paths.view, { enabled: e.target.checked }), e.target.checked ? 'Assistente ligado' : 'Assistente desligado')}
          />
          <span>
            Ligar o assistente
            <small className="check-hint">
              Aparece para todo mundo (ou só para quem você escolher, abaixo). Ele faz o que a pessoa pede no app, só com o acesso que ela já tem, e pede
              confirmação antes de mandar mensagens, mudar o que é de todos ou apagar.
            </small>
          </span>
        </label>
      )}
      <p className="kv">
        {admin
          ? `O assistente usa a chave marcada, cobrada pelo provedor dela (Anthropic, OpenAI, DeepSeek, Qwen…). ${info.access === 'list' ? 'Ela vale para você e para as pessoas que você liberar abaixo.' : 'Ela vale para todo mundo, menos para quem usar uma chave própria.'}`
          : 'Por padrão, o assistente usa a chave que o administrador configurou. Se quiser, ponha a sua chave da API, de qualquer provedor da lista: aí os pedidos são cobrados na sua conta e você escolhe o modelo.'}
      </p>

      <div className="settings-sec">{admin ? 'Chave da API em uso' : 'Qual chave usar'}</div>
      <div className="agent-keys-list" role="radiogroup" aria-label="Chave em uso">
        {!admin && (
          <KeyRow
            name={name}
            active={!ownActive && !localActive}
            disabled={busy}
            onPick={() => choose('')}
            icon={<Building2 size={18} />}
            title="Chave do app"
            tag="padrão"
            sub={
              info.appKey
                ? `Configurada pelo administrador · ${info.appProvider ? `${info.appProvider} · ` : ''}${info.appModel}`
                : info.appBlocked
                  ? 'O administrador não liberou a chave do app para você'
                  : 'O administrador ainda não pôs uma chave'
            }
          />
        )}
        {!admin && info.localKey && (
          <KeyRow
            name={name}
            active={localActive}
            disabled={busy}
            onPick={() => choose('local')}
            icon={<Cpu size={18} />}
            title={info.localKey.label}
            tag="local"
            sub={`O LLM do servidor de modelos do app · ${info.localKey.model}`}
          />
        )}
        {keys.map((k) => (
          <KeyRow
            key={k.id}
            name={name}
            active={k.active}
            disabled={busy || !canEdit}
            onPick={() => choose(k.id)}
            icon={k.env ? <Server size={18} /> : k.local ? <Cpu size={18} /> : <KeyRound size={18} />}
            title={k.label}
            hint={shown[k.id] || k.hint}
            revealed={Boolean(shown[k.id])}
            sub={[k.providerName, k.model || (k.active ? current : '') || 'modelo do painel', k.baseUrl].filter(Boolean).join(' · ')}
          >
            {canEdit && !k.local && (
              <span className="agent-key-tools">
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => toggleShow(k)}
                  title={shown[k.id] ? 'Esconder' : 'Ver a chave inteira'}
                  aria-label={shown[k.id] ? 'Esconder a chave' : 'Ver a chave inteira'}
                >
                  {shown[k.id] ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
                <button type="button" className="icon-btn" onClick={() => copy(k)} title="Copiar" aria-label="Copiar a chave">
                  <Copy size={16} />
                </button>
                {!k.env && (
                  <button type="button" className="icon-btn danger" disabled={busy} onClick={() => remove(k)} title="Apagar esta chave" aria-label="Apagar esta chave">
                    <Trash2 size={16} />
                  </button>
                )}
              </span>
            )}
          </KeyRow>
        ))}
        {admin && info.localOffline && (
          <p className="kv">
            O servidor de modelos está marcado como padrão, mas não está respondendo agora (o LLM da máquina do nó de mídia está desligado, ou o nó caiu). Enquanto
            isso, vale a próxima chave.
          </p>
        )}
        {!keys.length && (
          <p className="agent-keys-empty">
            {admin ? 'Nenhuma chave ainda. Sem chave, o assistente não funciona, mesmo ligado.' : 'Você ainda não pôs nenhuma chave sua.'}
          </p>
        )}
      </div>

      {canEdit ? (
        <AddKey
          providers={info.providers || []}
          paths={paths}
          api={api}
          disabled={busy}
          onAdded={(d) => {
            apply(d);
            loadModels();
          }}
        />
      ) : (
        <p className="kv">Só o dono do app mexe nas chaves.</p>
      )}

      <div className="settings-sec">Modelo{providerName ? ` · ${providerName}` : ''}</div>
      <div className="agent-model">
        <Cpu size={18} className="ico-purple" aria-hidden="true" />
        {custom ? (
          <form
            className="agent-model-custom"
            onSubmit={(e) => {
              e.preventDefault();
              setCustom(false);
              saveModel(model);
            }}
          >
            <input autoFocus value={model} placeholder="nome do modelo" onChange={(e) => setModel(e.target.value)} aria-label="Nome do modelo" disabled={busy} />
            <button className="btn" type="submit" disabled={busy || !model.trim()}>
              Usar
            </button>
            <button
              className="btn ghost"
              type="button"
              onClick={() => {
                setCustom(false);
                setModel(currentOf(info));
              }}
            >
              Cancelar
            </button>
          </form>
        ) : (
          <select
            value={current || ''}
            disabled={!modelEditable || busy}
            aria-label="Modelo do assistente"
            onChange={(e) => {
              if (e.target.value === OTHER) {
                setModel('');
                setCustom(true);
                return;
              }
              setModel(e.target.value);
              saveModel(e.target.value);
            }}
          >
            {sameAsApp && <option value="">Igual ao do app ({info.appModel})</option>}
            {!sameAsApp && !current && <option value="">Escolha um modelo</option>}
            {options.map((m) => (
              <option key={m.id} value={m.id}>
                {modelLabel(m)}
                {admin && provider === 'anthropic' && m.id === info.defaultModel ? ' · padrão' : ''}
              </option>
            ))}
            <option value={OTHER}>Outro modelo…</option>
          </select>
        )}
      </div>
      {modelsError && modelEditable && <p className="agent-model-note error-text">Não deu para buscar a lista de modelos: {modelsError}</p>}
      <p className="agent-model-note">
        {admin
          ? info.access === 'list'
            ? 'Vale para você e para quem você liberar abaixo.'
            : 'Vale para todos que usam a chave do app.'
          : ownActive
            ? 'Vale só para você, com a sua chave.'
            : 'Com a chave do app, o modelo é o que o administrador escolheu. Para escolher, use uma chave sua.'}
        {(admin || ownActive) && provider !== 'anthropic' && ' Com este provedor, a pesquisa na internet é a do próprio app (Pesquisa na internet, no painel do administrador).'}
      </p>
      {!admin && (
        <>
          <div className="settings-sec">Confirmações</div>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={Boolean(info.auto)}
              disabled={busy}
              onChange={(e) =>
                run(() => api().put(paths.view, { auto: e.target.checked }), e.target.checked ? 'Modo automático ligado' : 'Modo automático desligado')
              }
            />
            <span>
              Modo automático
              <small className="check-hint">
                O assistente faz as ações sem pedir confirmação: mandar mensagens, pôr música, mudar canais e cargos, agendar e apagar. Antes de apagar
                algo que não tem volta, ele confere com você no texto.
              </small>
            </span>
          </label>
          <div className="settings-sec">Conversa por voz</div>
          <WakeSetting info={info} busy={busy} run={run} api={api} path={paths.view} />
          <StopWordsEditor
            label="Frases para parar a fala"
            words={info.stopWords || []}
            defaults={info.stopWordsDefault || []}
            busy={busy}
            onSave={(list) => run(() => api().put(paths.view, { stopWords: list }), 'Frases para parar a fala salvas')}
            hint="Quando você conversa por voz com o seu assistente e ele está respondendo, falar uma destas frases (sozinha ou com até duas palavras a mais) faz ele parar de falar na hora. Também dá para parar no botão quadrado, na janela do assistente ou no painel do topo."
          />
          <AgentMcp info={info} busy={busy} run={run} api={api} path={paths.view} />
        </>
      )}
      {admin && <AppAccess info={info} canEdit={canEdit} busy={busy} run={run} api={api} />}
      {admin && <AppRepeat info={info} canEdit={canEdit} busy={busy} run={run} api={api} />}
      {admin && info.search && <AppSearch info={info} canEdit={canEdit} busy={busy} run={run} api={api} />}
      {admin && <AppUsage api={api} />}
      {admin && <AppVoice api={api} />}
      {admin && <AppJobs api={api} />}
    </div>
  );
}

/**
 * Outros apps (MCP): programas com IA do computador (Claude Desktop, Claude Code, Cursor…) usam o assistente pelo
 * app do Windows, que roda com `--mcp` como servidor MCP (veja `server/src/agent_mcp.rs`). Começa desligado; a
 * escolha é da conta, e cada app do Windows em que ela está entrada guarda o login para a ponte.
 */
/**
 * Conversar por voz com o assistente pessoal só quando chamado pela palavra de ativação (como no canal de voz): o
 * microfone fica ouvindo, mas só o que vem depois da palavra vira pedido.
 */
function WakeSetting({ info, busy, run, api, path }) {
  const wake = info.voiceWake || { on: false, word: 'assistente' };
  const [word, setWord] = useState(wake.word || 'assistente');
  useEffect(() => setWord(wake.word || 'assistente'), [wake.word]);
  const changed = word.trim().toLowerCase() !== (wake.word || '').toLowerCase();
  const save = (on, w = word) => run(() => api().put(path, { voiceWake: { on, word: w.trim() } }), on ? `Só responde quando você disser “${w.trim()}”` : 'Cada fala vira um pedido');
  return (
    <>
      <label className="checkbox">
        <input type="checkbox" checked={Boolean(wake.on)} disabled={busy} onChange={(e) => save(e.target.checked, word.trim() ? word : 'assistente')} />
        <span>
          Só responder quando eu chamar
          <small className="check-hint">
            O microfone fica ligado, mas o assistente só responde ao que vem depois da palavra de ativação, como no canal de voz (“{(word || 'assistente').trim()}, que horas são?”).
            Dizer só a palavra e esperar também funciona: a fala seguinte vira o pedido.
          </small>
        </span>
      </label>
      {wake.on && (
        <div className="field">
          <label htmlFor="agent-wake-word">Palavra de ativação</label>
          <div className="gs-name-row">
            <input id="agent-wake-word" value={word} maxLength={24} disabled={busy} onChange={(e) => setWord(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && changed && word.trim() && save(true)} />
            <button type="button" className="btn small-btn" disabled={busy || !changed || !word.trim()} onClick={() => save(true)}>
              Salvar
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function AgentMcp({ info, busy, run, api, path }) {
  const [app, setApp] = useState(null); // { exe, args } do app do Windows; false = versão sem o MCP
  useEffect(() => {
    if (!isTauri) return;
    import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('mcp_info'))
      .then(setApp, () => setApp(false));
  }, []);
  const on = Boolean(info.mcp);
  // no navegador e no celular a opção só aparece ligada, para desligar
  if (!isTauri && !on) {
    return (
      <>
        <div className="settings-sec">Outros apps (MCP)</div>
        <p className="kv">No app do PadoSpeak para Windows, dá para deixar programas com IA do computador (Claude Desktop, Claude Code, Cursor…) usarem o assistente.</p>
      </>
    );
  }
  const toggle = async (value) => {
    const ok = await run(() => api().put(path, { mcp: value }), value ? 'Outros apps podem usar o assistente' : 'Outros apps não usam mais o assistente');
    if (ok) useStore.getState().loadAgentAccess();
  };
  const exe = app?.exe || '';
  const cli = `claude mcp add padospeak -- "${exe}" --mcp`;
  const config = JSON.stringify({ mcpServers: { padospeak: { command: exe, args: ['--mcp'] } } }, null, 2);
  // DeepSeek harness (dsh): uma entrada do plugin dsh-mcp-client no cordis.patch.yml (aspas simples: as barras
  // do caminho ficam como estão). O tempo da ferramenta passa dos 60 s padrão porque a confirmação no PadoSpeak
  // espera até 3 minutos.
  const yaml = `- insert:
    - id: mcp-padospeak
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: padospeak
        transport: stdio
        command: '${exe.replace(/'/g, "''")}'
        args: ['--mcp']
        toolCallTimeoutMs: 200000`;
  const snippet = (text, label) => (
    <div className="agent-mcp-snippet">
      <pre>{text}</pre>
      <button type="button" className="icon-btn" onClick={() => copy(text)} title="Copiar" aria-label={label}>
        <Copy size={16} />
      </button>
    </div>
  );
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      useStore.getState().notify('Copiado', 'info');
    } catch {
      useStore.getState().notify('Não deu para copiar');
    }
  };
  return (
    <>
      <div className="settings-sec">Outros apps (MCP)</div>
      <label className="checkbox">
        <input type="checkbox" checked={on} disabled={busy || (isTauri && app === false)} onChange={(e) => toggle(e.target.checked)} />
        <span>
          Usar o assistente em outros apps
          <small className="check-hint">
            Programas com IA deste computador (Claude Desktop, Claude Code, Cursor e outros que aceitam MCP) passam a usar o assistente do PadoSpeak
            em nome da sua conta, com as mesmas ferramentas e permissões daqui. Quem pensa é a IA do outro programa, então não gasta a chave do
            assistente. As ações que o assistente confirmaria aparecem no PadoSpeak para você permitir ou recusar.
          </small>
        </span>
      </label>
      {isTauri && app === false && <p className="kv">Atualize o app do Windows para usar esta opção.</p>}
      {isTauri && app && on && (
        <details className="agent-mcp-how">
          <summary>Como usar</summary>
          <ol>
            <li>
              No <b>Claude Code</b>, rode no terminal:
              {snippet(cli, 'Copiar o comando do Claude Code')}
            </li>
            <li>
              No <b>Claude Desktop</b>, Cursor e outros: ponha isto no arquivo de servidores MCP do programa (no Claude Desktop, em Configurações →
              Desenvolvedor → Editar configuração) e reinicie o programa:
              {snippet(config, 'Copiar a configuração do MCP')}
            </li>
            <li>
              No <b>DeepSeek harness</b> (dsh 0.2): acrescente isto ao <code>cordis.patch.yml</code> do perfil, em{' '}
              <code>$DSH_HOME/profiles/&lt;perfil&gt;/</code> (ou em <code>$DSH_HOME/cordis.patch.yml</code>, para todos os perfis), sem apagar o que já
              está no arquivo, e reinicie o dsh. As ferramentas aparecem como <code>mcp__padospeak__…</code>:
              {snippet(yaml, 'Copiar a configuração do DeepSeek harness')}
            </li>
            <li>Peça no outro programa, por exemplo: “resuma o que falaram hoje no PadoSpeak” ou “mande um oi para a Ana no PadoSpeak”.</li>
          </ol>
          <small className="kv">
            Vale para os apps do Windows em que você está com esta conta. Para confirmar as ações, deixe o PadoSpeak aberto (aqui ou no celular). Para
            parar, desligue a opção ou saia da conta no app. Depois que o app se atualiza, reinicie o outro programa se ele perder o PadoSpeak.
          </small>
        </details>
      )}
    </>
  );
}

/**
 * Adicionar uma chave: o provedor, a chave (e o endereço, no "Outro") e o modelo. Com o provedor escolhido e a chave
 * colada, a lista de modelos vem do próprio provedor (o que também confere a chave); sem lista, digita-se o nome.
 */
function AddKey({ providers, paths, api, disabled, onAdded }) {
  const [provider, setProvider] = useState('anthropic');
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  // a busca: idle | loading | ok | error
  const [probe, setProbe] = useState({ state: 'idle', models: [], error: '' });
  const [model, setModel] = useState('');
  const [typing, setTyping] = useState(false); // digitando um modelo fora da lista
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const preset = providers.find((p) => p.id === provider) || providers[0] || { id: 'anthropic', name: 'Anthropic' };
  const needsUrl = Boolean(preset.custom);
  const ready = key.trim().length >= 8 && (!needsUrl || /^https?:\/\/.{4,}/.test(baseUrl.trim()));

  // escolheu o provedor (ou colou a chave): busca os modelos dele, um pouco depois de parar de digitar
  useEffect(() => {
    const n = ++seq.current;
    setModel('');
    setTyping(false);
    if (!ready) {
      setProbe({ state: 'idle', models: [], error: '' });
      return;
    }
    setProbe((p) => ({ ...p, state: 'loading', error: '' }));
    const t = setTimeout(() => {
      api()
        .post(`${paths.models}/probe`, { provider, apiKey: key.trim(), baseUrl: needsUrl ? baseUrl.trim() : undefined })
        .then(
          (d) => {
            if (n !== seq.current) return;
            const list = d.models || [];
            setProbe({ state: 'ok', models: list, error: '' });
            setModel(list[0]?.id || '');
            setTyping(list.length === 0);
          },
          (e) => n === seq.current && setProbe({ state: 'error', models: [], error: e.message }),
        );
    }, 600);
    return () => clearTimeout(t);
  }, [provider, key, baseUrl, ready]);

  const add = async () => {
    setBusy(true);
    try {
      const d = await api().post(paths.keys, {
        label: label.trim(),
        apiKey: key.trim(),
        provider,
        baseUrl: needsUrl ? baseUrl.trim() : undefined,
        model: model.trim(),
      });
      setKey('');
      setLabel('');
      setBaseUrl('');
      onAdded(d);
      useStore.getState().notify('Chave guardada', 'info');
    } catch (e) {
      useStore.getState().notify(e.message);
    } finally {
      setBusy(false);
    }
  };
  const off = disabled || busy;
  const canAdd = ready && probe.state === 'ok' && model.trim() && !off;

  return (
    <form
      className="agent-key-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (canAdd) add();
      }}
    >
      <div className="agent-key-add-head">
        <Plus size={16} aria-hidden="true" />
        <b>Adicionar uma chave</b>
        <small>{preset.custom ? 'O endereço e a chave do serviço (Ollama, vLLM, LM Studio, um proxy…)' : `Crie em ${preset.console}`}</small>
      </div>
      <div className="agent-key-add-provider">
        <label className="agent-key-field">
          <span>Provedor</span>
          <select value={provider} onChange={(e) => setProvider(e.target.value)} disabled={off} aria-label="Provedor da chave">
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {needsUrl && (
          <label className="agent-key-field grow">
            <span>Endereço da API</span>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="http://localhost:11434/v1"
              disabled={off}
              inputMode="url"
              spellCheck={false}
            />
          </label>
        )}
      </div>
      <div className="agent-key-add-fields">
        <input placeholder="Nome (opcional)" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} disabled={off} aria-label="Nome da chave" />
        <input
          type="password"
          autoComplete="off"
          placeholder={preset.placeholder || 'chave da API'}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          disabled={off}
          aria-label={`Chave da API de ${preset.name}`}
        />
      </div>
      {ready && (
        <div className="agent-key-add-model" aria-live="polite">
          {probe.state === 'loading' && (
            <span className="agent-key-probe">
              <Loader2 size={14} className="spin" aria-hidden="true" /> Buscando os modelos de {preset.name}…
            </span>
          )}
          {probe.state === 'error' && <span className="agent-key-probe error-text">{probe.error}</span>}
          {probe.state === 'ok' && (
            <label className="agent-key-field grow">
              <span>
                Modelo
                {probe.models.length > 0 ? ` (${probe.models.length} disponíveis)` : ' (o provedor não lista os modelos: digite o nome)'}
              </span>
              {typing ? (
                <input autoFocus={probe.models.length > 0} value={model} onChange={(e) => setModel(e.target.value)} placeholder="nome do modelo" disabled={off} spellCheck={false} />
              ) : (
                <select
                  value={model}
                  disabled={off}
                  onChange={(e) => {
                    if (e.target.value === OTHER) {
                      setModel('');
                      setTyping(true);
                      return;
                    }
                    setModel(e.target.value);
                  }}
                >
                  {probe.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {modelLabel(m)}
                    </option>
                  ))}
                  <option value={OTHER}>Outro modelo…</option>
                </select>
              )}
            </label>
          )}
          <button className="btn" type="submit" disabled={!canAdd}>
            {busy ? 'Conferindo…' : 'Adicionar'}
          </button>
        </div>
      )}
      {!preset.webSearch && <small className="kv">Com este provedor, a pesquisa na internet é a do próprio app (o serviço escolhido no painel do administrador).</small>}
    </form>
  );
}

/**
 * Quem usa o assistente (painel): todo mundo, ou só as pessoas que o dono liberar (por nome de usuário). Para
 * quem não está na lista, o assistente nem aparece; quem está nela usa a chave e o modelo do app.
 */
function AppAccess({ info, canEdit, busy, run, api }) {
  const [name, setName] = useState('');
  const people = info.people || [];
  const list = info.access === 'list';
  const setAccess = (v) => run(() => api().put('/api/admin/agent', { access: v }), v === 'list' ? 'Só as pessoas escolhidas' : 'Assistente para todos');
  const add = async () => {
    if (await run(() => api().post('/api/admin/agent/people', { username: name.trim() }), 'Liberado')) setName('');
  };
  return (
    <div className="agent-access">
      <div className="settings-sec">
        <Users size={14} aria-hidden="true" /> Quem usa o assistente
      </div>
      <div className="agent-access-opts" role="radiogroup" aria-label="Quem usa o assistente">
        <label className="checkbox">
          <input type="radio" name="agent-access" checked={!list} disabled={!canEdit || busy} onChange={() => setAccess('all')} />
          <span>
            Todo mundo
            <small className="check-hint">O assistente aparece para todos. Quem não usar uma chave própria usa a do app.</small>
          </span>
        </label>
        <label className="checkbox">
          <input type="radio" name="agent-access" checked={list} disabled={!canEdit || busy} onChange={() => setAccess('list')} />
          <span>
            Só as pessoas que eu escolher
            <small className="check-hint">
              O assistente só aparece para quem você liberar, com a chave e o modelo do app. Para os outros, ele não aparece. Você
              (@{info.owner}) sempre tem acesso.
            </small>
          </span>
        </label>
      </div>
      {list && (
        <>
          {canEdit && (
            <form
              className="adm-grant"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim()) add();
              }}
            >
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="nome_de_usuario" aria-label="Usuário para liberar o assistente" disabled={busy} />
              <button className="btn" disabled={busy || !name.trim()}>
                <UserPlus size={15} /> Liberar
              </button>
            </form>
          )}
          {people.length === 0 ? (
            <p className="kv">Ninguém liberado ainda: só você vê o assistente.</p>
          ) : (
            <div className="adm-viewers">
              {people.map((p) => (
                <div className="block-row" key={p.user.id}>
                  <Avatar user={p.user} size={22} frame={false} />
                  <span className="nm">
                    <UserName user={p.user} /> <small>@{p.user.username}</small>
                  </span>
                  {canEdit && (
                    <button
                      type="button"
                      className="gloss mini"
                      title="Tirar a liberação"
                      aria-label={`Tirar a liberação de ${plain(p.user.displayName) || p.user.username}`}
                      disabled={busy}
                      onClick={() => run(() => api().del(`/api/admin/agent/people/${encodeURIComponent(p.user.id)}`), 'Liberação retirada')}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Quem pode agendar com o assistente tarefas que se repetem ("todo dia às 9h…"). Agendar uma vez vale para todos. */
const REPEAT_OPTS = [
  ['none', 'Ninguém', 'O assistente só agenda tarefas para uma vez. As que já repetiam rodam a próxima vez e param.'],
  ['admins', 'Só administradores do app', 'Quem vê o painel do administrador pode repetir; os outros agendam uma vez só.'],
  ['all', 'Todo mundo', 'Qualquer pessoa com o assistente pode agendar tarefas que se repetem (as do assistente, no mínimo de hora em hora).'],
];
const REPEAT_DONE = { none: 'Repetir desligado', admins: 'Repetir só para administradores', all: 'Repetir para todos' };

function AppRepeat({ info, canEdit, busy, run, api }) {
  const value = info.repeat || 'admins';
  return (
    <div className="agent-access">
      <div className="settings-sec">
        <Repeat size={14} aria-hidden="true" /> Tarefas agendadas que se repetem
      </div>
      <div className="agent-access-opts" role="radiogroup" aria-label="Quem agenda tarefas que se repetem">
        {REPEAT_OPTS.map(([v, label, hint]) => (
          <label key={v} className="checkbox">
            <input
              type="radio"
              name="agent-repeat"
              checked={value === v}
              disabled={!canEdit || busy}
              onChange={() => run(() => api().put('/api/admin/agent', { repeat: v }), REPEAT_DONE[v])}
            />
            <span>
              {label}
              <small className="check-hint">{hint}</small>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

/**
 * A pesquisa na internet do próprio app (painel), para os modelos sem a da Anthropic: o serviço (DuckDuckGo sem
 * chave, Brave, Tavily, Exa, Serper ou um SearXNG) e a chave dele. Salvar faz uma pesquisa de teste antes.
 */
function AppSearch({ info, canEdit, busy, run, api }) {
  const s = info.search;
  const [engine, setEngine] = useState(s.engine);
  const [key, setKey] = useState('');
  const [base, setBase] = useState(s.base || '');
  useEffect(() => {
    setEngine(s.engine);
    setBase(s.base || '');
    setKey('');
  }, [s.engine, s.base]);
  const e = s.engines.find((x) => x.id === engine) || s.engines[0];
  const current = s.engines.find((x) => x.id === s.engine);
  const stored = s.keys?.[engine];
  const changed = engine !== s.engine || key.trim() || (e.url && base.trim() !== (s.base || ''));
  // o SearXNG sem endereço usa o do nó de mídia
  const missing = (e.keyed && !key.trim() && !stored) || (e.url && !base.trim() && !s.node);
  const off = !canEdit || busy;
  const save = () =>
    run(
      () => api().put('/api/admin/agent', { searchEngine: engine, searchKey: key.trim() || undefined, searchBase: e.url ? base.trim() : undefined }),
      engine === 'off' ? 'Pesquisa do app desligada' : `Pesquisa na internet: ${e.name}`,
    );
  const anthropic = (info.provider || 'anthropic') === 'anthropic';
  return (
    <form
      className="agent-access agent-search"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (changed && !missing && !off) save();
      }}
    >
      <div className="settings-sec">
        <Globe size={14} aria-hidden="true" /> Pesquisa na internet
      </div>
      <small className="kv">
        Os modelos da Anthropic usam a pesquisa da própria Anthropic. Os outros provedores (e a Anthropic, quando a organização da chave não a
        liberou) usam este serviço{anthropic ? '' : ', que vale agora para a chave do app'}.
      </small>
      <div className="agent-key-add-provider">
        <label className="agent-key-field">
          <span>Serviço</span>
          <select value={engine} onChange={(ev) => setEngine(ev.target.value)} disabled={off} aria-label="Serviço de pesquisa na internet">
            {s.engines.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        {e.keyed && (
          <label className="agent-key-field grow">
            <span>{stored ? `Chave (guardada: ${stored})` : 'Chave'}</span>
            <input
              type="password"
              autoComplete="off"
              value={key}
              onChange={(ev) => setKey(ev.target.value)}
              placeholder={stored ? 'cole outra para trocar' : `chave do ${e.name}`}
              disabled={off}
              aria-label={`Chave do ${e.name}`}
            />
          </label>
        )}
        {e.url && (
          <label className="agent-key-field grow">
            <span>Endereço</span>
            <input
              value={base}
              onChange={(ev) => setBase(ev.target.value)}
              placeholder={s.node ? `vazio: o do nó “${s.node}”` : 'https://busca.exemplo.com'}
              disabled={off}
              inputMode="url"
              spellCheck={false}
            />
          </label>
        )}
        {canEdit && (
          <button className="btn" type="submit" disabled={!changed || missing || off}>
            {busy ? 'Testando…' : 'Salvar'}
          </button>
        )}
      </div>
      {e.keyed && e.console && (
        <small className="kv">
          Crie a chave em{' '}
          <a href={e.console} target="_blank" rel="noreferrer">
            {e.console.replace(/^https:\/\//, '')}
          </a>
          .
        </small>
      )}
      {e.note && <small className="kv">{e.note}</small>}
      {engine === 'duckduckgo' && engine === s.engine && (
        <small className="kv">
          {s.device ? 'Neste app do Windows, pela internet deste computador. ' : ''}
          {s.node ? `Para quem não está no app do Windows: pelo nó de mídia “${s.node}”.` : 'Nenhum nó de mídia ligado agora: quem não está no app do Windows pesquisa por este servidor.'}
        </small>
      )}
      {engine === 'searxng' && !base.trim() && (
        <small className="kv">
          {s.node ? `Sem endereço: pelo SearXNG do nó de mídia “${s.node}” (na máquina dele).` : 'Sem endereço, a pesquisa vai pelo SearXNG de um nó de mídia, e nenhum está ligado agora.'}
        </small>
      )}
      {engine === s.engine && s.blocked && (
        <small className="error-text">O {current?.name || e.name} bloqueou as pesquisas deste servidor. Escolha outro serviço.</small>
      )}
      {engine === s.engine && !s.blocked && !s.ready && s.engine !== 'off' && <small className="error-text">Falta configurar este serviço.</small>}
    </form>
  );
}

const USAGE_RANGES = [
  [7, '7 dias'],
  [30, '30 dias'],
  [0, 'Tudo'],
];
const fmtTokens = (n) => new Intl.NumberFormat('pt-BR', { notation: n >= 10000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(n || 0);

/**
 * Assistente por voz (painel): o servidor de modelos de voz (direto ou pelo nó de mídia), se o reconhecimento de voz
 * e a voz respondem, e a voz das respostas (só o dono escolhe). Os administradores de cada servidor ligam o
 * assistente nos canais de voz nas configurações do servidor.
 */
function AppVoice({ api }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api()
      .get('/api/admin/agent/voice')
      .then(setData, (e) => useStore.getState().notify(e.message));
  useEffect(() => {
    load();
  }, []);
  const st = data?.status;
  const route = st?.route === 'direct' ? 'direto (VOICE_ASR_URL e VOICE_TTS_URL)' : st?.route === 'node' ? `pelo nó de mídia “${st.node}”` : null;
  const speakers = st?.tts?.speakers?.length ? st.tts.speakers : [data?.speaker].filter(Boolean);
  const pick = async (speaker) => {
    setBusy(true);
    try {
      const d = await api().put('/api/admin/agent/voice', { speaker });
      setData((cur) => ({ ...cur, speaker: d.speaker }));
    } catch (e) {
      useStore.getState().notify(e.message);
    } finally {
      setBusy(false);
    }
  };
  const ok = (v) => (v ? 'respondendo' : 'sem resposta');
  return (
    <div className="agent-access agent-voice">
      <div className="settings-sec agent-jobs-head">
        <AudioLines size={14} aria-hidden="true" /> Voz
        <button type="button" className="gloss mini" title="Conferir de novo" aria-label="Conferir o servidor de modelos de voz" onClick={load}>
          <RefreshCw size={13} />
        </button>
      </div>
      {!data ? (
        <p className="kv">Carregando…</p>
      ) : !route ? (
        <p className="kv">
          Sem servidor de modelos de voz: ligue um nó de mídia na máquina com o servidor de modelos (ele é encontrado sozinho em 127.0.0.1:8770 e
          8775), ou defina VOICE_ASR_URL e VOICE_TTS_URL neste servidor.
        </p>
      ) : (
        <>
          <p className="kv">
            Servidor de modelos {route}. Reconhecimento de voz: {ok(st.asr?.ok)}
            {st.asr?.model ? ` (${st.asr.model})` : ''}. Voz: {ok(st.tts?.ok)}
            {st.tts?.model ? ` (${st.tts.model})` : ''}.{st.error ? ` ${st.error}.` : ''}
          </p>
          <label className="field">
            <span>Voz das respostas</span>
            <select value={data.speaker} disabled={!data.owner || busy} onChange={(e) => pick(e.target.value)}>
              {speakers.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <p className="kv">
        Cada pessoa com acesso ao assistente pode falar com ele na janela dele (o botão do microfone). Nos canais de voz, quem liga são os
        administradores de cada servidor, nas configurações do servidor.
      </p>
    </div>
  );
}

/** Tokens gastos com o assistente por pessoa (painel): no período escolhido, com a parte paga pela chave da própria pessoa. */
function AppUsage({ api }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const load = (d = days) =>
    api()
      .get(`/api/admin/agent/usage?days=${d}`)
      .then(setData, (e) => useStore.getState().notify(e.message));
  useEffect(() => {
    load(days);
  }, [days]);
  const people = data?.people || [];
  const t = data?.total;
  return (
    <div className="agent-access agent-usage">
      <div className="settings-sec agent-jobs-head">
        <Coins size={14} aria-hidden="true" /> Tokens gastos
        <span className="agent-usage-range" role="radiogroup" aria-label="Período">
          {USAGE_RANGES.map(([d, label]) => (
            <button key={d} type="button" role="radio" aria-checked={days === d} className={`gloss mini${days === d ? ' pressed' : ''}`} onClick={() => setDays(d)}>
              {label}
            </button>
          ))}
        </span>
        <button type="button" className="gloss mini" title="Atualizar" aria-label="Atualizar os tokens gastos" onClick={() => load()}>
          <RefreshCw size={13} />
        </button>
      </div>
      {!data ? (
        <p className="kv">Carregando…</p>
      ) : people.length === 0 ? (
        <p className="kv">Ninguém usou o assistente neste período.</p>
      ) : (
        <div className="agent-usage-wrap">
          <table className="agent-usage-table">
            <thead>
              <tr>
                <th scope="col">Pessoa</th>
                <th scope="col">Pedidos</th>
                <th scope="col" title="Tokens de entrada (sem o cache)">Entrada</th>
                <th scope="col" title="Tokens de saída (inclui o raciocínio)">Saída</th>
                <th scope="col" title="Cache lido / escrito">Cache</th>
                <th scope="col">Total</th>
                <th scope="col" title="Parte paga pela chave da própria pessoa">Chave própria</th>
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.user.id}>
                  <th scope="row">
                    <span className="agent-usage-who">
                      <Avatar user={p.user} size={20} frame={false} />
                      <UserName user={p.user} />
                    </span>
                  </th>
                  <td>{fmtTokens(p.total.requests)}</td>
                  <td>{fmtTokens(p.total.input)}</td>
                  <td>{fmtTokens(p.total.output)}</td>
                  <td>
                    {fmtTokens(p.total.cacheRead)} / {fmtTokens(p.total.cacheWrite)}
                  </td>
                  <td className="agent-usage-total" title={`${(p.total.tokens || 0).toLocaleString('pt-BR')} tokens · ${p.total.webSearches} pesquisas`}>
                    {fmtTokens(p.total.tokens)}
                  </td>
                  <td>{p.own.tokens ? fmtTokens(p.own.tokens) : '—'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td>{fmtTokens(t.requests)}</td>
                <td>{fmtTokens(t.input)}</td>
                <td>{fmtTokens(t.output)}</td>
                <td>
                  {fmtTokens(t.cacheRead)} / {fmtTokens(t.cacheWrite)}
                </td>
                <td className="agent-usage-total">{fmtTokens(t.tokens)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <small className="kv">Contado a partir desta versão. Os pedidos das tarefas agendadas entram na conta de quem agendou.</small>
    </div>
  );
}

const JOB_KIND = { message: 'Mensagem', action: 'Ação', task: 'Tarefa do assistente' };
const fmtWhen = (ts) =>
  new Date(ts).toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
function repeatLabel(min) {
  if (!min) return 'uma vez';
  if (min === 1440) return 'todo dia';
  if (min === 10080) return 'toda semana';
  if (min % 1440 === 0) return `a cada ${min / 1440} dias`;
  if (min % 60 === 0) return `a cada ${min / 60} h`;
  return `a cada ${min} min`;
}

/** As tarefas agendadas de todo mundo (painel): de quem é, o que faz, quando roda; o dono pode apagar. */
function AppJobs({ api }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api()
      .get('/api/admin/agent/jobs')
      .then(setData, (e) => useStore.getState().notify(e.message));
  useEffect(() => {
    load();
  }, []);
  const remove = (job) =>
    useStore.getState().openModal({
      type: 'confirm',
      title: 'Apagar a tarefa agendada?',
      text: `${JOB_KIND[job.kind] || 'Tarefa'} de ${plain(job.user.displayName) || job.user.username}: “${job.what}”. Ela não roda mais, e a pessoa recebe um aviso.`,
      confirmLabel: 'Apagar',
      action: async () => {
        setBusy(true);
        try {
          setData(await api().del(`/api/admin/agent/jobs/${encodeURIComponent(job.id)}`));
          useStore.getState().notify('Tarefa apagada', 'info');
        } catch (e) {
          useStore.getState().notify(e.message);
          load();
        } finally {
          setBusy(false);
        }
      },
    });
  const jobs = data?.jobs || [];
  return (
    <div className="agent-access agent-jobs">
      <div className="settings-sec agent-jobs-head">
        <CalendarClock size={14} aria-hidden="true" /> Tarefas agendadas
        {data && <span className="agent-jobs-count">{jobs.length}</span>}
        <button type="button" className="gloss mini" title="Atualizar a lista" aria-label="Atualizar a lista de tarefas agendadas" onClick={load} disabled={busy}>
          <RefreshCw size={13} />
        </button>
      </div>
      {!data ? (
        <p className="kv">Carregando…</p>
      ) : jobs.length === 0 ? (
        <p className="kv">Ninguém tem tarefas agendadas agora.</p>
      ) : (
        <ul className="agent-jobs-list" aria-label="Tarefas agendadas">
          {jobs.map((j) => (
            <li key={j.id} className="agent-job">
              <Avatar user={j.user} size={26} frame={false} />
              <div className="agent-job-main">
                <div className="agent-job-top">
                  <UserName user={j.user} /> <small>@{j.user.username}</small>
                  <span className={`agent-job-kind k-${j.kind}`}>{JOB_KIND[j.kind] || j.kind}</span>
                </div>
                <div className="agent-job-what">{j.what}</div>
                <div className="agent-job-meta">
                  <span title={new Date(j.runAt).toLocaleString('pt-BR')}>Próxima: {fmtWhen(j.runAt)}</span>
                  <span>{repeatLabel(j.repeatMinutes)}</span>
                  {j.runs > 0 && <span>rodou {j.runs}×</span>}
                  {j.lastError && <span className="agent-job-err" title={j.lastError}>último erro: {j.lastError}</span>}
                </div>
              </div>
              {data.canEdit && (
                <button
                  type="button"
                  className="gloss mini danger-ico"
                  title="Apagar esta tarefa"
                  aria-label={`Apagar a tarefa de ${plain(j.user.displayName) || j.user.username}: ${j.what}`}
                  disabled={busy}
                  onClick={() => remove(j)}
                >
                  <Trash2 size={13} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const OTHER = '__outro__';

/** Uma opção da lista de chaves: o círculo de seleção, o ícone, o nome (com "Em uso") e a chave escondida. */
function KeyRow({ name, active, disabled, onPick, icon, title, tag, sub, hint, revealed, children }) {
  return (
    <label className={`agent-key-row${active ? ' on' : ''}${disabled ? ' locked' : ''}`}>
      <input className="sr-only" type="radio" name={name} checked={active} disabled={disabled} onChange={onPick} aria-label={`Usar ${title}`} />
      <span className="agent-key-radio" aria-hidden="true" />
      <span className="agent-key-ico" aria-hidden="true">
        {icon}
      </span>
      <span className="agent-key-name">
        <span className="agent-key-title">
          <b>{title}</b>
          {tag && <span className="agent-key-tag">{tag}</span>}
          {active && <span className="agent-key-badge">Em uso</span>}
        </span>
        {hint && <span className={`agent-key-hint${revealed ? ' full' : ''}`}>{hint}</span>}
        {sub && <small>{sub}</small>}
      </span>
      {children}
    </label>
  );
}
