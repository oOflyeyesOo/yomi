// Provider credentials for src/addon/external.js: stored settings override the
// environment at call time, an unavailable store falls back to env, no key
// means no fetch, and TMDB/TheTVDB keys only travel in headers or POST bodies.
// Runs against fake local upstreams; no network.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-external-providers-'));
process.env.DB_PATH = path.join(tmpDir, 'cache.db');
process.env.ANIME_META_DATA_DIR = tmpDir;
delete process.env.YOMI_SECRET_KEY;

const state = {
  requests: 0,
  fanartKeys: [],
  fanartLogos: new Map(),
  tmdbRequests: [],
  tmdbResults: new Map(),
  tmdbStatus: new Map(),
  tvdbLoginBodies: [],
  tvdbLoginUrls: [],
  tvdbRequests: [],
  tvdbIssued: 0,
  tvdbSeriesImages: new Map(),
  tvdbValidToken: '',
  tvdbRejectAll: false,
  tvdbLoginStatus: 0,
  redirectTargetHits: [],
  redirectLocation: '',
};

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const fanart = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const m = /^\/v3\/tv\/(\d+)$/.exec(url.pathname);
  if (!m) return json(404, { error: 'nf' })(req, res);
  state.requests += 1;
  state.fanartKeys.push(req.headers['api-key'] || null);
  if (m[1] === '888') {
    res.writeHead(302, { location: state.redirectLocation });
    res.end();
    return;
  }
  return json(200, { clearlogo: state.fanartLogos.get(m[1]) || [] })(req, res);
});

const tmdb = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  state.requests += 1;
  state.tmdbRequests.push({ url: req.url, authorization: req.headers.authorization || null });
  const m = /^\/3\/find\/(tt\d+)$/.exec(url.pathname);
  if (!m) return json(404, { error: 'nf' })(req, res);
  if (m[1] === 'tt0000666') {
    res.writeHead(302, { location: state.redirectLocation });
    res.end();
    return;
  }
  const status = state.tmdbStatus.get(m[1]);
  if (status) return json(status, { error: 'status' })(req, res);
  return json(200, state.tmdbResults.get(m[1]) || {
    movie_results: [{ id: 42, title: 'Answer', release_date: '2001-01-01' }],
  })(req, res);
});

const tvdb = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  state.requests += 1;
  if (req.method === 'POST' && url.pathname === '/v4/login') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
      state.tvdbLoginBodies.push(parsed);
      state.tvdbLoginUrls.push(req.url);
      if (state.tvdbLoginStatus) return json(state.tvdbLoginStatus, { error: 'status' })(req, res);
      state.tvdbIssued += 1;
      state.tvdbValidToken = `tvdb-token-${state.tvdbIssued}`;
      return json(200, { status: 'success', data: { token: state.tvdbValidToken } })(req, res);
    });
    return;
  }
  state.tvdbRequests.push({ path: url.pathname, authorization: req.headers.authorization || null });
  if (url.pathname === '/v4/redirect') {
    res.writeHead(302, { location: state.redirectLocation });
    res.end();
    return;
  }
  if (state.tvdbRejectAll || req.headers.authorization !== `Bearer ${state.tvdbValidToken}`) {
    return json(401, { message: 'unauthorized' })(req, res);
  }
  const series = /^\/v4\/series\/(\d+)$/.exec(url.pathname);
  if (series && state.tvdbSeriesImages.has(series[1])) {
    return json(200, { data: { id: Number(series[1]), image: state.tvdbSeriesImages.get(series[1]) } })(req, res);
  }
  return json(200, { data: { path: url.pathname } })(req, res);
});

function lumiereFake(hits) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push({
      path: url.pathname,
      query: url.searchParams.get('query'),
      url: req.url,
      authorization: req.headers.authorization || null,
    });
    return json(200, { items: [] })(req, res);
  });
}

const lumiereStoredHits = [];
const lumiereEnvHits = [];
const lumiereStored = lumiereFake(lumiereStoredHits);
const lumiereEnv = lumiereFake(lumiereEnvHits);
const redirectTarget = http.createServer((req, res) => {
  state.redirectTargetHits.push(req.url);
  json(200, { data: [] })(req, res);
});

