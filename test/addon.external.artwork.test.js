// End-to-end artwork fallbacks through the real meta pipeline: with provider
// keys configured, a missing AniList banner falls back to a TMDB backdrop for
// the verified IMDb id and a missing poster to a TheTVDB series image; with no
// keys or failing providers the meta is unchanged and still served. Fake local
// upstreams only; no network, no live DB.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-artwork-'));
process.env.DB_PATH = ':memory:';
process.env.ANIME_META_DATA_DIR = tmpDir;
delete process.env.YOMI_SECRET_KEY;
process.env.ARTWORK_FALLBACK_BUDGET_MS = '300';
process.on('exit', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const state = {
  anilistRequests: 0,
  anilistBanner: null,
  tmdbRequests: [],
  tmdbStatus: 0,
  tmdbResults: new Map(),
  tvdbLogins: 0,
  tvdbToken: '',
  tvdbStatus: 0,
  tvdbImages: new Map(),
  tvdbSeriesRequests: [],
  kitsuEpisodeRequests: 0,
};

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

const anilist = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    state.anilistRequests += 1;
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
    const idMal = parsed.variables && parsed.variables.idMal;
    return json(200, { data: { Media: { idMal, bannerImage: state.anilistBanner } } })(req, res);
  });
});

const tmdb = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const m = /^\/3\/find\/(tt\d+)$/.exec(url.pathname);
  if (!m) return json(404, { error: 'nf' })(req, res);
  state.tmdbRequests.push({ path: url.pathname, authorization: req.headers.authorization || null });
  if (state.tmdbStatus) return json(state.tmdbStatus, { error: 'status' })(req, res);
  return json(200, state.tmdbResults.get(m[1]) || { movie_results: [], tv_results: [] })(req, res);
});

const tvdb = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/v4/login') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      state.tvdbLogins += 1;
      if (state.tvdbStatus) return json(state.tvdbStatus, { error: 'status' })(req, res);
      state.tvdbToken = `token-${state.tvdbLogins}`;
      return json(200, { data: { token: state.tvdbToken } })(req, res);
    });
    return;
  }
  const series = /^\/v4\/series\/(\d+)$/.exec(url.pathname);
  if (!series) return json(404, { error: 'nf' })(req, res);
  state.tvdbSeriesRequests.push({ id: series[1], authorization: req.headers.authorization || null });
  if (state.tvdbStatus) return json(state.tvdbStatus, { error: 'status' })(req, res);
  if (req.headers.authorization !== `Bearer ${state.tvdbToken}`) return json(401, { error: 'auth' })(req, res);
  return json(200, { data: { id: Number(series[1]), image: state.tvdbImages.get(series[1]) || null } })(req, res);
});

const kitsu = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (/^\/api\/edge\/anime\/\d+\/episodes$/.test(url.pathname)) {
    state.kitsuEpisodeRequests += 1;
    return json(200, { data: [] })(req, res);
  }
  return json(404, { error: 'nf' })(req, res);
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

