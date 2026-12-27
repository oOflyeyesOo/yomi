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

// An opaque capability handle: URL-safe, 16-128 characters, no fixed prefix.
const ACCOUNT = 'acct_0123456789abcdef';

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
    { catalogs: ['yomi-popular'], sfw: false, language: 'english', pageSize: 25, idPreference: 'mal', account: null },
  );
});

test('round-trips every allowed value', () => {
  for (const language of ['english', 'romaji', 'japanese']) {
    for (const pageSize of [10, 20, 25]) {
      for (const idPreference of ['mal', 'kitsu', 'anilist']) {
        for (const sfw of [false, true]) {
          const prefs = { catalogs: ['yomi-search'], sfw, language, pageSize, idPreference };
          assert.deepEqual(decodePreferences(encodePreferences(prefs)), { ...prefs, account: null });
        }
      }
    }
  }
});

test('round-trips an account handle', () => {
  const prefs = { ...VALID, account: ACCOUNT };
  assert.deepEqual(decodePreferences(encodePreferences(prefs)), prefs);
  assert.deepEqual(decodePreferences(tokenFor(prefs)), prefs);
});

test('accepts account handles at both length boundaries', () => {
  for (const account of ['a'.repeat(16), 'a'.repeat(128), 'Acct-Handle_12345678']) {
    assert.equal(decodePreferences(tokenFor({ ...VALID, account })).account, account);
    assert.equal(decodePreferences(encodePreferences({ ...VALID, account })).account, account);
  }
});

test('legacy tokens decode with a null account', () => {
  assert.equal(decodePreferences(tokenFor(VALID)).account, null);
  assert.equal(decodePreferences(encodePreferences(VALID)).account, null);
});

