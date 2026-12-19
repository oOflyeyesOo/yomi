'use strict';

// Discovery catalogs over the real addon HTTP surface: Seasonal (year/season
// extras), Studio (studio id), Airing Today (UTC weekday), Hidden Gems and
// Random (skip + SFW). The Yomi /v4 upstream is mocked locally with Jikan v4
// response shapes and validates requests like the real src/api routes
// (/top/anime has no SFW view; /anime validates order_by, sort, min_score and
// sfw), so nothing here touches the network.

process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.YOMI_BASE_URL = 'http://yomi.test/v4';

const http = require('node:http');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');

const { createAddonRouter } = require('../src/addon/router');

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

// --- Jikan v4-shaped fixtures ----------------------------------------------

function animeEntry(malId, overrides = {}) {
  return {
    mal_id: malId,
    url: `https://myanimelist.net/anime/${malId}`,
    images: {
      jpg: {
        image_url: `https://cdn.myanimelist.net/images/anime/${malId}.jpg`,
        small_image_url: `https://cdn.myanimelist.net/images/anime/${malId}s.jpg`,
        large_image_url: `https://cdn.myanimelist.net/images/anime/${malId}l.jpg`,
      },
      webp: {
        image_url: `https://cdn.myanimelist.net/images/anime/${malId}.webp`,
        small_image_url: `https://cdn.myanimelist.net/images/anime/${malId}s.webp`,
        large_image_url: `https://cdn.myanimelist.net/images/anime/${malId}l.webp`,
      },
    },
    trailer: { youtube_id: null, url: null, embed_url: null, images: {} },
    approved: true,
    titles: [
      { type: 'Default', title: `Discovery ${malId}` },
      { type: 'English', title: `Discovery ${malId} English` },
      { type: 'Japanese', title: `\u30c7\u30a3\u30b9\u30ab\u30d0\u30ea\u30fc ${malId}` },
    ],
    title: `Discovery ${malId}`,
    title_english: `Discovery ${malId} English`,
    title_japanese: `\u30c7\u30a3\u30b9\u30ab\u30d0\u30ea\u30fc ${malId}`,
    title_synonyms: [],
    type: 'TV',
    source: 'Original',
    episodes: 12,
    status: 'Finished Airing',
    airing: false,
    aired: {
      from: '2020-01-05T00:00:00+00:00',
      to: '2020-03-22T00:00:00+00:00',
      prop: { from: { day: 5, month: 1, year: 2020 }, to: { day: 22, month: 3, year: 2020 } },
      string: 'Jan 5, 2020 to Mar 22, 2020',
    },
    duration: '24 min per ep',
    rating: 'PG-13 - Teens 13 or older',
    score: 8.5,
    scored_by: 10000,
    rank: 100,
    popularity: 200,
    members: 50000,
    favorites: 900,
    synopsis: `Discovery fixture ${malId}.`,
    background: '',
    season: 'winter',
    year: 2020,
    broadcast: { day: 'Sundays', time: '00:00', timezone: 'Asia/Tokyo', string: 'Sundays at 00:00 (JST)' },
    producers: [{ mal_id: 2, type: 'anime', name: 'Fixture Producer', url: 'https://myanimelist.net/anime/producer/2' }],
    licensors: [],
    studios: [{ mal_id: 1, type: 'anime', name: 'Fixture Studio', url: 'https://myanimelist.net/anime/producer/1' }],
    genres: [{ mal_id: 1, type: 'anime', name: 'Action', url: 'https://myanimelist.net/anime/genre/1/Action' }],
    explicit_genres: [],
    themes: [{ mal_id: 62, type: 'anime', name: 'Isekai', url: 'https://myanimelist.net/anime/genre/62/Isekai' }],
    demographics: [{ mal_id: 27, type: 'anime', name: 'Shounen', url: 'https://myanimelist.net/anime/genre/27/Shounen' }],
    relations: [],
    theme: { openings: [], endings: [] },
    external: [],
    streaming: [],
    ...overrides,
  };
}

// 120 searchable entries: pages 1..4 are full (the SFW Random pool) and there
// is enough depth for a non-aligned skip. One Rx entry sits past the pool.
const ANIME = Array.from({ length: 120 }, (_, index) =>
  animeEntry(1000 + index, {
    score: 8.1 + (index % 9) / 10,
    ...(index === 119 ? { rating: 'Rx - Hentai' } : {}),
  })
);

