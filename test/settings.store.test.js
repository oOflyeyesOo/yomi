// Settings store: encrypted values persist in SQLite and survive a fresh
// module load as long as the same database and master key are available.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-settings-'));
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = tmpDir;
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const settings = require('../src/settings');

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// A fresh module instance sharing the same process-wide db handle and key file.
function freshSettings() {
  for (const id of ['../src/settings', '../src/lib/secrets']) {
    delete require.cache[require.resolve(id)];
  }
  return require('../src/settings');
}

test('a stored value survives a fresh module load with the same DB and key', () => {
  settings.set('tmdb:token', 'roundtrip-value');
  assert.strictEqual(settings.get('tmdb:token'), 'roundtrip-value');
  const reloaded = freshSettings();
  assert.strictEqual(reloaded.get('tmdb:token'), 'roundtrip-value');
  assert.ok(fs.existsSync(path.join(tmpDir, 'secret.key')), 'key file created on first use');
  assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'secret.key')).length, 32);
});

const secrets = require('../src/lib/secrets');

test('list() reports names and state but never values or fragments', () => {
  const sentinel = 'SENTINEL-super-secret-9f2c';
  settings.set('trakt:clientSecret', sentinel);
  settings.set('custom:futureName', 'generic-value');

  const entries = settings.list();
  const serialized = JSON.stringify(entries);
  assert.ok(!serialized.includes(sentinel), 'no value');
  assert.ok(!serialized.includes('super-secret'), 'no fragment');
  assert.ok(!serialized.includes('generic-value'), 'no generic value');
  for (const entry of entries) {
    assert.deepStrictEqual(Object.keys(entry).sort(), ['name', 'set', 'source']);
  }
  const trakt = entries.find((e) => e.name === 'trakt:clientSecret');
  assert.deepStrictEqual(trakt, { name: 'trakt:clientSecret', set: true, source: 'stored' });
  const unset = entries.find((e) => e.name === 'mal:clientId');
  assert.deepStrictEqual(unset, { name: 'mal:clientId', set: false, source: 'default' });
  assert.ok(entries.some((e) => e.name === 'custom:futureName' && e.set), 'generic names listed');
});

test('list() offers the credentials linking reads and hides unused ones', () => {
  const names = settings.list().map((entry) => entry.name);
  assert.ok(names.includes('anilist:clientSecret'), 'AniList linking needs a client secret');
  assert.ok(names.includes('trakt:redirectUri'), 'Trakt refresh needs a redirect URI');
  assert.ok(!names.includes('simkl:clientSecret'), 'Simkl PIN flow uses no client secret');

  // A value stored before its name was retired stays visible and deletable.
  settings.set('simkl:clientSecret', 'legacy-value');
  assert.deepStrictEqual(
    settings.list().find((entry) => entry.name === 'simkl:clientSecret'),
    { name: 'simkl:clientSecret', set: true, source: 'stored' }
  );
  assert.strictEqual(settings.remove('simkl:clientSecret'), true);
  assert.ok(!settings.list().some((entry) => entry.name === 'simkl:clientSecret'));
});

test('ciphertext bound to one setting name cannot be read as another', () => {
  const payload = secrets.encrypt('tmdb:token', 'swap-me');
  assert.throws(
    () => secrets.decrypt('tvdb:apiKey', payload),
    (err) => err.code === 'DECRYPT_FAILED' && !err.message.includes('swap-me')
  );

  settings.set('tmdb:token', 'row-swap');
  db.prepare('UPDATE settings SET name = ? WHERE name = ?').run('tvdb:apiKey', 'tmdb:token');
  assert.throws(() => settings.get('tvdb:apiKey'), (err) => err.code === 'DECRYPT_FAILED');
  settings.remove('tvdb:apiKey');
});

