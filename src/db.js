const fs = require('fs');
const path = require('path');
const { DB_PATH, DB_BUSY_TIMEOUT_MS } = require('./config');

// Node.js >= 22.5 has a built-in node:sqlite; older runtimes fall back to
// better-sqlite3 (prebuilt binary, compatible API). If neither is available the
// process must fail with an actionable sentence rather than a raw require stack.
function openDatabase(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(dbPath);
  } catch (err) {
    const missingBuiltin =
      err && (err.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || /Cannot find module 'node:sqlite'/.test(err.message));
    if (!missingBuiltin) throw err;

    try {
      const Database = require('better-sqlite3');
      return new Database(dbPath);
    } catch (inner) {
      if (inner && inner.code === 'MODULE_NOT_FOUND') {
        throw new Error(
          'no SQLite driver: node:sqlite needs Node >= 22.5 and better-sqlite3 is not installed. ' +
            'Run `npm install` or use Node 22.5+.'
        );
      }
      throw inner;
    }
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
  return db;
}

let db;
try {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = prepare(openDatabase(DB_PATH));
} catch (err) {
  // Read-only volume, missing permission, corrupt file, locked DB: keep
  // serving with an in-memory cache instead of refusing to boot.
  console.warn(`[db] cannot use ${DB_PATH} (${err.message}); falling back to in-memory cache`);
  try {
    db = prepare(openDatabase(':memory:'));
  } catch (inner) {
    console.error(`[db] in-memory fallback failed: ${inner.message}`);
    throw inner;
  }
}

module.exports = db;
