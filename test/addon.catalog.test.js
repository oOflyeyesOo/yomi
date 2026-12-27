const assert = require('node:assert');
const { test } = require('node:test');
const {
  skipOf,
  pageWindow,
  isTerminalPage,
  collectWindow,
  collectGrouped,
  snapshotWindow,
  collectResolved,
  createExpiringCache,
} = require('../src/addon/catalog');

test('skipOf parses a non-negative integer offset and rejects junk', () => {
  assert.strictEqual(skipOf({}), 0);
  assert.strictEqual(skipOf({ skip: '0' }), 0);
  assert.strictEqual(skipOf({ skip: '25' }), 25);
  assert.strictEqual(skipOf({ skip: 30 }), 30);
  assert.strictEqual(skipOf({ skip: '-5' }), 0);
  assert.strictEqual(skipOf({ skip: '1.5' }), 0);
  assert.strictEqual(skipOf({ skip: '12abc' }), 0);
  assert.strictEqual(skipOf({ skip: 'abc' }), 0);
});

test('pageWindow maps an offset onto a provider page size', () => {
  assert.deepStrictEqual(pageWindow(0, 25), { page: 1, within: 0 });
  assert.deepStrictEqual(pageWindow(24, 25), { page: 1, within: 24 });
  assert.deepStrictEqual(pageWindow(25, 25), { page: 2, within: 0 });
  assert.deepStrictEqual(pageWindow(30, 25), { page: 2, within: 5 });
  assert.deepStrictEqual(pageWindow(49, 25), { page: 2, within: 24 });
  assert.deepStrictEqual(pageWindow(50, 25), { page: 3, within: 0 });
  // Kitsu pages are 20 items.
  assert.deepStrictEqual(pageWindow(20, 20), { page: 2, within: 0 });
  assert.deepStrictEqual(pageWindow(25, 20), { page: 2, within: 5 });
  assert.deepStrictEqual(pageWindow(-3, 20), { page: 1, within: 0 });
});

test('isTerminalPage treats short or exhausted pages as final', () => {
  assert.strictEqual(isTerminalPage({ items: [] }, 25), true);
  assert.strictEqual(isTerminalPage({ items: Array(10).fill(0) }, 25), true);
  assert.strictEqual(isTerminalPage({ items: Array(25).fill(0) }, 25), false);
  assert.strictEqual(isTerminalPage({ items: Array(25).fill(0), hasNextPage: false }, 25), true);
  assert.strictEqual(isTerminalPage({ items: Array(25).fill(0), hasNextPage: true }, 25), false);
});

function pagedSource(total, pageSize) {
  const calls = [];
  const fetchPage = async (page) => {
    calls.push(page);
    const start = (page - 1) * pageSize;
    const end = Math.min(start + pageSize, total);
    return {
      items: Array.from({ length: Math.max(end - start, 0) }, (_, i) => start + i),
      hasNextPage: end < total,
    };
  };
  return { fetchPage, calls };
}

test('collectWindow slices a non-aligned offset across two provider pages', async () => {
  const { fetchPage, calls } = pagedSource(60, 25);
  const items = await collectWindow(fetchPage, { skip: 30, pageSize: 25 });
  assert.deepStrictEqual(calls, [2, 3]);
  assert.strictEqual(items.length, 25);
  assert.strictEqual(items[0], 30);
  assert.strictEqual(items[24], 54);
});

test('collectWindow fetches one page for an aligned offset', async () => {
  const { fetchPage, calls } = pagedSource(60, 25);
  const items = await collectWindow(fetchPage, { skip: 25, pageSize: 25 });
  assert.deepStrictEqual(calls, [2]);
  assert.strictEqual(items[0], 25);
  assert.strictEqual(items.length, 25);
});

test('collectWindow does not fetch past a terminal page', async () => {
  const { fetchPage, calls } = pagedSource(10, 25);
  const items = await collectWindow(fetchPage, { skip: 5, pageSize: 25 });
  assert.deepStrictEqual(calls, [1]);
  assert.deepStrictEqual(items, [5, 6, 7, 8, 9]);
});

test('collectWindow returns an empty window past the end', async () => {
  const { fetchPage, calls } = pagedSource(60, 25);
  const items = await collectWindow(fetchPage, { skip: 60, pageSize: 25 });
  assert.deepStrictEqual(calls, [3]);
  assert.deepStrictEqual(items, []);
});

test('collectWindow trusts hasNextPage=false on a full page', async () => {
  const calls = [];
  const fetchPage = async (page) => {
    calls.push(page);
    return { items: Array.from({ length: 25 }, (_, i) => i), hasNextPage: false };
  };
  const items = await collectWindow(fetchPage, { skip: 20, pageSize: 25 });
  assert.deepStrictEqual(calls, [1]);
  assert.strictEqual(items.length, 5);
});

test('snapshotWindow serves offsets inside the stored page only', () => {
  const snapshot = Array.from({ length: 20 }, (_, i) => i);
  assert.deepStrictEqual(snapshotWindow(snapshot, 0, 20), snapshot);
  assert.deepStrictEqual(snapshotWindow(snapshot, 10, 20), snapshot.slice(10));
  assert.strictEqual(snapshotWindow(snapshot, 20, 20), null);
  assert.strictEqual(snapshotWindow([], 0, 20), null);
  assert.strictEqual(snapshotWindow(null, 0, 20), null);
});

