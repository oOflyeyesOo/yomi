'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const { createAliasIndex } = require('../src/addon/aliasIndex');
const { localSearch } = require('../src/addon/localSearch');

function stubIndex(hits, entries) {
  const calls = [];
  return {
    calls,
    search(term, options) {
      calls.push({ term, options });
      return hits;
    },
    get(malId) {
      return entries[malId] || null;
    },
  };
}

function rangeHits(count) {
  return Array.from({ length: count }, (_, i) => ({ malId: i + 1, title: `title ${i + 1}`, score: 100 }));
}

function rangeEntries(count) {
  const entries = {};
  for (let i = 1; i <= count; i += 1) entries[i] = { malId: i, titles: [`title ${i}`], type: 'anime', year: null };
  return entries;
}

test('localSearch maps real alias-index hits to Stremio previews', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Cowboy Bebop'], type: 'series', year: 1998 });
  const metas = localSearch(index, { term: 'cowboy bebop', type: 'anime' });
  assert.deepStrictEqual(metas, [
    {
      id: 'mal:1',
      type: 'anime',
      name: 'Cowboy Bebop',
      posterShape: 'poster',
      releaseInfo: '1998',
    },
  ]);
});

test('localSearch serves 2-character terms that upstream rejects', () => {
  const index = createAliasIndex();
  index.add({ malId: 9, titles: ['Bleach'], type: 'series' });
  assert.deepStrictEqual(localSearch(index, { term: 'bl', type: 'anime' }).map((m) => m.id), ['mal:9']);
  assert.deepStrictEqual(localSearch(index, { term: 'bl', type: 'anime', sfw: true }), []);
});

test('localSearch prefers the entry displayTitle (original spelling)', () => {
  const index = stubIndex(
    [{ malId: 7, title: 'shingeki no kyojin', score: 1000 }],
    { 7: { malId: 7, titles: ['shingeki no kyojin'], displayTitle: 'Shingeki no Kyojin', type: 'anime' } }
  );
  assert.strictEqual(localSearch(index, { term: 'shingeki' })[0].name, 'Shingeki no Kyojin');
});

test('localSearch falls back to the matched title when displayTitle is absent', () => {
  const index = stubIndex([{ malId: 3, title: 'steins gate', score: 600 }], {
    3: { malId: 3, titles: ['steins gate'], type: 'anime' },
  });
  assert.strictEqual(localSearch(index, { term: 'steins' })[0].name, 'steins gate');
});

test('localSearch never mixes movie and series entries', () => {
  const hits = [{ malId: 1 }, { malId: 2 }, { malId: 3 }, { malId: 4 }];
  const entries = {
    1: { malId: 1, titles: ['a'], type: 'movie' },
    2: { malId: 2, titles: ['b'], type: 'series' },
    3: { malId: 3, titles: ['c'], type: 'anime' },
    4: { malId: 4, titles: ['d'], type: null },
  };
  const ids = (type) => localSearch(stubIndex(hits, entries), { term: 'x', type }).map((m) => m.id);
  assert.deepStrictEqual(ids('movie'), ['mal:1', 'mal:3', 'mal:4']);
  assert.deepStrictEqual(ids('series'), ['mal:2', 'mal:3', 'mal:4']);
  // anime is the umbrella type: it matches every entry.
  assert.deepStrictEqual(ids('anime'), ['mal:1', 'mal:2', 'mal:3', 'mal:4']);
  assert.deepStrictEqual(ids(undefined), ['mal:1', 'mal:2', 'mal:3', 'mal:4']);
});

test('localSearch echoes the requested type and falls back to the entry type', () => {
  const index = stubIndex([{ malId: 5 }], { 5: { malId: 5, titles: ['x'], type: 'series' } });
  assert.strictEqual(localSearch(index, { term: 'x', type: 'series' })[0].type, 'series');
  assert.strictEqual(localSearch(index, { term: 'x', type: 'not-a-type' })[0].type, 'series');
  assert.strictEqual(localSearch(index, { term: 'x' })[0].type, 'series');
});

test('localSearch refuses to fall back when sfw is on', () => {
  const index = stubIndex([{ malId: 1 }], { 1: { malId: 1, titles: ['x'], type: 'anime' } });
  for (const sfw of [true, 'true', '1', '']) {
    assert.deepStrictEqual(localSearch(index, { term: 'x', sfw }), []);
  }
  assert.strictEqual(index.calls.length, 0, 'sfw must not even touch the index');
  assert.strictEqual(localSearch(index, { term: 'x', sfw: false }).length, 1);
});

test('localSearch applies skip and limit to the filtered results', () => {
  const index = stubIndex(rangeHits(60), rangeEntries(60));
  const ids = (options) => localSearch(index, { term: 'x', ...options }).map((m) => m.id);
  assert.deepStrictEqual(ids({ limit: 10 }), Array.from({ length: 10 }, (_, i) => `mal:${i + 1}`));
  assert.deepStrictEqual(ids({ skip: 20, limit: 10 }), Array.from({ length: 10 }, (_, i) => `mal:${i + 21}`));
  // Defaults and caps: 25 by default, never more than 50.
  assert.strictEqual(ids({}).length, 25);
  assert.strictEqual(ids({ limit: 500 }).length, 50);
  assert.deepStrictEqual(ids({ skip: 100 }), []);
});

