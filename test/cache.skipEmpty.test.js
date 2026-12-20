// Cache-layer skipEmpty: an empty upstream payload must not create (or
// overwrite) a cache row, while non-empty payloads and errors keep the
// existing behaviour.
process.env.DB_PATH = ':memory:';
process.env.CACHE_TTL_MS = '60000';
process.env.CACHE_STALE_GRACE_MS = '5000';

const assert = require('node:assert');
const db = require('../src/db');
const { cached, cacheStatsLight, clearCache, isEmptyPayload } = require('../src/cache');

const entries = () => cacheStatsLight().entries;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- the default predicate matches how routes return pages ----
  assert.strictEqual(isEmptyPayload(null), true);
  assert.strictEqual(isEmptyPayload(undefined), true);
  assert.strictEqual(isEmptyPayload([]), true);
  assert.strictEqual(isEmptyPayload({ data: [] }), true);
  assert.strictEqual(isEmptyPayload({ results: [], lastPage: 1, hasNextPage: false }), true);
  assert.strictEqual(isEmptyPayload({ promo: [], episodes: [], musicVideos: [], lastPage: 1 }), true);
  assert.strictEqual(isEmptyPayload({ season: 'winter', year: 2020, entries: [] }), true);
  assert.strictEqual(isEmptyPayload({ moreinfo: null }), true);
  assert.strictEqual(isEmptyPayload({ results: [{ mal_id: 1 }], lastPage: 1 }), false);
  assert.strictEqual(isEmptyPayload({ watching: 10, completed: 2 }), false);
  assert.strictEqual(isEmptyPayload({ title: 'x' }), false);
  assert.strictEqual(isEmptyPayload('text'), false);
  // Pagination metadata beside an empty data array is not content...
  assert.strictEqual(isEmptyPayload({ data: [], pagination: { current_page: 1 } }), true);
  assert.strictEqual(isEmptyPayload({ data: [], pagination: { current_page: 1, items: { count: 0 } } }), true);
  // ...but a scalar record on its own is meaningful and stays cached.
  assert.strictEqual(isEmptyPayload({ current_page: 1 }), false);
  assert.strictEqual(isEmptyPayload({ pagination: { current_page: 1 } }), false);
  // A record with an identity is content even when one of its lists is empty:
  // dropping it would hide a real entity behind skipEmpty.
  assert.strictEqual(isEmptyPayload({ mal_id: 12, title: 'Episode 12', episodes: [] }), false);
  assert.strictEqual(isEmptyPayload({ mal_id: 1, name: 'Studio', titles: [] }), false);
  // Unknown scalar siblings are content too; only recognised pagination
  // metadata may accompany an empty collection.
  assert.strictEqual(isEmptyPayload({ data: [], extra: 'x' }), false);
  assert.strictEqual(isEmptyPayload({ data: [], current_page: 2, last_page: 3 }), true);

  // ---- backward compatible: without the option an empty result is cached ----
  let r = await cached('compat/empty', async () => []);
  assert.strictEqual(r.cache, 'MISS');
  r = await cached('compat/empty', async () => []);
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(entries(), 1);

  // ---- skipEmpty keeps empty results out of the cache ----
  const before = entries();
  for (const [key, value] of [
    ['skip/null', null],
    ['skip/array', []],
    ['skip/page', { results: [], lastPage: 1, hasNextPage: false }],
    ['skip/paginated', { data: [], pagination: { current_page: 1 } }],
  ]) {
    r = await cached(key, async () => value, { skipEmpty: true });
    assert.strictEqual(r.cache, 'MISS');
    assert.deepStrictEqual(r.data, value);
  }
  assert.strictEqual(entries(), before, 'empty payloads must not create cache rows');

  // ...so the next request retries the fetcher instead of reusing a hole.
  let calls = 0;
  const empty = async () => {
    calls++;
    return { entries: [] };
  };
  await cached('skip/retry', empty, { skipEmpty: true });
  await cached('skip/retry', empty, { skipEmpty: true });
  assert.strictEqual(calls, 2);
  assert.strictEqual(entries(), before);

  // ---- non-empty results are still cached ----
  r = await cached('skip/keep', async () => ({ results: [{ mal_id: 1 }], lastPage: 1 }), { skipEmpty: true });
  assert.strictEqual(r.cache, 'MISS');
  r = await cached('skip/keep', async () => ({ results: [{ mal_id: 2 }], lastPage: 1 }), { skipEmpty: true });
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(r.data.results[0].mal_id, 1);
  const afterKeep = entries();
  assert.strictEqual(afterKeep, before + 1);

  // ---- a record with an empty nested list is not an empty page ----
  r = await cached('skip/record', async () => ({ mal_id: 7, title: 'Record', episodes: [] }), { skipEmpty: true });
  assert.strictEqual(r.cache, 'MISS');
  r = await cached('skip/record', async () => ({ mal_id: 8, title: 'Other', episodes: [] }), { skipEmpty: true });
  assert.strictEqual(r.cache, 'HIT', 'a record with an empty nested list must be cached');
  assert.strictEqual(r.data.mal_id, 7);

  // ---- a caller predicate can target one collection of a record ----
  // The producer-snapshot caller keeps a studio page with no titles out of the
  // cache even though the header alone is a legitimate record.
  const noTitles = (value) => Array.isArray(value.titles) && value.titles.length === 0;
  const beforeProducer = entries();
  r = await cached('skip/producer-empty', async () => ({ mal_id: 1, name: 'Studio', titles: [] }), {
    skipEmpty: noTitles,
  });
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(entries(), beforeProducer, 'an empty titles page must not be cached');
  r = await cached('skip/producer-full', async () => ({ mal_id: 1, name: 'Studio', titles: [{ mal_id: 2 }] }), {
    skipEmpty: noTitles,
  });
  assert.strictEqual(r.cache, 'MISS');
  r = await cached('skip/producer-full', async () => ({ mal_id: 1, name: 'Studio', titles: [{ mal_id: 3 }] }), {
    skipEmpty: noTitles,
  });
  assert.strictEqual(r.cache, 'HIT', 'a studio page with titles stays cached');
  assert.strictEqual(r.data.titles[0].mal_id, 2);

  // ---- an empty refresh is reported as MISS, never UPDATED, and keeps the row ----
  await cached('skip/old', async () => ({ v: 'old' }), 0);
  const beforeOld = cacheStatsLight().counters;
  r = await cached('skip/old', async () => [], { ttlMs: 0, skipEmpty: true });
  assert.strictEqual(r.cache, 'MISS', 'a skipped refresh must not report UPDATED');
  assert.deepStrictEqual(r.data, []);
  assert.strictEqual(cacheStatsLight().counters.updated, beforeOld.updated, 'updated counts writes only');
  const row = db.prepare('SELECT data FROM cache WHERE key = ?').get('skip/old');
  assert.deepStrictEqual(JSON.parse(row.data), { v: 'old' });

  // ---- a skipped background revalidation also preserves the stale row ----
  const staleAt = Date.now() - 62_000; // past the 60s TTL, inside the 5s grace
  db.prepare('INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)').run(
    'skip/revalidate',
    JSON.stringify({ v: 'stale' }),
    staleAt
  );
  const beforeRevalidate = cacheStatsLight().counters;
  r = await cached('skip/revalidate', async () => ({ entries: [] }), { skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  assert.deepStrictEqual(r.data, { v: 'stale' });
  for (let i = 0; i < 200 && cacheStatsLight().pending > 0; i++) await sleep(5);
  assert.strictEqual(cacheStatsLight().pending, 0);
  assert.strictEqual(
    cacheStatsLight().counters.updated,
    beforeRevalidate.updated,
    'a skipped revalidation must not count as updated'
  );
  const kept = db.prepare('SELECT data, cached_at FROM cache WHERE key = ?').get('skip/revalidate');
  assert.strictEqual(kept.cached_at, staleAt, 'the stale row is preserved');
  assert.deepStrictEqual(JSON.parse(kept.data), { v: 'stale' });

  // ---- a skipped background revalidation is cooled down, not retried per request ----
  const ttl = 300;
  const putStale = () =>
    db
      .prepare('INSERT OR REPLACE INTO cache (key, data, cached_at) VALUES (?, ?, ?)')
      .run('skip/cooldown', JSON.stringify({ v: 'stale' }), Date.now() - ttl - 100);
  const settle = async () => {
    for (let i = 0; i < 200 && cacheStatsLight().pending > 0; i++) await sleep(5);
    assert.strictEqual(cacheStatsLight().pending, 0);
  };
  let upstream = 0;
  const emptyUpstream = async () => {
    upstream++;
    return { entries: [] };
  };

  putStale();
  r = await cached('skip/cooldown', emptyUpstream, { ttlMs: ttl, skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  assert.deepStrictEqual(r.data, { v: 'stale' });
  await settle();
  assert.strictEqual(upstream, 1);

  // Inside the cooldown the stale copy is still served, but upstream is not hit.
  r = await cached('skip/cooldown', emptyUpstream, { ttlMs: ttl, skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  assert.deepStrictEqual(r.data, { v: 'stale' });
  await sleep(30);
  assert.strictEqual(upstream, 1, 'an empty revalidation must not be retried on every request');

  // Once it expires the next request revalidates again.
  await sleep(ttl + 50);
  r = await cached('skip/cooldown', emptyUpstream, { ttlMs: ttl, skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  await settle();
  assert.strictEqual(upstream, 2, 'the cooldown is time-bounded');

  // Foreground requests are never gated by the cooldown: an explicit refresh
  // still reaches upstream and stores the fresh copy.
  let foreground = 0;
  r = await cached('skip/cooldown', async () => {
    foreground++;
    return { v: 'fresh' };
  }, { ttlMs: 0, skipEmpty: true });
  assert.strictEqual(r.cache, 'UPDATED');
  assert.strictEqual(foreground, 1);

  // ---- clearing the cache invalidates the cooldown too ----
  putStale();
  upstream = 0;
  r = await cached('skip/cooldown', emptyUpstream, { ttlMs: ttl, skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  await settle();
  assert.strictEqual(upstream, 1);
  clearCache();
  putStale();
  r = await cached('skip/cooldown', emptyUpstream, { ttlMs: ttl, skipEmpty: true });
  assert.strictEqual(r.cache, 'STALE');
  await settle();
  assert.strictEqual(upstream, 2, 'clearCache must drop the cooldown');

  // ---- errors are still not cached ----
  const afterOld = entries();
  await assert.rejects(
    cached('skip/error', async () => {
      throw new Error('upstream down');
    }, { skipEmpty: true })
  );
  assert.strictEqual(entries(), afterOld);

  // ---- a custom predicate can judge emptiness per caller ----
  const onlyEmptyEntries = (value) => value.entries.length === 0;
  await cached('skip/custom', async () => ({ entries: [] }), { skipEmpty: onlyEmptyEntries });
  assert.strictEqual(entries(), afterOld);
  await cached('skip/custom', async () => ({ entries: [1] }), { skipEmpty: onlyEmptyEntries });
  assert.strictEqual(entries(), afterOld + 1);

  // ---- the options form still honours ttlMs ----
  r = await cached('skip/ttl', async () => ({ v: 1 }), { ttlMs: 0, skipEmpty: true });
  assert.strictEqual(r.cache, 'MISS');
  r = await cached('skip/ttl', async () => ({ v: 2 }), { ttlMs: 0, skipEmpty: true });
  assert.strictEqual(r.cache, 'UPDATED');
  assert.strictEqual(r.data.v, 2);

  console.log('cache.skipEmpty.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});