test('tokens without an account omit the key', () => {
  const payload = (token) => JSON.parse(Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8'));
  assert.equal('account' in payload(encodePreferences(VALID)), false);
  assert.equal('account' in payload(encodePreferences({ ...VALID, account: null })), false);
  assert.equal('account' in payload(encodePreferences({ ...VALID, account: undefined })), false);
  assert.equal(payload(encodePreferences({ ...VALID, account: ACCOUNT })).account, ACCOUNT);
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

// Account rejections are pinned against the server codec; the configure.html
// codec is checked against the same tokens below.
const accountRejected = [];
const rejectAccount = (label, account) => accountRejected.push([label, tokenFor({ ...VALID, account })]);

for (const [label, account] of [
  ['account null', null],
  ['account number', 42],
  ['account boolean', true],
  ['account array', [ACCOUNT]],
  ['account object', { handle: ACCOUNT }],
  ['account empty', ''],
  ['account too short', 'a'.repeat(15)],
  ['account too long', 'a'.repeat(129)],
  ['account with a space', 'a'.repeat(15) + ' '],
  ['account with a slash', 'a'.repeat(15) + '/'],
  ['account with a dot', 'a'.repeat(15) + '.'],
  ['account with padding', 'a'.repeat(15) + '='],
  ['account with a plus', 'a'.repeat(15) + '+'],
  ['account with unicode', 'a'.repeat(15) + '\u00e9'],
]) {
  rejectAccount(label, account);
}
accountRejected.push(['account plus an unknown key', tokenFor({ ...VALID, account: ACCOUNT, token: 'x' })]);
accountRejected.push([
  'account instead of idPreference',
  tokenFor({ catalogs: VALID.catalogs, sfw: VALID.sfw, language: VALID.language, pageSize: VALID.pageSize, account: ACCOUNT }),
]);

test('rejects malformed account handles', () => {
  for (const [label, token] of accountRejected) {
    assert.equal(decodePreferences(token), null, label);
  }
});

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

test('encodePreferences refuses invalid account handles', () => {
  for (const account of [42, true, '', 'a'.repeat(15), 'a'.repeat(129), 'a'.repeat(15) + '.', [ACCOUNT], { handle: ACCOUNT }]) {
    assert.throws(() => encodePreferences({ ...VALID, account }), TypeError);
  }
});

test('encodePreferences writes deduped catalogs', () => {
  assert.deepEqual(decodePreferences(encodePreferences({ ...VALID, catalogs: ['a', 'a', 'b'] })).catalogs, ['a', 'b']);
});

test('accounts array round-trips uniquely and rejects mixing with account', () => {
  const h1 = 'ya_' + 'a'.repeat(24);
  const h2 = 'ya_' + 'b'.repeat(24);
  const token = encodePreferences({ ...VALID, accounts: [h1, h2, h1] });
  const decoded = decodePreferences(token);
  assert.deepEqual(decoded.accounts, [h1, h2]);
  assert.equal(decoded.account, null);
  assert.throws(() => encodePreferences({ ...VALID, account: h1, accounts: [h2] }), TypeError);
});

test('seasonGrouping accepts separate/grouped and rejects invalid values', () => {
  const groupedToken = encodePreferences({ ...VALID, seasonGrouping: 'grouped' });
  assert.equal(decodePreferences(groupedToken).seasonGrouping, 'grouped');
  const sepToken = encodePreferences({ ...VALID, seasonGrouping: 'separate' });
  assert.equal(decodePreferences(sepToken).seasonGrouping, undefined);
  assert.throws(() => encodePreferences({ ...VALID, seasonGrouping: 'franchise' }), TypeError);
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
    assert.deepEqual(plain(page.decode(encodePreferences(prefs))), { ...prefs, account: null });
    assert.deepEqual(decodePreferences(page.encode(prefs)), { ...prefs, account: null });
  }
  const withAccount = { ...VALID, account: 'ya_0123456789abcdef01234567' };
  assert.deepEqual(plain(page.decode(encodePreferences(withAccount))), withAccount);
  assert.deepEqual(decodePreferences(page.encode(withAccount)), withAccount);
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

test('configure codec rejects the same malformed account handles as the server', () => {
  const page = loadConfigureCodec();
  for (const [label, token] of accountRejected) {
    assert.equal(page.decode(token), null, label);
  }
});

// ---- configure.html helpers ------------------------------------------------

const memoryStorage = () => {
  const entries = new Map();
  return {
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key),
    entries,
  };
};

function loadConfigureHelpers() {
  const html = readFileSync(require.resolve('../public/configure.html'), 'utf8');
  const match = html.match(/<script id="configure-helpers">([\s\S]*?)<\/script>/);
  assert.ok(match, 'configure.html contains a <script id="configure-helpers"> block');
  const window = {};
  vm.runInNewContext(match[1], { window });
  assert.equal(typeof window.YomiConfigureHelpers, 'object', 'the helpers expose window.YomiConfigureHelpers');
  return window.YomiConfigureHelpers;
}

const plainJson = (value) => (value === null ? null : JSON.parse(JSON.stringify(value)));

test('configure storage key is versioned', () => {
  const helpers = loadConfigureHelpers();
  assert.match(helpers.STORAGE_KEY, /^yomi-configure:v\d+$/);
});

test('configure saved choices round-trip through one key', () => {
  const helpers = loadConfigureHelpers();
  const storage = memoryStorage();
  assert.equal(helpers.writeSaved(storage, VALID), true);
  assert.deepEqual(plainJson(helpers.readSaved(storage)), VALID);
  assert.deepEqual([...storage.entries.keys()], [helpers.STORAGE_KEY]);

  assert.equal(helpers.writeSaved(storage, { ...VALID, catalogs: ['b', 'a', 'b'] }), true);
  assert.deepEqual(plainJson(helpers.readSaved(storage)).catalogs, ['b', 'a']);
});

test('configure persistence keeps only the non-secret preference fields', () => {
  const helpers = loadConfigureHelpers();
  const storage = memoryStorage();
  const dirty = { ...VALID, token: 'y1-secret', apiKey: 'provider-key', account: { trakt: 'trakt-secret' } };
  assert.equal(helpers.writeSaved(storage, dirty), true);
  const raw = storage.getItem(helpers.STORAGE_KEY);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['catalogs', 'idPreference', 'language', 'pageSize', 'sfw']);
  for (const secret of ['y1-secret', 'provider-key', 'trakt-secret']) assert.ok(!raw.includes(secret), secret);
});

test('configure restore ignores corrupt or invalid saved state', () => {
  const helpers = loadConfigureHelpers();
  const cases = [
    'not json',
    'null',
    '[]',
    JSON.stringify({ ...VALID, pageSize: 30 }),
    JSON.stringify({ ...VALID, language: 'klingon' }),
    JSON.stringify({ ...VALID, sfw: 'true' }),
    JSON.stringify({ ...VALID, catalogs: 'yomi-popular' }),
    JSON.stringify({ ...VALID, catalogs: [1] }),
    JSON.stringify({ ...VALID, catalogs: Array.from({ length: 65 }, (_, i) => `catalog-${i}`) }),
  ];
  assert.equal(helpers.readSaved(memoryStorage()), null, 'nothing saved yet');
  for (const raw of cases) {
    const storage = memoryStorage();
    storage.setItem(helpers.STORAGE_KEY, raw);
    assert.equal(helpers.readSaved(storage), null, raw.slice(0, 48));
  }
});

test('configure storage failures never break the page', () => {
  const helpers = loadConfigureHelpers();
  assert.equal(helpers.readSaved({ getItem: () => { throw new Error('blocked'); } }), null);
  assert.equal(helpers.readSaved(null), null);
  assert.equal(helpers.writeSaved({ setItem: () => { throw new Error('quota'); } }, VALID), false);
  assert.equal(helpers.writeSaved(null, VALID), false);
  assert.equal(helpers.writeSaved(memoryStorage(), { ...VALID, pageSize: 30 }), false);
});

test('catalog filter matches every term in the name, case-insensitively', () => {
  const helpers = loadConfigureHelpers();
  assert.equal(helpers.matchesFilter('Popular Anime', ''), true);
  assert.equal(helpers.matchesFilter('Popular Anime', '   '), true);
  assert.equal(helpers.matchesFilter('Popular Anime', 'POP'), true);
  assert.equal(helpers.matchesFilter('Popular Anime', 'anime pop'), true);
  assert.equal(helpers.matchesFilter('Popular Anime', 'anime trending'), false);
  assert.equal(helpers.matchesFilter('', 'anime'), false);
});

test('manifest test reports the HTTP status and catalog count', () => {
  const helpers = loadConfigureHelpers();
  assert.equal(helpers.describeManifestResponse(200, 'OK', 19).message, '200 OK - 19 catalogs');
  assert.equal(helpers.describeManifestResponse(200, 'OK', 1).message, '200 OK - 1 catalog');

  const broken = helpers.describeManifestResponse(400, 'Bad Request', null);
  assert.equal(broken.ok, false);
  assert.match(broken.message, /^400 Bad Request/);
  assert.match(broken.message, /token is invalid/i);

  const failed = helpers.describeManifestResponse(500, 'Internal Server Error', null);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /^500/);

  const empty = helpers.describeManifestResponse(200, 'OK', null);
  assert.equal(empty.ok, true);
  assert.match(empty.message, /catalog list/);
});

test('configure keeps link-only catalog ids the manifest no longer lists', () => {
  const helpers = loadConfigureHelpers();
  assert.deepEqual(plainJson(helpers.unlistedCatalogs(['a', 'b', 'c'], ['b'])), ['a', 'c']);
  assert.deepEqual(plainJson(helpers.unlistedCatalogs(['a', 'a', 'b'], [])), ['a', 'b']);
  assert.deepEqual(plainJson(helpers.unlistedCatalogs([], ['a'])), []);
  assert.deepEqual(plainJson(helpers.unlistedCatalogs(null, ['a'])), []);
  assert.deepEqual(plainJson(helpers.unlistedCatalogs(['a'], 'not-an-array')), ['a']);
});

test('configure catalog list path keeps the proxy prefix and token scope', () => {
  const helpers = loadConfigureHelpers();
  assert.equal(helpers.configureDataPath('', null), '/configure/catalogs.json');
  assert.equal(helpers.configureDataPath('/yomi', null), '/yomi/configure/catalogs.json');
  assert.equal(helpers.configureDataPath('', 'y1-abc'), '/y1-abc/configure/catalogs.json');
  assert.equal(helpers.configureDataPath('/yomi', 'y1-abc'), '/yomi/y1-abc/configure/catalogs.json');
});

test('configure page wires the filter, test button and versioned storage', () => {
  const html = readFileSync(require.resolve('../public/configure.html'), 'utf8');
  for (const id of ['catalog-filter', 'filter-note', 'test-manifest', 'test-status']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /readSaved\(storage\)/);
  assert.match(html, /writeSaved\(storage/);
});

test('configure page treats its URL as a capability', () => {
  const html = readFileSync(require.resolve('../public/configure.html'), 'utf8');
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /id="open-manifest"[^>]*rel="noopener noreferrer"/);
  assert.match(html, /configureDataPath\(basePath/);
  assert.match(html, /capability link/);
  assert.match(html, /value\.catalogs = helpers\.nextSavedCatalogs\(/, 'saved catalogs are merged, never taken raw from the page');
  assert.ok(!html.includes('no account, no secret'), 'the old copy claimed the URL could not carry an account');
});


test('configure persistence drops personal catalog rows and the account handle', () => {
  const helpers = loadConfigureHelpers();
  const { accountCatalogs } = require('../src/addon/manifest');
  const personal = accountCatalogs().map((catalog) => catalog.id);
  assert.ok(personal.length > 0, 'the manifest defines personal rows');
  for (const id of personal) assert.equal(helpers.isPersonalCatalog(id), true, id);

  const storage = memoryStorage();
  assert.equal(helpers.writeSaved(storage, { ...VALID, catalogs: [...VALID.catalogs, ...personal], account: ACCOUNT }), true);
  const raw = storage.getItem(helpers.STORAGE_KEY);
  const stored = JSON.parse(raw);
  assert.deepEqual(stored.catalogs, VALID.catalogs, 'the saved catalog array keeps only public rows');
  assert.deepEqual(Object.keys(stored).sort(), ['catalogs', 'idPreference', 'language', 'pageSize', 'sfw']);
  assert.ok(!('account' in stored), 'the handle is never saved');
  assert.ok(!raw.includes(ACCOUNT), 'the handle never appears in storage');

  // The read path filters a tampered or legacy entry the same way.
  storage.setItem(helpers.STORAGE_KEY, JSON.stringify({ ...VALID, catalogs: [...personal, ...VALID.catalogs], account: ACCOUNT }));
  const restored = helpers.readSaved(storage);
  assert.deepEqual(plainJson(restored).catalogs, VALID.catalogs);
  assert.ok(!('account' in restored));
});

test('configure saved catalogs survive account-only selections', () => {
  const helpers = loadConfigureHelpers();
  const saved = ['yomi-popular', 'yomi-rating'];
  const personal = ['yomi-acct-watching'];

  assert.deepEqual(plainJson(helpers.nextSavedCatalogs(personal, saved, false)), saved, 'an unrelated edit keeps the saved choice');
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs(personal, saved, true)), saved, 'a personal-only selection never erases it');
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs([...personal, 'yomi-top-airing'], saved, true)), ['yomi-top-airing']);
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs([], saved, false)), saved);
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs([], saved, true)), [], 'an explicit clear still clears');
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs(['yomi-popular'], [], true)), ['yomi-popular']);
  assert.deepEqual(plainJson(helpers.nextSavedCatalogs(personal, [], true)), []);
  assert.deepEqual(plainJson(helpers.publicCatalogs([...personal, 'yomi-popular', 'yomi-acct-plan'])), ['yomi-popular']);
});

