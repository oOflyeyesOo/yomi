const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseSchedulePage } = require('../src/parsers/schedule');

const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'schedule_fall_2026.html'), 'utf-8');
const { entries } = parseSchedulePage(html);

assert.strictEqual(entries.length, 7);
assert.deepStrictEqual(
  entries.map((e) => e.mal_id),
  [101, 102, 103, 104, 107, 105, 106],
  'document order (Monday, Tuesday, Other, Unknown)'
);

const mondayTv = entries[0];
assert.strictEqual(mondayTv.title, 'Monday TV');
assert.strictEqual(mondayTv.type, 'TV');
assert.strictEqual(mondayTv.episodes, 12);
assert.strictEqual(mondayTv.duration, '23 min');
assert.strictEqual(mondayTv.score, 8.1);
assert.strictEqual(mondayTv.members, 1000);
assert.strictEqual(mondayTv.status, 'Currently Airing');
assert.strictEqual(mondayTv.airing, true);
assert.strictEqual(mondayTv.aired.from, '2026-10-05T00:00:00+00:00');
assert.strictEqual(mondayTv.aired.string, 'Oct 5, 2026');
assert.deepStrictEqual(mondayTv.genres.map((g) => g.name), ['Comedy']);
assert.deepStrictEqual(mondayTv.studios.map((s) => s.name), ['Toei Animation']);
assert.strictEqual(mondayTv.source, 'Manga');
assert.strictEqual(mondayTv.synopsis, 'Monday TV synopsis.');
assert.strictEqual(mondayTv.day, 'monday');
assert.deepStrictEqual(mondayTv.broadcast, { day: 'Mondays', time: null, timezone: null });
assert.strictEqual(mondayTv.r18, false);
assert.strictEqual(mondayTv.kids, false);
assert.strictEqual(
  mondayTv.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/anime/101/101001.jpg'
);

const r18 = entries[1];
assert.strictEqual(r18.r18, true);
assert.strictEqual(r18.type, 'Movie');
assert.strictEqual(r18.score, null);
assert.strictEqual(r18.episodes, null);
assert.strictEqual(r18.broadcast.day, 'Mondays');
assert.strictEqual(
  r18.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/anime/102/102001.jpg'
);

assert.strictEqual(entries[2].kids, true);
assert.strictEqual(entries[3].type, 'ONA');
assert.strictEqual(entries[3].broadcast.day, 'Tuesdays');
assert.strictEqual(entries[4].mal_id, 107);
assert.strictEqual(entries[5].broadcast.day, 'Other');
assert.strictEqual(entries[6].type, 'Special');
assert.strictEqual(entries[6].broadcast.day, 'Unknown');
assert.strictEqual(entries[6].day, 'unknown');

// Empty / unrelated HTML parses to an empty list, never throws.
assert.deepStrictEqual(parseSchedulePage('<html><body>nothing</body></html>'), { entries: [] });

console.log('schedule.parser.test.js: OK');
