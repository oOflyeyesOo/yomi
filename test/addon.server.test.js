const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Integration test against fake Yomi/Kitsu/AniList upstreams: pins the
// anime-kitsu parity surface (id spaces, search/genre/last-videos
// catalogs, rich episode videos) without touching the network.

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
const FULL_1 = {
  mal_id: 1,
  title: 'Cowboy Bebop',
  title_english: 'Cowboy Bebop',
  images: { jpg: { image_url: 'https://cdn.example/s.jpg', large_image_url: 'https://cdn.example/l.jpg' } },
  trailer: { youtube_id: null },
  type: 'TV',
  episodes: 26,
  synopsis: 'Space western.',
  score: 8.75,
  year: 1998,
  genres: [{ name: 'Action' }],
  themes: [],
  demographics: [],
};

const FULL_435 = {
  mal_id: 435,
  title: 'Magic Knight Rayearth',
  title_english: 'Magic Knight Rayearth',
  images: { jpg: { image_url: 'https://cdn.example/s.jpg', large_image_url: 'https://cdn.example/l.jpg' } },
  trailer: { youtube_id: null },
  type: 'TV',
  episodes: 77,
  synopsis: 'Three girls are whisked to Cephiro.',
  score: 7.2,
  year: 1994,
  aired: { from: '1994-10-17T00:00:00+00:00' },
  genres: [{ name: 'Adventure' }],
  themes: [],
  demographics: [],
};

const FULL_403 = {
  mal_id: 403,
  title: 'Hanaukyou Maid-tai',
  title_english: 'Hanaukyou Maid-tai',
  images: { jpg: { image_url: 'https://cdn.example/s.jpg', large_image_url: 'https://cdn.example/l.jpg' } },
  trailer: { youtube_id: null },
  type: 'TV',
  episodes: 12,
  synopsis: 'A maid mansion comedy.',
  score: 6.8,
  year: 1999,
  aired: { from: '1999-07-27T00:00:00+00:00' },
  genres: [{ name: 'Comedy' }],
  themes: [],
  demographics: [],
};

// Ranked list of 60 entries, 25 per page: page 1 starts with the known
// fixture so existing assertions keep pinning it; deeper pages are synthetic.
const TOP_TOTAL = 60;
function pagedTop(url) {
  const page = Math.max(Number.parseInt(url.searchParams.get('page') || '1', 10), 1);
  const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get('limit') || '25', 10), 1), 25);
  const start = (page - 1) * limit;
  const end = Math.min(start + limit, TOP_TOTAL);
  const data = [];
  for (let n = start; n < end; n += 1) {
    data.push(n === 0 ? { ...FULL_5114, themes: undefined, demographics: undefined } : { mal_id: 1000 + n, title: `Paged ${n}` });
  }
  return { data, pagination: { has_next_page: end < TOP_TOTAL } };
}

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

// Records what the addon asked upstream for, so tests can pin query
// parameters the fake upstream would otherwise ignore.
const seen = { seasonsNowSearch: null, animeSearchQ: null, animeSearch: null, kitsuOffsets: [] };

const yomi = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/v4/top/anime') return json(200, pagedTop(url))(req, res);
  if (p === '/v4/seasons/now') {
    if (p === '/v4/seasons/now') seen.seasonsNowSearch = url.search;
    return json(200, { data: [{ ...FULL_5114, themes: undefined, demographics: undefined }] })(req, res);
  }
  if (p === '/v4/anime') {
    seen.animeSearchQ = url.searchParams.get('q');
    seen.animeSearch = url.search;
    if (url.searchParams.get('genres') === '1') return json(200, { data: [FULL_5114] })(req, res);
    if ((url.searchParams.get('q') || '').includes('Cowboy')) return json(200, { data: [FULL_1] })(req, res);
    return json(200, { data: [] })(req, res);
  }
  if (p === '/v4/anime/5114/full') return json(200, { data: FULL_5114 })(req, res);
  if (p === '/v4/anime/5114/characters') {
    return json(200, { data: [{ character: { name: 'Elric, Edward' } }] })(req, res);
  }
  if (p === '/v4/anime/1/full') return json(200, { data: FULL_1 })(req, res);
  if (p === '/v4/anime/1/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/anime/435/full') return json(200, { data: FULL_435 })(req, res);
  if (p === '/v4/anime/435/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/anime/403/full') return json(200, { data: FULL_403 })(req, res);
  if (p === '/v4/anime/403/characters') return json(200, { data: [] })(req, res);
  if (p === '/v4/genres/anime') return json(200, { data: [{ mal_id: 1, name: 'Action' }] })(req, res);
  return json(404, { error: 'nf' })(req, res);
});

