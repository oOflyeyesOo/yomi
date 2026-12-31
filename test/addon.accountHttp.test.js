// End-to-end account catalogs over the real addon HTTP surface.
//
// Linked accounts are created through the real accounts store into an
// on-disk SQLite database (OAuth tokens encrypted by src/lib/secrets.js),
// configured manifest tokens carry only the opaque handle, and catalog
// requests through Express run the real provider-list normalization - with
// the three provider APIs mocked in process and the Yomi /v4 upstream served
// by a local fake. Nothing here touches the network.

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-account-http-'));
// An aborted run never reaches after(): remove only this run's directory.
process.on('exit', () => {
  if (!path.basename(tmpDir).startsWith('yomi-account-http-')) return;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const ADMIN_TOKEN = 'account-http-admin-SENTINEL-1';
const ANILIST_ACCESS = 'anilist-access-SENTINEL-2';
const ANILIST_REFRESH = 'anilist-refresh-SENTINEL-3';
const SIMKL_ACCESS = 'simkl-access-SENTINEL-4';
const TRAKT_ACCESS = 'trakt-access-SENTINEL-5';
const TRAKT_REFRESH = 'trakt-refresh-SENTINEL-6';
const BROKEN_ACCESS = 'broken-access-SENTINEL-7';
const REVOKED_ACCESS = 'revoked-access-SENTINEL-8';
const SECRETS = [
  ADMIN_TOKEN,
  ANILIST_ACCESS,
  ANILIST_REFRESH,
  SIMKL_ACCESS,
  TRAKT_ACCESS,
  TRAKT_REFRESH,
  BROKEN_ACCESS,
  REVOKED_ACCESS,
];

process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
process['env'].ADMIN_TOKEN = ADMIN_TOKEN;
process['env'].TRAKT_CLIENT_ID = 'trakt-client-SENTINEL';
process['env'].RATE_LIMIT_PER_MIN = '0';
process['env'].ANIME_META_REFRESH_DISABLED = 'true';
process['env'].CACHE_PRUNE_INTERVAL_MS = '0';
process['env'].INDEXER_ENABLED = 'false';
delete process['env'].YOMI_SECRET_KEY;
delete process['env'].YOMI_PUBLIC_URL;

const ACCOUNT_CATALOGS = [
  'yomi-acct-watching',
  'yomi-acct-plan',
  'yomi-acct-completed',
  'yomi-acct-hold',
  'yomi-acct-dropped',
];

// ---- Fixtures -------------------------------------------------------------

function fullEntry(malId) {
  return {
    mal_id: malId,
    title: `Romaji ${malId}`,
    title_english: `Enriched ${malId}`,
    images: {
      jpg: { image_url: `https://cdn.example/${malId}-s.jpg`, large_image_url: `https://cdn.example/${malId}.jpg` },
    },
    type: 'TV',
    episodes: 12,
    score: 7.5,
    year: 2000,
    genres: [{ name: 'Action' }],
  };
}

function anilistItem(media, progress = 0) {
  return { progress, media };
}

// Real AniList MediaListCollection shapes: watching has 130 MAL-linked
// entries for deep pagination, plan carries the fallback cases.
const anilistLists = {
  watching: Array.from({ length: 130 }, (_, index) =>
    anilistItem({
      id: 1000 + index,
      idMal: index + 1,
      title: { english: `AniList ${index + 1}` },
      coverImage: { large: `https://img.example/${index + 1}.jpg` },
      episodes: 12,
      seasonYear: 2000,
      startDate: { year: null },
    })
  ),
  plan: [
    anilistItem({
      id: 9001,
      idMal: null,
      title: { english: 'No MAL Entry' },
      coverImage: { large: 'https://img.example/9001.jpg' },
      seasonYear: 2021,
      startDate: { year: 2020 },
    }),
    anilistItem({ id: 9002, idMal: 5, title: { romaji: 'Unenriched Five' }, coverImage: null, seasonYear: null, startDate: { year: null } }),
    anilistItem({ id: 9003, idMal: 200, title: { english: 'Enriched Two Hundred' }, coverImage: { medium: 'https://img.example/200m.jpg' }, seasonYear: null, startDate: { year: 1999 } }),
    anilistItem(null),
  ],
};

// Real Simkl all-items shapes: ids live under show.ids.
const simklLists = {
  watching: [
    { watched_episodes_count: 3, total_episodes_count: 12, show: { title: 'Simkl Enriched', year: 2016, ids: { mal: 300, anilist: 77, kitsu: 1234 } } },
    { show: { title: 'Simkl AniList Only', poster: '11/abc', ids: { anilist: 77 } } },
    { show: { title: 'Simkl IMDb Only', ids: { imdb: 'tt777' } } },
    { show: { title: 'Simkl Kitsu Only', ids: { kitsu: 1234 } } },
    { movie: null },
  ],
};

// Real Trakt shapes: watchlist items wrap show, watched items carry seasons.
const traktLists = {
  plan: [
    {
      show: {
        title: 'Trakt Show',
        year: 2020,
        ids: { trakt: 1, imdb: 'tt1234567' },
        images: { poster: { full: 'https://walter.example/p.jpg', thumb: 'https://walter.example/t.jpg' } },
      },
    },
    { show: { title: 'Trakt No Ids', year: 2019, ids: {} } },
  ],
  watched: [
    {
      show: { title: 'Trakt Finished', year: 2020, aired_episodes: 2, ids: { imdb: 'tt100' } },
      seasons: [{ episodes: [{ plays: 1 }, { plays: 1 }] }],
    },
    {
      show: { title: 'Trakt Ongoing', year: 2021, aired_episodes: 12, ids: { imdb: 'tt200' } },
      seasons: [{ episodes: [{ plays: 1 }] }],
    },
  ],
};

// ---- Local fake Yomi /v4 upstream -----------------------------------------

const upstreamSeen = { full: [] };

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const recommendations = /^\/v4\/anime\/(\d+)\/recommendations$/.exec(url.pathname);
  if (recommendations) {
    const seed = Number(recommendations[1]);
    if (seed === 3) return send(503, {});
    return send(200, { data: [
      { entry: { mal_id: 1, title: 'Watching' }, votes: 100 },
      { entry: { mal_id: 500 + seed, title: 'Single' }, votes: 50 },
      { entry: { mal_id: 800, title: 'Common' }, votes: 3 },
    ] });
  }
  const full = /^\/v4\/anime\/(\d+)\/full$/.exec(url.pathname);
  if (full) {
    const malId = Number(full[1]);
    upstreamSeen.full.push(malId);
    if (malId === 5) return send(404, { error: 'not found' });
    return send(200, { data: fullEntry(malId) });
  }
  return send(404, { error: 'not found' });
});