// 30 seasonal entries, one adult, so forwarding sfw changes the upstream page.
const SEASON = Array.from({ length: 30 }, (_, index) =>
  animeEntry(2000 + index, {
    season: 'fall',
    year: 2026,
    ...(index === 0 ? { rating: 'Rx - Hentai' } : {}),
  })
);

// 210 schedule entries -> exactly 30 per weekday after the day filter.
const SCHEDULE = Array.from({ length: 210 }, (_, index) => {
  const day = DAYS[index % DAYS.length];
  const label = day[0].toUpperCase() + day.slice(1) + 's';
  return animeEntry(3000 + index, {
    airing: true,
    status: 'Currently Airing',
    broadcast: { day: label, time: '00:00', timezone: 'Asia/Tokyo', string: `${label} at 00:00 (JST)` },
  });
});

// 30 studio titles.
const PRODUCER = Array.from({ length: 30 }, (_, index) => animeEntry(4000 + index));

// --- Mock Yomi /v4 upstream ------------------------------------------------

function reject(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function readInt(params, name, { fallback, min, max } = {}) {
  const raw = params.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) reject(`Invalid ${name}: ${raw}`);
  const value = Number.parseInt(raw, 10);
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) reject(`Invalid ${name}: ${raw}`);
  return value;
}

function readBool(params, name, fallback) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const text = raw.toLowerCase();
  if (text === '' || text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  reject(`Invalid ${name}: ${raw}`);
}

function readEnum(params, name, allowed) {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const value = raw.toLowerCase();
  if (!allowed.includes(value)) reject(`Invalid ${name}: ${raw}`);
  return value;
}

function readFloat(params, name, { min, max } = {}) {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) reject(`Invalid ${name}: ${raw}`);
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || (min !== undefined && value < min) || (max !== undefined && value > max)) {
    reject(`Invalid ${name}: ${raw}`);
  }
  return value;
}

function jikanPage(list, page, limit) {
  const total = list.length;
  const start = (page - 1) * limit;
  const data = list.slice(start, start + limit);
  const lastPage = Math.max(Math.ceil(total / limit), 1);
  return {
    pagination: {
      last_visible_page: lastPage,
      has_next_page: page < lastPage,
      current_page: page,
      items: { count: data.length, total, per_page: limit },
    },
    data,
  };
}

function topAnimePage(page, limit) {
  const data = Array.from({ length: limit }, (_, index) => animeEntry(100000 + page * 100 + index));
  return {
    pagination: {
      last_visible_page: 10000,
      has_next_page: true,
      current_page: page,
      items: { count: data.length, total: null, per_page: limit },
    },
    data,
  };
}

const ORDER_VALUES = [
  'mal_id', 'title', 'start_date', 'end_date', 'episodes', 'score', 'scored_by',
  'rank', 'popularity', 'members', 'favorites', 'type', 'rated', 'rating',
];
const ORDER_UNSUPPORTED = ['mal_id', 'scored_by', 'rank', 'popularity', 'favorites'];