test('editing an admin link keeps account handles and grouping out of browser storage', () => {
  const page = loadConfigureCodec();
  const helpers = loadConfigureHelpers();
  const accounts = [ACCOUNT, 'second_0123456789abcdef'];
  const initial = page.decode(tokenFor({ ...VALID, accounts, seasonGrouping: 'grouped' }));
  assert.ok(initial);
  const edited = page.forEdit({ ...VALID, pageSize: 10 }, initial);
  const token = page.encode(edited);
  assert.equal(token, encodePreferences({ ...VALID, pageSize: 10, accounts, seasonGrouping: 'grouped' }));
  const storage = memoryStorage();
  assert.ok(helpers.writeSaved(storage, edited));
  for (const handle of accounts) assert.ok(!storage.getItem(helpers.STORAGE_KEY).includes(handle));
  for (const fields of [
    { account: ACCOUNT, accounts }, { accounts: [] }, { accounts: ['bad'] },
    { accounts: Array(6).fill(ACCOUNT) }, { seasonGrouping: 'unknown' },
  ]) {
    assert.equal(page.decode(tokenFor({ ...VALID, ...fields })), null);
  }
});

test('catalog order follows the link, preserves new options, and moves only within bounds', () => {
  const helpers = loadConfigureHelpers();
  const rows = ['popular', 'rating', 'watching', 'new'].map((id) => ({ id }));
  const sorted = helpers.orderedCatalogs(rows, ['watching', 'missing', 'popular']);
  assert.deepEqual(plainJson(sorted.map((row) => row.id)), ['watching', 'popular', 'rating', 'new']);
  assert.equal(rows[0].id, 'popular');
  const ids = ['watching', 'popular', 'rating'];
  assert.deepEqual(plainJson(helpers.moveCatalog(ids, 'popular', -1)), ['popular', 'watching', 'rating']);
  assert.deepEqual(plainJson(helpers.moveCatalog(ids, 'watching', -1)), ids);
  assert.deepEqual(plainJson(helpers.moveCatalog(ids, 'rating', 1)), ids);
});