// ---- Mocked provider network ----------------------------------------------

let realFetch = null;
let providerMode = 'ok';
let base = '';
let upstreamBase = '';
const providerCalls = [];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// The failure switch every provider honours; null means "serve the fixture".
function forcedFailure() {
  if (providerMode === 'network') throw new Error('socket hang up');
  if (providerMode === 'unauthorized') return jsonResponse({ error: 'unauthorized' }, 401);
  if (providerMode === 'rate_limited') return jsonResponse({ error: 'rate limited' }, 429);
  if (providerMode === 'server_error') return jsonResponse({ error: 'upstream exploded' }, 500);
  if (providerMode === 'graphql_error') return jsonResponse({ errors: [{ message: 'invalid token SENTINEL' }] });
  if (providerMode === 'bad_json') return new Response('not json', { status: 200 });
  return null;
}

function recordCall(provider, url, options) {
  const call = { provider, url, headers: options.headers || {}, body: null };
  if (typeof options.body === 'string') {
    try { call.body = JSON.parse(options.body); } catch { call.body = options.body; }
  }
  providerCalls.push(call);
  return call;
}

// Only the three provider hosts are mocked; the addon and its fake Yomi
// upstream stay on loopback. Anything else is a network leak and fails.
async function offlineFetch(input, options = {}) {
  const url = String(input);
  if (url.startsWith('https://graphql.anilist.co')) {
    const call = recordCall('anilist', url, options);
    const forced = forcedFailure();
    if (forced) return forced;
    const query = call.body && typeof call.body.query === 'string' ? call.body.query : '';
    if (query.includes('Viewer')) return jsonResponse({ data: { Viewer: { id: 42 } } });
    const status = call.body && call.body.variables ? call.body.variables.status : null;
    const entries = status === 'CURRENT' ? anilistLists.watching : status === 'PLANNING' ? anilistLists.plan : [];
    return jsonResponse({ data: { MediaListCollection: { lists: [{ entries }] } } });
  }
  if (url.startsWith('https://api.simkl.com/')) {
    recordCall('simkl', url, options);
    const forced = forcedFailure();
    if (forced) return forced;
    const status = url.split('/anime/')[1] ? url.split('/anime/')[1].split('?')[0] : '';
    return jsonResponse({ anime: simklLists[status] || [] });
  }
  if (url.startsWith('https://api.trakt.tv/')) {
    recordCall('trakt', url, options);
    const forced = forcedFailure();
    if (forced) return forced;
    if (url.includes('/sync/watchlist/shows')) return jsonResponse(traktLists.plan);
    if (url.includes('/sync/watched/shows')) return jsonResponse(traktLists.watched);
    return jsonResponse([], 404);
  }
  if (realFetch && (url.startsWith(base) || url.startsWith(upstreamBase))) {
    return realFetch.call(globalThis, input, options);
  }
  throw new Error(`unexpected network access in an offline test: ${url}`);
}

