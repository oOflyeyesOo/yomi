const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// A fetcher that throws synchronously must not poison the single-flight map:
// the finally block would otherwise delete before inflight.set and leave a
// settled promise behind, so every later call for that key reuses it forever.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-sync-throw-${Date.now()}.db`);
process.env.CACHE_TTL_MS = '1000';
process.env.CACHE_STALE_GRACE_MS = '5000';

const db = require('../src/db');
const { cached, clearCache, cacheStatsLight } = require('../src/cache');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const old = cached('race', () => 'old');
  clearCache();
  const gate = Promise.withResolvers();
  const current = cached('race', () => gate.promise);
  await old;
  assert.strictEqual(cacheStatsLight().pending, 1, 'old completion must leave the new fetch registered');
  const joined = cached('race', () => 'duplicate');
  gate.resolve('fresh');
  assert.strictEqual((await current).data, 'fresh');
  assert.strictEqual((await joined).data, 'fresh');
  assert.strictEqual((await cached('race', () => 'duplicate')).cache, 'HIT');

  // ---- foreground fetch ----
  let syncCalls = 0;
  await assert.rejects(
    cached('sync/foreground', () => {
      syncCalls++;
      throw new Error('sync boom');
    }),
    /sync boom/
  );
  assert.strictEqual(syncCalls, 1);

  const foreground = await cached('sync/foreground', async () => ({ ok: true }));
  assert.strictEqual(foreground.cache, 'MISS', 'a sync throw must not leave the key in flight');
  assert.deepStrictEqual(foreground.data, { ok: true });

  // ---- background revalidation ----
  db.prepare('INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)').run(
    'sync/revalidate',
    JSON.stringify({ v: 1 }),
    Date.now() - 2000
  );

  let revalidateCalls = 0;
  const stale = await cached('sync/revalidate', () => {
    revalidateCalls++;
    throw new Error('sync boom');
  });
  assert.strictEqual(stale.cache, 'STALE');
  assert.strictEqual(revalidateCalls, 1);
  await sleep(10);

  // A later request must be able to start a fresh background refresh.
  let goodCalls = 0;
  const again = await cached('sync/revalidate', async () => {
    goodCalls++;
    return { v: 2 };
  });
  assert.strictEqual(again.cache, 'STALE');
  await sleep(20);
  assert.strictEqual(goodCalls, 1, 'a sync throw must not poison the revalidation slot');

  console.log('cache.syncThrow.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
