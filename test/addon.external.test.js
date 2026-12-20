const http = require('node:http');
const assert = require('node:assert');

// Provider credentials resolve through the settings store (SQLite) lazily:
// without an isolated DB this test would open the repo's live data/cache.db,
// where a stored key would override the environment values asserted below.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-external-'));
process.env.DB_PATH = ':memory:';
process.env.ANIME_META_DATA_DIR = tmpDir;
delete process.env.YOMI_SECRET_KEY;
process.on('exit', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// Focused tests for src/addon/external.js: TTL caching surface, single-flight,
// negative caching, safer Lumiere matching and bounded/complete Kitsu episode
// fetching. Runs against fake local upstreams; no network.

const inflight = { active: new Set(), max: 0 };
const state = {
  kitsuRequests: [],
  kitsuCatalogSearches: [],
  kitsuCatalogEntries: [],
  yunaRequests: [],
  anilistRequests: [],
  lumiereQueries: [],
  fanartRequests: [],
  fanartUrls: [],
  fanartHeaders: [],
  fanartStatus: new Map(),
  redirectTargetHits: [],
  redirectLocation: '',
  kitsuMappings: new Map(),
  kitsuEpisodes: new Map(),
  kitsuSearch: [],
  mappingDelayMs: 0,
  yunaRelations: new Map(),
  anilistMal: new Map(),
  anilistMedia: [],
  lumiereItems: new Map(),
  fanartLogos: new Map(),
};

function json(status, body) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

const kitsu = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  let m = /^\/api\/edge\/anime\/(\d+)\/mappings$/.exec(p);
  if (m) {
    const id = m[1];
    state.kitsuRequests.push({ kind: 'mappings', id });
    if (id === '666') {
      res.writeHead(302, { location: state.redirectLocation });
      res.end();
      return;
    }
    const entry = state.kitsuMappings.get(id);
    const send = () => {
      if (!entry) return json(404, { error: 'nf' })(req, res);
      return json(200, { data: entry.map((attributes) => ({ attributes })) })(req, res);
    };
    return state.mappingDelayMs ? setTimeout(send, state.mappingDelayMs) : send();
  }
  m = /^\/api\/edge\/anime\/(\d+)\/episodes$/.exec(p);
  if (m) {
    const id = m[1];
    const offset = Number(url.searchParams.get('page[offset]') || 0);
    state.kitsuRequests.push({ kind: 'episodes', id, offset });
    const cfg = state.kitsuEpisodes.get(id);
    if (!cfg) return json(404, { error: 'nf' })(req, res);
    // Track live upstream requests so tests can assert the concurrency bound.
    const token = Symbol('episode');
    inflight.active.add(token);
    inflight.max = Math.max(inflight.max, inflight.active.size);
    const delay = (cfg.delayOffsets && cfg.delayOffsets.get(offset)) || cfg.delay || 0;
    const send = () => {
      inflight.active.delete(token);
      const data = [];
      for (let i = offset; i < Math.min(offset + 20, cfg.total); i++) {
        data.push({
          id: String(i + 1),
          attributes: { number: i + 1, seasonNumber: 1, canonicalTitle: `Episode ${i + 1}` },
        });
      }
      const payload = { data };
      if (cfg.withCount !== false) payload.meta = { count: cfg.total };
      return json(200, payload)(req, res);
    };
    return delay ? setTimeout(send, delay) : send();
  }
  if (p === '/api/edge/anime') {
    state.kitsuRequests.push({ kind: 'search' });
    return json(200, { data: state.kitsuSearch.map((id) => ({ id: String(id) })) })(req, res);
  }
  if (p === '/api/edge/trending/anime') {
    state.kitsuRequests.push({ kind: 'catalog' });
    state.kitsuCatalogSearches.push({
      search: url.search,
      nsfw: url.searchParams.get('filter[nsfw]'),
    });
    const entries = state.kitsuCatalogEntries.length
      ? state.kitsuCatalogEntries
      : [{ id: '7', attributes: { canonicalTitle: 'Trending Show', averageRating: '80.0' } }];
    return json(200, { data: entries })(req, res);
  }
  return json(404, { error: 'nf' })(req, res);
});