// ---- Lifecycle ------------------------------------------------------------

let server;
let db;
let accounts;
let secrets;
let encodePreferences;
let decodePreferences;
let app;
let port;
const handles = {};
const tokens = {};
const seenResponses = [];

function listen(srv) {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
}

function linkAccount(provider, accessToken, refreshToken, accountId = `acct-${provider}`) {
  const { handle } = accounts.createPending({ provider });
  accounts.upsertLinked(handle, {
    provider,
    accessToken,
    refreshToken,
    accountId,
    label: `${provider} test`,
    tokenType: 'Bearer',
  });
  return handle;
}

before(async () => {
  const upstreamPort = await listen(upstream);
  upstreamBase = `http://127.0.0.1:${upstreamPort}`;
  process['env'].YOMI_BASE_URL = `${upstreamBase}/v4`;

  db = require('../src/db');
  accounts = require('../src/accounts');
  secrets = require('../src/lib/secrets');
  ({ encodePreferences, decodePreferences } = require('../src/addon/preferences'));
  app = require('../src/server');

  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;

  realFetch = globalThis.fetch;
  globalThis.fetch = offlineFetch;

  handles.anilist = linkAccount('anilist', ANILIST_ACCESS, ANILIST_REFRESH, '42');
  handles.simkl = linkAccount('simkl', SIMKL_ACCESS);
  handles.trakt = linkAccount('trakt', TRAKT_ACCESS, TRAKT_REFRESH);
  handles.broken = linkAccount('anilist', BROKEN_ACCESS);
  handles.revoked = linkAccount('anilist', REVOKED_ACCESS);
  handles.pending = accounts.createPending({ provider: 'anilist' }).handle;

  // Ciphertext from another account: the AAD binds it to provider+handle, so
  // reads for this handle fail authentication instead of decrypting.
  db.prepare(
    'UPDATE linked_accounts SET access_token = (SELECT access_token FROM linked_accounts WHERE handle = ?) WHERE handle = ?'
  ).run(handles.anilist, handles.broken);

  const tokenFor = (handle, overrides = {}) =>
    encodePreferences({
      catalogs: ACCOUNT_CATALOGS,
      sfw: false,
      language: 'english',
      pageSize: 25,
      idPreference: 'mal',
      account: handle,
      ...overrides,
    });
  tokens.anilist = tokenFor(handles.anilist);
  tokens.anilistWatchingOnly = tokenFor(handles.anilist, { catalogs: ['yomi-acct-watching'] });
  tokens.anilistPlanOnly = tokenFor(handles.anilist, { catalogs: ['yomi-acct-plan'] });
  tokens.anilistSmall = tokenFor(handles.anilist, { pageSize: 10, catalogs: ['yomi-acct-watching'] });
  tokens.simkl = tokenFor(handles.simkl, { catalogs: ['yomi-acct-watching'] });
  tokens.trakt = tokenFor(handles.trakt);
  tokens.broken = tokenFor(handles.broken, { catalogs: ['yomi-acct-watching'] });
  tokens.pending = tokenFor(handles.pending, { catalogs: ['yomi-acct-watching'] });
  tokens.revoked = tokenFor(handles.revoked);
  tokens.noAccount = encodePreferences({
    catalogs: ACCOUNT_CATALOGS,
    sfw: false,
    language: 'english',
    pageSize: 25,
    idPreference: 'mal',
  });
  tokens.unknownAccount = tokenFor(`ya_${'Z'.repeat(24)}`, { catalogs: ['yomi-acct-watching'] });
  tokens.invalidAccount =
    'y1-' +
    Buffer.from(
      JSON.stringify({
        catalogs: ['yomi-acct-watching'],
        sfw: false,
        language: 'english',
        pageSize: 25,
        idPreference: 'mal',
        account: 'short',
      }),
      'utf8'
    ).toString('base64url');
});

