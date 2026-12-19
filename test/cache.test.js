process.env.DB_PATH = require('node:path').join(
  require('node:os').tmpdir(),
  `mal-api-test-${Date.now()}.db`
);
process.env.CACHE_TTL_MS = '200'; // short TTL for the test
process.env.CACHE_STALE_GRACE_MS = '0'; // no SWR window: testing upstream behaviour

const assert = require('node:assert');
const { cached, cacheStatsLight } = require('../src/cache');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return { value: calls };
  };

  // MISS: MISS: the first request is not in the cache
  let r = await cached('test/key', fetcher);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.data.value, 1);

  // HIT: HIT: a repeat before TTL expiry - fetcher is not called
  r = await cached('test/key', fetcher);
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(r.data.value, 1);
  assert.strictEqual(calls, 1);

  // UPDATED: UPDATED: after TTL expiry - refresh
  await sleep(250);
  r = await cached('test/key', fetcher);
  assert.strictEqual(r.cache, 'UPDATED');
  assert.strictEqual(r.data.value, 2);

  // STALE: TTL STALE: TTL expired, fetcher fails - serve the old copy
  await sleep(250);
  r = await cached('test/key', async () => {
    throw new Error('MAL down');
  });
  assert.strictEqual(r.cache, 'STALE');
  assert.strictEqual(r.data.value, 2);

  // An error without a cache entry is rethrown
  await assert.rejects(
    cached('test/other', async () => {
      throw new Error('MAL down');
    }),
    /MAL down/
  );

  // LIGHT STATS: /health must not scan the whole table for bytes/oldest.
  const light = cacheStatsLight();
  assert.deepStrictEqual(Object.keys(light).sort(), ['counters', 'entries', 'pending']);
  assert.ok(light.entries >= 1);
  assert.strictEqual(light.pending, 0);

  console.log('cache.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
