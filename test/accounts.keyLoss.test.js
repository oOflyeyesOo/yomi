// Master-key loss across the two encrypted stores. A missing or rotated key
// must never let a write provision a new key and orphan existing ciphertext -
// whichever store holds the only rows. Disk fixtures only: a real SQLite file
// and a real secret.key file.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-keyloss-'));
const dataDir = path.join(tmpDir, 'data');
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = dataDir;
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const accounts = require('../src/accounts');
const settings = require('../src/settings');

const KEY_A = Buffer.from('a'.repeat(64), 'hex');
const KEY_B = Buffer.from('b'.repeat(64), 'hex');
const keyPath = path.join(dataDir, 'secret.key');

function useKey(key) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (key === null) {
    try { fs.rmSync(keyPath); } catch {}
  } else {
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
  }
}

function reset() {
  db.prepare('DELETE FROM settings').run();
  db.prepare('DELETE FROM linked_accounts').run();
  useKey(KEY_A);
}

function seedAccount(provider = 'trakt') {
  const { handle } = accounts.createPending({ provider });
  accounts.upsertLinked(handle, {
    provider,
    accessToken: `access-${handle}`,
    refreshToken: `refresh-${handle}`,
  });
  return handle;
}

function seedSetting(name = 'tmdb:token') {
  settings.set(name, `value-${name}`);
  return name;
}

function fixedAccountError(err) {
  const text = `${err && err.name}:${err && err.message}`;
  return (
    err &&
    err.name === 'SecretError' &&
    !text.includes('SENTINEL') &&
    !text.includes(tmpDir) &&
    !text.includes('access-') &&
    !text.includes('v1:')
  );
}

function fixedSettingsError(err) {
  const text = `${err && err.name}:${err && err.message}`;
  return (
    err &&
    err.name === 'SettingsError' &&
    err.code === 'SETTINGS_LOCKED' &&
    !text.includes('SENTINEL') &&
    !text.includes(tmpDir) &&
    !text.includes('v1:')
  );
}

// A write from either store must be refused while the key cannot decrypt the
// stored rows - including rows that belong to the other store.
function assertLocked() {
  const pending = accounts.createPending({ provider: 'trakt' });
  assert.throws(
    () => accounts.upsertLinked(pending.handle, { provider: 'trakt', accessToken: 'SENTINEL-account-access' }),
    fixedAccountError
  );
  assert.throws(() => settings.set('fanart:apiKey', 'SENTINEL-setting-value'), fixedSettingsError);
  const row = db
    .prepare('SELECT status, access_token, refresh_token FROM linked_accounts WHERE handle = ?')
    .get(pending.handle);
  assert.deepStrictEqual({ ...row }, { status: 'pending', access_token: null, refresh_token: null });
}

function assertWritable() {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'recovered-access' });
  settings.set('tvdb:apiKey', 'recovered-setting');
  assert.strictEqual(accounts.getSecrets(handle).accessToken, 'recovered-access');
  assert.strictEqual(settings.get('tvdb:apiKey'), 'recovered-setting');
}

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('genuine first use may provision a key', () => {
  db.prepare('DELETE FROM settings').run();
  db.prepare('DELETE FROM linked_accounts').run();
  useKey(null);
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'first-access' });
  settings.set('tmdb:token', 'first-setting');
  assert.strictEqual(fs.existsSync(keyPath), true);
});

for (const scenario of [
  { label: 'only accounts exist', seed: () => seedAccount() },
  { label: 'only settings exist', seed: () => seedSetting() },
  { label: 'both stores exist', seed: () => { seedAccount(); seedSetting(); } },
]) {
  test(`missing and rotated keys are refused when ${scenario.label}`, () => {
    reset();
    scenario.seed();

    useKey(null);
    assertLocked();
    assert.strictEqual(fs.existsSync(keyPath), false, 'a failed write never provisions a key');

    useKey(KEY_B);
    assertLocked();

    useKey(KEY_A);
    assertWritable();
  });
}

test('updateTokens refuses to overwrite tokens under a rotated key', () => {
  reset();
  const handle = seedAccount();
  const before = db.prepare('SELECT access_token, refresh_token FROM linked_accounts WHERE handle = ?').get(handle);
  useKey(KEY_B);
  assert.throws(
    () => accounts.updateTokens(handle, { accessToken: 'SENTINEL-rotated', refreshToken: 'SENTINEL-rotated-refresh' }),
    fixedAccountError
  );
  const afterRow = db.prepare('SELECT access_token, refresh_token FROM linked_accounts WHERE handle = ?').get(handle);
  assert.deepStrictEqual({ ...afterRow }, { ...before }, 'the stored ciphertext is untouched');
});

test('removal stays possible and cleanup allows a fresh start under the new key', () => {
  reset();
  const handle = seedAccount();
  const name = seedSetting();
  useKey(KEY_B);
  assert.strictEqual(accounts.remove(handle), true);
  assert.strictEqual(settings.remove(name), true);
  assertWritable();
});

test('an isolated corrupt row does not lock a store while another row is readable', () => {
  reset();
  settings.set('tmdb:token', 'readable-setting');
  settings.set('tvdb:apiKey', 'corrupt-me');
  db.prepare("UPDATE settings SET value = 'v1:AAAA:BBBB:CCCC' WHERE name = 'tvdb:apiKey'").run();
  settings.set('fanart:apiKey', 'still-writable-setting');

  const first = seedAccount('trakt');
  const second = seedAccount('simkl');
  db.prepare("UPDATE linked_accounts SET access_token = 'v1:AAAA:BBBB:CCCC', refresh_token = 'v1:AAAA:BBBB:CCCC' WHERE handle = ?").run(second);
  accounts.updateTokens(first, { accessToken: 'still-writable-access' });
});

test('a corrupt row in one store is tolerated when the other store is readable', () => {
  reset();
  const handle = seedAccount();
  settings.set('tmdb:token', 'corrupt-me');
  db.prepare("UPDATE settings SET value = 'v1:AAAA:BBBB:CCCC'").run();
  settings.set('fanart:apiKey', 'cross-store-write');
  assert.ok(accounts.getSecrets(handle).accessToken.startsWith('access-'));

  const broken = seedAccount('simkl');
  db.prepare("UPDATE linked_accounts SET access_token = 'v1:AAAA:BBBB:CCCC', refresh_token = 'v1:AAAA:BBBB:CCCC' WHERE handle = ?").run(broken);
  const { handle: next } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(next, { provider: 'trakt', accessToken: 'cross-store-access' });
});

test('a malformed key keeps the existing INVALID_SECRET_KEY contract', () => {
  reset();
  seedSetting();
  process['env'].YOMI_SECRET_KEY = 'not-a-valid-key';
  try {
    assert.throws(
      () => settings.set('tmdb:token', 'x'),
      (err) => err.name === 'SecretError' && err.code === 'INVALID_SECRET_KEY'
    );
    const { handle } = accounts.createPending({ provider: 'trakt' });
    assert.throws(
      () => accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'x' }),
      (err) => err.name === 'SecretError' && err.code === 'INVALID_SECRET_KEY'
    );
  } finally {
    delete process['env'].YOMI_SECRET_KEY;
  }
});