after(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  try { if (db) db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// ---- HTTP client ----------------------------------------------------------

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const contentType = String(res.headers['content-type'] || '');
        let parsed = text;
        if (contentType.includes('json')) {
          try { parsed = JSON.parse(text); } catch {}
        }
        const result = { status: res.statusCode, headers: res.headers, text, body: parsed };
        seenResponses.push({ path: pathname, status: res.statusCode, headers: res.headers, text, body: parsed });
        resolve(result);
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function idsOf(response) {
  return response.body.metas.map((meta) => meta.id);
}

function range(start, end) {
  return Array.from({ length: end - start + 1 }, (_, index) => `mal:${start + index}`);
}

// ---- Tests ----------------------------------------------------------------

test('linked accounts are encrypted at rest in the on-disk database', () => {
  const rows = db.prepare('SELECT handle, access_token, refresh_token FROM linked_accounts').all();
  assert.ok(rows.length >= 5);
  for (const row of rows) {
    for (const value of [row.access_token, row.refresh_token]) {
      if (!value) continue;
      assert.match(value, /^v1:/, 'encrypted payload, never plaintext');
      for (const secret of SECRETS) assert.ok(!value.includes(secret));
    }
  }

  const keyFile = path.join(process['env'].ANIME_META_DATA_DIR, 'secret.key');
  assert.ok(fs.existsSync(keyFile), 'the master key is a file on disk');
  assert.equal(fs.readFileSync(keyFile).length, 32);
  assert.deepEqual(secrets.keyStatus(), { configured: true, source: 'file' });

  // No plaintext token reaches the database files (main, WAL or shared memory).
  const files = ['cache.db', 'cache.db-wal', 'cache.db-shm']
    .map((name) => path.join(tmpDir, name))
    .filter((file) => fs.existsSync(file));
  assert.ok(files.length > 0);
  for (const file of files) {
    const bytes = fs.readFileSync(file).toString('latin1');
    for (const secret of SECRETS) {
      assert.ok(!bytes.includes(secret), `${path.basename(file)} must not contain a token`);
    }
  }

  const safe = accounts.get(handles.anilist);
  assert.ok(!('accessToken' in safe) && !('refreshToken' in safe));
  assert.equal(accounts.getSecrets(handles.anilist).accessToken, ANILIST_ACCESS);
});

test('the configured manifest advertises account catalogs from the opaque handle', async () => {
  const plain = await request('/manifest.json');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['cache-control'], 'no-store');
  assert.ok(!plain.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));

  const configured = await request(`/${tokens.anilist}/manifest.json`);
  assert.equal(configured.status, 200);
  assert.equal(configured.headers['cache-control'], 'no-store');
  assert.deepEqual(configured.body.catalogs.map((catalog) => catalog.id), ACCOUNT_CATALOGS);
  assert.deepEqual(configured.body.catalogs[0], {
    id: 'yomi-acct-watching',
    name: 'Watching',
    type: 'anime',
    extra: [{ name: 'skip' }],
  });
  assert.equal(configured.body.behaviorHints.configurable, true);
  assert.match(configured.body.logo, /^http:\/\/127\.0\.0\.1:\d+\/yomi-logo\.svg$/);

  // The token is a capability: it carries the handle, never token material.
  assert.equal(decodePreferences(tokens.anilist).account, handles.anilist);
  const payload = JSON.parse(Buffer.from(tokens.anilist.slice(3), 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(payload).sort(), ['account', 'catalogs', 'idPreference', 'language', 'pageSize', 'sfw']);
  for (const secret of SECRETS) assert.ok(!JSON.stringify(payload).includes(secret));

  // No account and an unknown handle both advertise no account catalogs.
  for (const token of [tokens.noAccount, tokens.unknownAccount]) {
    const res = await request(`/${token}/manifest.json`);
    assert.equal(res.status, 200);
    assert.ok(!res.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')), token.slice(0, 12));
  }

  // A malformed account handle invalidates the whole token, manifest and data.
  assert.equal((await request(`/${tokens.invalidAccount}/manifest.json`)).status, 400);
  assert.equal((await request(`/${tokens.invalidAccount}/catalog/series/yomi-acct-watching.json`)).status, 400);
});

test('smart lists are private, ranked, progress-aware and resilient to one failed seed', async (t) => {
  const original = anilistLists.watching;
  t.after(() => { anilistLists.watching = original; });
  const soon = Math.floor(Date.now() / 1000) + 3600;
  anilistLists.watching = [
    anilistItem({ idMal: 1, episodes: 12, nextAiringEpisode: { episode: 6, airingAt: soon + 90 } }, 3),
    anilistItem({ idMal: 2, episodes: 12, nextAiringEpisode: { episode: 4, airingAt: soon } }, 3),
    anilistItem({ idMal: 3, episodes: 12 }, 12),
  ];
  const catalogs = ['resume', 'airing', 'picks'].map((s) => 'yomi-acct-anilist-' + s);
  const token = encodePreferences({ ...decodePreferences(tokens.anilist), accounts: [handles.anilist], account: null, catalogs });
  assert.deepEqual((await request('/' + token + '/manifest.json')).body.catalogs.map((c) => c.id), catalogs);
  const read = async (id) => {
    const res = await request('/' + token + '/catalog/anime/' + id + '.json');
    assert.equal(res.headers['cache-control'], 'private, no-store');
    return res.body.metas;
  };
  const resume = await read(catalogs[0]);
  assert.deepEqual(resume.map((m) => m.id), ['mal:1']);
  assert.match(resume[0].description, /Watched 3 of 12/);
  const upcoming = await read(catalogs[1]);
  assert.deepEqual(upcoming.map((m) => m.id), ['mal:2', 'mal:1']);
  assert.match(upcoming[0].description, /Episode 4 .* UTC/);
  assert.deepEqual((await read(catalogs[2])).map((m) => m.id), ['mal:800', 'mal:501', 'mal:502']);
});

test('account catalogs normalize AniList lists and enrich entries through Yomi', async () => {
  providerMode = 'ok';
  providerCalls.length = 0;
  upstreamSeen.full.length = 0;

  const res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.deepEqual(idsOf(res), range(1, 25));
  assert.equal(res.body.metas[0].name, 'Enriched 1');
  assert.equal(res.body.metas[0].poster, 'https://cdn.example/1.jpg');
  assert.equal(res.body.metas[0].imdbRating, '7.5');
  assert.equal(res.body.metas[0].type, 'series');

  const listCalls = providerCalls.filter(
    (call) => call.body && typeof call.body.query === 'string' && call.body.query.includes('MediaListCollection')
  );
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].provider, 'anilist');
  assert.equal(listCalls[0].body.variables.status, 'CURRENT');
  assert.equal(listCalls[0].body.variables.userId, 42, 'the AniList user id reaches the list query');
  assert.equal(listCalls[0].headers.authorization, `Bearer ${ANILIST_ACCESS}`);

  // Enrichment is real: every returned id was fetched from the Yomi upstream.
  assert.deepEqual(
    [...new Set(upstreamSeen.full)].sort((a, b) => a - b),
    Array.from({ length: 25 }, (_, index) => index + 1)
  );
});

