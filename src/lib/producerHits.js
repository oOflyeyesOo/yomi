const db = require('../db');
const { HITS_HALF_LIFE_DAYS } = require('../config');
const { hasProducer } = require('./producerIndex');

// Studio demand: request count with decay (half-life HITS_HALF_LIFE_DAYS).
// Requests accumulate in memory and are written to the DB in batches, so disk is not touched on every request.
db.exec(`
  CREATE TABLE IF NOT EXISTS producer_hits (
    id         INTEGER PRIMARY KEY,
    score      REAL NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);

const selectAll = db.prepare('SELECT id, score, updated_at FROM producer_hits');
const selectOne = db.prepare('SELECT score, updated_at FROM producer_hits WHERE id = ?');
const upsert = db.prepare(`
  INSERT INTO producer_hits (id, score, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at
`);

const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_MS = 60 * 1000;

const pending = new Map();
let timer = null;

function decay(score, from, to) {
  return score * 0.5 ** (Math.max(to - from, 0) / DAY_MS / HITS_HALF_LIFE_DAYS);
}

/** Records a request to a studio. */
function recordHit(id) {
  pending.set(id, (pending.get(id) || 0) + 1);
}

/** Writes the accumulated requests to the DB. */
function flush(now = Date.now()) {
  if (!pending.size) return;
  // Only studios that are actually in the index are persisted: an arbitrary
  // id served through the upstream fallback must not mint a permanent row.
  // Unindexed pending counts still rank the indexer queue (getScores), they
  // are just never written to disk.
  const batch = [...pending].filter(([id]) => hasProducer(id));
  pending.clear();
  if (!batch.length) return;
  db.exec('BEGIN');
  try {
    for (const [id, n] of batch) {
      const row = selectOne.get(id);
      upsert.run(id, (row ? decay(row.score, row.updated_at, now) : 0) + n, now);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    for (const [id, n] of batch) pending.set(id, (pending.get(id) || 0) + n);
    throw err;
  }
}

/** Demand for all studios as of now: Map id -> score (with decay, including not-yet-flushed counts). */
function getScores(now = Date.now()) {
  const scores = new Map();
  for (const row of selectAll.all()) scores.set(row.id, decay(row.score, row.updated_at, now));
  for (const [id, n] of pending) scores.set(id, (scores.get(id) || 0) + n);
  return scores;
}

/** Periodic flush, and flush on process shutdown. */
function startFlushing() {
  if (timer) return;
  timer = setInterval(() => {
    try {
      flush();
    } catch (err) {
      console.error('[hits] flush failed:', err.message);
    }
  }, FLUSH_MS);
  timer.unref();

  // Flush when the process actually exits. Signals are owned by server.js,
  // which drains connections first and then calls flush() itself — calling
  // process.exit() here would cut that drain short.
  process.on('exit', () => {
    try {
      flush();
    } catch {
      /* skip on shutdown */
    }
  });
}

module.exports = { recordHit, flush, getScores, startFlushing };
