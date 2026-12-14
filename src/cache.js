const db = require('./db');
const { CACHE_TTL_MS, CACHE_STALE_GRACE_MS } = require('./config');

const selectStmt = db.prepare('SELECT key, data, cached_at FROM cache WHERE key = ?');
const upsertStmt = db.prepare(`
  INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET data = excluded.data, cached_at = excluded.cached_at
`);
const deleteKeyStmt = db.prepare('DELETE FROM cache WHERE key = ?');
const deleteAllStmt = db.prepare('DELETE FROM cache');
const pruneStmt = db.prepare('DELETE FROM cache WHERE cached_at < ?');
const statsStmt = db.prepare(
  `SELECT COUNT(*) AS entries,
          MIN(cached_at) AS oldest,
          COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes
     FROM cache`
);

// Counters since process start, exposed through GET /api/stats.
const counters = { hits: 0, misses: 0, updated: 0, stale: 0, revalidated: 0, errors: 0 };

// Single-flight: while a fetch for a key is running, other callers await the
// same promise instead of hammering MAL.
const inflight = new Map();

// Bumped whenever the cache is cleared or pruned. A fetch that started before
// the bump must not write its result back, or it would resurrect a row the
// operator just deleted.
let generation = 0;

const CORRUPT = Symbol('corrupt');

function parseRow(row) {
  try {
    return JSON.parse(row.data);
  } catch (err) {
    console.warn(`[cache] dropping corrupt row ${row.key} (${err.message})`);
    counters.errors++;
    try {
      deleteKeyStmt.run(row.key);
    } catch {
      /* the row is already gone or the DB is read-only; treat as a miss */
    }
    return CORRUPT;
  }
}

/**
 * Returns cached data or calls the fetcher.
 *  - fresh cache (< TTL)                    -> HIT
 *  - no cache                               -> MISS
 *  - expired, inside CACHE_STALE_GRACE_MS   -> STALE + background refresh
 *  - expired                                -> UPDATED
 *  - expired, fetch failed                  -> STALE (last good copy)
 *
 * A ttlMs of 0 means "always refetch": the grace window is skipped so callers
 * that force a refresh really get a refresh.
 *
 * @param {string} key
 * @param {() => Promise<any>} fetcher
 * @param {number} [ttlMs] per-key TTL (default CACHE_TTL_MS)
 * @returns {Promise<{data: any, cache: 'HIT'|'MISS'|'UPDATED'|'STALE'}>}
 */
async function cached(key, fetcher, ttlMs = CACHE_TTL_MS) {
  let row = selectStmt.get(key);
  let data;

  if (row) {
    data = parseRow(row);
    if (data === CORRUPT) row = undefined;
  }

  if (row) {
    const age = Date.now() - row.cached_at;
    if (ttlMs > 0 && age < ttlMs) {
      counters.hits++;
      return { data, cache: 'HIT' };
    }
    // Expired but still inside the grace window: answer instantly and refresh
    // in the background so the client never waits on MAL.
    if (ttlMs > 0 && CACHE_STALE_GRACE_MS > 0 && age < ttlMs + CACHE_STALE_GRACE_MS) {
      counters.stale++;
      revalidate(key, fetcher, data);
      return { data, cache: 'STALE' };
    }
  }

  return fetchNow(key, fetcher, row, data);
}

/** Records a fetched payload unless the cache was cleared while we waited. */
function store(key, value, gen) {
  if (gen !== generation) return false;
  upsertStmt.run(key, JSON.stringify(value), Date.now());
  return true;
}

/** Foreground fetch: the caller waits for the result. */
function fetchNow(key, fetcher, row, stale) {
  const pending = inflight.get(key);
  if (pending) return pending;

  const gen = generation;
  const promise = (async () => {
    try {
      const fresh = await fetcher();
      store(key, fresh, gen);
      if (row) counters.updated++;
      else counters.misses++;
      return { data: fresh, cache: row ? 'UPDATED' : 'MISS' };
    } catch (err) {
      counters.errors++;
      if (row) {
        // MAL unreachable — serve the expired copy instead of an error.
        counters.stale++;
        return { data: stale, cache: 'STALE' };
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

/**
 * Background refresh. Shares the single-flight map with fetchNow, so a request
 * arriving mid-refresh joins it and gets the fresh payload instead of a hole.
 */
function revalidate(key, fetcher, stale) {
  if (inflight.has(key)) return;

  const gen = generation;
  const promise = (async () => {
    try {
      const fresh = await fetcher();
      store(key, fresh, gen);
      counters.updated++;
      counters.revalidated++;
      return { data: fresh, cache: 'UPDATED' };
    } catch {
      // The caller already counted this response as stale; only the failure
      // itself is new information here.
      counters.errors++;
      return { data: stale, cache: 'STALE' };
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  // Nobody awaits this promise; keep a rejection from becoming unhandled.
  promise.catch(() => {});
}

function clearCache() {
  generation++;
  const info = deleteAllStmt.run();
  return { cleared: info.changes ?? 0 };
}

function pruneCache(maxAgeMs) {
  generation++;
  const cutoff = Date.now() - maxAgeMs;
  const info = pruneStmt.run(cutoff);
  return { pruned: info.changes ?? 0, older_than_ms: maxAgeMs };
}

function cacheStats() {
  const s = statsStmt.get() || {};
  return {
    entries: s.entries ?? 0,
    bytes: s.bytes ?? 0,
    oldest_cached_at: s.oldest ?? null,
    oldest_age_seconds: s.oldest ? Math.round((Date.now() - s.oldest) / 1000) : null,
    pending: inflight.size,
    counters: { ...counters },
  };
}

module.exports = { cached, clearCache, pruneCache, cacheStats, counters };
