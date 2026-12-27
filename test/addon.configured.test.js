'use strict';

// Configured-addon contract for an isolated createAddonRouter():
// /configure and the brand assets, /y1-<base64url UTF-8 JSON>/manifest.json,
// and per-config catalog behaviour (catalog allow-list, SFW forwarding, page
// size, title language). The upstream Yomi API is mocked locally, so nothing
// here touches the network.

process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.YOMI_BASE_URL = 'http://yomi.test/v4';

const http = require('node:http');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');

const { createAddonRouter } = require('../src/addon/router');

// The canonical token the configure page produces: y1- + base64url(UTF-8 JSON).
function tokenFor(value) {
  return 'y1-' + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
function rawToken(text) {
  return 'y1-' + Buffer.from(text, 'utf8').toString('base64url');
}

const PREFERENCES = {
  catalogs: ['yomi-popular'],
  sfw: true,
  language: 'japanese',
  pageSize: 10,
  idPreference: 'mal',
};
const TOKEN = tokenFor(PREFERENCES);

// "Attack on Titan" in Japanese, kept as escapes so the file stays ASCII.
const JAPANESE_TITLE = '\u9032\u6483\u306e\u5de8\u4eba';

// A full upstream page: a Japanese-titled entry, one without a Japanese title,
// and fillers so a page-size bug (serving the whole 12/25-item page) is visible.
const ENTRIES = [
  {
    mal_id: 16498,
    title: 'Shingeki no Kyojin',
    title_english: 'Attack on Titan',
    title_japanese: JAPANESE_TITLE,
    images: { jpg: { image_url: 'https://cdn.example/aot.jpg', large_image_url: 'https://cdn.example/aot-l.jpg' } },
    type: 'TV',
    episodes: 25,
    score: 8.5,
    year: 2013,
    genres: [{ name: 'Action' }],
  },
  {
    mal_id: 1,
    title: 'Cowboy Bebop',
    title_english: 'Cowboy Bebop',
    title_japanese: '',
    images: { jpg: { image_url: 'https://cdn.example/bebop.jpg', large_image_url: 'https://cdn.example/bebop-l.jpg' } },
    type: 'TV',
    episodes: 26,
    score: 8.75,
    year: 1998,
    genres: [{ name: 'Action' }],
  },
  ...Array.from({ length: 10 }, (_, index) => ({
    mal_id: 100 + index,
    title: `Filler ${index}`,
    title_english: `Filler ${index}`,
    images: { jpg: { image_url: `https://cdn.example/filler-${index}.jpg` } },
    type: 'TV',
    score: 7,
    year: 2000 + index,
    genres: [{ name: 'Comedy' }],
  })),
];

function upstreamJson(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function entriesFor(url) {
  const limit = Number.parseInt(new URL(url).searchParams.get('limit'), 10);
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, ENTRIES.length) : ENTRIES.length;
  return ENTRIES.slice(0, size);
}

// The mock speaks Jikan v4 shapes for the endpoints these catalogs use.
function upstream(url) {
  const { pathname } = new URL(url);
  if (pathname === '/v4/top/anime' || pathname === '/v4/seasons/now' || pathname === '/v4/anime') {
    return upstreamJson(200, { data: entriesFor(url) });
  }
  if (pathname === '/v4/genres/anime') {
    return upstreamJson(200, { data: [{ mal_id: 1, name: 'Action' }] });
  }
  return upstreamJson(404, { error: 'not found' });
}

// Replace global fetch for one test. Every call must target the mocked Yomi
// upstream: any other URL is a bug or a network leak, never a fallback.
function mockUpstream(t) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (!url.startsWith('http://yomi.test/v4')) {
      throw new Error(`unexpected fetch outside the mocked Yomi upstream: ${url}`);
    }
    calls.push(url);
    return upstream(url);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

let server;
let port;

before(async () => {
  const app = express();
  app.use(createAddonRouter());
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  port = server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

function request(pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const contentType = String(res.headers['content-type'] || '');
        let body = text;
        if (contentType.includes('json')) {
          try {
            body = JSON.parse(text);
          } catch {
            // Keep the raw text: a non-JSON body is itself worth asserting on.
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('serves the configure page and brand assets', async (t) => {
  mockUpstream(t);

  let res = await request('/configure');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /text\/html/);
  assert.match(res.text, /<title>[^<]*Yomi/);
  assert.match(res.text, /id="manifest-url"/);
  assert.match(res.text, /id="catalog-filter"/);
  assert.match(res.text, /id="test-manifest"/);
  assert.match(res.text, /Add by URL/);
  assert.match(res.text, /<meta name="referrer" content="no-referrer">/);

  for (const asset of ['/yomi-logo.svg', '/yomi-banner.svg']) {
    res = await request(asset);
    assert.equal(res.status, 200, asset);
    assert.match(String(res.headers['content-type']), /svg/, asset);
    assert.match(res.text, /<svg/, asset);
  }
});

test('configured manifest applies the token preferences', async (t) => {
  mockUpstream(t);

  const res = await request(`/${TOKEN}/manifest.json`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.catalogs.map((catalog) => catalog.id), ['yomi-popular']);

  const genre = res.body.catalogs[0].extra.find((extra) => extra.name === 'genre');
  assert.ok(genre, 'yomi-popular keeps its genre extra');
  assert.ok(Array.isArray(genre.options), 'genre picker has options');
  assert.ok(genre.options.includes('Action'), 'genre picker includes Action');
});

test('rejects invalid and malformed tokens with 400', async (t) => {
  mockUpstream(t);

  const malformed = rawToken('not json');
  const invalid = [
    'y1-abc',
    malformed,
    rawToken('{}'),
    rawToken('[]'),
    rawToken('null'),
    'y1-' + Buffer.from([0xff, 0xfe, 0x7b, 0x7d]).toString('base64url'), // invalid UTF-8
    tokenFor({ ...PREFERENCES, pageSize: 30 }),
    tokenFor({ ...PREFERENCES, language: 'klingon' }),
    tokenFor({ ...PREFERENCES, sfw: 'true' }),
    tokenFor({ ...PREFERENCES, catalogs: 'yomi-popular' }),
    tokenFor({ ...PREFERENCES, extra: true }),
  ];

  for (const token of invalid) {
    const res = await request(`/${token}/manifest.json`);
    assert.equal(res.status, 400, `manifest token ${token.slice(0, 16)}...`);
  }

  // Users can repair a broken link, but data routes must never silently
  // fall back to defaults (for example SFW off).
  const repair = await request(`/${malformed}/configure`);
  assert.equal(repair.status, 200);
  assert.match(repair.text, /id="manifest-url"/);
  const meta = await request(`/${malformed}/meta/anime/mal:1.json`);
  assert.equal(meta.status, 400);
  const catalog = await request(`/${malformed}/catalog/anime/yomi-popular.json`);
  assert.equal(catalog.status, 400);
});

test('configured catalog applies page size, title language and SFW', async (t) => {
  const calls = mockUpstream(t);

  const res = await request(`/${TOKEN}/catalog/anime/yomi-popular/skip=0.json`);
  assert.equal(res.status, 200);

  const metas = res.body.metas;
  assert.ok(Array.isArray(metas));
  assert.ok(metas.length > 0, 'catalog is not empty');
  assert.ok(metas.length <= 10, `pageSize 10 must cap the page, got ${metas.length}`);
  assert.equal(metas[0].name, JAPANESE_TITLE, 'Japanese title preferred when available');
  assert.equal(metas[1].name, 'Cowboy Bebop', 'falls back when the Japanese title is missing');

  // Ranking rows lack ratings; SFW must use the filterable popularity query.
  const popular = calls.find((url) => new URL(url).pathname === '/v4/anime');
  assert.ok(popular, 'SFW popularity uses anime search');
  assert.equal(new URL(popular).searchParams.get('order_by'), 'members');
  assert.equal(new URL(popular).searchParams.get('sfw'), 'true', 'sfw is forwarded upstream');
});

test('a catalog disabled by the token returns 404', async (t) => {
  mockUpstream(t);

  // Positive control: the token route exists and the selected catalog serves.
  const enabled = await request(`/${TOKEN}/catalog/anime/yomi-popular.json`);
  assert.equal(enabled.status, 200);

  const res = await request(`/${TOKEN}/catalog/anime/yomi-rating.json`);
  assert.equal(res.status, 404);
  assert.ok(!res.body.metas || res.body.metas.length === 0, 'no metas leak from a disabled catalog');
});

test('the plain manifest stays unfiltered', async (t) => {
  mockUpstream(t);

  // A configured request first: a leaked selection would shrink the plain one.
  assert.equal((await request(`/${TOKEN}/manifest.json`)).status, 200);

  const res = await request('/manifest.json');
  assert.equal(res.status, 200);
  const ids = res.body.catalogs.map((catalog) => catalog.id);
  assert.ok(ids.length > 1, `expected every catalog, got ${ids.join(',')}`);
  for (const id of ['yomi-top-airing', 'yomi-popular', 'yomi-rating', 'anilist-trending']) {
    assert.ok(ids.includes(id), `plain manifest keeps ${id}`);
  }
});

test('/catalog/series/yomi-popular.json emits series previews', async (t) => {
  mockUpstream(t);

  const res = await request('/catalog/series/yomi-popular.json');
  assert.equal(res.status, 200);
  assert.ok(res.body.metas.length > 0);
  for (const meta of res.body.metas) assert.equal(meta.type, 'series');
});

// --- configure catalog list ------------------------------------------------

test('the configure catalog list serves every catalog and no account rows', async (t) => {
  mockUpstream(t);

  let res = await request('/configure/catalogs.json');
  assert.equal(res.status, 200);
  const ids = res.body.catalogs.map((catalog) => catalog.id);
  for (const id of ['yomi-top-airing', 'yomi-popular', 'yomi-rating', 'yomi-seasonal', 'yomi-search', 'yomi-last-videos']) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(!ids.some((id) => id.startsWith('yomi-acct-')), 'no account rows without a token');

  // An account handle that is not linked adds nothing, here or in the manifest.
  const token = tokenFor({ ...PREFERENCES, catalogs: ['yomi-popular', 'yomi-acct-watching'], account: 'ya_' + 'a'.repeat(24) });
  res = await request(`/${token}/configure/catalogs.json`);
  assert.equal(res.status, 200);
  assert.ok(res.body.catalogs.some((catalog) => catalog.id === 'yomi-acct-watching') === false);
  const manifest = await request(`/${token}/manifest.json`);
  assert.equal(manifest.status, 200);
  assert.ok(!manifest.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));
});

test('the configure page is served no-store with no Referer', async (t) => {
  mockUpstream(t);
  const res = await request('/configure');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['cache-control']), /no-store/);
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
});

test('preferences do not leak between tokens', async (t) => {
  mockUpstream(t);
  const other = tokenFor({ ...PREFERENCES, catalogs: ['yomi-rating'], sfw: false, language: 'english', pageSize: 25 });

  const ids = async (token) => {
    const res = await request(`/${token}/manifest.json`);
    assert.equal(res.status, 200);
    return res.body.catalogs.map((catalog) => catalog.id);
  };

  assert.deepEqual(await ids(TOKEN), ['yomi-popular']);
  assert.deepEqual(await ids(other), ['yomi-rating']);
  assert.deepEqual(await ids(TOKEN), ['yomi-popular']);

  // Concurrent requests must each keep their own configuration.
  const [first, second] = await Promise.all([ids(TOKEN), ids(other)]);
  assert.deepEqual(first, ['yomi-popular']);
  assert.deepEqual(second, ['yomi-rating']);
});

test('custom feeds with no reliable rating stay out of SFW manifests and results', async (t) => {
  const { state } = require('../src/addon/state');
  const previous = state.customLists;
  t.after(() => { state.customLists = previous; });
  state.customLists = [{ slug: 'mixed', name: 'Mixed', source: 'mdblist', url: 'https://mdblist.com/lists/u/mixed/json' }];
  const feed = t.mock.method(globalThis, 'fetch', async () => upstreamJson(200, [{ title: 'Unknown', mal_id: 1 }]));
  const id = 'yomi-list-mixed';
  const token = tokenFor({ ...PREFERENCES, catalogs: [id] });
  const path = '/catalog/anime/' + id + '.json';
  assert.deepEqual((await request('/' + token + path + '?sfw=false')).body.metas, []);
  assert.equal(feed.mock.callCount(), 0);
  assert.deepEqual((await request('/' + token + '/manifest.json')).body.catalogs, []);
  assert.equal((await request(path)).body.metas[0].id, 'mal:1');
  assert.deepEqual((await request(path + '?sfw=true')).body.metas, []);
  assert.equal(feed.mock.callCount(), 1);
});

test('a missing theme group retries without refetching healthy genre groups', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const filters = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.pathname === '/v4/anime') return upstream(input);
    const filter = url.searchParams.get('filter');
    filters.push(filter);
    if (filter !== 'themes') return upstream(input);
    if (filters.filter((f) => f === 'themes').length === 1) return upstreamJson(503, {});
    return upstreamJson(200, { data: [{ name: 'School', mal_id: 23 }] });
  });
  const path = '/catalog/anime/yomi-popular/genre=School.json';
  assert.deepEqual((await request(path)).body.metas, []);
  now += 31_000;
  assert.ok((await request(path)).body.metas.length > 0);
  assert.deepEqual(filters, ['genres', 'themes', 'demographics', 'themes']);
});