test('deleting a setting reverts resolve() to the environment fallback', () => {
  settings.set('fanart:apiKey', 'stored-key');
  assert.deepStrictEqual(settings.resolve('fanart:apiKey', 'env-key'), { value: 'stored-key', source: 'stored' });
  assert.strictEqual(settings.remove('fanart:apiKey'), true);
  assert.strictEqual(settings.get('fanart:apiKey'), null);
  assert.deepStrictEqual(settings.resolve('fanart:apiKey', 'env-key'), { value: 'env-key', source: 'env' });
  assert.deepStrictEqual(settings.resolve('fanart:apiKey'), { value: undefined, source: 'default' });
  assert.strictEqual(settings.remove('fanart:apiKey'), false);
});

test('every encryption uses a fresh IV and stores no plaintext', () => {
  const a = secrets.encrypt('tmdb:token', 'same-value');
  const b = secrets.encrypt('tmdb:token', 'same-value');
  assert.notStrictEqual(a, b);
  assert.ok(!a.includes('same-value'));
  assert.strictEqual(secrets.decrypt('tmdb:token', a), 'same-value');
  assert.strictEqual(secrets.decrypt('tmdb:token', b), 'same-value');

  settings.set('yomi:publicUrl', 'https://example.test/plain');
  const row = db.prepare('SELECT value FROM settings WHERE name = ?').get('yomi:publicUrl');
  assert.ok(!row.value.includes('example.test'));
});

test('invalid names and values are rejected with fixed 400-style errors', () => {
  for (const bad of ['', 'no-colon', 'Bad Name:x', '../etc/passwd', 'a:'.repeat(60), 'ns:' + 'x'.repeat(100)]) {
    assert.throws(
      () => settings.get(bad),
      (err) => err.name === 'SettingsError' && err.status === 400 && err.code === 'INVALID_SETTING_NAME'
    );
  }
  assert.throws(
    () => settings.set('tmdb:token', ''),
    (err) => err.status === 400 && err.code === 'INVALID_SETTING_VALUE'
  );
  assert.throws(
    () => settings.set('tmdb:token', 42),
    (err) => err.status === 400 && err.code === 'INVALID_SETTING_VALUE'
  );
});

test('a stored empty value is treated as unset and falls back to the environment', () => {
  const payload = secrets.encrypt('tmdb:token', '');
  db.prepare('INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?)').run('tmdb:token', payload, Date.now());
  assert.strictEqual(settings.get('tmdb:token'), '', 'the stored value is returned as-is');
  assert.deepStrictEqual(settings.resolve('tmdb:token', 'env-key'), { value: 'env-key', source: 'env' });
  assert.deepStrictEqual(settings.resolve('tmdb:token'), { value: undefined, source: 'default' });
  assert.strictEqual(settings.remove('tmdb:token'), true);
});

test('list() reports an environment fallback without exposing its value', () => {
  const envName = 'TMDB_TOKEN';
  const saved = process['env'][envName];
  delete process['env'][envName];

  // A stored value wins over the environment.
  settings.set('tmdb:token', 'stored-value');
  process['env'][envName] = 'SENTINEL-env-value';
  assert.deepStrictEqual(
    settings.list().find((entry) => entry.name === 'tmdb:token'),
    { name: 'tmdb:token', set: true, source: 'stored' }
  );
  settings.remove('tmdb:token');

  // No stored value: the mapped environment variable is the effective source.
  assert.deepStrictEqual(
    settings.list().find((entry) => entry.name === 'tmdb:token'),
    { name: 'tmdb:token', set: false, source: 'env' }
  );
  assert.ok(!JSON.stringify(settings.list()).includes('SENTINEL-env-value'), 'no environment value');

  // An empty environment value is not a source.
  process['env'][envName] = '';
  assert.deepStrictEqual(
    settings.list().find((entry) => entry.name === 'tmdb:token'),
    { name: 'tmdb:token', set: false, source: 'default' }
  );

  // Names without an environment mapping stay default.
  assert.deepStrictEqual(
    settings.list().find((entry) => entry.name === 'mal:clientId'),
    { name: 'mal:clientId', set: false, source: 'default' }
  );

  if (saved === undefined) delete process['env'][envName];
  else process['env'][envName] = saved;
});