const fs = require('fs');
const path = require('path');
const { DB_PATH } = require('./config');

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
  db.exec(`
    CREATE TABLE IF NOT EXISTS cache (
      key       TEXT PRIMARY KEY,
      data      TEXT NOT NULL,
      cached_at INTEGER NOT NULL
    )
  `);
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
