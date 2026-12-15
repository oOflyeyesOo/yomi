process.env.DB_PATH = require('node:path').join(require('node:os').tmpdir(), `kagami-planner-test-${Date.now()}.db`);

const assert = require('node:assert');
const { planQueue } = require('../src/lib/producerIndexer');

const NOW = Date.UTC(2026, 10, 14);
const H = 60 * 60 * 1000;
const DAY = 24 * H;
const cfg = { minTitles: 10, hotCount: 2, hotTtl: DAY, seasonTtl: 2 * DAY, coldTtl: 7 * DAY };

const plan = (o) => planQueue({
  list: [], state: new Map(), hits: new Map(), seasonIds: new Set(), now: NOW, cfg, ...o,
});
const row = (list_count, ageMs, members_total = 0) => ({ list_count, fetched_at: NOW - ageMs, members_total });
const ids = (q) => q.map((x) => x.id);

// Studios below the threshold do not enter the queue
assert.deepStrictEqual(plan({ list: [{ mal_id: 1, count: 9 }, { mal_id: 2, count: 10 }] }).map((x) => x.id), [2]);

// Not yet in the index -> new; with no demand data - by title count
let q = plan({ list: [{ mal_id: 1, count: 20 }, { mal_id: 2, count: 300 }, { mal_id: 3, count: 50 }] });
assert.deepStrictEqual(ids(q), [2, 3, 1]);
assert.ok(q.every((x) => x.reason === 'new'));

// The most in-demand go first, even if the studio is smaller
q = plan({
  list: [{ mal_id: 1, count: 20 }, { mal_id: 2, count: 300 }, { mal_id: 3, count: 50 }],
  hits: new Map([[1, 40], [3, 5]]),
});
assert.deepStrictEqual(ids(q), [1, 3, 2]);

// Title count changed -> changed
q = plan({ list: [{ mal_id: 1, count: 31 }], state: new Map([[1, row(30, 1 * H)]]) });
assert.deepStrictEqual(q.map((x) => x.reason), ['changed']);

// A fresh unchanged record is not refreshed
q = plan({ list: [{ mal_id: 1, count: 30 }], state: new Map([[1, row(30, 1 * H)]]) });
assert.deepStrictEqual(q, []);

// A hot studio (top by demand) refreshes once a day, the rest once a week
const list = [{ mal_id: 1, count: 30 }, { mal_id: 2, count: 30 }, { mal_id: 3, count: 30 }];
const state = new Map([[1, row(30, 30 * H)], [2, row(30, 30 * H)], [3, row(30, 30 * H)]]);
q = plan({ list, state, hits: new Map([[1, 9], [2, 4]]) });
assert.deepStrictEqual(ids(q), [1, 2], 'studio 3 is outside the top 2 - not due yet');
assert.ok(q.every((x) => x.reason === 'scheduled'));
q = plan({ list, state: new Map([[1, row(30, 8 * DAY)], [2, row(30, 8 * DAY)], [3, row(30, 8 * DAY)]]), hits: new Map([[1, 9], [2, 4]]) });
assert.deepStrictEqual(ids(q), [1, 2, 3]);

// A seasonal studio - once every 2 days, even if it is not hot
q = plan({
  list,
  state: new Map([[1, row(30, 3 * DAY)], [2, row(30, 3 * DAY)], [3, row(30, 3 * DAY)]]),
  hits: new Map([[1, 9], [2, 4]]),
  seasonIds: new Set([3]),
});
assert.deepStrictEqual(q.map((x) => [x.id, x.reason]), [[1, 'scheduled'], [2, 'scheduled'], [3, 'season']]);

// With no demand data, the studios with the most members count as "hot"
q = plan({
  list,
  state: new Map([[1, row(30, 30 * H, 100)], [2, row(30, 30 * H, 900)], [3, row(30, 30 * H, 500)]]),
});
assert.deepStrictEqual(ids(q).sort(), [2, 3], 'hot ones: 2 and 3');

// On equal demand: changed -> new -> seasonal -> scheduled
q = plan({
  list: [{ mal_id: 1, count: 30 }, { mal_id: 2, count: 30 }, { mal_id: 3, count: 30 }],
  state: new Map([[1, row(29, 1 * H)], [3, row(30, 40 * H)]]),
  hits: new Map([[1, 1], [2, 1], [3, 1]]),
  cfg: { ...cfg, hotCount: 3 },
});
assert.deepStrictEqual(q.map((x) => x.reason), ['changed', 'new', 'scheduled']);

console.log('producerIndexer.test.js: OK');
