process.env.DB_PATH = require('node:path').join(require('node:os').tmpdir(), `yomi-similar-cache-${Date.now()}.db`);

const assert = require('node:assert');
const { upsertFromSnapshot, similarCandidates } = require('../src/lib/producerIndex');

const title = (i) => ({
  mal_id: 1000 + i, title: `T${i}`, role: 'studio', score: 7, members: 100 + i,
  start_date: { year: 2000, month: 1, day: 1 }, type_id: 1, type: 'TV', r18: false, genres: [1],
});
const snap = (id, n = 12) => ({
  mal_id: id, name: `Studio ${id}`, name_japanese: null, synonyms: [],
  url: `https://myanimelist.net/anime/producer/${id}`, logo: null,
  established: null, established_precision: null, favorites: 0, nav_total: n,
  titles: Array.from({ length: n }, (_, i) => title(i)),
});

assert.strictEqual(upsertFromSnapshot(snap(1)), true);
assert.strictEqual(upsertFromSnapshot(snap(2)), true);

// /similar parses every index row's JSON data; identical requests must do it once.
const realParse = JSON.parse;
let parses = 0;
JSON.parse = (...args) => {
  parses += 1;
  return realParse(...args);
};
try {
  const first = similarCandidates(false);
  assert.ok(first.length >= 2);
  assert.ok(parses > 0, 'the first call parses index rows');
  const parsedOnce = parses;

  assert.strictEqual(similarCandidates(false), first, 'the same array is reused');
  assert.strictEqual(parses, parsedOnce, 'a repeat call parses nothing');

  upsertFromSnapshot(snap(3));
  assert.strictEqual(similarCandidates(false).length, 3);
  assert.ok(parses > parsedOnce, 'a write invalidates the cached candidates');
} finally {
  JSON.parse = realParse;
}

console.log('producerIndex.similarCache.test.js: OK');
