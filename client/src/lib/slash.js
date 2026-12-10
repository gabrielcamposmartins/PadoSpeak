// Comandos da caixa de mensagem: `/r 12 texto` responde à mensagem 12, `/f 12` favorita, `/gato` manda o
// sticker "gato"… O número é o da mensagem na conversa (aparece no começo da linha com "Numerar as
// mensagens", em Configurações → Funcionalidade). Sem dependência do React: dá para testar com `node --test`.

/** As ações que aparecem ao passar o mouse numa mensagem, por comando. */
export const SLASH_ACTIONS = [
  { cmd: 'r', label: 'Responder', args: '<nº> [texto]' },
  { cmd: 'f', label: 'Favoritar ou tirar das favoritas', args: '<nº>' },
  { cmd: 'p', aliases: ['pin'], label: 'Fixar ou desafixar', args: '<nº>' },
  { cmd: 'nsfw', aliases: ['nfsw'], label: 'Marcar foto ou vídeo como NSFW (só para você)', args: '<nº>' },
  { cmd: 'd', label: 'Excluir para mim', args: '<nº>' },
  { cmd: 'da', label: 'Excluir para todos', args: '<nº>' },
  { cmd: 'e', label: 'Reagir com um emoticon', args: '<nº> <emoticon>' },
];

const byName = new Map(SLASH_ACTIONS.flatMap((a) => [a.cmd, ...(a.aliases || [])].map((n) => [n, a])));

/** A ação de um comando (`pin` → a de `p`), ou `undefined`. */
export const slashAction = (word) => byName.get(String(word || '').toLowerCase());

/**
 * Lê o texto da caixa:
 * - `null`: não é comando (não começa com "/", ou é "//texto" para mandar a barra);
 * - `{ action, n, rest }`: uma ação numa mensagem (`n` pode faltar: `error` diz o que escrever);
 * - `{ word, rest }`: `/palavra` que não é ação (talvez o nome de um sticker).
 */
export function parseSlash(text) {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(String(text || '').trim());
  if (!m) return null;
  const rest = (m[2] || '').trim();
  const action = slashAction(m[1]);
  if (!action) return { word: m[1], rest };
  const num = /^(\d{1,7})(?:\s+([\s\S]*))?$/.exec(rest);
  if (!num) return { action, error: `Use /${action.cmd} ${action.args}` };
  const after = (num[2] || '').trim();
  if (action.cmd === 'e' && !after) return { action, n: Number(num[1]), error: `Use /e ${num[1]} <emoticon>, por exemplo /e ${num[1]} :)` };
  return { action, n: Number(num[1]), rest: after };
}

/**
 * Vários comandos seguidos: `/r 3 /gato olha` responde à mensagem 3 com o sticker "gato" e a legenda
 * "olha"; `/f 2 /p 2` favorita e fixa a 2. Cada comando começa com "/" logo depois do anterior; o resto
 * (a partir da primeira palavra sem barra) é o texto da mensagem.
 * - `null`: não é comando (texto comum, "//texto", ou a primeira `/palavra` não é ação nem sticker);
 * - `{ cmds, text }`: `cmds` = `{ action, n, emote? }` ou `{ word }` (sticker), na ordem;
 * - `{ cmds, error }`: faltou o número (ou o emoticon) de uma ação.
 * `isSticker(palavra)`: se `/palavra` é um sticker (uma `/palavra` desconhecida no meio vira texto).
 */
export function parseChain(text, isSticker = () => false) {
  let s = String(text || '').trim();
  if (!/^\/(?!\/)/.test(s)) return null;
  const cmds = [];
  for (;;) {
    const m = /^\/([^\s/]+)(?=\s|$)/.exec(s);
    if (!m) break;
    const action = slashAction(m[1]);
    let after = s.slice(m[0].length);
    if (action) {
      const num = /^\s+(\d{1,7})(?=\s|$)/.exec(after);
      if (!num) return { cmds, error: `Use /${action.cmd} ${action.args}` };
      after = after.slice(num[0].length);
      const cmd = { action, n: Number(num[1]) };
      if (action.cmd === 'e') {
        const em = /^\s+(\S+)/.exec(after);
        if (!em) return { cmds, error: `Use /e ${num[1]} <emoticon>, por exemplo /e ${num[1]} :)` };
        cmd.emote = em[1];
        after = after.slice(em[0].length);
      }
      cmds.push(cmd);
    } else {
      if (!isSticker(m[1])) {
        if (!cmds.length) return null;
        break;
      }
      cmds.push({ word: m[1] });
    }
    s = after.replace(/^\s+/, '');
    if (!s.startsWith('/') || s.startsWith('//')) break;
  }
  return { cmds, text: s.trim() };
}

/** O "/algo" que está sendo digitado no fim do texto, se o que vem antes é uma sequência de comandos completa. */
export function lastSlashToken(text, isSticker = () => false) {
  const m = /(^|\s)\/([^\s/]*)$/.exec(String(text || ''));
  if (!m) return null;
  const prefix = text.slice(0, m.index + m[1].length).trim();
  if (prefix) {
    const c = parseChain(prefix, isSticker);
    if (!c || c.error || c.text) return null;
  }
  return { prefix, query: m[2] };
}

