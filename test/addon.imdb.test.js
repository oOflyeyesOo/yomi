'use strict';

// HTTP contract tests for IMDb (tt) ids and configured ID preferences.
//
// The addon must accept tt ids end-to-end: the manifest advertises the tt
// prefix, /meta answers with the canonical tt meta id, episode requests keep
// tt:season:episode video ids, unknown tt ids are a Stremio-shaped 404, and
// Last Videos dedupes tt episode ids without losing the tt title id. A y1-
// manifest token with idPreference=kitsu remaps MAL previews where the
// crosswalk knows a Kitsu id, while the default manifest stays untouched.
//
// Written before the integration, so most cases fail until the router accepts
// tt ids and decodes preferences. Upstreams are local fakes (same pattern as
// addon.server.test.js): no real network is touched, and the crosswalk is a
// temporary fixture file.

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { test, before, after } = require('node:test');

const FULL_5114 = {
  mal_id: 5114,
  title: 'Fullmetal Alchemist: Brotherhood',
  title_english: 'Fullmetal Alchemist: Brotherhood',
  images: { jpg: { image_url: 'https://cdn.example/s.jpg', large_image_url: 'https://cdn.example/l.jpg' } },
  trailer: { youtube_id: 'abc123' },
  type: 'TV',
  episodes: 64,
  synopsis: 'Two brothers pay the price.',
  score: 9.09,
  year: 2009,
  genres: [{ name: 'Action' }],
  themes: [],
  demographics: [],
};

// Second row of the popular catalog: the crosswalk knows this MAL id but has
// no Kitsu id for it, so idPreference=kitsu must leave it on mal:.
const FULL_8888 = {
  mal_id: 8888,
  title: 'Unmapped Anime',
  title_english: 'Unmapped Anime',
  images: { jpg: { image_url: 'https://cdn.example/s2.jpg', large_image_url: 'https://cdn.example/l2.jpg' } },
  trailer: { youtube_id: null },
  type: 'TV',
  episodes: 12,
  synopsis: 'No Kitsu mapping.',
  score: 7.5,
  year: 2001,
  genres: [{ name: 'Comedy' }],
  themes: [],
  demographics: [],
};

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// ---- Fake upstreams -------------------------------------------------------

const yomi = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/v4/top/anime') return json(200, { data: [FULL_5114, FULL_8888] })(req, res);
  if (p === '/v4/anime/5114/full') return json(200, { data: FULL_5114 })(req, res);
  if (p === '/v4/anime/5114/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/anime/8888/full') return json(200, { data: FULL_8888 })(req, res);
  if (p === '/v4/anime/8888/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/genres/anime') return json(200, { data: [{ mal_id: 1, name: 'Action' }] })(req, res);
  return json(404, { error: 'not found' })(req, res);
});

const kitsu = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/api/edge/anime/42/episodes') {
    return json(200, {
      data: [
        { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First', airdate: '2009-04-05', length: 24, thumbnail: { original: 'https://cdn.example/ep1.jpg' }, synopsis: 'Ep one.' } },
        { attributes: { number: 2, seasonNumber: 1, canonicalTitle: 'Second', airdate: '2009-04-12', length: 24, thumbnail: { original: 'https://cdn.example/ep2.jpg' }, synopsis: 'Ep two.' } },
      ],
    })(req, res);
  }
  if (p === '/api/edge/anime/42/mappings') {
    return json(200, {
      data: [
        { attributes: { externalSite: 'myanimelist/anime', externalId: '5114' } },
        { attributes: { externalSite: 'anilist/anime', externalId: '9999' } },
      ],
    })(req, res);
  }
  if (p === '/api/edge/anime') return json(200, { data: [] })(req, res);
  return json(404, { error: 'not found' })(req, res);
});

const anilist = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => json(200, { data: { Media: { idMal: 5114 }, Page: { media: [] } } })(req, res));
});

