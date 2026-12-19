const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Pruning must never delete a row its reader can still be served: the floor
// is each row's own TTL + CACHE_STALE_GRACE_MS. /health is public, so error
// details are reduced to a timestamp, a validated status and a category.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-cache-prune-${Date.now()}.db`);
process.env.CACHE_TTL_MS = '1000';
process.env.CACHE_STALE_GRACE_MS = '5000';

const db = require('../src/db');
const { cached, pruneCache, getLastUpstreamError } = require('../src/cache');

(async () => {
  const now = Date.now();
  const insert = db.prepare('INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)');
  insert.run('fresh', JSON.stringify({ v: 'fresh' }), now - 100);
  insert.run('in-grace', JSON.stringify({ v: 'grace' }), now - 3000);
  insert.run('expired', JSON.stringify({ v: 'gone' }), now - 60_000);
  // A caller with a longer TTL keeps its row even though it is older than
  // the default window.
  db.prepare('INSERT INTO cache (key, data, cached_at, ttl_ms) VALUES (?, ?, ?, ?)').run(
    'long-ttl',
    JSON.stringify({ v: 'long' }),
    now - 10_000,
    60_000
  );

  // An explicit small age is floored to the stale window.
  let r = pruneCache(1);
  assert.strictEqual(r.older_than_ms, 6000);
  assert.strictEqual(r.pruned, 1);
  assert.ok(db.prepare("SELECT 1 FROM cache WHERE key = 'fresh'").get());
  assert.ok(db.prepare("SELECT 1 FROM cache WHERE key = 'in-grace'").get(), 'stale-grace rows survive');
  assert.ok(db.prepare("SELECT 1 FROM cache WHERE key = 'long-ttl'").get(), 'longer caller TTL wins');
  assert.strictEqual(db.prepare("SELECT 1 FROM cache WHERE key = 'expired'").get(), undefined);

  // The default prune uses the same per-row floor.
  r = pruneCache();
  assert.strictEqual(r.older_than_ms, 6000);
  assert.ok(db.prepare("SELECT 1 FROM cache WHERE key = 'long-ttl'").get());

  // A row inside the grace window still serves stale after the prune.
  r = await cached('in-grace', async () => ({ v: 'refetched' }));
  assert.strictEqual(r.cache, 'STALE');
  assert.strictEqual(r.data.v, 'grace');

  // Fallback-on-error is only available until the row is evicted.
  insert.run('fallback', JSON.stringify({ v: 'last-good' }), Date.now() - 7000);
  r = await cached('fallback', async () => {
    throw new Error('down');
  });
  assert.strictEqual(r.cache, 'STALE');
  assert.strictEqual(r.data.v, 'last-good');
  pruneCache(1); // past TTL + grace: the last-good copy is gone
  await assert.rejects(
    cached('fallback', async () => {
      throw new Error('down');
    })
  );

  // Upstream failures keep only a timestamp, a validated status, a category.
  await assert.rejects(
    cached('error/key', async () => {
      const err = new Error('GET https://private.example/search?q=SECRET failed');
      err.status = 503;
      throw err;
    })
  );
  const last = getLastUpstreamError();
  assert.deepStrictEqual(Object.keys(last).sort(), ['at', 'category', 'status']);
  assert.strictEqual(last.status, 503);
  assert.strictEqual(last.category, 'upstream');
  assert.strictEqual(typeof last.at, 'number');
  assert.ok(!JSON.stringify(last).includes('SECRET'));
  assert.ok(!JSON.stringify(last).includes('private.example'));

  // A non-numeric status is dropped, not stored.
  await assert.rejects(
    cached('error/bad-status', async () => {
      const err = new Error('x');
      err.status = '500';
      throw err;
    })
  );
  assert.strictEqual(getLastUpstreamError().status, null);

  // Corrupt rows log a fixed line; the key itself can be a private URL.
  const secretKey = 'https://private.example/catalog?search=SECRET';
  db.prepare('INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)').run(secretKey, '{not json', Date.now());
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    r = await cached(secretKey, async () => ({ v: 'recovered' }));
  } finally {
    console.warn = originalWarn;
  }
  assert.strictEqual(r.cache, 'MISS');
  assert.deepStrictEqual(warnings, ['[cache] dropping corrupt row']);

  console.log('ops.cachePrune.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