/** "//texto" vira "/texto" (para mandar uma mensagem que começa com barra). */
export const unescapeSlash = (text) => (/^\/\//.test(text) ? text.slice(1) : text);

const fold = (s) =>
  String(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/**
 * O emoticon de `/e 3 <isto>`: o código (`:)`, `(y)`, maiúsculas tanto faz), o nome (`sorriso`) ou um
 * emoji. `emotes`: a lista `{ code, name }` dos emoticons do app. `null` se não reconhecer.
 */
export function resolveEmote(input, emotes) {
  const t = String(input || '').trim();
  if (!t || t.length > 32 || /\s/.test(t)) return null;
  const exact = emotes.find((e) => e.code === t);
  if (exact) return exact.code;
  const low = t.toLowerCase();
  const code = emotes.find((e) => e.code.toLowerCase() === low);
  if (code) return code.code;
  const name = emotes.find((e) => fold(e.name) === fold(t));
  if (name) return name.code;
  return /\p{Extended_Pictographic}/u.test(t) ? t : null;
}

/** Nome de um sticker padrão para o "/" (sem acento, espaço nem símbolo): "Coração partido" → coracaopartido. */
export const emoteSlug = (name) => fold(name).replace(/[^a-z0-9]/g, '');

/** Chave de uso de um sticker (os mais usados sobem na lista do "/"). */
export const stickerKey = (st) => (st.emote ? `emote:${st.emote}` : `id:${st.id}`);

/**
 * O sticker de `/palavra`: um dos meus pelo nome (maiúsculas e acentos tanto faz; o nome exato ganha) ou um
 * padrão pelo nome sem acento (`/coracao`). `null` se não houver.
 */
export function findSticker(word, mine = [], builtins = []) {
  const w = String(word || '');
  const exact = (mine || []).find((s) => s.name?.toLowerCase() === w.toLowerCase());
  if (exact) return exact;
  const folded = (mine || []).find((s) => s.name && fold(s.name) === fold(w));
  if (folded) return folded;
  const slug = emoteSlug(w);
  const b = slug && builtins.find((e) => emoteSlug(e.name) === slug);
  return b ? { emote: b.code, name: b.name } : null;
}

/**
 * Sugestões enquanto se digita a primeira palavra (`/` até o primeiro espaço): os 3 stickers mais usados no
 * alto (só com a barra), os comandos e os stickers (meus e os padrão) que começam com o que foi digitado.
 * `use`: quantas vezes cada sticker foi mandado (`stickerKey`).
 */
export function slashSuggestions(text, { mine = [], builtins = [], use = {} } = {}, max = 40) {
  // a primeira palavra, ou a próxima "/" depois de comandos completos (`/r 3 /ga`)
  const tok = lastSlashToken(text, (w) => Boolean(findSticker(w, mine, builtins)));
  if (!tok) return [];
  const q = fold(tok.query);
  const all = [
    ...(mine || []).filter((s) => s.name).map((s) => ({ key: stickerKey(s), sticker: s, name: s.name })),
    ...builtins.map((e) => ({ key: `emote:${e.code}`, sticker: { emote: e.code, name: e.name }, name: emoteSlug(e.name) })),
  ];
  const count = (it) => use?.[it.key] || 0;
  const byUse = (a, b) => count(b) - count(a) || a.name.length - b.name.length || a.name.localeCompare(b.name);
  const actions = SLASH_ACTIONS.filter((a) => [a.cmd, ...(a.aliases || [])].some((n) => n.startsWith(q))).map((a) => ({
    key: `a:${a.cmd}`,
    action: a,
  }));
  if (!q) {
    const top = all.filter((it) => count(it) > 0).sort(byUse).slice(0, 3);
    const topKeys = new Set(top.map((it) => it.key));
    const rest = all.filter((it) => !topKeys.has(it.key));
    return [...top.map((it) => ({ ...it, top: true })), ...actions, ...rest].slice(0, max);
  }
  const hits = all.filter((it) => fold(it.name).startsWith(q)).sort(byUse);
  // Já digitou um pedaço: o sticker com esse começo vem antes dos comandos de uma letra.
  return [...hits, ...actions].slice(0, max);
}

/**
 * Números de referência: a última mensagem (enviada ou recebida) é a 0, e a contagem cresce para cima até a
 * mais antiga carregada. `ids`: da mais antiga para a mais nova. `anchorId`: a mensagem que vale como a 0
 * (enquanto um comando é digitado, a última de quando ele começou: assim uma mensagem nova não muda os
 * números); as que chegaram depois dela continuam depois da mais antiga.
 */
export function referenceNumbers(ids, anchorId = null) {
  const out = new Map();
  let a = anchorId ? ids.indexOf(anchorId) : -1;
  if (a < 0) a = ids.length - 1;
  for (let i = a; i >= 0; i--) out.set(ids[i], a - i);
  for (let i = a + 1; i < ids.length; i++) out.set(ids[i], i);
  return out;
}