test('collectResolved applies skip over resolved items, not raw ids', async () => {
  const ids = ['a', 'bad', 'b', 'c', 'bad2', 'd'];
  const resolve = async (id) => (id.startsWith('bad') ? null : { id });
  const page = await collectResolved(ids, resolve, { skip: 1, pageSize: 2 });
  assert.deepStrictEqual(page.map((m) => m.id), ['b', 'c']);
});

test('collectResolved bounds the scan', async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => i);
  let calls = 0;
  const page = await collectResolved(
    ids,
    async (id) => {
      calls++;
      return { id };
    },
    { skip: 190, pageSize: 25, maxScan: 100 }
  );
  assert.deepStrictEqual(page, []);
  assert.strictEqual(calls, 100);
});

test('collectWindow honors a smaller output window without moving skip', async () => {
  const { fetchPage, calls } = pagedSource(60, 25);
  const items = await collectWindow(fetchPage, { skip: 30, pageSize: 25, windowSize: 10 });
  assert.deepStrictEqual(calls, [2]);
  assert.deepStrictEqual(items, Array.from({ length: 10 }, (_, i) => 30 + i));
});

test('collectWindow fetches a third page when the output window exceeds one provider page', async () => {
  const { fetchPage, calls } = pagedSource(45, 20);
  const items = await collectWindow(fetchPage, { skip: 19, pageSize: 20, windowSize: 25 });
  assert.deepStrictEqual(calls, [1, 2, 3]);
  assert.strictEqual(items.length, 25);
  assert.strictEqual(items[0], 19);
  assert.strictEqual(items[24], 43);
});

test('createExpiringCache retries failures soon and keeps successes for the TTL', async () => {
  let clock = 1000;
  const now = () => clock;
  let calls = 0;
  const cache = createExpiringCache(
    async () => {
      calls += 1;
      return calls === 1 ? { value: null, ok: false } : { value: 'fresh', ok: true };
    },
    { ttlMs: 100, retryMs: 10, now }
  );

  assert.strictEqual(await cache(), null, 'first load failed');
  assert.strictEqual(await cache(), null, 'failure is cached for the retry window');
  assert.strictEqual(calls, 1, 'no immediate retry');
  clock += 11;
  assert.strictEqual(await cache(), 'fresh', 'retried after the short delay');
  assert.strictEqual(calls, 2);
  clock += 99;
  assert.strictEqual(await cache(), 'fresh', 'success lives for the TTL');
  assert.strictEqual(calls, 2);
  clock += 2;
  assert.strictEqual(await cache(), 'fresh', 'expired entry reloads');
  assert.strictEqual(calls, 3);
});

test('createExpiringCache shares one in-flight load between callers', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const cache = createExpiringCache(async () => {
    calls += 1;
    await gate;
    return { value: 'shared', ok: true };
  });
  const first = cache();
  const second = cache();
  release();
  assert.deepStrictEqual(await Promise.all([first, second]), ['shared', 'shared']);
  assert.strictEqual(calls, 1);
});

test('an unexpected loader rejection cannot permanently break genre lookups', async () => {
  let calls = 0;
  const cache = createExpiringCache(async () => {
    if (++calls === 1) throw new Error('offline');
    return { value: 'recovered', ok: true };
  });
  await assert.rejects(cache(), /offline/);
  assert.strictEqual(await cache(), 'recovered');
});

test('grouped windows count visible IDs across provider boundaries and resume deep scrolls', async () => {
  const cache = new Map();
  const pages = [['a', 'a', null], ['b', 'c', 'a'], ['b', 'd', 'e'], ['f']];
  const calls = [];
  const read = (skip, key = 'top') => collectGrouped(async (page) => {
    calls.push(page);
    return { items: pages[page - 1].map((id) => id && { id }) };
  }, { skip, key, cache, pageSize: 3, windowSize: 2 }).then((rows) => rows.map((r) => r.id));
  assert.deepStrictEqual(await read(0), ['a', 'b']);
  assert.deepStrictEqual(await read(2), ['c', 'd']);
  assert.deepStrictEqual(calls, [1, 2, 2, 3]);
  assert.deepStrictEqual(await read(4), ['e', 'f']);
  assert.deepStrictEqual(await read(6), []);
  assert.deepStrictEqual(await read(1, 'other'), ['b', 'c']);
  calls.length = 0;
  assert.deepStrictEqual(await read(9999), []);
  assert.deepStrictEqual(calls, []);
  for (let skip = 0; skip < 60; skip += 3) {
    const rows = await collectGrouped(async (page) => ({
      items: [1, 2, 3].map((n) => ({ id: (page - 1) * 3 + n })),
    }), { skip, key: 'long', cache, pageSize: 3, windowSize: 3 });
    assert.deepStrictEqual(rows.map((r) => r.id), [skip + 1, skip + 2, skip + 3]);
  }
});