const kitsu = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/api/edge/anime/42/mappings') {
    return json(200, {
      data: [
        { attributes: { externalSite: 'myanimelist/anime', externalId: '5114' } },
        { attributes: { externalSite: 'anilist/anime', externalId: '9999' } },
      ],
    })(req, res);
  }
  if (p === '/api/edge/anime/1/mappings') {
    return json(200, { data: [{ attributes: { externalSite: 'myanimelist/anime', externalId: '1' } }] })(req, res);
  }
  if (p === '/api/edge/anime/42/episodes') {
    return json(200, {
      data: [
        { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First', airdate: '2009-04-05', length: 24, thumbnail: { original: 'https://cdn.example/ep1.jpg' }, synopsis: 'Ep one.' } },
        { attributes: { number: 2, seasonNumber: 1, canonicalTitle: 'Second', airdate: '2009-04-12', length: 24, thumbnail: { original: 'https://cdn.example/ep2.jpg' }, synopsis: 'Ep two.' } },
      ],
    })(req, res);
  }
  if (p === '/api/edge/trending/anime') {
    return json(200, {
      data: [{
        id: '42',
        attributes: {
          canonicalTitle: 'Fullmetal Alchemist: Brotherhood',
          posterImage: { large: 'https://cdn.example/fma.jpg' },
          startDate: '2009-04-05',
          averageRating: '90.0',
        },
        relationships: { genres: { data: [{ id: '1', type: 'genres' }] } },
      }],
      included: [{ id: '1', type: 'genres', attributes: { name: 'Action' } }],
    })(req, res);
  }
  if (p === '/api/edge/anime') {
    const offset = Number.parseInt(url.searchParams.get('page[offset]') || '0', 10);
    const limit = Number.parseInt(url.searchParams.get('page[limit]') || '20', 10);
    seen.kitsuOffsets.push(offset);
    const end = Math.min(offset + limit, 45);
    const data = [];
    for (let id = offset + 1; id <= end; id += 1) {
      data.push({
        id: String(100 + id),
        attributes: { canonicalTitle: `Live ${id}`, posterImage: { large: `https://cdn.example/live-${id}.jpg` } },
      });
    }
    return json(200, { data })(req, res);
  }
  return json(404, { error: 'nf' })(req, res);
});

const anilist = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
    const query = String(parsed.query || '');
    if (query.includes('Page(')) {
      const sort = parsed.variables && parsed.variables.sort && parsed.variables.sort[0];
      const media =
        sort === 'POPULARITY_DESC'
          ? [{ idMal: 16498, title: { english: 'Attack on Titan' }, coverImage: { extraLarge: 'https://cdn.example/aot.jpg' }, averageScore: 84, seasonYear: 2013, genres: ['Action'], description: 'Titans.' }]
          : [{ idMal: 64340, title: { english: 'Overgeared' }, coverImage: { extraLarge: 'https://cdn.example/og.jpg' }, averageScore: 80, seasonYear: 2026, genres: ['Action'], description: 'A gamer.' }];
      return json(200, { data: { Page: { media } } })(req, res);
    }
    return json(200, { data: { Media: { idMal: 5114 } } })(req, res);
  });
});

