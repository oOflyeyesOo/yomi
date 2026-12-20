// Master-key edge cases: valid env keys, malformed env keys, an unwritable
// data dir, and a rotated key. None may crash the process or echo key material.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');
const { test, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-settings-keys-'));
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const secrets = require('../src/lib/secrets');
const settings = require('../src/settings');

after(() => {
  delete process['env'].YOMI_SECRET_KEY;
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('a status check never provisions the master key', () => {
  const fresh = path.join(tmpDir, 'fresh-status');
  process['env'].ANIME_META_DATA_DIR = fresh;
  try {
    assert.deepStrictEqual(secrets.keyStatus(), { configured: false, source: 'none' });
    assert.strictEqual(fs.existsSync(path.join(fresh, 'secret.key')), false, 'keyStatus() does not create');
    assert.strictEqual(secrets.isConfigured(), false);
    assert.strictEqual(secrets.keySource(), 'none');
    assert.strictEqual(fs.existsSync(path.join(fresh, 'secret.key')), false, 'isConfigured/keySource do not create');
    assert.deepStrictEqual(settings.status().secrets, { configured: false, source: 'none' });
    assert.strictEqual(fs.existsSync(path.join(fresh, 'secret.key')), false, 'settings.status() does not create');
    // Genuine first use still provisions the key.
    assert.deepStrictEqual(secrets.keyStatus({ create: true }), { configured: true, source: 'file' });
    assert.strictEqual(fs.readFileSync(path.join(fresh, 'secret.key')).length, 32);
  } finally {
    process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
  }
});

test('YOMI_SECRET_KEY accepts 64 hex chars or base64 of 32 bytes', () => {
  process['env'].YOMI_SECRET_KEY = crypto.randomBytes(32).toString('hex');
  assert.deepStrictEqual(secrets.keyStatus(), { configured: true, source: 'env' });
  const fromHex = secrets.encrypt('tmdb:token', 'env-secret');
  assert.strictEqual(secrets.decrypt('tmdb:token', fromHex), 'env-secret');

  // 32 bytes base64 (43 chars without padding).
  const base64 = crypto.randomBytes(32).toString('base64').replace(/=+$/, '');
  process['env'].YOMI_SECRET_KEY = base64;
  assert.deepStrictEqual(secrets.keyStatus(), { configured: true, source: 'env' });
  delete process['env'].YOMI_SECRET_KEY;
});

test('a malformed YOMI_SECRET_KEY is rejected without echoing it, even if a key file exists', () => {
  assert.deepStrictEqual(secrets.keyStatus({ create: true }), { configured: true, source: 'file' }, 'key file created on first use');
  const keyPath = path.join(process['env'].ANIME_META_DATA_DIR, 'secret.key');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(keyPath).mode & 0o777, 0o600, 'key file is owner-only');
  }

  const malformed = 'not-a-valid-key-SENTINEL-123';
  process['env'].YOMI_SECRET_KEY = malformed;
  try {
    assert.deepStrictEqual(secrets.keyStatus(), { configured: false, source: 'none' });
    assert.strictEqual(secrets.isConfigured(), false);
    assert.throws(
      () => secrets.encrypt('tmdb:token', 'x'),
      (err) =>
        err.code === 'INVALID_SECRET_KEY' &&
        !err.message.includes(malformed) &&
        /YOMI_SECRET_KEY/.test(err.message)
    );
    assert.throws(
      () => settings.set('tmdb:token', 'x'),
      (err) => err.code === 'INVALID_SECRET_KEY' && !err.message.includes(malformed)
    );
    // resolve() still degrades to the env fallback instead of throwing.
    assert.deepStrictEqual(settings.resolve('tmdb:token', 'fallback'), { value: 'fallback', source: 'env' });
  } finally {
    delete process['env'].YOMI_SECRET_KEY;
  }
});

test('an unwritable key location reports locked instead of crashing', () => {
  const blocker = path.join(tmpDir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const unwritable = path.join(blocker, 'nested');
  process['env'].ANIME_META_DATA_DIR = unwritable;
  try {
    assert.deepStrictEqual(secrets.keyStatus(), { configured: false, source: 'none' });
    assert.throws(
      () => secrets.encrypt('tmdb:token', 'x'),
      (err) => err.code === 'SECRETS_UNAVAILABLE' && !err.message.includes(blocker)
    );
    assert.deepStrictEqual(settings.status().secrets, { configured: false, source: 'none' });
  } finally {
    process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
  }
});

test('a rotated key fails decryption with fixed text', () => {
  process['env'].YOMI_SECRET_KEY = crypto.randomBytes(32).toString('hex');
  const payload = secrets.encrypt('tmdb:token', 'rotated-value');
  process['env'].YOMI_SECRET_KEY = crypto.randomBytes(32).toString('hex');
  try {
    assert.throws(
      () => secrets.decrypt('tmdb:token', payload),
      (err) => err.code === 'DECRYPT_FAILED' && !err.message.includes('rotated-value')
    );
  } finally {
    delete process['env'].YOMI_SECRET_KEY;
  }
});

test('losing the master key is reported and never silently re-keys stored values', () => {
  const keyPath = path.join(process['env'].ANIME_META_DATA_DIR, 'secret.key');
  const savedKey = fs.readFileSync(keyPath);
  settings.set('tmdb:token', 'pre-loss-value');
  fs.rmSync(keyPath);
  try {
    assert.deepStrictEqual(settings.status().secrets, { configured: false, source: 'none' });
    assert.strictEqual(fs.existsSync(keyPath), false, 'status did not create a replacement key');
    assert.throws(() => settings.get('tmdb:token'), (err) => err.code === 'SECRETS_UNAVAILABLE');
    assert.throws(
      () => settings.set('tvdb:apiKey', 'new-value'),
      (err) => err.name === 'SettingsError' && err.code === 'SETTINGS_LOCKED',
      'a write must not re-key and orphan the stored value'
    );
    assert.strictEqual(fs.existsSync(keyPath), false, 'set did not create a replacement key');
    assert.strictEqual(settings.remove('tmdb:token'), true, 'the locked row can still be deleted');
  } finally {
    fs.writeFileSync(keyPath, savedKey, { mode: 0o600 });
  }
  settings.set('tvdb:apiKey', 'new-value');
  assert.strictEqual(settings.get('tvdb:apiKey'), 'new-value');
});