// Speaks the same contract as src/api/*: the shapes above and the query
// validation below are what those routes accept or reject.
function handleUpstream(rawUrl) {
  const { pathname, searchParams: q } = new URL(rawUrl);

  if (pathname === '/v4/top/anime') {
    const page = readInt(q, 'page', { fallback: 1, min: 1 });
    const limit = readInt(q, 'limit', { fallback: 25, min: 1, max: 25 });
    // src/api/top.js: MAL ranking rows carry no rating, so sfw is a 400.
    if (readBool(q, 'sfw', false)) reject('sfw is not supported for /top/anime');
    if (q.has('rating')) reject('rating is not supported for /top/anime');
    readEnum(q, 'type', ['tv', 'movie', 'ova', 'special', 'ona', 'music', 'cm', 'pv', 'tv_special']);
    readEnum(q, 'filter', ['airing', 'upcoming', 'bypopularity', 'favorite']);
    return topAnimePage(page, limit);
  }

  if (pathname === '/v4/seasons/now' || /^\/v4\/seasons\/\d+\/[a-z]+$/.test(pathname)) {
    const page = readInt(q, 'page', { fallback: 1, min: 1 });
    const limit = readInt(q, 'limit', { fallback: 25, min: 1, max: 25 });
    const sfw = readBool(q, 'sfw', false);
    readBool(q, 'continuing', false);
    if (pathname !== '/v4/seasons/now') {
      const parts = pathname.split('/');
      const year = Number.parseInt(parts[3], 10);
      const season = parts[4];
      if (!(year >= 1917 && year <= 2100) || !['winter', 'spring', 'summer', 'fall'].includes(season)) {
        reject('Invalid year or season');
      }
    }
    const list = sfw ? SEASON.filter((entry) => !String(entry.rating).startsWith('Rx')) : SEASON;
    return jikanPage(list, page, limit);
  }

  if (pathname === '/v4/schedules' || /^\/v4\/schedules\/[a-z]+$/.test(pathname)) {
    const page = readInt(q, 'page', { fallback: 1, min: 1 });
    const limit = readInt(q, 'limit', { fallback: 25, min: 1, max: 25 });
    const sfw = readBool(q, 'sfw', false);
    let filter;
    if (pathname === '/v4/schedules') {
      filter = readEnum(q, 'filter', DAYS);
    } else {
      filter = pathname.split('/').pop();
      if (!DAYS.includes(filter)) reject(`Invalid filter: ${filter}`);
    }
    let list = filter ? SCHEDULE.filter((entry) => String(entry.broadcast.day).toLowerCase() === `${filter}s`) : SCHEDULE;
    if (sfw) list = list.filter((entry) => !String(entry.rating).startsWith('Rx'));
    return jikanPage(list, page, limit);
  }

  const producer = /^\/v4\/producers\/(\d+)\/anime$/.exec(pathname);
  if (producer) {
    if (!(Number.parseInt(producer[1], 10) > 0)) reject('Invalid id');
    const page = readInt(q, 'page', { fallback: 1, min: 1 });
    const limit = readInt(q, 'limit', { fallback: 25, min: 1, max: 100 });
    readEnum(q, 'order_by', ['members', 'score', 'start_date', 'title']);
    readEnum(q, 'sort', ['asc', 'desc']);
    readBool(q, 'sfw', false);
    return jikanPage(PRODUCER, page, limit);
  }

  if (pathname === '/v4/anime') {
    const page = readInt(q, 'page', { fallback: 1, min: 1 });
    const limit = readInt(q, 'limit', { fallback: 25, min: 1, max: 50 });
    const orderBy = readEnum(q, 'order_by', ORDER_VALUES);
    if (orderBy && ORDER_UNSUPPORTED.includes(orderBy)) reject(`order_by=${orderBy} is not supported by this server`);
    readEnum(q, 'sort', ['asc', 'desc']);
    const sfw = readBool(q, 'sfw', false);
    const minScore = readFloat(q, 'min_score', { min: 0, max: 10 });
    const term = q.get('q');
    if (term && term.length < 3) reject('Search queries require at least 3 characters');
    let list = ANIME;
    if (minScore !== undefined) list = list.filter((entry) => entry.score >= minScore);
    if (sfw) list = list.filter((entry) => !String(entry.rating).startsWith('Rx'));
    return jikanPage(list, page, limit);
  }

  throw Object.assign(new Error(`not found: ${pathname}`), { status: 404 });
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
    try {
      return new Response(JSON.stringify(handleUpstream(url)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ message: err.message }), {
        status: err && err.status ? err.status : 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

// --- Addon server ---------------------------------------------------------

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

// --- Assertions -----------------------------------------------------------

function oneCall(calls) {
  assert.equal(calls.length, 1, `expected one upstream call, got ${calls.length}: ${calls.join(', ')}`);
  return new URL(calls[0]);
}

function assertPreview(meta) {
  assert.equal(typeof meta, 'object');
  assert.match(meta.id, /^mal:\d+$/);
  assert.equal(meta.type, 'anime');
  assert.equal(typeof meta.name, 'string');
  assert.ok(meta.name.length > 0, 'preview has a name');
  assert.equal(meta.posterShape, 'poster');
  assert.match(meta.poster, /^https:\/\/cdn\.myanimelist\.net\/images\/anime\/\d+l\.jpg$/);
  assert.match(meta.releaseInfo, /^\d{4}(?:-(?:\d{4})?)?$/);
  assert.match(meta.imdbRating, /^\d+(?:\.\d+)?$/);
  assert.ok(Array.isArray(meta.genres) && meta.genres.every((genre) => typeof genre === 'string'));
}

function assertMetas(body, exact) {
  assert.ok(Array.isArray(body.metas), 'catalog response is { metas }');
  if (exact !== undefined) assert.equal(body.metas.length, exact);
  for (const meta of body.metas) assertPreview(meta);
}

// --- Tests ----------------------------------------------------------------

test('seasonal maps year/season extras onto the seasons API', async (t) => {
  const calls = mockUpstream(t);

  let res = await request('/catalog/anime/yomi-seasonal.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  let url = oneCall(calls);
  assert.equal(url.pathname, '/v4/seasons/now');
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.get('continuing'), 'true');
  assert.equal(url.searchParams.has('sfw'), false);

  calls.length = 0;
  res = await request('/catalog/anime/yomi-seasonal/year=2025&season=fall.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  url = oneCall(calls);
  assert.equal(url.pathname, '/v4/seasons/2025/fall');
  assert.equal(url.searchParams.get('continuing'), 'true');

  // Extras also arrive as plain query parameters when no path segment is used.
  calls.length = 0;
  res = await request('/catalog/anime/yomi-seasonal.json?year=2025&season=fall');
  assert.equal(res.status, 200);
  url = oneCall(calls);
  assert.equal(url.pathname, '/v4/seasons/2025/fall');
});

test('seasonal ignores half or invalid year/season extras', async (t) => {
  const calls = mockUpstream(t);

  for (const extra of ['year=2025', 'season=fall', 'year=1900&season=fall', 'year=2025&season=monsoon']) {
    calls.length = 0;
    const res = await request(`/catalog/anime/yomi-seasonal/${extra}.json`);
    assert.equal(res.status, 200, extra);
    assert.deepEqual(res.body.metas, [], extra);
    assert.equal(calls.length, 0, extra);
  }
});

test('seasonal forwards skip and SFW', async (t) => {
  const calls = mockUpstream(t);

  let res = await request('/catalog/anime/yomi-seasonal/skip=25.json');
  assert.equal(res.status, 200);
  assert.equal(res.body.metas.length, 5, 'page 2 of the 30-entry fixture');
  let url = oneCall(calls);
  assert.equal(url.searchParams.get('page'), '2');

  calls.length = 0;
  res = await request('/catalog/anime/yomi-seasonal/sfw=true&skip=25.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  url = oneCall(calls);
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('sfw'), 'true');
  assert.equal(url.searchParams.get('continuing'), 'true');
});

test('studio requires a studio id and forwards skip and SFW', async (t) => {
  const calls = mockUpstream(t);

  for (const suffix of ['', '/studio=abc', '/studio=0']) {
    calls.length = 0;
    const res = await request(`/catalog/anime/yomi-studio${suffix}.json`);
    assert.equal(res.status, 200, suffix);
    assert.deepEqual(res.body.metas, [], suffix);
    assert.equal(calls.length, 0, suffix);
  }

  calls.length = 0;
  let res = await request('/catalog/anime/yomi-studio/studio=1.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  let url = oneCall(calls);
  assert.equal(url.pathname, '/v4/producers/1/anime');
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.get('order_by'), 'members');
  assert.equal(url.searchParams.get('sort'), 'desc');
  assert.equal(url.searchParams.has('sfw'), false);

  calls.length = 0;
  res = await request('/catalog/anime/yomi-studio/studio=1&skip=25&sfw=true.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  url = oneCall(calls);
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('sfw'), 'true');
  assert.equal(res.body.metas.length, 5);
});

test('airing today follows the UTC weekday and forwards skip and SFW', async (t) => {
  const calls = mockUpstream(t);
  const weekdayOf = (date) => DAYS[(date.getUTCDay() + 6) % 7];

  const beforeRequest = new Date();
  let res = await request('/catalog/anime/yomi-airing-today.json');
  const afterRequest = new Date();
  assert.equal(res.status, 200);
  assertMetas(res.body);
  let url = oneCall(calls);
  assert.equal(url.pathname, '/v4/schedules');
  const weekdays = new Set([weekdayOf(beforeRequest), weekdayOf(afterRequest)]);
  assert.ok(weekdays.has(url.searchParams.get('filter')), 'filter is the current UTC weekday');
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.has('sfw'), false);

  calls.length = 0;
  res = await request('/catalog/anime/yomi-airing-today/skip=25&sfw=true.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  url = oneCall(calls);
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('sfw'), 'true');
  assert.equal(res.body.metas.length, 5);
});

test('hidden gems uses the filterable /anime search and stays bounded with SFW', async (t) => {
  const calls = mockUpstream(t);

  let res = await request('/catalog/anime/yomi-hidden-gems.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  let url = oneCall(calls);
  assert.equal(url.pathname, '/v4/anime');
  assert.equal(url.searchParams.get('order_by'), 'members');
  assert.equal(url.searchParams.get('sort'), 'asc');
  assert.equal(url.searchParams.get('min_score'), '8');
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.has('sfw'), false);

  // A non-aligned skip crosses exactly two upstream pages, then stops.
  calls.length = 0;
  res = await request('/catalog/anime/yomi-hidden-gems/skip=30&sfw=true.json');
  assert.equal(res.status, 200);
  assertMetas(res.body, 25);
  const urls = calls.map((call) => new URL(call));
  assert.deepEqual(urls.map((u) => u.searchParams.get('page')), ['2', '3']);
  for (const u of urls) {
    assert.equal(u.pathname, '/v4/anime');
    assert.equal(u.searchParams.get('sfw'), 'true');
    assert.equal(u.searchParams.get('min_score'), '8');
  }

  // Past the dataset the terminal empty page ends the scan after one call.
  calls.length = 0;
  res = await request('/catalog/anime/yomi-hidden-gems/skip=1000&sfw=true.json');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.metas, []);
  assert.equal(calls.length, 1);
});

test('random is stable within a day and advances one stride on skip', async (t) => {
  const calls = mockUpstream(t);

  let res = await request('/catalog/anime/yomi-random.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  let url = oneCall(calls);
  assert.equal(url.pathname, '/v4/top/anime');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.has('sfw'), false);
  const firstPage = Number(url.searchParams.get('page'));
  assert.ok(firstPage >= 1 && firstPage <= 500, `page ${firstPage} is inside the Top Anime span`);

  calls.length = 0;
  res = await request('/catalog/anime/yomi-random.json');
  assert.equal(res.status, 200);
  url = oneCall(calls);
  assert.equal(Number(url.searchParams.get('page')), firstPage, 'same UTC day, same page');

  calls.length = 0;
  res = await request('/catalog/anime/yomi-random/skip=25.json');
  assert.equal(res.status, 200);
  assertMetas(res.body);
  url = oneCall(calls);
  const secondPage = Number(url.searchParams.get('page'));
  assert.equal((secondPage - firstPage + 500) % 500, 137, 'skip advances one stride');
});

test('SFW random walks the four score-sorted /anime pages in a daily order', async (t) => {
  const calls = mockUpstream(t);

  const pages = [];
  for (const skip of [0, 25, 50, 75]) {
    calls.length = 0;
    const res = await request(`/catalog/anime/yomi-random/skip=${skip}&sfw=true.json`);
    assert.equal(res.status, 200);
    assertMetas(res.body, 25);
    const url = oneCall(calls);
    assert.equal(url.pathname, '/v4/anime', 'SFW random never asks /top/anime for sfw');
    assert.equal(url.searchParams.get('order_by'), 'score');
    assert.equal(url.searchParams.get('sort'), 'desc');
    assert.equal(url.searchParams.get('sfw'), 'true');
    assert.equal(url.searchParams.get('limit'), '25');
    pages.push(Number(url.searchParams.get('page')));
  }
  assert.deepEqual([...pages].sort(), [1, 2, 3, 4], 'the daily order covers the four pages exactly once');

  calls.length = 0;
  await request('/catalog/anime/yomi-random/sfw=true.json');
  assert.equal(Number(oneCall(calls).searchParams.get('page')), pages[0], 'the daily order is stable');

  // A skip inside a page continues across the next page of the same order.
  calls.length = 0;
  const within = await request('/catalog/anime/yomi-random/skip=10&sfw=true.json');
  assert.equal(within.status, 200);
  assertMetas(within.body, 25);
  const pagesWithin = calls.map((call) => Number(new URL(call).searchParams.get('page')));
  assert.deepEqual(pagesWithin, pages.slice(0, 2), 'skip=10 slices across the first two ordered pages');

  // The pool is exactly four pages: later skips end instead of scanning on.
  calls.length = 0;
  const past = await request('/catalog/anime/yomi-random/skip=100&sfw=true.json');
  assert.equal(past.status, 200);
  assert.deepEqual(past.body.metas, []);
  assert.equal(calls.length, 0);
});
