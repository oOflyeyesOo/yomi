'use strict';

// Preferences travel in the URL as /<token>/manifest.json, where
// <token> is "y1-" + base64url(UTF-8 JSON). These tests pin the wire
// format, the strict validation, and the copy of the codec that ships
// inline in public/configure.html.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');

const { TOKEN_PREFIX, decodePreferences, encodePreferences } = require('../src/addon/preferences');

const VALID = {
  catalogs: ['yomi-popular', 'anilist-trending'],
  sfw: true,
  language: 'romaji',
  pageSize: 20,
  idPreference: 'kitsu',
};

const tokenFor = (value) => TOKEN_PREFIX + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

test('token prefix is y1-', () => {
  assert.equal(TOKEN_PREFIX, 'y1-');
});

test('encodes the canonical token for a configuration', () => {
  assert.equal(
    encodePreferences({ catalogs: ['yomi-popular'], sfw: false, language: 'english', pageSize: 25, idPreference: 'mal' }),
    'y1-eyJjYXRhbG9ncyI6WyJ5b21pLXBvcHVsYXIiXSwic2Z3IjpmYWxzZSwibGFuZ3VhZ2UiOiJlbmdsaXNoIiwicGFnZVNpemUiOjI1LCJpZFByZWZlcmVuY2UiOiJtYWwifQ',
  );
});

test('decodes a pinned token', () => {
  assert.deepEqual(
    decodePreferences('y1-eyJjYXRhbG9ncyI6WyJ5b21pLXBvcHVsYXIiXSwic2Z3IjpmYWxzZSwibGFuZ3VhZ2UiOiJlbmdsaXNoIiwicGFnZVNpemUiOjI1LCJpZFByZWZlcmVuY2UiOiJtYWwifQ'),
    { catalogs: ['yomi-popular'], sfw: false, language: 'english', pageSize: 25, idPreference: 'mal' },
  );
});

test('round-trips every allowed value', () => {
  for (const language of ['english', 'romaji', 'japanese']) {
    for (const pageSize of [10, 20, 25]) {
      for (const idPreference of ['mal', 'kitsu', 'anilist']) {
        for (const sfw of [false, true]) {
          const prefs = { catalogs: ['yomi-search'], sfw, language, pageSize, idPreference };
          assert.deepEqual(decodePreferences(encodePreferences(prefs)), prefs);
        }
      }
    }
  }
});

test('returns a fresh object on every decode', () => {
  const token = tokenFor(VALID);
  const first = decodePreferences(token);
  const second = decodePreferences(token);
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
  first.catalogs.push('mutated');
  assert.deepEqual(second.catalogs, VALID.catalogs);
});

test('dedupes repeated catalog ids, preserving order', () => {
  const prefs = decodePreferences(tokenFor({ ...VALID, catalogs: ['b', 'a', 'b', 'a', 'c'] }));
  assert.deepEqual(prefs.catalogs, ['b', 'a', 'c']);
});

test('allows an empty catalog list', () => {
  assert.deepEqual(decodePreferences(tokenFor({ ...VALID, catalogs: [] })).catalogs, []);
});

test('allows the full catalog cap', () => {
  const catalogs = Array.from({ length: 64 }, (_, i) => `catalog-${i}`);
  assert.deepEqual(decodePreferences(tokenFor({ ...VALID, catalogs })).catalogs, catalogs);
});

// ---- Rejections -----------------------------------------------------------

const rejected = [];
const reject = (label, token) => rejected.push([label, token]);

reject('empty string', '');
reject('prefix only', TOKEN_PREFIX);
reject('wrong version prefix', tokenFor(VALID).replace(/^y1-/, 'y2-'));
reject('missing prefix', tokenFor(VALID).slice(3));
reject('padded base64', tokenFor(VALID) + '=');
reject('invalid base64url character', TOKEN_PREFIX + 'abc$');
reject('non-canonical base64url', TOKEN_PREFIX + 'AB');
reject('leading whitespace', ' ' + tokenFor(VALID));
reject('trailing newline', tokenFor(VALID) + '\n');
reject('not JSON', TOKEN_PREFIX + Buffer.from('not json').toString('base64url'));
reject('invalid UTF-8', TOKEN_PREFIX + Buffer.from([0xff, 0xfe, 0x7b, 0x7d]).toString('base64url'));
reject('oversized token', TOKEN_PREFIX + 'A'.repeat(9000));

for (const [label, text] of [
  ['null', 'null'],
  ['array', '[]'],
  ['string', '"y1"'],
  ['number', '42'],
  ['boolean', 'true'],
]) {
  reject(`JSON ${label}`, TOKEN_PREFIX + Buffer.from(text).toString('base64url'));
}

