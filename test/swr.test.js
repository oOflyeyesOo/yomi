const path = require('node:path');
const os = require('node:os');

process.env.DB_PATH = path.join(os.tmpdir(), `yomi-swr-${Date.now()}.db`);
process.env.CACHE_TTL_MS = '300';
process.env.CACHE_STALE_GRACE_MS = '5000';

const assert = require('node:assert');
const { cached, cacheStats } = require('../src/cache');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let calls = 0;
  const fetcher = async () => ({ value: ++calls });

  // MISS: cold cache, the caller waits for the fetch.
  let r = await cached('swr/key', fetcher);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.data.value, 1);

  // Expired but inside the grace window: the old copy is returned at once.
  await sleep(350);
  r = await cached('swr/key', fetcher);
  assert.strictEqual(r.cache, 'STALE');
  assert.strictEqual(r.data.value, 1);

  // ...and the background refresh has already run.
  await sleep(50);
  assert.strictEqual(calls, 2);

  // Fresh again: HIT, no extra fetch.
  r = await cached('swr/key', fetcher);
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(r.data.value, 2);
  assert.strictEqual(calls, 2);

  const stats = cacheStats();
  assert.ok(stats.entries >= 1);
  assert.ok(stats.counters.revalidated >= 1);
  assert.strictEqual(stats.pending, 0);

  console.log('swr.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
