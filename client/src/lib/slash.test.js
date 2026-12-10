// node --test client/src/lib/slash.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSlash, resolveEmote, slashSuggestions, unescapeSlash, referenceNumbers, findSticker, emoteSlug, parseChain, lastSlashToken } from './slash.js';

const EMOTES = [
  { code: ':)', name: 'Sorriso' },
  { code: ':D', name: 'Risada' },
  { code: '(L)', name: 'Coração' },
];

test('ações com o número da mensagem', () => {
  assert.equal(parseSlash('/r 12').action.cmd, 'r');
  assert.equal(parseSlash('/r 12').n, 12);
  assert.equal(parseSlash('/r 12 bom dia!').rest, 'bom dia!');
  assert.equal(parseSlash('/pin 3').action.cmd, 'p');
  assert.equal(parseSlash('/P 3').action.cmd, 'p');
  assert.equal(parseSlash('/nfsw 4').action.cmd, 'nsfw');
  assert.equal(parseSlash('/da 7').action.cmd, 'da');
  assert.equal(parseSlash('/d 7').action.cmd, 'd');
  assert.deepEqual([parseSlash('/e 2 :)').n, parseSlash('/e 2 :)').rest], [2, ':)']);
});

test('sem número: diz como escrever', () => {
  assert.match(parseSlash('/f').error, /\/f <nº>/);
  assert.match(parseSlash('/r abc').error, /\/r/);
  assert.match(parseSlash('/e 3').error, /emoticon/);
});

test('palavra que não é ação (sticker) e texto comum', () => {
  assert.deepEqual(parseSlash('/gato'), { word: 'gato', rest: '' });
  assert.deepEqual(parseSlash('/gato olha isso'), { word: 'gato', rest: 'olha isso' });
  assert.equal(parseSlash('oi /r 3'), null);
  assert.equal(parseSlash('//r 3'), null);
  assert.equal(parseSlash('/'), null);
  assert.equal(unescapeSlash('//r 3'), '/r 3');
  assert.equal(unescapeSlash('/r 3'), '/r 3');
});

test('emoticon pelo código, pelo nome ou emoji', () => {
  assert.equal(resolveEmote(':)', EMOTES), ':)');
  assert.equal(resolveEmote(':d', EMOTES), ':D');
  assert.equal(resolveEmote('coracao', EMOTES), '(L)');
  assert.equal(resolveEmote('👍', EMOTES), '👍');
  assert.equal(resolveEmote('abc', EMOTES), null);
  assert.equal(resolveEmote('', EMOTES), null);
});

const BUILTIN = [
  { code: ':)', name: 'Sorriso' },
  { code: '(L)', name: 'Coração' },
  { code: '(U)', name: 'Coração partido' },
];

test('sugestões: ações e stickers pelo começo', () => {
  const st = [
    { id: '1', name: 'gato' },
    { id: '2', name: 'dancinha' },
  ];
  // só a barra: os comandos e depois os stickers
  const all = slashSuggestions('/', { mine: st, builtins: BUILTIN });
  assert.equal(all[0].key, 'a:r');
  assert.equal(all.length, 7 + 2 + 3);
  assert.deepEqual(
    slashSuggestions('/d', { mine: st }).map((s) => s.key),
    ['id:2', 'a:d', 'a:da'],
  );
  assert.deepEqual(slashSuggestions('/ga', { mine: st }).map((s) => s.key), ['id:1']);
  assert.deepEqual(slashSuggestions('/r 3', { mine: st }), []);
  assert.deepEqual(slashSuggestions('oi', { mine: st }), []);
  // padrão pelo nome sem acento
  assert.deepEqual(slashSuggestions('/cora', { builtins: BUILTIN }).map((s) => s.key), ['emote:(L)', 'emote:(U)']);
});

test('os 3 mais usados no alto da lista', () => {
  const st = [
    { id: '1', name: 'gato' },
    { id: '2', name: 'dancinha' },
  ];
  const use = { 'id:2': 5, 'emote:(U)': 9, 'emote::)': 2, 'id:1': 1 };
  const list = slashSuggestions('/', { mine: st, builtins: BUILTIN, use });
  assert.deepEqual(list.slice(0, 3).map((s) => s.key), ['emote:(U)', 'id:2', 'emote::)']);
  assert.ok(list.slice(0, 3).every((s) => s.top));
  assert.equal(list[3].key, 'a:r');
  // cada sticker aparece uma vez só
  assert.equal(new Set(list.map((s) => s.key)).size, list.length);
  // digitando, o mais usado vem antes
  assert.deepEqual(slashSuggestions('/cora', { builtins: BUILTIN, use }).map((s) => s.key), ['emote:(U)', 'emote:(L)']);
});