const yuna = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/v2/ids') {
    const source = url.searchParams.get('source');
    const id = url.searchParams.get('id');
    if (source === 'anidb' && id === '23') return json(200, {})(req, res); // dataset must answer instead
    if (source === 'myanimelist' && id === '5114') return json(200, { kitsu: 42 })(req, res);
    if (source === 'kitsu' && id === '42') return json(200, { myanimelist: 5114 })(req, res);
    return json(200, {})(req, res);
  }
  return json(404, { error: 'nf' })(req, res);
});

// Fake LumiereDB (local IMDb index): /search?query=<title> -> { items }
const lumiere = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/search') {
    const q = url.searchParams.get('query') || '';
    if (q.includes('Rayearth')) {
      return json(200, {
        items: [
          { tconst: 'tt9999999', titleType: 'tvSeries', startYear: 2026, primaryTitle: 'Magic Knight Rayearth' },
          { tconst: 'tt0112057', titleType: 'tvSeries', startYear: 1994, primaryTitle: 'Magic Knight Rayearth' },
        ],
      })(req, res);
    }
    return json(200, {
      items: [{ tconst: 'tt0000001', titleType: 'tvSeries', startYear: 2009, primaryTitle: 'Completely Different' }],
    })(req, res);
  }
  return json(404, { error: 'nf' })(req, res);
});

