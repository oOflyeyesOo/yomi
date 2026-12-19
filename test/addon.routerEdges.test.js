'use strict';

// Router edge contracts:
//  - discovery catalogs forward sfw=true to /schedules and /producers, and
//    Random under sfw walks a UTC-day permutation of four score-ranked
//    /anime sfw pages instead of paging /top/anime;
//  - Last Videos is private (never cached) and drops explicit Rx titles
//    when sfw is on;
//  - a Kitsu catalog entry that no id source can map still produces a
//    kitsu: preview so skip offsets stay aligned;
//  - upstream error logs never echo the requested URL, ids or search terms.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert');
const { test, before, after } = require('node:test');
const { env } = require('node:process');

const requests = [];
const stalled = [];
let mappingHits = 0;
let topFails = false;

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

function listen(target) {
  return new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve(target.address().port)));
}

// Yomi /v4 stand-in: every call is recorded and answered by pathname.
const yomi = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  requests.push(url);
  const p = url.pathname;
  if (p === '/v4/anime') {
    const page = Math.max(Number.parseInt(url.searchParams.get('page') || '1', 10), 1);
    const limit = Math.min(Number.parseInt(url.searchParams.get('limit') || '25', 10) || 25, 25);
    const start = (page - 1) * limit;
    const data = page <= 4
      ? Array.from({ length: limit }, (_, i) => ({ mal_id: start + i + 1, title: `Score ${start + i + 1}` }))
      : [];
    return json(200, { data, pagination: { has_next_page: page < 4 } })(req, res);
  }
  if (p === '/v4/top/anime') {
    if (topFails) return json(500, { error: 'boom' })(req, res);
    return json(200, { data: [{ mal_id: 4, title: 'Top' }], pagination: { has_next_page: false } })(req, res);
  }
  if (p === '/v4/schedules') {
    return json(200, { data: [{ mal_id: 1, title: 'Schedule' }], pagination: { has_next_page: false } })(req, res);
  }
  if (p === '/v4/producers/999/anime') return json(404, { error: 'not found' })(req, res);
  if (/^\/v4\/producers\/\d+\/anime$/.test(p)) {
    return json(200, { data: [{ mal_id: 2, title: 'Studio' }], pagination: { has_next_page: false } })(req, res);
  }
  if (p === '/v4/anime/1/full') {
    return json(200, { data: { mal_id: 1, title: 'Safe Show', type: 'TV', episodes: 1, rating: 'PG-13 - Teens 13 or older' } })(req, res);
  }
  if (p === '/v4/anime/1/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/anime/2/full') {
    return json(200, { data: { mal_id: 2, title: 'Explicit Show', type: 'TV', episodes: 1, rating: 'Rx - Hentai' } })(req, res);
  }
  if (p === '/v4/anime/2/characters') return json(200, { data: [] })(req, res);
  return json(404, { error: 'not found' })(req, res);
});

const kitsu = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/edge/trending/anime') {
    return json(200, {
      data: [
        { id: '42', attributes: { canonicalTitle: 'Mapped Show', posterImage: { large: 'https://cdn.example/42.jpg' } } },
        { id: '777', attributes: { canonicalTitle: 'Unmapped Show', posterImage: { large: 'https://cdn.example/777.jpg' } } },
      ],
    })(req, res);
  }
  const mapping = /^\/api\/edge\/anime\/(\d+)\/mappings$/.exec(url.pathname);
  if (mapping) {
    mappingHits += 1;
    // Four cold misses never answer: the process-wide resolve cap must end
    // the request instead of waiting for the 8s fetch timeout.
    if (Number(mapping[1]) >= 801 && Number(mapping[1]) <= 804) {
      stalled.push(res);
      return;
    }
  }
  if (url.pathname === '/api/edge/anime' && url.searchParams.get('filter[subtype]') === 'OVA') {
    const offset = Number.parseInt(url.searchParams.get('page[offset]') || '0', 10);
    const ids = offset === 0 ? Array.from({ length: 20 }, (_, i) => 801 + i) : [900, 950, 821, 822, 823];
    const data = ids.map((id) => ({ id: String(id), attributes: { canonicalTitle: `Cold ${id}` } }));
    return json(200, { data })(req, res);
  }
  // No mappings endpoint: resolution must fall through to Yuna, then fallback.
  return json(404, { error: 'not found' })(req, res);
});

const yuna = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/v2/ids' && url.searchParams.get('source') === 'kitsu' && url.searchParams.get('id') === '42') {
    return json(200, { myanimelist: 5114 })(req, res);
  }
  return json(200, {})(req, res);
});

let server;
let base;
let dataDir = null;

// Owned data dir: mkdtemp isolates this file from every other test, and the
// exit hook removes it even when a test fails before the after() hook runs.
process.on('exit', () => {
  if (!dataDir) return;
  fs.rmSync(dataDir, { recursive: true, force: true });
  dataDir = null;
});