const yuna = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/v2/ids') {
    const source = url.searchParams.get('source');
    const id = url.searchParams.get('id');
    if (source === 'myanimelist' && id === '5114') return json(200, { kitsu: 42 })(req, res);
    if (source === 'kitsu' && id === '42') return json(200, { myanimelist: 5114 })(req, res);
    return json(200, {})(req, res);
  }
  return json(404, { error: 'not found' })(req, res);
});

// Lumiere (local IMDb index) also absorbs fanart requests: no real host is
// ever reachable from these tests.
const lumiere = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/search') return json(200, { items: [] })(req, res);
  return json(404, { error: 'not found' })(req, res);
});

const fakes = [yomi, kitsu, anilist, yuna, lumiere];

// ---- Server under test ----------------------------------------------------

let base;
let server;
let crosswalkFixture;

before(async () => {
  const [yomiPort, kitsuPort, anilistPort, yunaPort, lumierePort] = [
    await listen(yomi),
    await listen(kitsu),
    await listen(anilist),
    await listen(yuna),
    await listen(lumiere),
  ];

  // Temporary crosswalk fixture: FMA:B has IMDb/Kitsu ids; 8888 has neither
  // a Kitsu id nor an IMDb id, so it stays MAL-prefixed.
  crosswalkFixture = path.join(os.tmpdir(), `yomi-imdb-crosswalk-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(
    crosswalkFixture,
    JSON.stringify([
      [5114, 9999, 42, 777, 'tt1355642'],
      [8888, 8888, 0, 0],
    ])
  );

  process.env.ANIME_META_CROSSWALK_PATH = crosswalkFixture;
  process.env.YOMI_BASE_URL = `http://127.0.0.1:${yomiPort}/v4`;
  process.env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  process.env.ANILIST_URL = `http://127.0.0.1:${anilistPort}/graphql`;
  process.env.YUNA_BASE_URL = `http://127.0.0.1:${yunaPort}/api/v2`;
  process.env.LUMIERE_API_BASE = `http://127.0.0.1:${lumierePort}`;
  process.env.FANART_API_BASE = `http://127.0.0.1:${lumierePort}/v3`;
  process.env.FANART_APIKEY = 'test-key';
  process.env.MAL_BASE_URL = `http://127.0.0.1:${yomiPort}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-imdb-addon-test-${process.pid}-${Date.now()}.db`);
  process.env.ANIME_META_REFRESH_DISABLED = 'true';
  process.env.ANIME_META_DATA_DIR = '.test-nodata';

  const app = require('../src/server');
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const close = (target) =>
    new Promise((resolve) => {
      if (!target) return resolve();
      if (typeof target.closeAllConnections === 'function') target.closeAllConnections();
      target.close(() => resolve());
    });
  await close(server);
  for (const fake of fakes) await close(fake);
  if (crosswalkFixture) fs.rmSync(crosswalkFixture, { force: true });
});

async function get(pathname) {
  const res = await fetch(base + pathname);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, cacheControl: res.headers.get('cache-control'), body };
}

const preferenceToken = (overrides = {}) =>
  'y1-' +
  Buffer.from(
    JSON.stringify({
      catalogs: ['yomi-popular'],
      sfw: false,
      language: 'english',
      pageSize: 25,
      idPreference: 'mal',
      ...overrides,
    }),
    'utf8'
  ).toString('base64url');

// ---- Contracts ------------------------------------------------------------

test('manifest advertises the tt id prefix', async () => {
  const r = await get('/manifest.json');
  assert.strictEqual(r.status, 200);
  assert.ok(Array.isArray(r.body.idPrefixes), 'manifest has idPrefixes');
  assert.ok(r.body.idPrefixes.includes('tt'), `tt prefix present: ${JSON.stringify(r.body.idPrefixes)}`);
});