test('reordering in the configure page updates the URL, restores selections and resets', async () => {
  const html = readFileSync(require.resolve('../public/configure.html'), 'utf8');
  const elements = new Map();
  const element = () => ({
    value: '', dataset: {}, children: [], classList: { toggle() {} },
    set textContent(text) { this.text = text; this.children = []; },
    get textContent() { return this.text; },
    append(...children) { this.children.push(...children); },
    querySelectorAll(selector) {
      return selector === '.catalog' ? this.children : this.children.map((label) => label.children[0]);
    },
    addEventListener(type, fn) { this[type] = fn; },
    setAttribute() {}, removeAttribute() {}, focus() {},
  });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const document = {
    createElement: element, getElementById: get, querySelector: () => null, querySelectorAll: () => [],
  };
  const prefs = { ...VALID, accounts: [ACCOUNT], seasonGrouping: 'grouped' };
  const location = { origin: 'http://localhost', pathname: '/' + encodePreferences(prefs) + '/configure' };
  const all = ['yomi-rating', ...prefs.catalogs];
  const fetch = async () => ({ ok: true, json: async () => ({ catalogs: all.map((id) => ({ id })) }) });
  const window = { localStorage: memoryStorage() };
  for (const [, code] of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    vm.runInNewContext(code, { window, document, location, fetch, TextEncoder, TextDecoder, atob, btoa });
  }
  await new Promise(setImmediate);
  const current = () => decodePreferences(new URL(get('manifest-url').textContent).pathname.split('/')[1]);
  assert.deepEqual(current().catalogs, prefs.catalogs);
  get('reorder').click();
  get('catalog-list').children[0].children[3].click();
  assert.deepEqual(current().catalogs, [...prefs.catalogs].reverse());
  get('reorder').click();
  assert.deepEqual(current().catalogs, [...prefs.catalogs].reverse());
  assert.deepEqual(current().accounts, [ACCOUNT]);
  assert.equal(current().seasonGrouping, 'grouped');
  get('reset').click();
  assert.deepEqual(current().catalogs, all);
});