before(async () => {
  const yomiPort = await listen(yomi);
  const kitsuPort = await listen(kitsu);
  const yunaPort = await listen(yuna);
  env.YOMI_BASE_URL = `http://127.0.0.1:${yomiPort}/v4`;
  env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  env.YUNA_BASE_URL = `http://127.0.0.1:${yunaPort}/api/v2`;
  env.ANILIST_URL = `http://127.0.0.1:${yomiPort}/graphql`;
  env.ANIME_META_REFRESH_DISABLED = 'true';
  // Owned unique data dir: state reads DATA_DIR once at require time.
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-router-edges-'));
  env.ANIME_META_DATA_DIR = dataDir;
  // A crosswalk-filtered snapshot: 19 of the raw 20 Kitsu entries survive.
  fs.writeFileSync(
    path.join(dataDir, 'crosswalk.json'),
    JSON.stringify([
      [9900, 0, 900, 0],
      [9500, 0, 950, 0],
      [9501, 0, 950, 0],
    ])
  );
  fs.writeFileSync(
    path.join(dataDir, 'kitsu-catalogs.json'),
    JSON.stringify({
      trending: Array.from({ length: 19 }, (_, i) => ({
        id: `mal:${9001 + i}`,
        type: 'anime',
        name: `Snapshot ${i + 1}`,
        posterShape: 'poster',
      })),
    })
  );
  const express = require('express');
  const { createAddonRouter } = require('../src/addon/router');
  const app = express();
  app.use(createAddonRouter());
  server = http.createServer(app);
  const port = await listen(server);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  const close = (target) =>
    new Promise((resolve) => {
      if (!target) return resolve();
      if (typeof target.closeAllConnections === 'function') target.closeAllConnections();
      target.close(() => resolve());
    });
  await close(server);
  await close(yomi);
  await close(kitsu);
  await close(yuna);
  if (dataDir) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
});

async function get(pathname) {
  const res = await fetch(base + pathname);
  return {
    status: res.status,
    cacheControl: res.headers.get('cache-control'),
    body: await res.json(),
  };
}

test('/schedules forwards sfw=true', async () => {
  requests.length = 0;
  const r = await get('/catalog/anime/yomi-airing-today.json?sfw=true');
  assert.strictEqual(r.status, 200);
  const calls = requests.filter((url) => url.pathname === '/v4/schedules');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].searchParams.get('sfw'), 'true');
});

test('/producers/:id/anime forwards sfw=true', async () => {
  requests.length = 0;
  const r = await get('/catalog/anime/yomi-studio/studio=42.json?sfw=true');
  assert.strictEqual(r.status, 200);
  const calls = requests.filter((url) => /^\/v4\/producers\/42\/anime$/.test(url.pathname));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].searchParams.get('sfw'), 'true');
});