test('meta for a tt series id keeps the canonical tt meta id', async () => {
  const r = await get('/meta/series/tt1355642.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'tt1355642');
  assert.strictEqual(r.body.meta.type, 'series');
  assert.strictEqual(r.body.meta.name, 'Fullmetal Alchemist: Brotherhood');
  assert.strictEqual(r.body.meta.imdb_id, 'tt1355642');
  // MAL knows 64 episodes while the Kitsu fixture lists only 2: the partial
  // Kitsu merge keeps every episode, rich titles first, synthesized after.
  const videoIds = r.body.meta.videos.map((v) => v.id);
  assert.deepStrictEqual(videoIds, Array.from({ length: 64 }, (_, i) => `tt1355642:1:${i + 1}`));
  assert.strictEqual(new Set(videoIds).size, 64, 'every episode id is unique');
  assert.strictEqual(r.body.meta.videos[0].title, 'First', 'rich Kitsu title survives the merge');
  assert.strictEqual(r.body.meta.videos[1].title, 'Second', 'rich Kitsu title survives the merge');
});

test('meta for a tt episode id returns the series with tt:season:episode video ids', async () => {
  const r = await get('/meta/series/tt1355642:1:2.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'tt1355642', 'meta.id is canonical, not the requested video id');
  assert.ok(
    r.body.meta.videos.some((v) => v.id === 'tt1355642:1:2'),
    `videos keep tt:season:episode ids: ${JSON.stringify(r.body.meta.videos.map((v) => v.id))}`
  );
  assert.ok(r.body.meta.videos.every((v) => /^tt1355642:1:\d+$/.test(v.id)));
});

test('unknown tt id returns a Stremio-shaped 404', async () => {
  const r = await get('/meta/series/tt9999999.json');
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(r.body, { meta: {} });
});

test('last videos dedupes tt episode ids and preserves the tt title id', async () => {
  const r = await get('/catalog/series/yomi-last-videos/lastVideosIds=tt1355642:1:1,tt1355642:1:2.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas.length, 1, 'two episodes of one tt title are one resume row');
  assert.strictEqual(r.body.metas[0].id, 'tt1355642');
  assert.strictEqual(r.body.metas[0].name, 'Fullmetal Alchemist: Brotherhood');
});

test('configured idPreference=kitsu remaps MAL previews where Kitsu is known', async () => {
  const token = preferenceToken({ idPreference: 'kitsu' });

  const configured = await get(`/${token}/catalog/anime/yomi-popular.json`);
  assert.strictEqual(configured.status, 200);
  assert.deepStrictEqual(
    configured.body.metas.map((m) => m.id),
    ['kitsu:42', 'mal:8888'],
    'known Kitsu id remaps; unmapped title keeps its MAL id'
  );

  const plain = await get('/catalog/anime/yomi-popular.json');
  assert.deepStrictEqual(plain.body.metas.map((m) => m.id), ['mal:5114', 'mal:8888']);
});

test('default manifest is unaffected by configured requests', async () => {
  const before = await get('/manifest.json');
  assert.strictEqual(before.status, 200);

  const configured = await get(`/${preferenceToken({ idPreference: 'kitsu' })}/manifest.json`);
  assert.strictEqual(configured.status, 200);
  assert.ok(configured.body.idPrefixes.includes('tt'), 'a configured manifest keeps tt support');

  const after = await get('/manifest.json');
  assert.deepStrictEqual(after.body, before.body, 'configuration is stateless: /manifest.json never changes');

  for (const prefix of ['tt', 'kitsu:', 'mal:', 'anilist:', 'anidb:']) {
    assert.ok(before.body.idPrefixes.includes(prefix), `default manifest keeps ${prefix}`);
  }
  const catalogIds = before.body.catalogs.map((c) => c.id);
  for (const id of [
    'yomi-top-airing',
    'yomi-popular',
    'yomi-rating',
    'yomi-top-movie',
    'yomi-search',
    'yomi-last-videos',
    'anilist-trending',
    'anilist-popular',
    'yomi-trending',
    'yomi-upcoming',
    'yomi-ova',
    'yomi-special',
  ]) {
    assert.ok(catalogIds.includes(id), `default manifest keeps catalog ${id}`);
  }
  assert.deepStrictEqual(
    before.body.catalogs.find((c) => c.id === 'yomi-popular').extra.map((e) => e.name),
    ['genre', 'skip', 'decade']
  );
});
