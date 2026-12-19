const db = require('./db');
const { CACHE_TTL_MS, CACHE_STALE_GRACE_MS } = require('./config');

const selectStmt = db.prepare('SELECT key, data, cached_at FROM cache WHERE key = ?');
const upsertStmt = db.prepare(`
  INSERT INTO cache (key, data, cached_at, ttl_ms) VALUES (?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    data = excluded.data, cached_at = excluded.cached_at, ttl_ms = excluded.ttl_ms
`);
const deleteKeyStmt = db.prepare('DELETE FROM cache WHERE key = ?');
const deleteAllStmt = db.prepare('DELETE FROM cache');
// Per-row floor: a row is pruned only when it is older than its own TTL plus
// the stale grace AND older than the operator-requested age.
const pruneStmt = db.prepare('DELETE FROM cache WHERE cached_at < ? - MAX(?, COALESCE(ttl_ms, ?) + ?)');
const statsLightStmt = db.prepare('SELECT COUNT(*) AS entries FROM cache');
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

// Bumped whenever the cache is cleared. A fetch that started before the bump
// must not write its result back, or it would resurrect a row the operator
// just deleted. Pruning does not bump it: a fresh fetch result is wanted, and
// only rows past the stale window are ever pruned.
let generation = 0;

// Last upstream fetch failure, summarised for /health (no stack, no paths).
let lastUpstreamError = null;

function recordUpstreamError(err) {
  counters.errors++;
  const status =
    err && Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? err.status : null;
  // /health is public: only a timestamp, a validated status and a fixed
  // category. Never the message - it can embed request URLs or paths.
  lastUpstreamError = { at: Date.now(), status, category: 'upstream' };
}

function getLastUpstreamError() {
  return lastUpstreamError ? { ...lastUpstreamError } : null;
}

const CORRUPT = Symbol('corrupt');

function parseRow(row) {
  try {
    return JSON.parse(row.data);
  } catch {
    // The key can itself be a private URL and the parser message can quote
    // the payload: log neither.
    console.warn('[cache] dropping corrupt row');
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
      revalidate(key, fetcher, data, ttlMs);
      return { data, cache: 'STALE' };
    }
  }

  return fetchNow(key, fetcher, row, data, ttlMs);
}

/**
 * Records a fetched payload unless the cache was cleared while we waited.
 * ttl_ms is stored per row so pruning respects this caller's window, even when
 * it is longer than CACHE_TTL_MS.
 */
function store(key, value, gen, ttlMs) {
  if (gen !== generation) return false;
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0;
  upsertStmt.run(key, JSON.stringify(value), Date.now(), ttl);
  return true;
}

/** Foreground fetch: the caller waits for the result. */
function fetchNow(key, fetcher, row, stale, ttlMs) {
  const pending = inflight.get(key);
  if (pending) return pending;

  const gen = generation;
  const promise = (async () => {
    // Let inflight.set() run first: a fetcher that throws synchronously would
    // otherwise hit catch/finally before the promise is registered, leaving a
    // settled promise in the map forever.
    await Promise.resolve();
    try {
      const fresh = await fetcher();
      store(key, fresh, gen, ttlMs);
      if (row) counters.updated++;
      else counters.misses++;
      return { data: fresh, cache: row ? 'UPDATED' : 'MISS' };
    } catch (err) {
      recordUpstreamError(err);
      if (row) {
        // MAL unreachable: serve the last good copy. This fallback lives only
        // until the row is evicted (see pruneCache), so it is not a permanent
        // safety net for dead upstreams.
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
function revalidate(key, fetcher, stale, ttlMs) {
  if (inflight.has(key)) return;

  const gen = generation;
  const promise = (async () => {
    // Let inflight.set() run first: a fetcher that throws synchronously would
    // otherwise hit catch/finally before the promise is registered, leaving a
    // settled promise in the map forever.
    await Promise.resolve();
    try {
      const fresh = await fetcher();
      store(key, fresh, gen, ttlMs);
      counters.updated++;
      counters.revalidated++;
      return { data: fresh, cache: 'UPDATED' };
    } catch (err) {
      // The caller already counted this response as stale; only the failure
      // itself is new information here.
      recordUpstreamError(err);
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

/**
 * Drops rows no reader can still be served. The floor is per row: its own
 * stored TTL (default CACHE_TTL_MS, or whatever a caller passed) plus
 * CACHE_STALE_GRACE_MS. An operator asking to prune "1 ms old" data therefore
 * cannot delete a row that a longer-TTL caller still reads.
 *
 * Eviction is also what ends the serve-stale-on-error fallback: once a row is
 * gone, a failing upstream surfaces as an error instead of the last good copy.
 *
 * @param {number} [maxAgeMs] requested age; lower values are raised per row
 * @returns {{pruned: number, older_than_ms: number}} older_than_ms is the
 *   effective floor for the default TTL (per-row TTLs may keep rows longer)
 */
function pruneCache(maxAgeMs) {
  const requested = Number(maxAgeMs);
  const requestedMs = Number.isFinite(requested) && requested > 0 ? requested : 0;
  const grace = Math.max(CACHE_STALE_GRACE_MS, 0);
  const info = pruneStmt.run(Date.now(), requestedMs, CACHE_TTL_MS, grace);
  return {
    pruned: info.changes ?? 0,
    older_than_ms: Math.max(requestedMs, CACHE_TTL_MS + grace),
  };
}

/**
 * Cheap summary for the /health probe (hit every few seconds by Docker):
 * entry count and in-flight fetches only. Unlike cacheStats() it never
 * reads the cached payloads to size them or find the oldest row.
 */
function cacheStatsLight() {
  const s = statsLightStmt.get() || {};
  return {
    entries: s.entries ?? 0,
    pending: inflight.size,
    counters: { ...counters },
  };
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

module.exports = {
  cached,
  clearCache,
  pruneCache,
  cacheStats,
  cacheStatsLight,
  getLastUpstreamError,
  counters,
};