const yuna = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  state.yunaRequests.push(url.search);
  const key = `${url.searchParams.get('source')}:${url.searchParams.get('id')}`;
  return json(200, state.yunaRelations.get(key) || {})(req, res);
});

const anilist = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
    state.anilistRequests.push(parsed);
    if (String(parsed.query || '').includes('Page(')) {
      return json(200, { data: { Page: { media: state.anilistMedia } } })(req, res);
    }
    const id = parsed.variables && parsed.variables.id;
    return json(200, { data: { Media: { idMal: state.anilistMal.get(String(id)) ?? null } } })(req, res);
  });
});

const lumiere = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/search') return json(404, { error: 'nf' })(req, res);
  const query = url.searchParams.get('query') || '';
  state.lumiereQueries.push(query);
  if (query === 'Redirect Me') {
    res.writeHead(302, { location: state.redirectLocation });
    res.end();
    return;
  }
  return json(200, { items: state.lumiereItems.get(query) || [] })(req, res);
});

const fanart = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const m = /^\/v3\/tv\/(\d+)$/.exec(url.pathname);
  if (!m) return json(404, { error: 'nf' })(req, res);
  state.fanartRequests.push(m[1]);
  state.fanartUrls.push(req.url);
  state.fanartHeaders.push(req.headers['api-key'] || null);
  if (m[1] === '888') {
    res.writeHead(302, { location: state.redirectLocation });
    res.end();
    return;
  }
  const status = state.fanartStatus.get(m[1]);
  if (status) return json(status, { error: 'status' })(req, res);
  const logos = state.fanartLogos.get(m[1]) || [];
  return json(200, { clearlogo: logos })(req, res);
});

const redirectTarget = http.createServer((req, res) => {
  state.redirectTargetHits.push(req.url);
  json(200, { data: [] })(req, res);
});

