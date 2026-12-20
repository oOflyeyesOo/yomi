// The in-memory DB fallback keeps settings for this process only and the
// store must say so instead of pretending they persist.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-settings-fallback-'));
process['env'].DB_PATH = path.join(tmpDir, 'blocked', 'cache.db');
process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
delete process['env'].YOMI_SECRET_KEY;

const warnings = [];
const originalWarn = console.warn;
const originalMkdir = fs.mkdirSync;
fs.mkdirSync = () => {
  const err = new Error('EACCES: permission denied');
  err.code = 'EACCES';
  throw err;
};
console.warn = (...args) => warnings.push(args.join(' '));

let db;
let settings;
try {
  db = require('../src/db');
  settings = require('../src/settings');
} finally {
  fs.mkdirSync = originalMkdir;
  console.warn = originalWarn;
}

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('the in-memory fallback reports non-persistence and refuses writes', () => {
  assert.deepStrictEqual(db.dbStatus(), { mode: 'memory', fallback: true });
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /^\[db\] WARNING: /);

  const status = settings.status();
  assert.deepStrictEqual(status.storage, { mode: 'memory', fallback: true });
  assert.strictEqual(status.persistent, false);
  assert.deepStrictEqual(status.secrets, { configured: false, source: 'none' });
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'data', 'secret.key')), false, 'status does not provision a key');

  assert.throws(
    () => settings.set('tmdb:token', 'ephemeral'),
    (err) => err.name === 'SettingsError' && err.code === 'SETTINGS_NOT_PERSISTENT',
    'a write that cannot persist must not report success'
  );
  assert.strictEqual(settings.get('tmdb:token'), null, 'nothing was half-written');
  assert.strictEqual(settings.remove('tmdb:token'), false, 'remove stays usable');
});