(async () => {
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  // Every temp artifact for this run lives under one unique directory, so a
  // concurrent or failed run never leaks fixtures into the next one.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-addon-server-'));
  // An aborted run never reaches the finally below: remove the owned dir on
  // exit, after checking the basename still carries this file's prefix.
  process.on('exit', () => {
    if (!path.basename(tempDir).startsWith('yomi-addon-server-')) return;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // A locked leftover must never mask the exit result.
    }
  });
  const servers = [];
  let db = null;
  const cleanup = () => {
    for (const srv of servers) {
      try {
        if (srv.listening) srv.close();
      } catch {
        // already closed
      }
    }
    try {
      if (db) db.close();
    } catch {
      // the cache DB may already be closed
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
  try {
    const [yomiPort, kitsuPort, anilistPort, yunaPort, lumierePort] = [
      await listen(yomi),
      await listen(kitsu),
      await listen(anilist),
      await listen(yuna),
      await listen(lumiere),
    ];
    servers.push(yomi, kitsu, anilist, yuna, lumiere);

    const crosswalkFixture = path.join(tempDir, 'anime-meta-crosswalk.json');
  const crosswalkRows = [[5114, 9999, 42, 777, 'tt1355642'], [1, 1, 1, 23, 'tt0213338'], [435, 435, 435, 0], [403, 403, 403, 0]];
  for (let id = 101; id <= 145; id += 1) crosswalkRows.push([id, 0, id, 0]);
  fs.writeFileSync(crosswalkFixture, JSON.stringify(crosswalkRows));
  process.env.ANIME_META_CROSSWALK_PATH = crosswalkFixture;
  process.env.YOMI_BASE_URL = `http://127.0.0.1:${yomiPort}/v4`;
  process.env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  process.env.ANILIST_URL = `http://127.0.0.1:${anilistPort}/graphql`;
  process.env.YUNA_BASE_URL = `http://127.0.0.1:${yunaPort}/api/v2`;
  process.env.LUMIERE_API_BASE = `http://127.0.0.1:${lumierePort}`;
  process.env.MAL_BASE_URL = `http://127.0.0.1:${yomiPort}`;
    process.env.DB_PATH = path.join(tempDir, 'yomi-addon-server.db');

    process.env.ANIME_META_REFRESH_DISABLED = 'true';
    process.env.ANIME_META_DATA_DIR = tempDir;

    // Kitsu snapshots are read from ANIME_META_DATA_DIR at require time. Seed an
    // `upcoming` snapshot (20 entries = Kitsu page 1) so the fallback is exercised.
    fs.writeFileSync(
      path.join(tempDir, 'kitsu-catalogs.json'),
      JSON.stringify({
    upcoming: Array.from({ length: 20 }, (_, i) => ({
      id: `mal:${9001 + i}`,
      type: 'anime',
      name: `Snapshot ${i + 1}`,
      posterShape: 'poster',
    })),
  })
);

    const app = require('../src/server');
    db = require('../src/db');
    const { handleCatalog, addonHandler } = require('../src/addon/router');
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cacheControl: res.headers.get('cache-control'), body: await res.json() };
  };

  // Local crosswalk loaded from the fixture file
  let r = await get('/health');
  assert.strictEqual(r.body.crosswalkEntries, 49);
  // Merged /health: Yomi shape preserved, addon dataset fields added
  assert.strictEqual(r.body.name, 'Yomi');
  assert.strictEqual(r.body.status, 'ok');
  // Probe summary stays entries+pending; bytes/oldest remain on /api/stats.
  assert.deepStrictEqual(Object.keys(r.body.cache).sort(), ['entries', 'pending']);
  assert.strictEqual(r.body.anibridgeLoaded, false);
  assert.deepStrictEqual(r.body.animeMeta.kitsuSnapshots, ['upcoming']);

  // Manifest parity surface
  r = await get('/manifest.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.name, 'Yomi');
  // The fixture crosswalk indexes IMDb ids, so prefixesFor() advertises tt
  // after the four always-served anime prefixes.
  assert.deepStrictEqual(r.body.idPrefixes, ['kitsu:', 'mal:', 'anilist:', 'anidb:', 'tt']);
  const catalogIds = r.body.catalogs.map((c) => c.id);
  assert.ok(catalogIds.includes('yomi-search') && catalogIds.includes('yomi-last-videos'));
  assert.ok(catalogIds.includes('anilist-trending') && catalogIds.includes('anilist-popular'));
  assert.ok(catalogIds.includes('yomi-search-series') && catalogIds.includes('yomi-search-movie'));
  const popular = r.body.catalogs.find((c) => c.id === 'yomi-popular');
  assert.deepStrictEqual(popular.extra.map((e) => e.name), ['genre', 'skip', 'decade']);

  // mal: meta — MAL's episode count is preserved, rich Kitsu episodes fill
  // the matching slots, and ids stay mal:
  r = await get('/meta/series/mal:5114.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'mal:5114');
  assert.strictEqual(r.body.meta.videos.length, FULL_5114.episodes);
  assert.deepStrictEqual(
    r.body.meta.videos.map((v) => v.episode),
    Array.from({ length: FULL_5114.episodes }, (_, i) => i + 1)
  );
  assert.strictEqual(r.body.meta.videos[0].id, 'mal:5114:1');
  assert.strictEqual(r.body.meta.videos[0].thumbnail, 'https://cdn.example/ep1.jpg');
  assert.strictEqual(r.body.meta.videos[1].id, 'mal:5114:2');
  assert.strictEqual(r.body.meta.videos[1].thumbnail, 'https://cdn.example/ep2.jpg');
  assert.strictEqual(r.body.meta.videos[2].title, 'Episode 3');
  assert.deepStrictEqual(r.body.meta.cast, ['Edward Elric']);
  assert.strictEqual(r.body.meta.imdb_id, 'tt1355642');
  assert.ok(String(r.cacheControl).includes('max-age=3600'), 'addon cache semantics preserved: ' + r.cacheControl);

  // kitsu: meta — Kitsu mappings + rich episodes, id space preserved
  r = await get('/meta/series/kitsu:42.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'kitsu:42');
  assert.strictEqual(r.body.meta.videos[0].id, 'kitsu:42:1');
  assert.strictEqual(r.body.meta.videos[0].title, 'First');

  // anilist: meta — GraphQL resolution
  r = await get('/meta/series/anilist:9999.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'anilist:9999');
  assert.strictEqual(r.body.meta.name, 'Fullmetal Alchemist: Brotherhood');

  // anidb: meta resolves via the local crosswalk dataset (anidb:23 -> mal:1;
  // the fake Yuna returns {} for anidb, so this must come from the fixture)
  r = await get('/meta/series/anidb:23.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'anidb:23');
  assert.strictEqual(r.body.meta.name, 'Cowboy Bebop');
  assert.strictEqual(r.body.meta.imdb_id, 'tt0213338');
  assert.strictEqual(r.body.meta.videos.length, 26);

  // Unresolvable ids fall back (404)
  r = await get('/meta/series/anidb:999999.json');
  assert.strictEqual(r.status, 404);
  r = await get('/meta/series/kitsu:999.json');
  assert.strictEqual(r.status, 404);

  // A known-format id that is missing upstream is a Stremio-shaped 404
  // ({ meta: {} }), not the generic upstream-failure error body.
  r = await get('/meta/series/mal:999999.json');
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(r.body, { meta: {} });

  // Plain catalog, genre catalog and search catalog
  r = await get('/catalog/anime/yomi-popular.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].id, 'mal:5114');
  r = await get('/catalog/anime/yomi-popular/genre=Action.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].id, 'mal:5114');
  r = await get('/catalog/anime/yomi-search/search=Cowboy.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].id, 'mal:1');

  // Extras are decoded exactly once: a literal % (raw %25) must not throw a
  // URIError into a 502, and an encoded plus (%2B) must stay a plus.
  r = await get('/catalog/anime/yomi-search/search=Cowboy%25.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen.animeSearchQ, 'Cowboy%');
  r = await get('/catalog/anime/yomi-search/search=Cowboy%2BBebop.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen.animeSearchQ, 'Cowboy+Bebop');
  // %26 and %3D stay inside the value instead of splitting the extras.
  r = await get('/catalog/anime/yomi-search/search=Cowboy%26Bebop%3DOne.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen.animeSearchQ, 'Cowboy&Bebop=One');

  // Top Airing must ask the seasons API for continuing series as well:
  // /seasons/now excludes them unless continuing=true is sent.
  r = await get('/catalog/anime/yomi-top-airing.json');
  assert.strictEqual(r.status, 200);
  assert.ok(
    seen.seasonsNowSearch && seen.seasonsNowSearch.includes('continuing=true'),
    'top-airing must request continuing=true: ' + seen.seasonsNowSearch
  );

  // Skip is an item offset, not a page number: a non-aligned skip slices
  // across provider pages and a skip past the end is an empty terminal page.
  r = await get('/catalog/anime/yomi-popular/skip=30.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas.length, 25);
  assert.strictEqual(r.body.metas[0].id, 'mal:1030');
  assert.strictEqual(r.body.metas[24].id, 'mal:1054');
  r = await get('/catalog/anime/yomi-popular/skip=55.json');
  assert.strictEqual(r.body.metas.length, 5);
  assert.strictEqual(r.body.metas[0].id, 'mal:1055');
  r = await get('/catalog/anime/yomi-popular/skip=60.json');
  assert.deepStrictEqual(r.body.metas, []);

  // AIOStreams can forward a type override for a known catalog id; the
  // requested type is echoed on previews instead of the manifest one.
  r = await get('/catalog/series/yomi-popular.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].type, 'series');
  r = await get('/catalog/movie/yomi-popular.json');
  assert.strictEqual(r.body.metas[0].type, 'movie');
  r = await get('/catalog/anime/not-a-catalog.json');
  assert.strictEqual(r.status, 404);

  // Search catalogs for series/movies narrow the MAL search type.
  r = await get('/catalog/series/yomi-search-series/search=Cowboy.json');
  assert.strictEqual(r.status, 200);
  let params = new URLSearchParams(seen.animeSearch);
  assert.strictEqual(params.get('q'), 'Cowboy');
  assert.strictEqual(params.get('type'), 'tv');
  assert.strictEqual(r.body.metas[0].type, 'series');
  r = await get('/catalog/movie/yomi-search-movie/search=Cowboy.json');
  params = new URLSearchParams(seen.animeSearch);
  assert.strictEqual(params.get('type'), 'movie');
  assert.strictEqual(r.body.metas[0].type, 'movie');

  // Genre requests keep the catalog identity (type/order) and forward sfw.
  r = await get('/catalog/anime/yomi-top-movie/genre=Action.json');
  assert.strictEqual(r.status, 200);
  params = new URLSearchParams(seen.animeSearch);
  assert.strictEqual(params.get('genres'), '1');
  assert.strictEqual(params.get('type'), 'movie');
  assert.strictEqual(params.get('order_by'), 'score');
  r = await get('/catalog/anime/yomi-popular/genre=Action&sfw=true.json');
  params = new URLSearchParams(seen.animeSearch);
  assert.strictEqual(params.get('order_by'), 'members');
  assert.strictEqual(params.get('sfw'), 'true');

  // Preferences wired by the configured route: sfw wins over the extra and
  // pageSize caps the output window without moving skip.
  const fakeRes = () => ({
    statusCode: null,
    body: null,
    headers: {},
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  });
  let fake = fakeRes();
  await handleCatalog(fake, 'anime', 'yomi-search', 'search=Cowboy&sfw=false', {}, { sfw: true, pageSize: 10 });
  params = new URLSearchParams(seen.animeSearch);
  assert.strictEqual(params.get('sfw'), 'true', 'preferences.sfw wins over the extra');
  assert.strictEqual(params.get('limit'), '25', 'provider limit is unaffected by the output cap');
  fake = fakeRes();
  await handleCatalog(fake, 'anime', 'yomi-popular', 'skip=30', {}, { pageSize: 10 });
  assert.strictEqual(fake.body.metas.length, 10);
  assert.strictEqual(fake.body.metas[0].id, 'mal:1030');
  assert.strictEqual(fake.body.metas[9].id, 'mal:1039');
  fake = fakeRes();
  await handleCatalog(fake, 'anime', 'yomi-popular', 'skip=30', {}, { pageSize: 15 });
  assert.strictEqual(fake.body.metas.length, 25, 'unsupported page sizes fall back to 25');
  // Malformed percent-encoding in a path segment is a client error: the
  // addon answers 400, never a fake upstream failure (502 + a status-0 log).
  for (const badPath of ['/catalog/anime/%E0%A4%A.json', '/meta/series/%E0%A4%A.json']) {
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      r = await get(badPath);
    } finally {
      console.error = originalError;
    }
    assert.strictEqual(r.status, 400, 'malformed path is a client error, not 502');
    assert.ok(!logged.some((line) => line.includes('upstream failure')), 'no upstream failure is logged');
  }
  // A valid encoded segment still decodes normally.
  r = await get('/meta/series/mal%3A5114.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'mal:5114');

  // The handler classifies the URIError itself when the router is mounted
  // without the server-wide guard: 400 JSON, and nothing logged.
  for (const badPath of ['/catalog/anime/%E0%A4%A.json', '/meta/series/%E0%A4%A.json']) {
    const direct = fakeRes();
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      await addonHandler({ path: badPath, query: {}, preferences: {} }, direct, () => {});
    } finally {
      console.error = originalError;
    }
    assert.strictEqual(direct.statusCode, 400, 'the handler answers 400 itself');
    assert.deepStrictEqual(direct.body, { error: 'invalid request path' });
    assert.deepStrictEqual(logged, [], 'the handler logs nothing');
  }

  // Kitsu snapshots hold page 1 only: offsets they cover come from the
  // snapshot, deeper skips fall back to live Kitsu pages at Kitsu's
  // 20-item page size (skip stays an item offset).
  r = await get('/catalog/anime/yomi-upcoming.json');
  assert.strictEqual(r.body.metas.length, 20);
  assert.strictEqual(r.body.metas[0].id, 'mal:9001');
  assert.deepStrictEqual(seen.kitsuOffsets, [], 'page 1 is served from the snapshot');
  r = await get('/catalog/anime/yomi-upcoming/skip=10.json');
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), Array.from({ length: 10 }, (_, i) => `mal:${9011 + i}`));
  assert.deepStrictEqual(seen.kitsuOffsets, []);
  r = await get('/catalog/anime/yomi-upcoming/skip=20.json');
  // The 25-item output window stitches Kitsu pages 2 and 3.
  assert.ok(seen.kitsuOffsets.length > 0, 'past the snapshot: live Kitsu pages are used');
  assert.strictEqual(r.body.metas.length, 25);
  assert.strictEqual(r.body.metas[0].id, 'mal:121');
  assert.strictEqual(r.body.metas[24].id, 'mal:145');
  r = await get('/catalog/anime/yomi-upcoming/skip=35.json');
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), Array.from({ length: 10 }, (_, i) => `mal:${136 + i}`));
  r = await get('/catalog/anime/yomi-upcoming/skip=45.json');
  assert.deepStrictEqual(r.body.metas, [], 'past the terminal page is empty');

  // AniList catalogs
  r = await get('/catalog/anime/anilist-trending.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].id, 'mal:64340');
  assert.strictEqual(r.body.metas[0].name, 'Overgeared');
  assert.strictEqual(r.body.metas[0].imdbRating, '8');
  r = await get('/catalog/anime/anilist-popular.json');
  assert.strictEqual(r.body.metas[0].id, 'mal:16498');

  // Last-videos resume catalog preserves requested title ids
  r = await get('/catalog/series/yomi-last-videos/lastVideosIds=kitsu:42:1,mal:1:3.json');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), ['kitsu:42', 'mal:1']);
  // skip is an offset over resolved previews for the resume catalog too.
  r = await get('/catalog/series/yomi-last-videos/lastVideosIds=kitsu:42:1,mal:1:3&skip=1.json');
  assert.deepStrictEqual(r.body.metas.map((m) => m.id), ['mal:1']);

  // Lumiere gap-fill: crosswalk lacks imdb for these MALs; the exact
  // normalized-title + year match on the local IMDb index supplies it
  // (2026 decoy with the same title must be rejected by year).
  r = await get('/meta/series/mal:435.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.imdb_id, 'tt0112057');
  // No exact title match -> no imdb_id key at all (never guess).
  r = await get('/meta/series/mal:403.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual('imdb_id' in r.body.meta, false);

  // Kitsu-sourced catalogs resolve to mal: previews via crosswalk
  r = await get('/catalog/anime/yomi-trending.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.metas[0].id, 'mal:5114');

  // Merged-process checks: homepage still served at /, addon paths bypass
  // the Origin gate for server-side clients while /v4 stays gated.
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  const homeText = await home.text();
  // Yomi identity and the two equal actions: API link + copyable manifest.
  assert.ok(homeText.includes('<title>Yomi') && homeText.includes('anime-kitsu'));
  assert.ok(homeText.includes('Yomi stands on the work of'), 'homepage uses Yomi as the product name');
  assert.ok(homeText.includes('href="/v4/anime/5114"'), 'homepage links the API starter');
  assert.ok(homeText.includes('id="manifest-url"') && homeText.includes('/manifest.json'));
  assert.ok(homeText.includes('id="copy-manifest"') && homeText.includes('>Copy</button>'));
  // Credits name the fork base and the mapped datasets.
  assert.ok(homeText.includes('AN0NCER/kagami-api') && homeText.includes('jikan-me/jikan'));
  assert.ok(homeText.includes('Fribb/anime-lists') && homeText.includes('Otaku-Mappings'));
  assert.ok(homeText.includes('anibridge/anibridge-mappings') && homeText.includes('stremio-kitsu-anime'));

  const getWithOrigin = (p) => new Promise((resolve, reject) => {
    http.get(base + p, { headers: { origin: 'https://evil.example' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.strictEqual(await getWithOrigin('/manifest.json'), 200);
  assert.strictEqual(await getWithOrigin('/v4'), 403);

  } finally {
    cleanup();
  }
  console.log('server.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
