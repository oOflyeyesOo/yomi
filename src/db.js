const fs = require('fs');
const path = require('path');
const { DB_PATH, DB_BUSY_TIMEOUT_MS } = require('./config');

// node:sqlite is built into Node and no longer behind a flag since 22.13,
// which package.json engines enforces; no native addon fallback is needed.
// A runtime without it must still fail with an actionable sentence.
function openDatabase(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(dbPath);
  } catch (err) {
    const missingBuiltin =
      err && (err.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || /Cannot find module 'node:sqlite'/.test(err.message));
    if (missingBuiltin) {
      throw new Error('no SQLite driver: node:sqlite requires Node >= 22.13 (see package.json engines).');
    }
    throw err;
  }
}

function prepare(db) {
  db.exec('PRAGMA journal_mode = WAL');
  // WAL + NORMAL survives process crashes without an fsync per commit, which
  // suits a rebuildable cache. busy_timeout makes a competing writer (backup,
  // second process) wait instead of failing the request with SQLITE_BUSY.
  db.exec('PRAGMA synchronous = NORMAL');
  const busyTimeout = Number.isInteger(DB_BUSY_TIMEOUT_MS) && DB_BUSY_TIMEOUT_MS >= 0 ? DB_BUSY_TIMEOUT_MS : 5000;
  db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cache (
      key       TEXT PRIMARY KEY,
      data      TEXT NOT NULL,
      cached_at INTEGER NOT NULL
    )
  `);
  // Per-entry TTL (added later) lets pruning honour longer caller TTLs.
  // Legacy rows stay NULL and are treated as the default TTL by cache.js.
  const cacheColumns = db.prepare('PRAGMA table_info(cache)').all().map((c) => c.name);
  if (!cacheColumns.includes('ttl_ms')) {
    db.exec('ALTER TABLE cache ADD COLUMN ttl_ms INTEGER');
  }
  // User-supplied provider keys and OAuth client credentials, encrypted
  // by src/lib/secrets.js before they are stored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      name       TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  // Linked tracking-account OAuth tokens (AniList/Trakt/Simkl), encrypted
  // by src/lib/secrets.js before they are stored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS linked_accounts (
      handle             TEXT PRIMARY KEY,
      provider           TEXT NOT NULL,
      account_id         TEXT,
      label              TEXT,
      status             TEXT NOT NULL,
      access_token       TEXT,
      refresh_token      TEXT,
      token_type         TEXT,
      scope              TEXT,
      expires_at         INTEGER,
      refresh_expires_at INTEGER,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL,
      meta               TEXT
    )
  `);

  // AniBridge/mapping store schema (map_ids, map_episodes, map_sources).
  require('./addon/mappingStore').ensureSchema(db);

  return db;
}

let db;
let dbMode = 'sqlite';
let dbFallback = false;

try {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = prepare(openDatabase(DB_PATH));
  // An explicit :memory: DB has no persistence by choice, not by failure.
  if (DB_PATH === ':memory:') dbMode = 'memory';
} catch {
  // Read-only volume, missing permission, corrupt file, locked DB: keep
  // serving with an in-memory cache instead of refusing to boot.
  // Deliberately fixed text: DB_PATH and the raw driver error can contain
  // user paths or upstream details, and this line ends up in shared logs.
  dbMode = 'memory';
  dbFallback = true;
  console.warn(
    '[db] WARNING: SQLite database is unavailable; using an in-memory cache. ' +
      'Data will not persist across restarts. Check that DB_PATH points at a writable volume.'
  );
  try {
    db = prepare(openDatabase(':memory:'));
  } catch (inner) {
    console.error('[db] in-memory fallback failed');
    throw inner;
  }
}

// Safe for /health: no path, no error text, just the storage mode.
function dbStatus() {
  return { mode: dbMode, fallback: dbFallback };
}

module.exports = db;
// The default export stays the database handle for existing callers; the
// status accessor rides along non-enumerably so nothing iterating the handle
// changes shape.
Object.defineProperty(module.exports, 'dbStatus', { value: dbStatus, enumerable: false });