test('account catalogs keep provider fallbacks when Yomi enrichment is unavailable', async () => {
  providerMode = 'ok';
  providerCalls.length = 0;
  upstreamSeen.full.length = 0;

  const res = await request(`/${tokens.anilistPlanOnly}/catalog/series/yomi-acct-plan.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.deepEqual(idsOf(res), ['anilist:9001', 'mal:5', 'mal:200']);

  const [noMal, unenriched, enriched] = res.body.metas;
  assert.equal(noMal.name, 'No MAL Entry');
  assert.equal(noMal.poster, 'https://img.example/9001.jpg');
  assert.equal(noMal.releaseInfo, '2021');
  assert.equal(unenriched.name, 'Unenriched Five', 'failed enrichment falls back to the provider title');
  assert.equal(unenriched.poster, undefined);
  assert.equal(enriched.name, 'Enriched 200');

  const planCall = providerCalls.find(
    (call) => call.body && typeof call.body.query === 'string' && call.body.query.includes('MediaListCollection')
  );
  assert.equal(planCall.body.variables.status, 'PLANNING');
  assert.ok(upstreamSeen.full.includes(5) && upstreamSeen.full.includes(200));
});

test('simkl normalization maps show ids and poster paths through the account catalog', async () => {
  providerMode = 'ok';
  providerCalls.length = 0;

  const res = await request(`/${tokens.simkl}/catalog/series/yomi-acct-watching.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.deepEqual(idsOf(res), ['mal:300', 'anilist:77', 'tt777', 'kitsu:1234'], 'imdb ids stay canonical tt ids');
  assert.equal(res.body.metas[0].name, 'Enriched 300');
  assert.equal(res.body.metas[1].name, 'Simkl AniList Only');
  assert.equal(res.body.metas[1].poster, 'https://simkl.in/posters/11/abc_m.webp');
  assert.equal(res.body.metas[2].name, 'Simkl IMDb Only');
  assert.equal(res.body.metas[3].name, 'Simkl Kitsu Only');

  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].provider, 'simkl');
  const simklUrl = new URL(providerCalls[0].url);
  assert.equal(simklUrl.pathname, '/sync/all-items/anime/watching');
  assert.equal(simklUrl.searchParams.get('app-name'), 'yomi');
  assert.equal(providerCalls[0].headers.authorization, `Bearer ${SIMKL_ACCESS}`);
});

