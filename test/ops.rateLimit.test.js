const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Boundary pin: with a budget of N, requests 1..N pass and N+1 is the first
// rejected one. Also pins the bucket eviction order (expiry first, then LRU).
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-ratelimit-${Date.now()}.db`);
process.env.RATE_LIMIT_PER_MIN = '2';
process.env.RATE_LIMIT_ENFORCE = 'true';
process.env.RATE_LIMIT_MAX_BUCKETS = '2';
process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.CACHE_PRUNE_INTERVAL_MS = '0';

const app = require('../src/server');

function request(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;

  // N = 2: the 2nd request exhausts the budget but is still served.
  assert.strictEqual((await request(port, '/v4')).status, 200);
  const second = await request(port, '/v4');
  assert.strictEqual(second.status, 200);
  assert.strictEqual(second.headers['x-ratelimit-remaining'], '0');

  // N+1 is rejected - not request N.
  const third = await request(port, '/v4');
  assert.strictEqual(third.status, 429);
  assert.strictEqual(third.headers['x-ratelimit-remaining'], '0');
  assert.ok(Number(third.headers['retry-after']) > 0);

  // ---- eviction ----
  const { rateBuckets, touchRateBucket, evictRateBuckets } = app.__test;
  const now = 1_000_000;

  rateBuckets.clear();
  rateBuckets.set('expired-behind-active', { reset: now - 1, count: 1 });
  rateBuckets.set('active', { reset: now + 60_000, count: 3 });
  evictRateBuckets(now, 10, 9);
  assert.strictEqual(rateBuckets.has('expired-behind-active'), false, 'expired bucket removed even behind an active one');
  assert.strictEqual(rateBuckets.has('active'), true, 'active bucket survives');

  rateBuckets.clear();
  for (const id of ['a', 'b', 'c', 'd']) rateBuckets.set(id, { reset: now + 60_000, count: 1 });
  touchRateBucket('a', now); // most recently used must move to the end
  assert.deepStrictEqual([...rateBuckets.keys()], ['b', 'c', 'd', 'a']);
  evictRateBuckets(now, 3, 3);
  assert.deepStrictEqual([...rateBuckets.keys()], ['c', 'd', 'a'], 'least recently used goes first');

  // An expired bucket reused later starts a fresh window instead of staying expired.
  rateBuckets.clear();
  rateBuckets.set('old', { reset: now - 5, count: 99 });
  const fresh = touchRateBucket('old', now);
  assert.strictEqual(fresh.count, 1);
  assert.strictEqual(fresh.reset, now + 60_000);

  server.close();
  console.log('ops.rateLimit.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
