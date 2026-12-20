const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// SQLite startup pragmas + a legacy producers_index migration that must
// survive a malformed data row instead of aborting boot.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-db-startup-${Date.now()}.db`);

const db = require('../src/db');

assert.strictEqual(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
assert.strictEqual(db.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'busy_timeout waits for a competing writer');
assert.strictEqual(db.prepare('PRAGMA synchronous').get().synchronous, 1, 'WAL + NORMAL');
assert.deepStrictEqual(db.dbStatus(), { mode: 'sqlite', fallback: false }, 'disk-backed, no fallback');

// Pre-is_studio schema, as written by an older release.
db.exec(`
  CREATE TABLE producers_index (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    search TEXT NOT NULL,
    established TEXT,
    established_year INTEGER,
    established_precision TEXT,
    favorites INTEGER,
    list_count INTEGER NOT NULL,
    titles_studio INTEGER NOT NULL,
    score_avg REAL,
    members_total INTEGER NOT NULL,
    titles_studio_sfw INTEGER NOT NULL,
    score_avg_sfw REAL,
    members_total_sfw INTEGER NOT NULL,
    year_first INTEGER,
    year_last INTEGER,
    adult_level TEXT NOT NULL,
    is_adult INTEGER NOT NULL,
    hentai_share REAL NOT NULL,
    data TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  )
`);
const insert = db.prepare(`
  INSERT INTO producers_index (
    id, name, search, established, established_year, established_precision, favorites,
    list_count, titles_studio, score_avg, members_total, titles_studio_sfw, score_avg_sfw,
    members_total_sfw, year_first, year_last, adult_level, is_adult, hentai_share, data, fetched_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const row = (id, name, titlesStudio, isAdult, data) => [
  id, name, name.toLowerCase(), null, null, null, 0, 5, titlesStudio, 7.5, 100,
  titlesStudio, 7.5, 100, 2000, 2001, 'none', isAdult, 0, data, Date.now(),
];
insert.run(...row(1, 'Good', 3, 0, JSON.stringify({ stats: { titles_producer: 0 } })));
insert.run(...row(2, 'Broken', 4, 0, '{not json'));
insert.run(...row(3, 'AdultBroken', 0, 1, '{oops'));
insert.run(...row(4, 'ProducerOnly', 0, 1, JSON.stringify({ stats: { titles_producer: 2 } })));

// Must not throw on the malformed rows.
require('../src/lib/producerIndex');

const rows = db.prepare('SELECT id, is_studio FROM producers_index ORDER BY id').all();
assert.deepStrictEqual(
  rows.map((r) => [r.id, r.is_studio]),
  [
    [1, 1],
    [2, 1],
    [3, 0],
    [4, 1],
  ]
);

// The SQLite driver is Node's built-in node:sqlite; package.json engines
// guarantees it, so there must be no optional native-addon fallback.
assert.strictEqual(db.constructor.name, 'DatabaseSync', 'uses the built-in node:sqlite driver');

const { spawnSync } = require('node:child_process');
const blockBuiltin = `
  const Module = require('module');
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'node:sqlite') {
      const err = new Error("Cannot find module 'node:sqlite'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    return load.call(this, request, ...rest);
  };
  process['env'].DB_PATH = ':memory:';
  require(process.argv[1]);
`;
const withoutBuiltin = spawnSync(process.execPath, ['-e', blockBuiltin, path.join(__dirname, '..', 'src', 'db.js')], {
  encoding: 'utf8',
});
assert.notStrictEqual(withoutBuiltin.status, 0, 'a missing node:sqlite must fail instead of loading a native addon');
assert.match(withoutBuiltin.stderr, /Node >= 22\.13/, 'the failure names the Node version that ships node:sqlite');
assert.ok(!withoutBuiltin.stderr.includes('better-sqlite3'), 'no mention of the removed fallback');

const pkg = require('../package.json');
assert.ok(!(pkg.optionalDependencies || {})['better-sqlite3'], 'better-sqlite3 is not an optional dependency');
console.log('ops.db.test.js: OK');
process.exit(0);