test('trakt normalization derives watching/completed from progress and reads the watchlist', async () => {
  providerMode = 'ok';
  providerCalls.length = 0;

  const plan = await request(`/${tokens.trakt}/catalog/series/yomi-acct-plan.json`);
  assert.equal(plan.status, 200);
  assert.equal(plan.headers['cache-control'], 'private, no-store');
  assert.equal(plan.body.metas[0].id, 'tt1234567');
  assert.equal(plan.body.metas[0].name, 'Trakt Show');
  assert.equal(plan.body.metas[0].poster, 'https://walter.example/p.jpg');
  assert.match(plan.body.metas[1].id, /^yomi-acct:[A-Za-z0-9_-]{1,40}$/, 'title-only rows get an opaque id');
  assert.equal(plan.body.metas[1].name, 'Trakt No Ids');
  assert.equal(providerCalls[0].url, 'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100');
  assert.equal(providerCalls[0].headers['trakt-api-key'], 'trakt-client-SENTINEL');

  providerCalls.length = 0;
  const watching = await request(`/${tokens.trakt}/catalog/series/yomi-acct-watching.json`);
  assert.deepEqual(idsOf(watching), ['tt200'], 'a finished show is not watching');
  const completed = await request(`/${tokens.trakt}/catalog/series/yomi-acct-completed.json`);
  assert.deepEqual(idsOf(completed), ['tt100']);
  assert.equal(providerCalls.length, 2);
  assert.ok(providerCalls.every((call) => call.url.includes('/sync/watched/shows')));
});

test('Trakt watches, resume and completions share one consistent snapshot and retry a dropped connection once', async (t) => {
  const session = require('../src/linking/session');
  const original = session.fetchLinkedList;
  let reads = 0;
  t.mock.method(session, 'fetchLinkedList', async options => {
    reads++;
    if (reads === 1) throw Object.assign(Error('offline'), { code: 'network_error' });
    await new Promise(resolve => setTimeout(resolve, 75));
    return original(options);
  });
  const catalogs = ['completed', 'watching', 'resume'].map(s => 'yomi-acct-trakt-' + s);
  const token = encodePreferences({ ...decodePreferences(tokens.trakt), accounts: [handles.trakt], account: null, catalogs });
  const rows = await Promise.all(catalogs.map(id => request('/' + token + '/catalog/anime/' + id + '.json')));
  assert.deepEqual(rows.map(idsOf), [['tt100'], ['tt200'], ['tt200']]);
  assert.equal(reads, 2);
});

test('parallel personal views share only an in-flight watching read', async (t) => {
  const session = require('../src/linking/session');
  const original = session.fetchLinkedList;
  let reads = 0;
  t.mock.method(session, 'fetchLinkedList', async (options) => {
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 75));
    return original(options);
  });
  const catalogs = ['watching', 'resume', 'airing', 'picks'].map((s) => 'yomi-acct-anilist-' + s);
  const token = encodePreferences({ ...decodePreferences(tokens.anilist), accounts: [handles.anilist], account: null, catalogs });
  const read = (id) => request('/' + token + '/catalog/anime/' + id + '.json');
  const rows = await Promise.all(catalogs.map(read));
  assert.ok(rows.every((r) => r.status === 200));
  assert.equal(reads, 1);
  await read(catalogs[0]);
  assert.equal(reads, 2);
});

test('Trakt cards can render artwork without loading the episode guide', async (t) => {
  const saved = process.env.CINEMETA_EPISODES;
  t.after(() => {
    if (saved === undefined) delete process.env.CINEMETA_EPISODES;
    else process.env.CINEMETA_EPISODES = saved;
  });
  const read = async () => (await request(`/${tokens.trakt}/catalog/series/yomi-acct-watching.json`)).body.metas[0];
  process.env.CINEMETA_EPISODES = 'true';
  assert.equal((await read()).poster, 'https://images.metahub.space/poster/medium/tt200/img');
  process.env.CINEMETA_EPISODES = 'false';
  assert.equal((await read()).poster, undefined);
});

test('account catalog pagination is an item offset over a bounded scan', async () => {
  providerMode = 'ok';

  let res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching/skip=30.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.deepEqual(idsOf(res), range(31, 55));

  res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching/skip=5.json`);
  assert.deepEqual(idsOf(res), range(6, 30));

  // The output page size preference caps the window but never moves skip.
  res = await request(`/${tokens.anilistSmall}/catalog/series/yomi-acct-watching/skip=30.json`);
  assert.deepEqual(idsOf(res), range(31, 40));

  // A deep skip slices the deterministic cards first: only the requested
  // window is enriched, so pages stay full at any depth.
  res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching/skip=100.json`);
  assert.deepEqual(idsOf(res), range(101, 125));
  res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching/skip=120.json`);
  assert.deepEqual(idsOf(res), range(121, 130), 'the tail page is short, not padded');
  res = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching/skip=200.json`);
  assert.deepEqual(idsOf(res), []);
});