(async () => {
  const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  const [kitsuPort, yunaPort, anilistPort, lumierePort, fanartPort, redirectPort] = [
    await listen(kitsu), await listen(yuna), await listen(anilist), await listen(lumiere), await listen(fanart),
    await listen(redirectTarget),
  ];
  process.env.KITSU_BASE_URL = `http://127.0.0.1:${kitsuPort}/api/edge`;
  process.env.YUNA_BASE_URL = `http://127.0.0.1:${yunaPort}/api/v2`;
  process.env.ANILIST_URL = `http://127.0.0.1:${anilistPort}/graphql`;
  process.env.LUMIERE_API_BASE = `http://127.0.0.1:${lumierePort}`;
  process.env.FANART_API_BASE = `http://127.0.0.1:${fanartPort}/v3`;
  process.env.FANART_APIKEY = 'test-key';
  process.env.KITSU_EPISODE_DEADLINE_MS = '400';
  const EPISODE_CONCURRENCY = 2;
  process.env.KITSU_EPISODE_CONCURRENCY = String(EPISODE_CONCURRENCY);
  // Raised from 3 so the known-count scheduler can be exercised past one wave.
  process.env.KITSU_EPISODE_MAX_PAGES = '10';

  const {
    getMappings, getAnilistMalId, getEpisodes, getEpisodeData, findImdbIdByTitle,
    findLogoByTvdbId, extractEpisodeData, getKitsuCatalog, getAnilistCatalog, __test,
  } = require('../src/addon/external');

  function reset() {
    __test.resetCaches();
    state.kitsuRequests = [];
    state.kitsuCatalogSearches = [];
    state.yunaRequests = [];
    state.anilistRequests = [];
    state.lumiereQueries = [];
    state.fanartRequests = [];
    state.fanartUrls = [];
    state.fanartHeaders = [];
    state.redirectTargetHits = [];
    state.mappingDelayMs = 0;
    inflight.active.clear();
    inflight.max = 0;
  }
  const kitsuCount = (kind, id) =>
    state.kitsuRequests.filter((r) => r.kind === kind && (id === undefined || r.id === id)).length;

  const checks = [];
  const check = (name, fn) => checks.push({ name, fn });

  check('Kitsu mappings are cached after one request', async () => {
    state.kitsuMappings.set('10', [{ externalSite: 'myanimelist/anime', externalId: '100' }]);
    const first = await getMappings(10);
    const second = await getMappings(10);
    assert.deepStrictEqual(first, { malId: 100, anilistId: null, anidbId: null });
    assert.deepStrictEqual(second, first);
    assert.strictEqual(kitsuCount('mappings', '10'), 1);
  });

  check('concurrent lookups share one request (single-flight)', async () => {
    state.kitsuMappings.set('11', [{ externalSite: 'myanimelist/anime', externalId: '111' }]);
    state.mappingDelayMs = 80;
    const [a, b] = await Promise.all([getMappings(11), getMappings(11)]);
    assert.strictEqual(a.malId, 111);
    assert.strictEqual(b.malId, 111);
    assert.strictEqual(kitsuCount('mappings', '11'), 1);
  });

  check('failed lookups are not cached', async () => {
    assert.strictEqual(await getMappings(999), null);
    assert.strictEqual(await getMappings(999), null);
    assert.strictEqual(kitsuCount('mappings', '999'), 2);
  });

  check('AniList idMal lookups are cached', async () => {
    state.anilistMal.set('5', 55);
    assert.strictEqual(await getAnilistMalId(5), 55);
    assert.strictEqual(await getAnilistMalId(5), 55);
    assert.strictEqual(state.anilistRequests.length, 1);
  });

  check('Lumiere negative results are cached until the entry is dropped', async () => {
    assert.strictEqual(await findImdbIdByTitle('Nothing Here', 2000), null);
    assert.strictEqual(await findImdbIdByTitle('Nothing Here', 2000), null);
    assert.deepStrictEqual(state.lumiereQueries, ['Nothing Here']);
    __test.caches.lumiere.clear();
    assert.strictEqual(await findImdbIdByTitle('Nothing Here', 2000), null);
    assert.strictEqual(state.lumiereQueries.length, 2);
  });

  check('Lumiere falls back to alternate titles', async () => {
    state.lumiereItems.set('Alternate Primary', []);
    state.lumiereItems.set('Alternate Name', [
      { tconst: 'tt1000001', titleType: 'tvSeries', startYear: 2010, primaryTitle: 'Alternate Name' },
    ]);
    const id = await findImdbIdByTitle('Alternate Primary', 2010, {
      alternateTitles: ['Alternate Name'],
      titleType: 'series',
    });
    assert.strictEqual(id, 'tt1000001');
    assert.deepStrictEqual(state.lumiereQueries, ['Alternate Primary', 'Alternate Name']);
  });

  check('Lumiere prefers the title type the caller expects', async () => {
    state.lumiereItems.set('Type Test', [
      { tconst: 'tt2000001', titleType: 'movie', startYear: 2010, primaryTitle: 'Type Test' },
      { tconst: 'tt2000002', titleType: 'tvSeries', startYear: 2010, primaryTitle: 'Type Test' },
    ]);
    assert.strictEqual(await findImdbIdByTitle('Type Test', 2010, { titleType: 'series' }), 'tt2000002');
    assert.strictEqual(await findImdbIdByTitle('Type Test', 2010, { titleType: 'movie' }), 'tt2000001');
    // No candidate of the wanted type: reject instead of returning the wrong kind.
    state.lumiereItems.set('Only Movie', [
      { tconst: 'tt2000003', titleType: 'movie', startYear: 2010, primaryTitle: 'Only Movie' },
    ]);
    assert.strictEqual(await findImdbIdByTitle('Only Movie', 2010, { titleType: 'series' }), null);
  });

  check('Lumiere rejects a title whose year does not match', async () => {
    state.lumiereItems.set('Year Test', [
      { tconst: 'tt3000001', titleType: 'tvSeries', startYear: 2020, primaryTitle: 'Year Test' },
    ]);
    assert.strictEqual(await findImdbIdByTitle('Year Test', 1999, { titleType: 'series' }), null);
    // Within one year is accepted (anime seasons often list a different year).
    assert.strictEqual(await findImdbIdByTitle('Year Test', 2021, { titleType: 'series' }), 'tt3000001');
  });

  check('Lumiere never guesses between ambiguous candidates', async () => {
    state.lumiereItems.set('Twin Title', [
      { tconst: 'tt4000001', titleType: 'tvSeries', startYear: null, primaryTitle: 'Twin Title' },
      { tconst: 'tt4000002', titleType: 'tvSeries', startYear: null, primaryTitle: 'Twin Title' },
    ]);
    assert.strictEqual(await findImdbIdByTitle('Twin Title', null, { titleType: 'series' }), null);
  });

  check('long Kitsu episode lists are fetched completely and cached', async () => {
    state.kitsuEpisodes.set('20', { total: 45 });
    const episodes = await getEpisodes(20);
    assert.strictEqual(episodes.length, 45);
    assert.strictEqual(new Set(episodes.map((e) => e.id)).size, 45);
    assert.strictEqual((await getEpisodes(20)).length, 45);
    assert.strictEqual(kitsuCount('episodes', '20'), 3); // offsets 0, 20, 40
  });

  check('concurrent episode requests share page fetches', async () => {
    state.kitsuEpisodes.set('23', { total: 25 });
    const [a, b] = await Promise.all([getEpisodes(23), getEpisodes(23)]);
    assert.strictEqual(a.length, 25);
    assert.strictEqual(b.length, 25);
    assert.strictEqual(kitsuCount('episodes', '23'), 2); // offsets 0 and 20
  });

  check('a known large episode count never exceeds the concurrency bound', async () => {
    state.kitsuEpisodes.set('26', { total: 200, delay: 25 });
    const episodes = await getEpisodes(26);
    assert.strictEqual(episodes.length, 200);
    assert.strictEqual(new Set(episodes.map((e) => e.id)).size, 200);
    assert.ok(
      inflight.max <= EPISODE_CONCURRENCY,
      `max concurrent episode requests was ${inflight.max}`
    );
    // Prove the probe observes overlap at all, or the bound above is vacuous.
    assert.ok(inflight.max > 1, 'the fake upstream never saw overlapping requests');
  });

  check('an over-cap episode list falls back instead of truncating', async () => {
    state.kitsuEpisodes.set('21', { total: 201 }); // 10 pages max => 200 episodes
    assert.deepStrictEqual(await getEpisodes(21), []);
    assert.strictEqual(__test.caches.episodes.has('21'), false);
  });

  check('the episode deadline aborts and falls back', async () => {
    state.kitsuEpisodes.set('22', { total: 45, delayOffsets: new Map([[20, 800]]) });
    const started = Date.now();
    assert.deepStrictEqual(await getEpisodes(22), []);
    assert.ok(Date.now() - started < 700, 'must abort near the 400ms deadline');
    assert.strictEqual(__test.caches.episodes.has('22'), false);
  });

  check('extractEpisodeData normalizes, dedupes and orders episodes', () => {
    const data = extractEpisodeData([
      { id: '2', attributes: { number: 2, seasonNumber: 1, canonicalTitle: 'Second', airdate: '2020-04-08', thumbnail: { original: 'x2.jpg' }, synopsis: 'two', length: 24 } },
      { id: '1', attributes: { number: 1, seasonNumber: 1, titles: { en_us: 'First En' } } },
      { id: '1', attributes: { number: 1 } },
      { id: '3', attributes: { number: 0 } },
      { attributes: { number: '4', seasonNumber: 2 } },
      { attributes: { number: null } },
    ]);
    assert.deepStrictEqual(data.map((d) => [d.season, d.number]), [[1, 0], [1, 1], [1, 2], [2, 4]]);
    assert.strictEqual(data[1].title, 'First En');
    assert.strictEqual(data[2].thumbnail, 'x2.jpg');
    assert.strictEqual(data[2].airdate, '2020-04-08');
    assert.strictEqual(data[2].overview, 'two');
    assert.strictEqual(data[2].runtime, 24);
  });

  check('getEpisodeData extracts from the cached episode list', async () => {
    state.kitsuEpisodes.set('24', { total: 2 });
    const data = await getEpisodeData(24);
    assert.deepStrictEqual(data.map((d) => d.number), [1, 2]);
    assert.strictEqual(data[0].title, 'Episode 1');
    await getEpisodeData(24);
    assert.strictEqual(kitsuCount('episodes', '24'), 1);
  });

  check('logo lookups cache hits and misses', async () => {
    state.fanartLogos.set('99', [{ lang: 'en', url: 'https://cdn.example/logo.png' }]);
    assert.strictEqual(await findLogoByTvdbId(99), 'https://cdn.example/logo.png');
    assert.strictEqual(await findLogoByTvdbId(99), 'https://cdn.example/logo.png');
    assert.strictEqual(state.fanartRequests.filter((id) => id === '99').length, 1);
    state.fanartLogos.set('100', []);
    assert.strictEqual(await findLogoByTvdbId(100), null);
    assert.strictEqual(await findLogoByTvdbId(100), null);
    assert.strictEqual(state.fanartRequests.filter((id) => id === '100').length, 1);
  });

  check('Kitsu catalog keeps separate SFW caches and exposes alternate titles', async () => {
    state.kitsuCatalogEntries = [
      {
        id: '7',
        attributes: {
          canonicalTitle: 'Safe Show',
          titles: { en: 'Safe Show', en_jp: 'Anzen', ja_jp: '安全' },
          abbreviatedTitles: ['SS'],
          nsfw: false,
          averageRating: '80.0',
        },
      },
      { id: '8', attributes: { canonicalTitle: 'Adult Show', nsfw: true } },
      { id: '9', attributes: { canonicalTitle: 'R18 Show', ageRating: 'R18' } },
    ];
    const all = await getKitsuCatalog('trending', 1);
    assert.deepStrictEqual(all.map((entry) => entry.kitsuId), [7, 8, 9]);
    const sfw = await getKitsuCatalog('trending', 1, true);
    // The fake provider ignores filter[nsfw]; attributes must drop adult entries.
    assert.deepStrictEqual(sfw.map((entry) => entry.kitsuId), [7]);
    assert.deepStrictEqual(sfw[0].titles, { en: 'Safe Show', en_jp: 'Anzen', ja_jp: '安全' });
    assert.deepStrictEqual(sfw[0].abbreviatedTitles, ['SS']);
    assert.strictEqual(state.kitsuCatalogSearches[0].nsfw, null);
    assert.strictEqual(state.kitsuCatalogSearches[1].nsfw, 'false');
    const requests = state.kitsuCatalogSearches.length;
    await getKitsuCatalog('trending', 1);
    await getKitsuCatalog('trending', 1, true);
    assert.strictEqual(state.kitsuCatalogSearches.length, requests);
  });

  check('AniList catalog applies and validates SFW with separate caches', async () => {
    state.anilistMedia = [
      { idMal: 1, isAdult: false, title: { english: 'Safe' } },
      { idMal: 2, isAdult: true, title: { english: 'Adult' } },
    ];
    const all = await getAnilistCatalog('TRENDING_DESC', 1);
    assert.deepStrictEqual(all.map((media) => media.idMal), [1, 2]);
    assert.ok(!String(state.anilistRequests[0].query).includes('isAdult: false'));
    const sfw = await getAnilistCatalog('TRENDING_DESC', 1, true);
    // The fake provider ignores the filter; attributes must still drop the adult entry.
    assert.deepStrictEqual(sfw.map((media) => media.idMal), [1]);
    assert.ok(String(state.anilistRequests[1].query).includes('isAdult: false'));
    const requests = state.anilistRequests.length;
    await getAnilistCatalog('TRENDING_DESC', 1);
    await getAnilistCatalog('TRENDING_DESC', 1, true);
    assert.strictEqual(state.anilistRequests.length, requests);
  });

  check('the page cap holds even when Kitsu sends no episode count', async () => {
    state.kitsuEpisodes.set('25', { total: 100, withCount: false });
    assert.deepStrictEqual(await getEpisodes(25), []);
    assert.strictEqual(kitsuCount('episodes', '25'), 7); // page 0 + waves of 2 until the empty page
    assert.strictEqual(__test.caches.episodes.has('25'), false);
  });

  check('a provider redirect is rejected before the target is contacted', async () => {
    state.redirectLocation = `http://127.0.0.1:${redirectPort}/landed`;
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let mappings;
    try {
      mappings = await getMappings(666);
    } finally {
      console.warn = originalWarn;
    }
    assert.strictEqual(mappings, null);
    assert.deepStrictEqual(state.redirectTargetHits, []);
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0], '[anime-meta] kitsu mappings failed');
  });

  check('the Fanart key goes in a header and never reaches URLs or logs', async () => {
    const sentinel = 'fanart-sentinel-key-9f3c';
    const previous = process.env.FANART_APIKEY;
    process.env.FANART_APIKEY = sentinel;
    state.fanartStatus.set('77', 500); // force the warning path
    const logs = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args) => logs.push(args.join(' '));
    console.log = (...args) => logs.push(args.join(' '));
    try {
      assert.strictEqual(await findLogoByTvdbId(77), null);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
      if (previous === undefined) delete process.env.FANART_APIKEY;
      else process.env.FANART_APIKEY = previous;
    }
    assert.ok(logs.length > 0, 'the 500 must surface a warning');
    for (const line of logs) assert.ok(!line.includes(sentinel), line);
    assert.ok(state.fanartUrls.length > 0);
    for (const url of state.fanartUrls) assert.ok(!url.includes(sentinel), url);
    assert.deepStrictEqual(state.fanartHeaders, [sentinel]);
  });

  check('the Lumiere base is read at call time', async () => {
    const previous = process.env.LUMIERE_API_BASE;
    process.env.LUMIERE_API_BASE = '';
    try {
      assert.strictEqual(await findImdbIdByTitle('Call Time Title', 2000), null);
      assert.deepStrictEqual(state.lumiereQueries, []);
    } finally {
      process.env.LUMIERE_API_BASE = previous;
    }
  });

  check('a Fanart redirect is rejected before the target is contacted', async () => {
    state.redirectLocation = `http://127.0.0.1:${redirectPort}/landed`;
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let logo;
    try {
      logo = await findLogoByTvdbId(888);
    } finally {
      console.warn = originalWarn;
    }
    assert.strictEqual(logo, null);
    assert.deepStrictEqual(state.redirectTargetHits, []);
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0], '[anime-meta] fanart logo failed');
  });

  check('a Lumiere redirect is rejected before the target is contacted', async () => {
    state.redirectLocation = `http://127.0.0.1:${redirectPort}/landed`;
    assert.strictEqual(await findImdbIdByTitle('Redirect Me', 2000), null);
    assert.ok(state.lumiereQueries.includes('Redirect Me'));
    assert.deepStrictEqual(state.redirectTargetHits, []);
  });

  check('fanart 404 is cached negative while server errors retry', async () => {
    state.fanartStatus.set('101', 404);
    assert.strictEqual(await findLogoByTvdbId(101), null);
    assert.strictEqual(await findLogoByTvdbId(101), null);
    assert.strictEqual(state.fanartRequests.filter((id) => id === '101').length, 1);
    state.fanartStatus.set('102', 500);
    assert.strictEqual(await findLogoByTvdbId(102), null);
    assert.strictEqual(await findLogoByTvdbId(102), null);
    assert.strictEqual(state.fanartRequests.filter((id) => id === '102').length, 2);
  });

  for (const { name, fn } of checks) {
    reset();
    await fn();
    console.log(`ok - ${name}`);
  }

  for (const srv of [kitsu, yuna, anilist, lumiere, fanart, redirectTarget]) srv.close();
  console.log('external.test.js: OK');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
