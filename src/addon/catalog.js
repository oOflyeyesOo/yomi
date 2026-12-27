// Pagination helpers for the Stremio addon catalogs.
//
// Stremio's `skip` extra is an item offset into what the client has already
// rendered, not a page number. Every provider pages in fixed chunks with a
// different size (Yomi/Jikan: 25, AniList: 25, Kitsu: 20, Kitsu snapshots:
// one 20-item page), so the router converts skip -> { page, within } per
// provider, fetches the page(s) covering the window and slices locally.

const DEFAULT_PAGE_SIZE = 25;

/** `skip` extra -> non-negative item offset (junk and negatives are 0). */
function skipOf(extras) {
  const raw = extras && extras.skip;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Offset -> the provider page holding it and the index inside that page. */
function pageWindow(skip, pageSize = DEFAULT_PAGE_SIZE) {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  const offset = Number.isInteger(skip) && skip > 0 ? skip : 0;
  return { page: Math.floor(offset / size) + 1, within: offset % size };
}

/**
 * A page is final when the provider returned fewer rows than requested or
 * explicitly said there is no next page. Used to avoid probing past the end.
 */
function isTerminalPage(page, pageSize = DEFAULT_PAGE_SIZE) {
  const items = page && Array.isArray(page.items) ? page.items : [];
  if (items.length < pageSize) return true;
  return page.hasNextPage === false;
}

function normalizePage(page) {
  return {
    items: page && Array.isArray(page.items) ? page.items : [],
    hasNextPage: page ? page.hasNextPage : undefined,
  };
}

/**
 * Fetch the window [skip, skip+windowSize) from a page-addressed provider.
 * `fetchPage(pageNumber)` resolves to `{ items, hasNextPage? }`. `pageSize`
 * is the provider's own page size (25 for Yomi/AniList, 20 for Kitsu) and
 * `windowSize` is how many items the addon wants to return (a user
 * preference can cap it). Pages are fetched until the window is covered or
 * the provider ends, so a small window never changes what skip means.
 */
async function collectWindow(fetchPage, { skip = 0, pageSize = DEFAULT_PAGE_SIZE, windowSize = pageSize } = {}) {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  const wanted = Number.isInteger(windowSize) && windowSize > 0 ? windowSize : size;
  const { page, within } = pageWindow(skip, size);
  const items = [];
  for (let current = page; items.length < within + wanted; current += 1) {
    const fetched = normalizePage(await fetchPage(current));
    items.push(...fetched.items);
    if (isTerminalPage(fetched, size)) break;
  }
  return items.slice(within, within + wanted);
}

// Group before applying skip. Keep only public IDs and the raw page to
// resume on. Replaying that page is safe because its seen IDs are skipped.
// Bound cold random seeks and duplicate-only pages even if a provider loops.
async function collectGrouped(fetchPage, { skip = 0, pageSize, windowSize, key, cache }) {
  const cursor = cache.get(JSON.stringify([key, skip]));
  const seen = new Set(cursor?.ids);
  const first = cursor?.page || 1;
  const metas = [];
  if (skip >= 12500 || (!cursor && skip >= pageSize * 8)) return metas;
  for (let page = first; page < first + 8 && page <= 500; page++) {
    const fetched = normalizePage(await fetchPage(page));
    for (const meta of fetched.items) {
      if (!meta?.id || seen.has(meta.id)) continue;
      seen.add(meta.id);
      if (seen.size > skip) metas.push(meta);
      if (metas.length === windowSize) {
        cache.set(JSON.stringify([key, seen.size]), { page, ids: [...seen] });
        return metas;
      }
    }
    if (isTerminalPage(fetched, pageSize)) break;
  }
  return metas;
}

/**
 * Slice a Kitsu snapshot (page 1 only) at an offset. Returns null when the
 * offset is past what the snapshot stores so the caller can fall back to the
 * live, page-addressed Kitsu catalog. A short snapshot page is intentional:
 * the client's next skip is its length, which the live pages continue.
 */
function snapshotWindow(snapshot, skip, pageSize = 20) {
  if (!Array.isArray(snapshot) || snapshot.length === 0) return null;
  const offset = Number.isInteger(skip) && skip > 0 ? skip : 0;
  if (offset >= snapshot.length) return null;
  return snapshot.slice(offset, offset + pageSize);
}

/**
 * Resolve ids in order and return the `pageSize` resolved items starting at
 * `skip` *resolved* items. Unresolvable ids do not consume an offset slot, so
 * pages do not repeat or skip when some ids fail. `maxScan` bounds the work a
 * deep skip can trigger, and `deadline` (an epoch-ms timestamp) stops the
 * scan once the caller's budget is spent: whatever was resolved up to then is
 * returned instead of failing the whole page.
 */
async function collectResolved(
  ids,
  resolve,
  { skip = 0, pageSize = DEFAULT_PAGE_SIZE, maxScan = 100, deadline = Infinity, now = Date.now } = {}
) {
  const metas = [];
  let resolved = 0;
  let scanned = 0;
  for (const id of Array.isArray(ids) ? ids : []) {
    if (metas.length >= pageSize || scanned >= maxScan || now() >= deadline) break;
    scanned += 1;
    const meta = await resolve(id);
    if (!meta) continue;
    if (resolved >= skip) metas.push(meta);
    resolved += 1;
  }
  return metas;
}

/**
 * Expiring async cache with failure backoff. `load()` resolves to
 * `{ value, ok }`; successful values live for ttlMs while failed loads are
 * only remembered for retryMs (a transient error must not poison the cache
 * until restart). Concurrent callers share one in-flight load, and a saved
 * value is kept when a reload fails. `now` is injectable for tests.
 */
function createExpiringCache(load, { ttlMs = 6 * 60 * 60 * 1000, retryMs = 30 * 1000, now = () => Date.now() } = {}) {
  let value = null;
  let loaded = false;
  let expiresAt = 0;
  let pending = null;
  return async function get() {
    const current = now();
    if (!pending && (!loaded || current >= expiresAt)) {
      pending = Promise.resolve().then(load).then(({ value: loadedValue, ok }) => {
        if (ok || !loaded) value = loadedValue;
        loaded = true;
        expiresAt = now() + (ok ? ttlMs : retryMs);
        return value;
      }).finally(() => {
        pending = null;
      });
    }
    return pending ? pending : value;
  };
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  skipOf,
  pageWindow,
  isTerminalPage,
  collectWindow,
  collectGrouped,
  snapshotWindow,
  collectResolved,
  createExpiringCache,
};
