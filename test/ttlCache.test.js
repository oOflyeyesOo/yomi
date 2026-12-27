const assert = require('node:assert');
const { test } = require('node:test');
const { createTtlCache } = require('../src/lib/ttlCache');

function clock() {
  let at = 0;
  return { now: () => at, advance: (ms) => { at += ms; } };
}

test('entries expire after their TTL', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now, defaultTtlMs: 100 });
  cache.set('k', 'v');
  assert.strictEqual(cache.get('k'), 'v');
  c.advance(99);
  assert.strictEqual(cache.get('k'), 'v');
  c.advance(2);
  assert.strictEqual(cache.get('k'), undefined);
});

test('null results use the negative TTL', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now, defaultTtlMs: 1000, negativeTtlMs: 50 });
  cache.set('miss', null);
  cache.set('hit', 'value');
  c.advance(51);
  assert.strictEqual(cache.get('miss'), undefined);
  assert.strictEqual(cache.get('hit'), 'value');
});

test('explicit TTL wins and ttl <= 0 disables caching', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now, defaultTtlMs: 1000 });
  cache.set('short', 'v', 10);
  cache.set('never', 'v', 0);
  assert.strictEqual(cache.get('never'), undefined);
  c.advance(11);
  assert.strictEqual(cache.get('short'), undefined);
});

test('LRU eviction drops the least recently used entry', () => {
  const cache = createTtlCache({ maxSize: 2, defaultTtlMs: 1000 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.strictEqual(cache.get('a'), 1); // touch a, b is now oldest
  cache.set('c', 3);
  assert.strictEqual(cache.get('b'), undefined);
  assert.strictEqual(cache.get('a'), 1);
  assert.strictEqual(cache.get('c'), 3);
});

test('getOrLoad coalesces concurrent loads (single-flight)', async () => {
  const cache = createTtlCache();
  let loads = 0;
  const loader = () => new Promise((resolve) => {
    loads += 1;
    setTimeout(() => resolve('loaded'), 20);
  });
  const [a, b] = await Promise.all([cache.getOrLoad('k', loader), cache.getOrLoad('k', loader)]);
  assert.strictEqual(a, 'loaded');
  assert.strictEqual(b, 'loaded');
  assert.strictEqual(loads, 1);
  // Cached afterwards: no new load.
  assert.strictEqual(await cache.getOrLoad('k', loader), 'loaded');
  assert.strictEqual(loads, 1);
});

test('getOrLoad does not cache a rejected loader', async () => {
  const cache = createTtlCache();
  let loads = 0;
  await assert.rejects(
    cache.getOrLoad('k', async () => {
      loads += 1;
      throw new Error('boom');
    }),
    /boom/
  );
  assert.strictEqual(cache.pendingSize(), 0);
  assert.strictEqual(
    await cache.getOrLoad('k', async () => {
      loads += 1;
      return 'ok';
    }),
    'ok'
  );
  assert.strictEqual(loads, 2);
});

test('getOrLoad supports a per-value TTL function', async () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now, defaultTtlMs: 1000, negativeTtlMs: 1000 });
  const ttl = (value) => (Array.isArray(value) && value.length === 0 ? 10 : undefined);
  await cache.getOrLoad('empty', async () => [], { ttlMs: ttl });
  await cache.getOrLoad('full', async () => [1], { ttlMs: ttl });
  c.advance(11);
  assert.strictEqual(cache.get('empty'), undefined);
  assert.deepStrictEqual(cache.get('full'), [1]);
});

test('a synchronously throwing loader does not poison the in-flight entry', async () => {
  const cache = createTtlCache();
  const boom = () => {
    throw new Error('sync boom');
  };
  await assert.rejects(cache.getOrLoad('k', boom), /sync boom/);
  assert.strictEqual(cache.pendingSize(), 0);
  assert.strictEqual(await cache.getOrLoad('k', async () => 'ok'), 'ok');
});

test('prune removes expired entries and size reflects live entries', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now, defaultTtlMs: 10 });
  cache.set('a', 1);
  cache.set('b', 2);
  c.advance(11);
  cache.prune();
  assert.strictEqual(cache.size(), 0);
});

test('clear, delete and explicit writes supersede older loads', async () => {
  for (const action of ['clear', 'delete', 'set']) {
    const cache = createTtlCache();
    const old = cache.getOrLoad('k', () => 'old');
    cache[action]('k', 'new');
    const current = cache.getOrLoad('k', () => 'fresh');
    assert.strictEqual(await old, 'old');
    assert.strictEqual(await current, action === 'set' ? 'new' : 'fresh');
    assert.strictEqual(cache.get('k'), await current);
  }
});