test('/palavra acha o sticker meu ou o padrão', () => {
  const mine = [
    { id: '1', name: 'Dança1' },
    { id: '2', name: 'sorriso' },
  ];
  assert.equal(findSticker('dança1', mine).id, '1');
  assert.equal(findSticker('danca1', mine).id, '1');
  assert.equal(findSticker('SORRISO', mine, BUILTIN).id, '2'); // o meu ganha do padrão
  assert.deepEqual(findSticker('coracaopartido', [], BUILTIN), { emote: '(U)', name: 'Coração partido' });
  assert.deepEqual(findSticker('Coração', [], BUILTIN), { emote: '(L)', name: 'Coração' });
  assert.equal(findSticker('xyz', mine, BUILTIN), null);
  assert.equal(emoteSlug('Arco-íris'), 'arcoiris');
});

test('números de referência: a última é 0, crescendo para cima', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
  let n = referenceNumbers(ids);
  assert.deepEqual([n.get('m39'), n.get('m38'), n.get('m0')], [0, 1, 39]);
  // digitando um comando: chegaram duas depois da âncora, os números não mudam
  n = referenceNumbers([...ids, 'm40', 'm41'], 'm39');
  assert.deepEqual([n.get('m39'), n.get('m0'), n.get('m40'), n.get('m41')], [0, 39, 40, 41]);
  assert.equal(new Set(n.values()).size, 42);
  // âncora que sumiu: volta a contar da última
  n = referenceNumbers(ids, 'apagada');
  assert.equal(n.get('m39'), 0);
  assert.equal(referenceNumbers([]).size, 0);
});

test('dois comandos seguidos: responder com sticker', () => {
  const isSticker = (w) => ['gato', 'sorriso'].includes(w.toLowerCase());
  let c = parseChain('/r 3 /gato', isSticker);
  assert.deepEqual(c.cmds.map((x) => x.action?.cmd || x.word), ['r', 'gato']);
  assert.equal(c.cmds[0].n, 3);
  assert.equal(c.text, '');
  c = parseChain('/gato /r 3 olha isso', isSticker);
  assert.deepEqual(c.cmds.map((x) => x.action?.cmd || x.word), ['gato', 'r']);
  assert.equal(c.text, 'olha isso');
  c = parseChain('/f 2 /p 2 /e 2 :) /r 2 valeu', isSticker);
  assert.deepEqual(c.cmds.map((x) => x.action?.cmd), ['f', 'p', 'e', 'r']);
  assert.equal(c.cmds[2].emote, ':)');
  assert.equal(c.text, 'valeu');
  // uma /palavra desconhecida depois de um comando vira texto
  c = parseChain('/r 3 /xyz oi', isSticker);
  assert.deepEqual([c.cmds.length, c.text], [1, '/xyz oi']);
  // texto no meio encerra os comandos
  c = parseChain('/r 3 veja /gato', isSticker);
  assert.deepEqual([c.cmds.length, c.text], [1, 'veja /gato']);
  // primeira /palavra desconhecida: texto comum
  assert.equal(parseChain('/xyz oi', isSticker), null);
  assert.equal(parseChain('oi /r 3', isSticker), null);
  assert.equal(parseChain('//r 3', isSticker), null);
  assert.match(parseChain('/r 3 /f', isSticker).error, /\/f <nº>/);
});

test('sugestões para o segundo comando', () => {
  const mine = [{ id: '1', name: 'gato' }];
  const isSticker = (w) => w === 'gato';
  assert.deepEqual(lastSlashToken('/r 3 /ga', isSticker), { prefix: '/r 3', query: 'ga' });
  assert.equal(lastSlashToken('/r 3 oi /ga', isSticker), null);
  assert.equal(lastSlashToken('/r /ga', isSticker), null);
  assert.deepEqual(slashSuggestions('/r 3 /ga', { mine }).map((s) => s.key), ['id:1']);
  assert.deepEqual(lastSlashToken('/gato /', isSticker), { prefix: '/gato', query: '' });
});
