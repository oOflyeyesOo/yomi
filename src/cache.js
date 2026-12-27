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

// A background revalidation that fetched an empty page stored nothing, so the
// stale row survives and the next request would revalidate it again - one
// upstream hit per request for as long as the grace window lasts. A skipped
// revalidation arms a short per-key cooldown instead. It is in-memory and
// bounded, tagged with the generation that armed it (clearCache drops both),
// and it only gates background revalidation: foreground requests and failed
// fetches still retry.
const REVALIDATE_COOLDOWN_MIN_MS = 250;
const REVALIDATE_COOLDOWN_MAX_MS = 60 * 1000;
const REVALIDATE_COOLDOWN_MAX_KEYS = 500;
const revalidateCooldowns = new Map(); // key -> { until, gen }

/** Short cooldown for a key: the caller TTL, clamped to [250ms, 60s]. */
function cooldownFor(ttlMs) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : REVALIDATE_COOLDOWN_MIN_MS;
  return Math.min(Math.max(ttl, REVALIDATE_COOLDOWN_MIN_MS), REVALIDATE_COOLDOWN_MAX_MS);
}

/** True while a skipped revalidation for this key is still cooling down. */
function coolingDown(key) {
  const entry = revalidateCooldowns.get(key);
  if (!entry) return false;
  if (entry.gen !== generation || entry.until <= Date.now()) {
    revalidateCooldowns.delete(key);
    return false;
  }
  return true;
}

function armCooldown(key, ttlMs, gen) {
  revalidateCooldowns.set(key, { until: Date.now() + cooldownFor(ttlMs), gen });
  if (revalidateCooldowns.size <= REVALIDATE_COOLDOWN_MAX_KEYS) return;
  const now = Date.now();
  for (const [k, entry] of revalidateCooldowns) {
    if (entry.gen !== generation || entry.until <= now) revalidateCooldowns.delete(k);
  }
  // Insertion order: drop the oldest armed keys until the map is bounded.
  while (revalidateCooldowns.size > REVALIDATE_COOLDOWN_MAX_KEYS) {
    revalidateCooldowns.delete(revalidateCooldowns.keys().next().value);
  }
}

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
 * True for a plain object whose values are all scalars or nested metadata
 * objects (e.g. { current_page: 1, items: { count: 0 } }): pagination
 * metadata that may accompany a data array but is not content by itself.
 */
function isMetadataObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every(
    (v) => v === null || v === undefined || typeof v !== 'object' || isMetadataObject(v)
  );
}

// Scalars that describe the page (pagination, season context) rather than its
// content. Only these may sit beside an empty collection; any other scalar is
// a record field, so { mal_id, title, episodes: [] } is content, not a page.
const PAGE_METADATA_KEYS = new Set([
  'lastPage',
  'hasNextPage',
  'current_page',
  'currentPage',
  'last_page',
  'has_next_page',
  'page',
  'per_page',
  'offset',
  'limit',
  'total',
  'items',
  'count',
  'season',
  'year',
]);

/**
 * True for a fetched payload that carries no page content, so callers that opt
 * into skipEmpty do not store it: null/undefined, an empty array, or an object
 * whose collections are all empty - an empty data array plus recognised
 * metadata such as lastPage/hasNextPage, season/year or a nested pagination
 * object, the shapes the page parsers return. A scalar field that is not page
 * metadata is content, so a record like { mal_id, title, episodes: [] } is
 * kept. A record with no collection field at all is content unless every
 * field is null (e.g. { moreinfo: null }), so scalar payloads like statistics
 * or { current_page: 1 } stay cached.
 *
 * @param {any} value
 * @returns {boolean}
 */
function isEmptyPayload(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value !== 'object') return false;

  const values = Object.values(value);
  let hasCollection = false;
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      hasCollection = true;
      if (v.length > 0) return false;
    } else if (typeof v === 'object') {
      if (isEmptyPayload(v)) {
        hasCollection = true;
      } else if (!isMetadataObject(v)) {
        return false;
      }
    } else if (!PAGE_METADATA_KEYS.has(key)) {
      // A scalar beside a collection is metadata only when recognised;
      // mal_id/title/name make this a record even if its lists are empty.
      return false;
    }
  }
  // With a collection field present, every remaining scalar was metadata;
  // without one only an all-null object counts as empty.
  if (hasCollection) return true;
  return values.every((v) => v === null || v === undefined);
}

function shouldSkip(value, skipEmpty) {
  if (!skipEmpty) return false;
  if (typeof skipEmpty === 'function') return Boolean(skipEmpty(value));
  return isEmptyPayload(value);
}

/**
 * cached() takes its knobs either as the classic numeric ttlMs (plus an
 * optional 4th options object) or as one options object in the ttlMs slot:
 * { ttlMs, skipEmpty }.
 */