test('localSearch keeps scanning past incompatible hits up to the cap', () => {
  const hits = [];
  const entries = {};
  for (let i = 1; i <= 30; i += 1) {
    hits.push({ malId: i });
    entries[i] = { malId: i, titles: [`movie ${i}`], type: 'movie' };
  }
  for (let i = 31; i <= 60; i += 1) {
    hits.push({ malId: i });
    entries[i] = { malId: i, titles: [`anime ${i}`], type: 'anime' };
  }
  const index = stubIndex(hits, entries);
  const ids = localSearch(index, { term: 'x', type: 'series', limit: 25 }).map((m) => m.id);
  assert.deepStrictEqual(ids, Array.from({ length: 25 }, (_, i) => `mal:${31 + i}`));
  assert.ok(index.calls.every((c) => c.options.limit <= 100));
});

test('localSearch returns a short page when the cap is exhausted', () => {
  const entries = {};
  for (let i = 1; i <= 100; i += 1) entries[i] = { malId: i, titles: [`movie ${i}`], type: 'movie' };
  const index = stubIndex(rangeHits(100), entries);
  assert.deepStrictEqual(localSearch(index, { term: 'x', type: 'series', limit: 25 }), []);
  assert.strictEqual(Math.max(...index.calls.map((c) => c.options.limit)), 100);
});

test('the alias index honors the scan bound localSearch relies on', () => {
  const index = createAliasIndex();
  for (let i = 1; i <= 120; i += 1) index.add({ malId: i, titles: [`title ${i}`] });
  assert.strictEqual(index.search('title', { limit: 100 }).length, 100);
});

test('localSearch caps the work it asks of the index', () => {
  const index = stubIndex(rangeHits(200), rangeEntries(200));
  localSearch(index, { term: 'x', limit: 500 });
  localSearch(index, { term: 'x', skip: 90, limit: 50 });
  localSearch(index, { term: 'x', skip: 5000, limit: 50 });
  assert.deepStrictEqual(index.calls.map((c) => c.options.limit), [50, 100]);
  assert.ok(index.calls.every((c) => c.options.limit <= 100));
});

test('localSearch skips evicted entries and duplicate hits', () => {
  const index = stubIndex([{ malId: 1 }, { malId: 1 }, { malId: 2 }], {
    2: { malId: 2, titles: ['kept'], type: 'anime' },
  });
  assert.deepStrictEqual(localSearch(index, { term: 'x' }).map((m) => m.id), ['mal:2']);
});

test('localSearch tolerates junk input without calling the index', () => {
  const index = stubIndex([{ malId: 1 }], { 1: { malId: 1, titles: ['x'], type: 'anime' } });
  assert.deepStrictEqual(localSearch(null, { term: 'x' }), []);
  assert.deepStrictEqual(localSearch({}, { term: 'x' }), []);
  assert.deepStrictEqual(localSearch(index, { term: '   ' }), []);
  assert.deepStrictEqual(localSearch(index, { term: 42 }), []);
  assert.deepStrictEqual(localSearch(index, { term: 'a'.repeat(129) }), []);
  assert.deepStrictEqual(localSearch(index, { term: 'ok', skip: 'junk', limit: -3 }).length, 1);
  // Junk skip/limit fall back to offset 0 and the default page; the short
  // result set may still widen the scan, but never past the cap.
  assert.strictEqual(index.calls[0].options.limit, 25);
  assert.ok(index.calls.every((c) => c.options.limit <= 100));
});

test('local suggestions support acronyms, spacing and one typo without guessing season numbers', () => {
  const index = createAliasIndex();
  index.add({ malId: 16498, titles: ['Attack on Titan', 'Shingeki no Kyojin', '進撃の巨人'] });
  index.add({ malId: 31240, titles: ['Re:Zero'] });
  index.add({ malId: 1, titles: ['Cowboy Bebop'] });
  for (const term of ['AOT', 'snk', 'attcak titan', 'atack on titan', 'attack on titaan', '進撃']) {
    assert.deepEqual(localSearch(index, { term }).map((m) => m.id), ['mal:16498'], term);
  }
  assert.equal(localSearch(index, { term: 'rezero' })[0].id, 'mal:31240');
  assert.deepEqual(localSearch(index, { term: 'attcak titan 3' }), []);
  assert.deepEqual(localSearch(index, { term: 'attcak naruto' }), []);
  assert.deepEqual(localSearch(index, { term: 'AOT', sfw: true }), []);
  index.add({ malId: 2, titles: ['AOT'] });
  assert.deepEqual(localSearch(index, { term: 'AOT' }).map((m) => m.id), ['mal:2']);
});

test('local search groups matching seasons before counting the visible offset', () => {
  const index = stubIndex(rangeHits(5), rangeEntries(5));
  const project = (preview) => ['mal:1', 'mal:2', 'mal:4'].includes(preview.id) ? { id: 'tt123' } : preview;
  const rows = localSearch(index, { term: 'title', skip: 1, limit: 2, project });
  assert.deepStrictEqual(rows.map((r) => r.id), ['mal:3', 'mal:5']);
});