(async () => {
  const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  const [fanartPort, tmdbPort, tvdbPort, lumiereStoredPort, lumiereEnvPort, redirectPort] = [
    await listen(fanart), await listen(tmdb), await listen(tvdb),
    await listen(lumiereStored), await listen(lumiereEnv), await listen(redirectTarget),
  ];
  process.env.FANART_API_BASE = `http://127.0.0.1:${fanartPort}/v3`;
  process.env.TMDB_API_BASE = `http://127.0.0.1:${tmdbPort}/3`;
  process.env.TVDB_API_BASE = `http://127.0.0.1:${tvdbPort}/v4`;
  process.env.FANART_APIKEY = 'env-fanart-key';
  process.env.TMDB_TOKEN = 'env-tmdb-token';
  process.env.TVDB_APIKEY = 'env-tvdb-key';

  const db = require('../src/db');
  const settings = require('../src/settings');
  const { findImdbIdByTitle, findLogoByTvdbId, tmdbFindByImdb, findTvdbPoster, isLumiereConfigured, tvdbLogin, tvdbFetch, __test } = require('../src/addon/external');

  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });
  const latest = (list) => list[list.length - 1];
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
    __test.resetCaches();
    __test.resetProviderAuth();
    lumiereStoredHits.length = 0;
    lumiereEnvHits.length = 0;
    state.fanartKeys = [];
    state.tmdbRequests = [];
    state.tmdbStatus.clear();
    state.tvdbLoginBodies = [];
    state.tvdbLoginUrls = [];
    state.tvdbRequests = [];
    state.tvdbIssued = 0;
    state.tvdbValidToken = '';
    state.tvdbRejectAll = false;
    state.tvdbLoginStatus = 0;
    state.tvdbSeriesImages.clear();
    state.redirectTargetHits = [];
  }

  check('a stored credential overrides the environment at call time', async () => {
    settings.set('fanart:apiKey', 'stored-fanart');
    settings.set('tmdb:token', 'stored-tmdb');
    settings.set('tvdb:apiKey', 'stored-tvdb');
    state.fanartLogos.set('1', [{ lang: 'en', url: 'https://cdn.example/logo.png' }]);
    assert.strictEqual(await findLogoByTvdbId(1), 'https://cdn.example/logo.png');
    assert.deepStrictEqual(await tmdbFindByImdb('tt1'), {
      tmdbId: 42, mediaType: 'movie', title: 'Answer', year: 2001, backdrop: null,
    });
    assert.deepStrictEqual(await tvdbFetch('series/1'), { data: { path: '/v4/series/1' } });
    assert.strictEqual(latest(state.fanartKeys), 'stored-fanart');
    assert.strictEqual(latest(state.tmdbRequests).authorization, 'Bearer stored-tmdb');
    assert.deepStrictEqual(latest(state.tvdbLoginBodies), { apikey: 'stored-tvdb' });
  });

  check('removing a stored credential falls back to the environment', async () => {
    for (const name of ['fanart:apiKey', 'tmdb:token', 'tvdb:apiKey']) settings.remove(name);
    await findLogoByTvdbId(2);
    await tmdbFindByImdb('tt2');
    await tvdbFetch('series/2');
    assert.strictEqual(latest(state.fanartKeys), 'env-fanart-key');
    assert.strictEqual(latest(state.tmdbRequests).authorization, 'Bearer env-tmdb-token');
    assert.deepStrictEqual(latest(state.tvdbLoginBodies), { apikey: 'env-tvdb-key' });
  });

  check('an unavailable settings store falls back to env instead of breaking meta', async () => {
    const original = settings.resolve;
    settings.resolve = () => { throw new Error('database is locked'); };
    try {
      await findLogoByTvdbId(3);
      await tmdbFindByImdb('tt3');
      await tvdbFetch('series/3');
    } finally {
      settings.resolve = original;
    }
    assert.strictEqual(latest(state.fanartKeys), 'env-fanart-key');
    assert.strictEqual(latest(state.tmdbRequests).authorization, 'Bearer env-tmdb-token');
    assert.deepStrictEqual(latest(state.tvdbLoginBodies), { apikey: 'env-tvdb-key' });
  });

  check('no credentials anywhere means null results and zero fetches', async () => {
    for (const name of ['fanart:apiKey', 'tmdb:token', 'tvdb:apiKey']) settings.remove(name);
    const saved = {
      FANART_APIKEY: process.env.FANART_APIKEY,
      TMDB_TOKEN: process.env.TMDB_TOKEN,
      TVDB_APIKEY: process.env.TVDB_APIKEY,
    };
    for (const name of Object.keys(saved)) delete process.env[name];
    const before = state.requests;
    try {
      assert.strictEqual(await findLogoByTvdbId(4), null);
      assert.strictEqual(await tmdbFindByImdb('tt4'), null);
      assert.strictEqual(await tvdbLogin(), null);
      assert.strictEqual(await tvdbFetch('series/4'), null);
      assert.strictEqual(await findTvdbPoster(4), null);
    } finally {
      for (const [name, value] of Object.entries(saved)) restoreEnv(name, value);
    }
    assert.strictEqual(state.requests, before);
  });

  check('TMDB find parses movie and TV results and sends the token as a bearer header', async () => {
    state.tmdbResults.set('tt1234567', {
      movie_results: [{ id: 550, title: 'Fight Club', release_date: '1999-10-15' }],
      tv_results: [],
    });
    assert.deepStrictEqual(await tmdbFindByImdb('tt1234567'), {
      tmdbId: 550, mediaType: 'movie', title: 'Fight Club', year: 1999, backdrop: null,
    });
    state.tmdbResults.set('tt7654321', {
      movie_results: [{ id: 1, title: 'Wrong Kind' }],
      tv_results: [{ id: 2, name: 'Right Kind', first_air_date: '2011-04-03' }],
    });
    assert.deepStrictEqual(await tmdbFindByImdb('tt7654321'), {
      tmdbId: 2, mediaType: 'tv', title: 'Right Kind', year: 2011, backdrop: null,
    });
    state.tmdbResults.set('tt1112223', { movie_results: [], tv_results: [] });
    assert.strictEqual(await tmdbFindByImdb('tt1112223'), null);
    assert.strictEqual(await tmdbFindByImdb('123'), null);
    assert.deepStrictEqual(state.tmdbRequests.map((request) => request.url), [
      '/3/find/tt1234567?external_source=imdb_id',
      '/3/find/tt7654321?external_source=imdb_id',
      '/3/find/tt1112223?external_source=imdb_id',
    ]);
    for (const request of state.tmdbRequests) {
      assert.strictEqual(request.authorization, `Bearer ${process.env.TMDB_TOKEN}`);
      assert.ok(!request.url.includes(process.env.TMDB_TOKEN));
    }
  });

  check('the TMDB token never reaches URLs or logs', async () => {
    const sentinel = 'tmdb-sentinel-token-4b8e';
    const previous = process.env.TMDB_TOKEN;
    process.env.TMDB_TOKEN = sentinel;
    state.tmdbStatus.set('tt1111111', 500);
    const { result, warnings } = await captureWarnings(() => tmdbFindByImdb('tt1111111'));
    restoreEnv('TMDB_TOKEN', previous);
    assert.strictEqual(result, null);
    assert.deepStrictEqual(warnings, ['[anime-meta] tmdb find failed (status 500)']);
    assert.strictEqual(latest(state.tmdbRequests).authorization, `Bearer ${sentinel}`);
    for (const request of state.tmdbRequests) assert.ok(!request.url.includes(sentinel), request.url);
    for (const line of warnings) assert.ok(!line.includes(sentinel), line);
  });

  check('the TVDB token is cached across calls and refetched once after a 401', async () => {
    assert.deepStrictEqual(await tvdbFetch('series/1'), { data: { path: '/v4/series/1' } });
    assert.deepStrictEqual(await tvdbFetch('series/2'), { data: { path: '/v4/series/2' } });
    assert.strictEqual(state.tvdbLoginBodies.length, 1);
    assert.deepStrictEqual(state.tvdbRequests.map((request) => request.authorization), [
      'Bearer tvdb-token-1', 'Bearer tvdb-token-1',
    ]);
    // Rotate the token server-side: the cached one now gets a 401.
    state.tvdbValidToken = 'rotated-elsewhere';
    assert.deepStrictEqual(await tvdbFetch('series/3'), { data: { path: '/v4/series/3' } });
    assert.strictEqual(state.tvdbLoginBodies.length, 2);
    assert.deepStrictEqual(state.tvdbRequests.map((request) => request.path), [
      '/v4/series/1', '/v4/series/2', '/v4/series/3', '/v4/series/3',
    ]);
    assert.strictEqual(latest(state.tvdbRequests).authorization, 'Bearer tvdb-token-2');
  });

  check('a TVDB 401 is retried exactly once, then gives up', async () => {
    await tvdbFetch('series/4');
    state.tvdbRejectAll = true;
    const { result, warnings } = await captureWarnings(() => tvdbFetch('series/5'));
    assert.strictEqual(result, null);
    assert.strictEqual(state.tvdbRequests.filter((request) => request.path === '/v4/series/5').length, 2);
    assert.deepStrictEqual(warnings, ['[anime-meta] tvdb fetch failed (status 401)']);
  });

  check('the TVDB key travels only in the login POST body', async () => {
    const sentinel = 'tvdb-sentinel-key-2c9d';
    const previous = process.env.TVDB_APIKEY;
    process.env.TVDB_APIKEY = sentinel;
    state.tvdbLoginStatus = 500;
    const { result, warnings } = await captureWarnings(() => tvdbFetch('series/6'));
    restoreEnv('TVDB_APIKEY', previous);
    assert.strictEqual(result, null);
    assert.deepStrictEqual(latest(state.tvdbLoginBodies), { apikey: sentinel });
    assert.deepStrictEqual(warnings, ['[anime-meta] tvdb login failed (status 500)']);
    for (const url of state.tvdbLoginUrls) assert.ok(!url.includes(sentinel), url);
    for (const line of warnings) assert.ok(!line.includes(sentinel), line);
    assert.strictEqual(state.tvdbRequests.length, 0);
  });

  check('provider redirects are rejected before the target is contacted', async () => {
    state.redirectLocation = `http://127.0.0.1:${redirectPort}/landed`;
    const fromTmdb = await captureWarnings(() => tmdbFindByImdb('tt0000666'));
    assert.strictEqual(fromTmdb.result, null);
    assert.deepStrictEqual(fromTmdb.warnings, ['[anime-meta] tmdb find failed']);
    const fromTvdb = await captureWarnings(() => tvdbFetch('redirect'));
    assert.strictEqual(fromTvdb.result, null);
    assert.deepStrictEqual(fromTvdb.warnings, ['[anime-meta] tvdb fetch failed']);
    assert.deepStrictEqual(state.redirectTargetHits, []);
  });

  check('Fanart artwork URLs are https-only and never carry the API key', async () => {
    const sentinel = 'fanart-sentinel-key-5d2a';
    const previous = process.env.FANART_APIKEY;
    process.env.FANART_APIKEY = sentinel;
    try {
      state.fanartLogos.set('201', [{ lang: 'en', url: `https://cdn.example/logo.png?api_key=${sentinel}` }]);
      assert.strictEqual(await findLogoByTvdbId(201), null);
      state.fanartLogos.set('202', [{ lang: 'en', url: 'http://cdn.example/logo.png' }]);
      assert.strictEqual(await findLogoByTvdbId(202), null);
      state.fanartLogos.set('203', [{ lang: 'en', url: 'https://cdn.example/logo.png' }]);
      assert.strictEqual(await findLogoByTvdbId(203), 'https://cdn.example/logo.png');
    } finally {
      restoreEnv('FANART_APIKEY', previous);
    }
  });

  check('TMDB backdrops are kind-matched and use the fixed image host', async () => {
    state.tmdbResults.set('tt2223334', {
      movie_results: [{ id: 10, title: 'Movie', release_date: '2001-01-01', backdrop_path: '/movie-backdrop.jpg' }],
      tv_results: [{ id: 11, name: 'Show', first_air_date: '2002-02-02', backdrop_path: '/tv-backdrop.jpg' }],
    });
    const series = await tmdbFindByImdb('tt2223334', { titleType: 'series' });
    assert.strictEqual(series.mediaType, 'tv');
    assert.strictEqual(series.backdrop, 'https://image.tmdb.org/t/p/w1280/tv-backdrop.jpg');
    const movie = await tmdbFindByImdb('tt2223334', { titleType: 'movie' });
    assert.strictEqual(movie.mediaType, 'movie');
    assert.strictEqual(movie.backdrop, 'https://image.tmdb.org/t/p/w1280/movie-backdrop.jpg');
    // Both selections share one cached find response.
    assert.strictEqual(state.tmdbRequests.filter((r) => r.url.startsWith('/3/find/tt2223334')).length, 1);
    // A kind with no matching result is null instead of the other kind.
    state.tmdbResults.set('tt5556667', { movie_results: [{ id: 12, title: 'Only Movie', backdrop_path: '/m.jpg' }] });
    assert.strictEqual(await tmdbFindByImdb('tt5556667', { titleType: 'series' }), null);
  });

  check('unsafe TMDB backdrop paths never become image URLs', async () => {
    const unsafe = [
      'https://evil.example/x.jpg',
      '//evil.example/x.jpg',
      '/../x.jpg',
      '/a.jpg?x=1',
      'javascript:alert(1)',
      '/x.svg',
      'x.jpg',
      '/a b.jpg',
    ];
    for (const value of unsafe) {
      state.tmdbResults.set('tt7778889', {
        movie_results: [{ id: 13, title: 'Unsafe', backdrop_path: value }],
      });
      __test.caches.tmdbFind.clear();
      const found = await tmdbFindByImdb('tt7778889', { titleType: 'movie' });
      assert.strictEqual(found.backdrop, null, value);
    }
  });

  check('TheTVDB posters are allowlisted, https and cached', async () => {
    state.tvdbSeriesImages.set('301', 'https://artworks.thetvdb.com/banners/posters/301.jpg?token=stored-secret');
    assert.strictEqual(await findTvdbPoster(301), 'https://artworks.thetvdb.com/banners/posters/301.jpg');
    assert.strictEqual(await findTvdbPoster(301), 'https://artworks.thetvdb.com/banners/posters/301.jpg');
    assert.strictEqual(state.tvdbRequests.filter((r) => r.path === '/v4/series/301').length, 1);
    state.tvdbSeriesImages.set('302', 'http://artworks.thetvdb.com/banners/posters/302.jpg');
    assert.strictEqual(await findTvdbPoster(302), null);
    state.tvdbSeriesImages.set('303', 'https://evil.example/posters/303.jpg');
    assert.strictEqual(await findTvdbPoster(303), null);
    state.tvdbSeriesImages.set('304', 'https://user:pass@artworks.thetvdb.com/posters/304.jpg');
    assert.strictEqual(await findTvdbPoster(304), null);
  });

  check('isLumiereConfigured reports only a validated base', async () => {
    const previous = process.env.LUMIERE_API_BASE;
    try {
      delete process.env.LUMIERE_API_BASE;
      settings.remove('lumiere:apiBase');
      assert.strictEqual(isLumiereConfigured(), false);
      settings.set('lumiere:apiBase', 'ftp://not-http');
      assert.strictEqual(isLumiereConfigured(), false);
      settings.set('lumiere:apiBase', 'http://127.0.0.1:9999/base');
      assert.strictEqual(isLumiereConfigured(), true);
      process.env.LUMIERE_API_BASE = 'not a url';
      assert.strictEqual(isLumiereConfigured(), true);
      settings.remove('lumiere:apiBase');
      assert.strictEqual(isLumiereConfigured(), false);
      process.env.LUMIERE_API_BASE = 'https://lumiere.example';
      assert.strictEqual(isLumiereConfigured(), true);
    } finally {
      settings.remove('lumiere:apiBase');
      restoreEnv('LUMIERE_API_BASE', previous);
    }
  });

  async function withLumiereEnv(value, fn) {
    const previous = process.env.LUMIERE_API_BASE;
    if (value === undefined) delete process.env.LUMIERE_API_BASE;
    else process.env.LUMIERE_API_BASE = value;
    try {
      return await fn();
    } finally {
      restoreEnv('LUMIERE_API_BASE', previous);
    }
  }

  check('a stored Lumiere base overrides the environment at call time', async () => {
    await withLumiereEnv(`http://127.0.0.1:${lumiereEnvPort}`, async () => {
      settings.set('lumiere:apiBase', `http://127.0.0.1:${lumiereStoredPort}/stored`);
      assert.strictEqual(await findImdbIdByTitle('Stored Base Title', 2000), null);
      assert.strictEqual(await findImdbIdByTitle('Shared Cache Title', 2000), null);
      assert.deepStrictEqual(
        lumiereStoredHits.map((hit) => [hit.path, hit.query]),
        [['/stored/search', 'Stored Base Title'], ['/stored/search', 'Shared Cache Title']]
      );
      assert.deepStrictEqual(lumiereEnvHits, []);
      // Removing the stored value takes effect at once, even for a title
      // already cached (negative) under the old base.
      settings.remove('lumiere:apiBase');
      await findImdbIdByTitle('Env Base Title', 2000);
      await findImdbIdByTitle('Shared Cache Title', 2000);
      assert.deepStrictEqual(lumiereEnvHits.map((hit) => hit.query), ['Env Base Title', 'Shared Cache Title']);
    });
  });

  check('an invalid stored Lumiere base falls back to the environment', async () => {
    await withLumiereEnv(`http://127.0.0.1:${lumiereEnvPort}`, async () => {
      const invalid = ['not a url', 'ftp://127.0.0.1/stored'];
      for (const [index, value] of invalid.entries()) {
        settings.set('lumiere:apiBase', value);
        const title = `Invalid Base ${index}`;
        assert.strictEqual(await findImdbIdByTitle(title, 2000), null);
        assert.strictEqual(latest(lumiereEnvHits).query, title);
      }
      // A base with embedded credentials is rejected too: the userinfo must
      // never be forwarded to the request URL.
      settings.set('lumiere:apiBase', 'http://user:stored-secret@127.0.0.1:1/stored');
      assert.strictEqual(await findImdbIdByTitle('Credentialed Base', 2000), null);
      assert.strictEqual(latest(lumiereEnvHits).query, 'Credentialed Base');
      for (const hit of lumiereEnvHits) assert.ok(!hit.url.includes('stored-secret'), hit.url);
      settings.remove('lumiere:apiBase');
    });
  });

  check('a Lumiere base query string is never forwarded', async () => {
    await withLumiereEnv(undefined, async () => {
      settings.set('lumiere:apiBase', `http://127.0.0.1:${lumiereStoredPort}/stored?token=stored-secret`);
      assert.strictEqual(await findImdbIdByTitle('Query Base Title', 2000), null);
      const hit = latest(lumiereStoredHits);
      assert.strictEqual(hit.path, '/stored/search');
      assert.ok(!hit.url.includes('stored-secret'), hit.url);
      settings.remove('lumiere:apiBase');
    });
  });

  check('no Lumiere base anywhere means no search', async () => {
    await withLumiereEnv(undefined, async () => {
      settings.remove('lumiere:apiBase');
      assert.strictEqual(await findImdbIdByTitle('Nowhere Title', 2000), null);
      assert.deepStrictEqual([...lumiereStoredHits, ...lumiereEnvHits], []);
    });
  });

  try {
    for (const { name, fn } of checks) {
      reset();
      await fn();
      console.log(`ok - ${name}`);
    }
  } finally {
    for (const srv of [fanart, tmdb, tvdb, lumiereStored, lumiereEnv, redirectTarget]) srv.close();
    try { db.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log('external.providers.test.js: OK');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});