test('SFW Random permutes four score-ranked /anime pages and never /top/anime', async () => {
  const pages = [];
  const ids = [];
  let firstPage = null;
  for (const skip of [0, 25, 50, 75]) {
    requests.length = 0;
    const r = await get(`/catalog/anime/yomi-random.json?sfw=true&skip=${skip}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.metas.length > 0, `skip ${skip} is inside the pool`);
    const calls = requests.filter((url) => url.pathname === '/v4/anime');
    assert.strictEqual(calls.length, 1, 'one source page per aligned skip');
    for (const call of calls) {
      assert.strictEqual(call.searchParams.get('order_by'), 'score');
      assert.strictEqual(call.searchParams.get('sort'), 'desc');
      assert.strictEqual(call.searchParams.get('sfw'), 'true');
      assert.strictEqual(call.searchParams.get('limit'), '25');
      pages.push(Number(call.searchParams.get('page')));
    }
    assert.strictEqual(
      requests.filter((url) => url.pathname === '/v4/top/anime').length,
      0,
      'no /top/anime under sfw'
    );
    ids.push(...r.body.metas.map((m) => m.id));
    if (skip === 0) firstPage = pages[0];
  }
  assert.deepStrictEqual([...pages].sort((a, b) => a - b), [1, 2, 3, 4], 'the four pages are a permutation');
  assert.strictEqual(new Set(ids).size, ids.length, 'skips do not repeat entries');

  // Same UTC day -> same order.
  requests.length = 0;
  await get('/catalog/anime/yomi-random.json?sfw=true&skip=0');
  assert.strictEqual(
    Number(requests.find((url) => url.pathname === '/v4/anime').searchParams.get('page')),
    firstPage
  );

  // Past the four-page pool: empty without touching an upstream.
  requests.length = 0;
  const past = await get('/catalog/anime/yomi-random.json?sfw=true&skip=100');
  assert.deepStrictEqual(past.body.metas, []);
  assert.strictEqual(requests.length, 0);
});

test('non-SFW Random keeps the /top/anime path', async () => {
  requests.length = 0;
  const r = await get('/catalog/anime/yomi-random.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(requests.filter((url) => url.pathname === '/v4/top/anime').length, 1);
  assert.strictEqual(requests.filter((url) => url.pathname === '/v4/anime').length, 0);
});

test('Last Videos is private and never cached', async () => {
  const r = await get('/catalog/series/yomi-last-videos/lastVideosIds=mal:1:1.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cacheControl, 'private, no-store');
});

test('SFW Last Videos drops explicit Rx titles', async () => {
  const all = await get('/catalog/series/yomi-last-videos/lastVideosIds=mal:1:1,mal:2:1.json');
  assert.deepStrictEqual(all.body.metas.map((m) => m.id), ['mal:1', 'mal:2']);
  const sfw = await get('/catalog/series/yomi-last-videos/lastVideosIds=mal:1:1,mal:2:1&sfw=true');
  assert.strictEqual(sfw.status, 200);
  assert.deepStrictEqual(sfw.body.metas.map((m) => m.id), ['mal:1']);
});

test('Kitsu catalogs keep an entry when the crosswalk cannot map it', async () => {
  const r = await get('/catalog/anime/yomi-trending.json');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), ['mal:5114', 'kitsu:777']);
  assert.strictEqual(r.body.metas[1].name, 'Unmapped Show');
});

test('a short Kitsu snapshot is bypassed so skip stays aligned with live pages', async () => {
  const r = await get('/catalog/anime/yomi-trending.json');
  assert.strictEqual(r.status, 200);
  // The 19-entry snapshot would answer first, but its offsets diverge from
  // the live 20-entry pages: only a complete snapshot may be served.
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), ['mal:5114', 'kitsu:777']);
});

test('a full Kitsu snapshot is still served', async () => {
  const { state } = require('../src/addon/state');
  const original = state.kitsuSnapshots;
  state.kitsuSnapshots = {
    trending: Array.from({ length: 20 }, (_, i) => ({
      id: `mal:${9001 + i}`,
      type: 'anime',
      name: `Snapshot ${i + 1}`,
      posterShape: 'poster',
    })),
  };
  try {
    const r = await get('/catalog/anime/yomi-trending.json');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.metas.length, 20);
    assert.strictEqual(r.body.metas[0].id, 'mal:9001');
  } finally {
    state.kitsuSnapshots = original;
  }
});

test('the Kitsu resolve cap is process-wide across pages, with local hits preserved', async () => {
  // Capture the process history so only this test's mapping calls count.
  const baseline = mappingHits;
  try {
    const started = Date.now();
    let r = await get('/catalog/anime/yomi-ova.json');
    const elapsed = Date.now() - started;
    assert.strictEqual(r.status, 200);
    assert.ok(elapsed < 4000, `cold resolution must be bounded, took ${elapsed}ms`);
    assert.deepStrictEqual(
      r.body.metas.map((m) => m.id),
      [
        ...Array.from({ length: 20 }, (_, i) => `kitsu:${801 + i}`),
        'mal:9900',
        'kitsu:950',
        'kitsu:821',
        'kitsu:822',
        'kitsu:823',
      ],
      'unresolved entries keep their kitsu: fallback in upstream order'
    );
    assert.strictEqual(mappingHits - baseline, 4, 'exactly four live resolutions started');

    // While those slots are still held by stalled calls, the next page starts
    // no upstream work: overflow is native at once, a unique crosswalk hit
    // still resolves, and an ambiguous one stays native.
    r = await get('/catalog/anime/yomi-ova/skip=20.json');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(mappingHits - baseline, 4, 'no live resolution accumulates across pages');
    assert.deepStrictEqual(
      r.body.metas.map((m) => m.id),
      ['mal:9900', 'kitsu:950', 'kitsu:821', 'kitsu:822', 'kitsu:823'],
      'the overlapping local id resolves the same way on the next page'
    );
  } finally {
    for (const pending of stalled.splice(0)) pending.destroy();
  }
});

test('an unknown studio is an empty discovery row', async () => {
  const r = await get('/catalog/anime/yomi-studio/studio=999.json');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.metas, []);
});

test('upstream error logs never include the requested URL or ids', async () => {
  topFails = true;
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    const r = await get('/catalog/anime/yomi-popular.json');
    assert.strictEqual(r.status, 502);
  } finally {
    console.error = original;
    topFails = false;
  }
  const logged = lines.join('\n');
  assert.match(logged, /upstream failure \d+/, `numeric status is logged: ${logged}`);
  for (const leak of ['top/anime', '127.0.0.1', 'http']) {
    assert.ok(!logged.includes(leak), `log must not contain ${leak}: ${logged}`);
  }
});