(async () => {
  const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  const [anilistPort, tmdbPort, tvdbPort, kitsuPort] = [
    await listen(anilist), await listen(tmdb), await listen(tvdb), await listen(kitsu),
  ];
  process.env.ANILIST_URL = `http://127.0.0.1:${anilistPort}/graphql`;
  process.env.TMDB_API_BASE = `http://127.0.0.1:${tmdbPort}/3`;
  process.env.TVDB_API_BASE = `http://127.0.0.1:${tvdbPort}/v4`;
  process.env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  process.env.YUNA_BASE_URL = `http://127.0.0.1:${kitsuPort}/yuna`;
  process.env.TMDB_TOKEN = 'tmdb-test-token';
  process.env.TVDB_APIKEY = 'tvdb-test-key';
  delete process.env.FANART_APIKEY;
  delete process.env.LUMIERE_API_BASE;

  const { loadMeta } = require('../src/addon/meta');
  const external = require('../src/addon/external');
  const db = require('../src/db');

  function fullEntry(overrides = {}) {
    return {
      mal_id: 5114,
      title: 'Fullmetal Alchemist: Brotherhood',
      title_english: 'Fullmetal Alchemist: Brotherhood',
      type: 'TV',
      episodes: 0,
      aired: { from: '2009-04-05T00:00:00+00:00', prop: { from: { year: 2009 } } },
      ...overrides,
    };
  }

  const record = { malId: 5114, kitsuId: 42, imdbId: 'tt1355642', tvdbId: 55 };
  function makeState() {
    return {
      crosswalk: {
        byMalId: () => record,
        byKitsuId: () => null,
        byImdbId: () => null,
        byAnilistId: () => null,
        byAnidbId: () => null,
      },
      episodeIndex: {},
    };
  }

  function getJsonFor(full) {
    return (p) => {
      if (p === '/anime/5114/full') return Promise.resolve({ data: full });
      if (p === '/anime/5114/characters') return Promise.resolve({ data: [] });
      const err = new Error(`Yomi ${p} -> 404`);
      err.status = 404;
      return Promise.reject(err);
    };
  }

  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });
  const captureWarnings = async (fn) => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      return { result: await fn(), warnings };
    } finally {
      console.warn = original;
    }
  };
  function reset() {
    external.__test.resetCaches();
    external.__test.resetProviderAuth();
    state.anilistBanner = null;
    state.tmdbStatus = 0;
    state.tvdbStatus = 0;
  }

  check('configured keys fill a missing landscape and poster through the real pipeline', async () => {
    state.tmdbResults.set('tt1355642', {
      movie_results: [{ id: 78, title: 'Movie', backdrop_path: '/movie.jpg' }],
      tv_results: [{ id: 77, name: 'Show', first_air_date: '2009-04-05', backdrop_path: '/tv.jpg' }],
    });
    state.tvdbImages.set('55', 'https://artworks.thetvdb.com/banners/posters/55.jpg');
    const before = { tmdb: state.tmdbRequests.length, tvdb: state.tvdbSeriesRequests.length };
    const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()));
    assert.strictEqual(meta.id, 'mal:5114');
    // A series takes the TV result only; the backdrop is rebased on the fixed
    // image host and the poster comes from the allowlisted TVDB artwork host.
    assert.strictEqual(meta.background, 'https://image.tmdb.org/t/p/w1280/tv.jpg');
    assert.strictEqual(meta.poster, 'https://artworks.thetvdb.com/banners/posters/55.jpg');
    assert.strictEqual(state.tmdbRequests.length, before.tmdb + 1);
    assert.strictEqual(state.tmdbRequests.at(-1).path, '/3/find/tt1355642');
    assert.strictEqual(state.tmdbRequests.at(-1).authorization, 'Bearer tmdb-test-token');
    assert.strictEqual(state.tvdbSeriesRequests.length, before.tvdb + 1);
    assert.strictEqual(state.tvdbSeriesRequests.at(-1).id, '55');
    // Repeated requests are served by the bounded TTL caches.
    await loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()));
    assert.strictEqual(state.tmdbRequests.length, before.tmdb + 1);
    assert.strictEqual(state.tvdbSeriesRequests.length, before.tvdb + 1);
  });

  check('an AniList banner wins and skips the TMDB lookup', async () => {
    state.anilistBanner = 'https://img.example/banner.jpg';
    const before = state.tmdbRequests.length;
    const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()));
    assert.strictEqual(meta.background, 'https://img.example/banner.jpg');
    assert.strictEqual(state.tmdbRequests.length, before);
  });

  check('a movie meta only accepts the movie result', async () => {
    state.tmdbResults.set('tt1355642', {
      movie_results: [{ id: 78, title: 'Movie', release_date: '2009-04-05', backdrop_path: '/movie.jpg' }],
      tv_results: [{ id: 77, name: 'Show', first_air_date: '2009-04-05', backdrop_path: '/tv.jpg' }],
    });
    const meta = await loadMeta(makeState(), 'movie', 'mal:5114', null, getJsonFor(fullEntry({ type: 'Movie' })));
    assert.strictEqual(meta.background, 'https://image.tmdb.org/t/p/w1280/movie.jpg');
  });

  check('a series never borrows a movie backdrop', async () => {
    state.tmdbResults.set('tt1355642', {
      movie_results: [{ id: 78, title: 'Movie', backdrop_path: '/movie.jpg' }],
      tv_results: [],
    });
    const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()));
    assert.strictEqual('background' in meta, false);
  });

  check('no keys means no provider requests and a plain meta', async () => {
    const saved = { TMDB_TOKEN: process.env.TMDB_TOKEN, TVDB_APIKEY: process.env.TVDB_APIKEY };
    delete process.env.TMDB_TOKEN;
    delete process.env.TVDB_APIKEY;
    const before = { tmdb: state.tmdbRequests.length, tvdb: state.tvdbSeriesRequests.length };
    try {
      const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()));
      assert.strictEqual(meta.id, 'mal:5114');
      assert.strictEqual('poster' in meta, false);
      assert.strictEqual('background' in meta, false);
      assert.strictEqual(state.tmdbRequests.length, before.tmdb);
      assert.strictEqual(state.tvdbSeriesRequests.length, before.tvdb);
    } finally {
      restoreEnv('TMDB_TOKEN', saved.TMDB_TOKEN);
      restoreEnv('TVDB_APIKEY', saved.TVDB_APIKEY);
    }
  });

  check('provider failures warn without leaking and still serve the meta', async () => {
    state.tmdbStatus = 500;
    state.tvdbStatus = 500;
    const before = state.tmdbRequests.length;
    const { result: meta, warnings } = await captureWarnings(() =>
      loadMeta(makeState(), 'series', 'mal:5114', null, getJsonFor(fullEntry()))
    );
    assert.strictEqual(meta.id, 'mal:5114');
    assert.strictEqual(state.tmdbRequests.length, before + 1);
    assert.ok(warnings.includes('[anime-meta] tmdb find failed (status 500)'), warnings.join('\n'));
    assert.ok(warnings.some((line) => line.startsWith('[anime-meta] tvdb ')), warnings.join('\n'));
    for (const line of warnings) {
      assert.ok(!line.includes('127.0.0.1'), line);
      assert.ok(!line.includes('tmdb-test-token'), line);
      assert.ok(!line.includes('tvdb-test-key'), line);
    }
  });

  try {
    for (const { name, fn } of checks) {
      reset();
      await fn();
      console.log(`ok - ${name}`);
    }
  } finally {
    for (const srv of [anilist, tmdb, tvdb, kitsu]) srv.close();
    try { db.close(); } catch {}
  }
  console.log('external.artwork.test.js: OK');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});