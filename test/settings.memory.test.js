// An explicit :memory: DB is a supported mode, not a fallback: the store works
// for the process lifetime and reports that it does not persist.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-settings-memory-'));
process['env'].DB_PATH = ':memory:';
process['env'].ANIME_META_DATA_DIR = tmpDir;
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const settings = require('../src/settings');

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('an explicit :memory: DB works and reports non-persistence', () => {
  assert.deepStrictEqual(db.dbStatus(), { mode: 'memory', fallback: false });
  const status = settings.status();
  assert.strictEqual(status.persistent, false);
  assert.deepStrictEqual(status.storage, { mode: 'memory', fallback: false });

  settings.set('mal:clientId', 'memory-client');
  assert.strictEqual(settings.get('mal:clientId'), 'memory-client');
  assert.ok(settings.list().some((entry) => entry.name === 'mal:clientId' && entry.set));
});
