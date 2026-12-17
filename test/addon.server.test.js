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

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

const yomi = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/v4/top/anime' || p === '/v4/seasons/now') {
    return json(200, { data: [{ ...FULL_5114, themes: undefined, demographics: undefined }] })(req, res);
  }
  if (p === '/v4/anime') {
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
  if (p === '/api/edge/anime') return json(200, { data: [{ id: '42' }] })(req, res);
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
  const [yomiPort, kitsuPort, anilistPort, yunaPort, lumierePort] = [
    await listen(yomi),
    await listen(kitsu),
    await listen(anilist),
    await listen(yuna),
    await listen(lumiere),
  ];

  const crosswalkFixture = path.join(os.tmpdir(), `anime-meta-crosswalk-${Date.now()}.json`);
  fs.writeFileSync(crosswalkFixture, JSON.stringify([[5114, 9999, 42, 777, 'tt1355642'], [1, 1, 1, 23, 'tt0213338'], [435, 435, 435, 0], [403, 403, 403, 0]]));
  process.env.ANIME_META_CROSSWALK_PATH = crosswalkFixture;
  process.env.YOMI_BASE_URL = `http://127.0.0.1:${yomiPort}/v4`;
  process.env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  process.env.ANILIST_URL = `http://127.0.0.1:${anilistPort}/graphql`;
  process.env.YUNA_BASE_URL = `http://127.0.0.1:${yunaPort}/api/v2`;
  process.env.LUMIERE_API_BASE = `http://127.0.0.1:${lumierePort}`;
  process.env.MAL_BASE_URL = `http://127.0.0.1:${yomiPort}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-merged-addon-test-${Date.now()}.db`);

  process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.ANIME_META_DATA_DIR = '.test-nodata';

const app = require('../src/server');
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cacheControl: res.headers.get('cache-control'), body: await res.json() };
  };

  // Local crosswalk loaded from the fixture file
  let r = await get('/health');
  assert.strictEqual(r.body.crosswalkEntries, 4);
  // Merged /health: Yomi shape preserved, addon dataset fields added
  assert.strictEqual(r.body.name, 'Yomi');
  assert.strictEqual(r.body.status, 'ok');
  assert.strictEqual(r.body.anibridgeLoaded, false);
  assert.strictEqual(r.body.animeMeta.kitsuSnapshots, null);

  // Manifest parity surface
  r = await get('/manifest.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.name, 'Yomi');
  assert.deepStrictEqual(r.body.idPrefixes, ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
  const catalogIds = r.body.catalogs.map((c) => c.id);
  assert.ok(catalogIds.includes('yomi-search') && catalogIds.includes('yomi-last-videos'));
  assert.ok(catalogIds.includes('anilist-trending') && catalogIds.includes('anilist-popular'));
  const popular = r.body.catalogs.find((c) => c.id === 'yomi-popular');
  assert.deepStrictEqual(popular.extra.map((e) => e.name), ['genre', 'skip']);

  // mal: meta — reverse Kitsu lookup enriches videos, ids stay mal:
  r = await get('/meta/series/mal:5114.json');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.id, 'mal:5114');
  assert.strictEqual(r.body.meta.videos.length, 2);
  assert.strictEqual(r.body.meta.videos[0].id, 'mal:5114:1');
  assert.strictEqual(r.body.meta.videos[0].thumbnail, 'https://cdn.example/ep1.jpg');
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

  server.close();
  lumiere.close();
  yomi.close();
  kitsu.close();
  anilist.close();
  yuna.close();
  console.log('server.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