function resolveOptions(ttlMs, options) {
  if (ttlMs !== null && typeof ttlMs === 'object') {
    return {
      ttlMs: Number.isFinite(ttlMs.ttlMs) ? ttlMs.ttlMs : CACHE_TTL_MS,
      skipEmpty: ttlMs.skipEmpty,
    };
  }
  return {
    ttlMs: ttlMs === null || ttlMs === undefined ? CACHE_TTL_MS : ttlMs,
    skipEmpty: options ? options.skipEmpty : undefined,
  };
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
 * skipEmpty keeps an empty fetcher result out of the cache: no row is written
 * or overwritten, so repeated empty pages never grow the table. true uses
 * isEmptyPayload; a predicate may judge emptiness per caller instead.
 *
 * @param {string} key
 * @param {() => Promise<any>} fetcher
 * @param {number|{ttlMs?: number, skipEmpty?: boolean|((value: any) => boolean)}} [ttlMs]
 *   per-key TTL (default CACHE_TTL_MS), or an options object
 * @param {{skipEmpty?: boolean|((value: any) => boolean)}} [options]
 * @returns {Promise<{data: any, cache: 'HIT'|'MISS'|'UPDATED'|'STALE'}>}
 */
async function cached(key, fetcher, ttlMs = CACHE_TTL_MS, options) {
  const opts = resolveOptions(ttlMs, options);
  let row = selectStmt.get(key);
  let data;

  if (row) {
    data = parseRow(row);
    if (data === CORRUPT) row = undefined;
  }

  if (row) {
    const age = Date.now() - row.cached_at;
    if (opts.ttlMs > 0 && age < opts.ttlMs) {
      counters.hits++;
      return { data, cache: 'HIT' };
    }
    // Expired but still inside the grace window: answer instantly and refresh
    // in the background so the client never waits on MAL.
    if (opts.ttlMs > 0 && CACHE_STALE_GRACE_MS > 0 && age < opts.ttlMs + CACHE_STALE_GRACE_MS) {
      counters.stale++;
      revalidate(key, fetcher, data, opts.ttlMs, opts.skipEmpty);
      return { data, cache: 'STALE' };
    }
  }

  return fetchNow(key, fetcher, row, data, opts.ttlMs, opts.skipEmpty);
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
function fetchNow(key, fetcher, row, stale, ttlMs, skipEmpty) {
  const pending = inflight.get(key);
  if (pending) return pending;

  const gen = generation;
  const promise = (async () => {
    // Let inflight.set() run first: a fetcher that throws synchronously would
    // otherwise hit catch/finally before the promise is registered, leaving a
    // settled promise in the map forever.
    await Promise.resolve();
    try {
      let fresh;
      try {
        fresh = await fetcher();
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
      }
      const stored = !shouldSkip(fresh, skipEmpty) && store(key, fresh, gen, ttlMs);
      // A successful store supersedes any background cooldown for this key.
      if (stored) revalidateCooldowns.delete(key);
      // A skipped empty result updated nothing: report MISS and never
      // count it as an update.
      if (stored && row) counters.updated++;
      else counters.misses++;
      return { data: fresh, cache: stored && row ? 'UPDATED' : 'MISS' };
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  return promise;
}

/**
 * Background refresh. Shares the single-flight map with fetchNow, so a request
 * arriving mid-refresh joins it and gets the fresh payload instead of a hole.
 * An empty result is not stored, so the stale row survives; the cooldown
 * keeps the next request from re-fetching it upstream again.
 */
function revalidate(key, fetcher, stale, ttlMs, skipEmpty) {
  if (inflight.has(key) || coolingDown(key)) return;

  const gen = generation;
  const promise = (async () => {
    // Let inflight.set() run first: a fetcher that throws synchronously would
    // otherwise hit catch/finally before the promise is registered, leaving a
    // settled promise in the map forever.
    await Promise.resolve();
    try {
      const fresh = await fetcher();
      const skipped = shouldSkip(fresh, skipEmpty);
      const stored = !skipped && store(key, fresh, gen, ttlMs);
      // updated counts writes only; the attempt itself still revalidated.
      if (stored) {
        counters.updated++;
        revalidateCooldowns.delete(key);
      } else if (skipped && gen === generation) {
        armCooldown(key, ttlMs, gen);
      }
      counters.revalidated++;
      return { data: fresh, cache: stored ? 'UPDATED' : 'MISS' };
    } catch (err) {
      // The caller already counted this response as stale; only the failure
      // itself is new information here.
      recordUpstreamError(err);
      return { data: stale, cache: 'STALE' };
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  })();

  inflight.set(key, promise);
  // Nobody awaits this promise; keep a rejection from becoming unhandled.
  promise.catch(() => {});
}

function clearCache() {
  generation++;
  // New requests must never join a fetch started before this clear.
  inflight.clear();
  revalidateCooldowns.clear();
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
  isEmptyPayload,
  clearCache,
  pruneCache,
  cacheStats,
  cacheStatsLight,
  getLastUpstreamError,
  counters,
};
