const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeStatistics } = require('../src/parsers/animeStatistics');
const { MalPageError } = require('../src/parsers/detailCommon');

const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240_stats.html'), 'utf-8');
const d = parseAnimeStatistics(html, { id: 31240 });

assert.strictEqual(d.watching, 160610);
assert.strictEqual(d.completed, 1973931);
assert.strictEqual(d.on_hold, 53097);
assert.strictEqual(d.dropped, 64102);
assert.strictEqual(d.plan_to_watch, 284258);
assert.strictEqual(d.total, 2535998);

// Jikan fills every score 1-10, sorted ascending, so clients can index directly.
assert.strictEqual(d.scores.length, 10);
assert.deepStrictEqual(d.scores.map((s) => s.score), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
assert.deepStrictEqual(d.scores[0], { score: 1, votes: 6669, percentage: 0.4 });
assert.deepStrictEqual(d.scores[7], { score: 8, votes: 469653, percentage: 29.1 });
assert.deepStrictEqual(d.scores[9], { score: 10, votes: 318638, percentage: 19.7 });

// A challenge/empty page must not be cached as zeros: it is an upstream failure.
assert.throws(
  () => parseAnimeStatistics('<html><head><title>Just a moment...</title></head></html>', { id: 31240 }),
  (err) => err instanceof MalPageError && err.status === 502
);
// og:url for another entry means MAL served the wrong page.
assert.throws(
  () => parseAnimeStatistics(html.replace('/anime/31240/', '/anime/99999/'), { id: 31240 }),
  (err) => err instanceof MalPageError && err.status === 502
);

console.log('animeStatistics.parser.test.js: OK');
