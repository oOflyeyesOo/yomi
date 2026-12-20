const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

// Resource-exhaustion hardening on the /producers routes:
//  - empty upstream pages are served but never cached (no row per page/id),
//  - demand is recorded only for studios that are in the index,
//  - the expensive studio summary is cached per (id, sfw, snapshot).

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

// Header-only studio page: served fine, but below INDEX_MIN_TITLES -> never indexed.
const SMALL_STUDIO = `<!DOCTYPE html><html><head>
  <meta property="og:url" content="https://myanimelist.net/anime/producer/7/Small_Studio">
  <title>Small Studio - MyAnimeList.net</title></head><body>
  <h1 class="title-name">Small Studio</h1>
</body></html>`;
const EMPTY = '<html><body></body></html>';

const pages = {
  '/anime/producer/1': fixture('producer_1.html'),
  '/anime/producer/7': SMALL_STUDIO,
};

const upstreamHits = {};
const mal = http.createServer((req, res) => {
  const key = req.url.split('?')[0];
  upstreamHits[key] = (upstreamHits[key] || 0) + 1;
  const body = key === '/anime/producer' ? EMPTY : pages[key] || EMPTY;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(body);
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = ':memory:';
  process.env.CACHE_STALE_GRACE_MS = '0';

  // Count summary builds before the server modules capture buildSummary.
  const stats = require('../src/lib/producerStats');
  const realBuildSummary = stats.buildSummary;
  let summaryCalls = 0;
  stats.buildSummary = (...args) => {
    summaryCalls += 1;
    return realBuildSummary(...args);
  };

  const app = require('../src/server');
  const { cacheStats } = require('../src/cache');
  const db = require('../src/db');
  const producerHits = require('../src/lib/producerHits');

  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, body: await res.json() };
  };
  const cacheHas = (key) => db.prepare('SELECT 1 FROM cache WHERE key = ?').get(key) !== undefined;
  const hitIds = () => db.prepare('SELECT id FROM producer_hits ORDER BY id').all().map((x) => x.id);

  // ---- empty upstream pages are served, never cached ----
  let r = await get('/producers');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data, []);
  assert.strictEqual(cacheHas('producers/list'), false, 'an empty list page must not be cached');
  await get('/producers');
  assert.strictEqual(upstreamHits['/anime/producer'], 2, 'the next request retries MAL');

  const before = cacheStats().entries;
  for (const id of [2, 3, 4, 5]) {
    r = await get(`/producers/${id}`);
    assert.strictEqual(r.status, 200, 'an empty producer page is still served');
  }
  assert.strictEqual(cacheStats().entries, before, 'empty producer pages must not add cache rows');
  await get('/producers/2');
  assert.strictEqual(upstreamHits['/anime/producer/2'], 2, 'an empty producer page is retried');

  // ---- demand is recorded only for indexed studios ----
  r = await get('/producers/1/full');
  assert.strictEqual(r.status, 200);
  r = await get('/producers/7/full');
  assert.strictEqual(r.status, 200, 'a non-indexed studio is still served upstream');
  assert.strictEqual(r.body.data.mal_id, 7);
  const scores = producerHits.getScores();
  assert.ok(scores.get(1) >= 1, 'an indexed studio records demand');
  assert.strictEqual(scores.get(7), undefined, 'a studio outside the index is not recorded');

  producerHits.recordHit(999999); // direct caller guard: never persisted either
  producerHits.flush();
  assert.deepStrictEqual(hitIds(), [1], 'only indexed ids reach producer_hits');

  // ---- the studio summary is cached per (id, sfw, snapshot) ----
  await get('/producers/1/full');
  const afterFirst = summaryCalls;
  await get('/producers/1/full');
  assert.strictEqual(summaryCalls, afterFirst, 'a repeat /full reuses the summary');
  await get('/producers/1/full?sfw=true');
  assert.strictEqual(summaryCalls, afterFirst + 1, 'sfw is a separate summary');
  await get('/producers/1/similar');
  assert.strictEqual(summaryCalls, afterFirst + 1, '/similar reuses the sfw=false summary');

  server.close();
  mal.close();
  console.log('producers.hardening.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