test('account data is isolated per handle and per configured catalog', async () => {
  providerMode = 'ok';

  const first = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-watching.json`);
  const second = await request(`/${tokens.simkl}/catalog/series/yomi-acct-watching.json`);
  const firstIds = idsOf(first);
  const secondIds = idsOf(second);
  assert.ok(firstIds.includes('mal:1'));
  assert.ok(secondIds.includes('anilist:77'));
  assert.deepEqual(firstIds.filter((id) => secondIds.includes(id)), [], 'no account sees another account entries');
  assert.ok(!first.text.includes('Simkl'));
  assert.ok(!second.text.includes('Enriched 1"'));

  // A catalog outside the token whitelist is a 404, not another account data.
  const notSelected = await request(`/${tokens.anilistWatchingOnly}/catalog/series/yomi-acct-plan.json`);
  assert.equal(notSelected.status, 404);
  assert.equal(notSelected.headers['cache-control'], 'no-store');
  const manifest = await request(`/${tokens.anilistWatchingOnly}/manifest.json`);
  assert.deepEqual(manifest.body.catalogs.map((catalog) => catalog.id), ['yomi-acct-watching']);

  // Unknown, pending and account-less capabilities read as empty.
  for (const token of [tokens.unknownAccount, tokens.pending, tokens.noAccount]) {
    const res = await request(`/${token}/catalog/series/yomi-acct-watching.json`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.metas, []);
    assert.equal(res.headers['cache-control'], 'private, no-store');
  }
});

test('revoking a linked account removes the capability manifest and data', async () => {
  providerMode = 'ok';
  const auth = { 'x-admin-token': ADMIN_TOKEN };

  const beforeManifest = await request(`/${tokens.revoked}/manifest.json`);
  assert.ok(beforeManifest.body.catalogs.some((catalog) => catalog.id === 'yomi-acct-watching'));
  const beforeCatalog = await request(`/${tokens.revoked}/catalog/series/yomi-acct-watching.json`);
  assert.ok(beforeCatalog.body.metas.length > 0);

  const urlRes = await request(`/api/accounts/${handles.revoked}/manifest-url`, { headers: auth });
  assert.equal(urlRes.status, 200);
  assert.equal(urlRes.headers['cache-control'], 'no-store');
  assert.equal(urlRes.body.data.handle, handles.revoked);
  const manifestUrl = new URL(urlRes.body.data.url);
  assert.equal(decodePreferences(manifestUrl.pathname.split('/')[1]).account, handles.revoked);
  assert.equal((await request(manifestUrl.pathname)).status, 200);

  const removed = await request(`/api/accounts/${handles.revoked}`, { method: 'DELETE', headers: auth });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { data: { handle: handles.revoked, removed: true } });

  const afterManifest = await request(`/${tokens.revoked}/manifest.json`);
  assert.ok(!afterManifest.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));
  const afterCatalog = await request(`/${tokens.revoked}/catalog/series/yomi-acct-watching.json`);
  assert.equal(afterCatalog.status, 200);
  assert.deepEqual(afterCatalog.body.metas, []);
  assert.equal(afterCatalog.headers['cache-control'], 'private, no-store');

  const again = await request(`/api/accounts/${handles.revoked}`, { method: 'DELETE', headers: auth });
  assert.deepEqual(again.body, { data: { handle: handles.revoked, removed: false } });
  assert.equal((await request(`/api/accounts/${handles.revoked}/manifest-url`, { headers: auth })).status, 404);

  const list = await request('/api/accounts', { headers: auth });
  assert.ok(!list.body.data.some((entry) => entry.handle === handles.revoked));
});

test('provider, network and store failures fail closed without detail', async () => {
  const watchingToken = (handle) =>
    encodePreferences({
      catalogs: ['yomi-acct-watching'],
      sfw: false,
      language: 'english',
      pageSize: 25,
      idPreference: 'mal',
      account: handle,
    });
  // Dedicated credentials: a definitive 401 expires its account, so it must
  // never share a handle with a transient failure that has to stay linked.
  const transientHandle = linkAccount('anilist', 'anilist-transient-SENTINEL-9');
  const expiredAnilist = linkAccount('anilist', 'anilist-401-SENTINEL-10');
  const expiredSimkl = linkAccount('simkl', 'simkl-401-SENTINEL-11');
  // The aggregate no-leak scan reads SECRETS later, so new sentinels join it.
  SECRETS.push('anilist-transient-SENTINEL-9', 'anilist-401-SENTINEL-10', 'simkl-401-SENTINEL-11');

  const fetchCatalog = async (handle) => {
    const before = providerCalls.length;
    const res = await request(`/${watchingToken(handle)}/catalog/series/yomi-acct-watching.json`);
    return { res, calls: providerCalls.length - before };
  };

  // Transient failures keep the account linked, and each one really reached
  // the provider before failing.
  for (const mode of ['rate_limited', 'server_error', 'network', 'graphql_error', 'bad_json']) {
    providerMode = mode;
    const { res, calls } = await fetchCatalog(transientHandle);
    assert.ok(calls > 0, `${mode} reached the provider`);
    assert.equal(res.status, 200, mode);
    assert.deepEqual(res.body, { metas: [] }, mode);
    assert.equal(res.headers['cache-control'], 'private, no-store', mode);
    if (mode === 'rate_limited') {
      assert.equal(res.headers['x-yomi-list'], 'rate-limited');
      assert.equal(calls, 1);
    }
    if (mode === 'network') {
      assert.equal(res.headers['x-yomi-list'], 'unavailable');
      assert.equal(calls, 2);
    }
    assert.equal(accounts.get(transientHandle).status, 'linked', `${mode} leaves the account linked`);
    for (const secret of SECRETS) assert.ok(!res.text.includes(secret), `${mode} leaks no token`);
    assert.ok(!/invalid|unauthorized|rate limited|exploded|SENTINEL/i.test(res.text), `${mode} keeps fixed text`);
  }
  providerMode = 'ok';
  const recovered = await request(`/${watchingToken(transientHandle)}/catalog/series/yomi-acct-watching.json`);
  assert.ok(recovered.body.metas.length > 0, 'a transient failure is not sticky');

  // A definitive 401 expires the account: a retry must not call the provider
  // again, and the catalog stays empty until the user relinks.
  for (const [provider, handle] of [['anilist', expiredAnilist], ['simkl', expiredSimkl]]) {
    providerMode = 'unauthorized';
    const first = await fetchCatalog(handle);
    assert.ok(first.calls > 0, `${provider} 401 reached the provider`);
    assert.equal(first.res.status, 200);
    assert.deepEqual(first.res.body, { metas: [] });
    assert.equal(first.res.headers['cache-control'], 'private, no-store');
    const record = accounts.get(handle);
    assert.equal(record.status, 'expired', `${provider} 401 expires the account`);
    assert.equal(record.meta.error, 'expired');

    providerMode = 'ok';
    const second = await fetchCatalog(handle);
    assert.equal(second.calls, 0, `${provider} expired account makes no repeat provider call`);
    assert.deepEqual(second.res.body, { metas: [] });
    assert.equal(accounts.get(handle).status, 'expired', `${provider} stays expired until relinked`);
  }
  providerMode = 'ok';

  // A token that cannot be decrypted reads as empty, not as an error page.
  const broken = await request(`/${tokens.broken}/catalog/series/yomi-acct-watching.json`);
  assert.equal(broken.status, 200);
  assert.deepEqual(broken.body, { metas: [] });
  assert.equal(broken.headers['cache-control'], 'private, no-store');

  // Trakt has no hold list: the unsupported status is an empty catalog.
  const hold = await request(`/${tokens.trakt}/catalog/series/yomi-acct-hold.json`);
  assert.equal(hold.status, 200);
  assert.deepEqual(hold.body, { metas: [] });
});

test('account HTTP responses are private and never carry tokens or key material', async () => {
  const list = await request('/api/accounts', { headers: { 'x-admin-token': ADMIN_TOKEN } });
  assert.equal(list.status, 200);
  for (const entry of list.body.data) {
    assert.ok(!('accessToken' in entry) && !('refreshToken' in entry));
    assert.ok(!('access_token' in entry) && !('refresh_token' in entry));
  }

  const key = fs.readFileSync(path.join(process['env'].ANIME_META_DATA_DIR, 'secret.key'));
  const ciphertexts = db
    .prepare('SELECT access_token, refresh_token FROM linked_accounts')
    .all()
    .flatMap((row) => [row.access_token, row.refresh_token])
    .filter(Boolean);
  const forbidden = [...SECRETS, key.toString('hex'), key.toString('base64'), ...ciphertexts];

  for (const response of seenResponses) {
    for (const value of forbidden) {
      assert.ok(!response.text.includes(value), `${response.path} leaks secret material`);
      assert.ok(!JSON.stringify(response.headers).includes(value), `${response.path} leaks in a header`);
    }
  }

  const accountResponses = seenResponses.filter(
    (response) => response.status === 200 && /\/catalog\/[^/]+\/yomi-acct-/.test(response.path)
  );
  assert.ok(accountResponses.length > 0);
  for (const response of accountResponses) {
    assert.equal(
      response.headers['cache-control'],
      'private, no-store',
      `${response.path} is private and must never be cached`
    );
  }
  const withData = accountResponses.filter(
    (response) => response.body && Array.isArray(response.body.metas) && response.body.metas.length > 0
  );
  assert.ok(withData.length > 0);
});
