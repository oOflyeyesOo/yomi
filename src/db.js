const fs = require('fs');
const path = require('path');
const { DB_PATH } = require('./config');

// Node.js >= 22.5 has a built-in node:sqlite; older runtimes fall back to
// better-sqlite3 (prebuilt binary, compatible API).
function openDatabase(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(dbPath);
  } catch {
    const Database = require('better-sqlite3');
    return new Database(dbPath);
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
  db = prepare(openDatabase(':memory:'));
}

module.exports = db;