const JSON_KEYS = ['catalogs', 'sfw', 'language', 'pageSize', 'idPreference'];
for (const key of JSON_KEYS) {
  const missing = { ...VALID };
  delete missing[key];
  reject(`missing ${key}`, tokenFor(missing));
}

for (const [label, mutation] of [
  ['catalogs not an array', { catalogs: 'yomi-popular' }],
  ['catalog id not a string', { catalogs: [42] }],
  ['catalog id null', { catalogs: [null] }],
  ['empty catalog id', { catalogs: [''] }],
  ['catalog id with a space', { catalogs: ['yomi popular'] }],
  ['catalog id with a slash', { catalogs: ['yomi/popular'] }],
  ['catalog id too long', { catalogs: ['a'.repeat(65)] }],
  ['catalog id starting with a dash', { catalogs: ['-yomi'] }],
  ['too many catalogs', { catalogs: Array.from({ length: 65 }, (_, i) => `catalog-${i}`) }],
  ['sfw not boolean', { sfw: 'true' }],
  ['sfw number', { sfw: 1 }],
  ['unknown language', { language: 'klingon' }],
  ['language not a string', { language: 1 }],
  ['page size outside the set', { pageSize: 30 }],
  ['page size as a string', { pageSize: '25' }],
  ['page size not an integer', { pageSize: 25.5 }],
  ['unknown id preference', { idPreference: 'anidb' }],
  ['id preference not a string', { idPreference: ['mal'] }],
  ['extra key', { token: 'x' }],
]) {
  reject(label, tokenFor({ ...VALID, ...mutation }));
}

test('rejects malformed tokens', () => {
  for (const [label, token] of rejected) {
    assert.equal(decodePreferences(token), null, label);
  }
});

test('rejects non-string input without throwing', () => {
  for (const value of [undefined, null, 42, true, {}, [], Symbol('token'), () => {}]) {
    assert.equal(decodePreferences(value), null);
  }
});

test('rejects an object with a __proto__ key without polluting Object.prototype', () => {
  const token = TOKEN_PREFIX + Buffer.from(
    '{"catalogs":[],"sfw":false,"language":"english","pageSize":25,"idPreference":"mal","__proto__":{"polluted":true}}',
  ).toString('base64url');
  assert.equal(decodePreferences(token), null);
  assert.equal({}.polluted, undefined);
});

test('encodePreferences refuses invalid preferences', () => {
  for (const value of [null, undefined, {}, { ...VALID, pageSize: 30 }, { ...VALID, language: 'klingon' }]) {
    assert.throws(() => encodePreferences(value), TypeError);
  }
});

test('encodePreferences writes deduped catalogs', () => {
  assert.deepEqual(decodePreferences(encodePreferences({ ...VALID, catalogs: ['a', 'a', 'b'] })).catalogs, ['a', 'b']);
});

// ---- configure.html codec -------------------------------------------------

function loadConfigureCodec() {
  const html = readFileSync(require.resolve('../public/configure.html'), 'utf8');
  const match = html.match(/<script id="preferences-codec">([\s\S]*?)<\/script>/);
  assert.ok(match, 'configure.html contains a <script id="preferences-codec"> block');
  const window = {};
  vm.runInNewContext(match[1], { window, TextEncoder, TextDecoder, atob, btoa, Uint8Array });
  assert.equal(typeof window.YomiPreferences, 'object', 'the codec exposes window.YomiPreferences');
  return window.YomiPreferences;
}

test('configure codec and server agree on valid tokens', () => {
  const page = loadConfigureCodec();
  // Objects from the vm context carry its prototypes; compare as plain JSON.
  const plain = (value) => (value === null ? null : JSON.parse(JSON.stringify(value)));
  const cases = [
    VALID,
    { catalogs: [], sfw: false, language: 'english', pageSize: 25, idPreference: 'mal' },
    { catalogs: ['a', 'b', 'c'], sfw: true, language: 'japanese', pageSize: 10, idPreference: 'anilist' },
  ];
  for (const prefs of cases) {
    assert.deepEqual(plain(page.decode(encodePreferences(prefs))), prefs);
    assert.deepEqual(decodePreferences(page.encode(prefs)), prefs);
  }
});

test('configure codec and server agree on rejected tokens', () => {
  const page = loadConfigureCodec();
  for (const [label, token] of rejected) {
    assert.equal(page.decode(token), null, label);
  }
});

test('configure codec refuses invalid preferences', () => {
  const page = loadConfigureCodec();
  assert.throws(() => page.encode({ ...VALID, pageSize: 30 }), /invalid/i);
  assert.throws(() => page.encode(null), /invalid/i);
});
