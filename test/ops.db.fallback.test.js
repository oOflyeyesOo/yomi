const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

// An unwritable DB_PATH must degrade to the in-memory cache loudly, but
// without leaking the path or the raw filesystem error into shared logs.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-db-fallback-'));
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');

const warnings = [];
const originalWarn = console.warn;
const originalMkdir = fs.mkdirSync;
fs.mkdirSync = () => {
  const err = new Error('EACCES: permission denied, mkdir ' + tmpDir);
  err.code = 'EACCES';
  throw err;
};
console.warn = (...args) => warnings.push(args.join(' '));

let db;
try {
  db = require('../src/db');
} finally {
  fs.mkdirSync = originalMkdir;
  console.warn = originalWarn;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

assert.deepStrictEqual(db.dbStatus(), { mode: 'memory', fallback: true });
assert.strictEqual(warnings.length, 1, 'exactly one loud warning line');
assert.match(warnings[0], /^\[db\] WARNING: /);
assert.match(warnings[0], /in-memory/);
assert.ok(!warnings[0].includes(tmpDir), 'warning must not leak DB_PATH');
assert.ok(!warnings[0].includes('EACCES'), 'warning must not leak the raw error');

// The fallback handle must still serve the cache.
db.exec('CREATE TABLE probe (n INTEGER)');
db.prepare('INSERT INTO probe (n) VALUES (1)').run();
assert.strictEqual(db.prepare('SELECT n FROM probe').get().n, 1);

console.log('ops.db.fallback.test.js: OK');
process.exit(0);
