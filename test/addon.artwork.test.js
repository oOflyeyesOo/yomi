'use strict';

// Focused tests for AniList banner artwork: only safe https URLs, keyed by the
// verified MAL id, served from the bounded TTL/LRU cache with single-flight,
// aborted within the <=1s budget, and passed to toMeta as background without
// ever failing the meta. global.fetch is mocked, so this file stays offline.

const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.ANILIST_BANNER_TIMEOUT_MS = '100';
process.env.FANART_APIKEY = 'test-key';

const calls = [];
let handler = async () => {
  throw new Error('no handler');
};
global.fetch = (url, options = {}) => {
  calls.push({ url: String(url), options });
  return handler(String(url), options);
};

const external = require('../src/addon/external');
const { loadMeta } = require('../src/addon/meta');

function reset() {
  external.__test.resetCaches();
  calls.length = 0;
  handler = async () => {
    throw new Error('no handler');
  };
}

function anilistResponse(payload, status = 200) {
  return async () => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
}

function bannerPayload({ idMal = 5114, bannerImage = 'https://cdn.example/banner.jpg' } = {}) {
  return { data: { Media: { idMal, bannerImage } } };
}

function fullEntry(overrides = {}) {
  return {
    mal_id: 5114,
    title: 'Fullmetal Alchemist: Brotherhood',
    title_english: 'Fullmetal Alchemist: Brotherhood',
    title_japanese: '鋼の錬金術師',
    title_synonyms: ['Hagane no Renkinjutsushi'],
    images: { jpg: { large_image_url: 'https://cdn.example/poster.jpg' } },
    trailer: { youtube_id: null },
    type: 'TV',
    episodes: 2,
    synopsis: 'Two brothers pay the price.',
    score: 9.09,
    year: 2009,
    aired: { from: '2009-04-05T00:00:00+00:00', prop: { from: { year: 2009 }, to: { year: null } } },
    genres: [{ name: 'Action' }],
    ...overrides,
  };
}

function metaState() {
  const record = { malId: 5114, kitsuId: 42, anilistId: 9999, imdbId: 'tt1355642', tvdbId: 777 };
  return {
    crosswalk: {
      byMalId: (id) => (id === 5114 ? record : null),
      byKitsuId: () => null,
      byAnilistId: () => null,
      byAnidbId: () => null,
      byImdbId: () => null,
    },
    episodeIndex: {},
  };
}

function metaFetcher() {
  return async (path) => {
    if (path === '/anime/5114/full') return { data: fullEntry() };
    if (path === '/anime/5114/characters') return { data: [] };
    throw Object.assign(new Error(`unexpected ${path}`), { status: 404 });
  };
}

test('a safe https banner is returned and cached by MAL id', async () => {
  reset();
  handler = anilistResponse(bannerPayload());
  assert.equal(await external.getAnilistBanner(5114), 'https://cdn.example/banner.jpg');
  assert.equal(await external.getAnilistBanner(5114), 'https://cdn.example/banner.jpg');
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].options.body);
  assert.match(body.query, /idMal/);
  assert.deepEqual(body.variables, { idMal: 5114 });
});

test('only https banner URLs without credentials are accepted', async () => {
  reset();
  for (const bannerImage of [
    'http://cdn.example/banner.jpg',
    'javascript:alert(1)',
    'https://user:pass@cdn.example/banner.jpg',
    'not a url',
  ]) {
    external.__test.caches.anilistBanner.clear();
    handler = anilistResponse(bannerPayload({ bannerImage }));
    assert.equal(await external.getAnilistBanner(5114), null, bannerImage);
  }
});

test('a banner for a different MAL id is rejected', async () => {
  reset();
  handler = anilistResponse(bannerPayload({ idMal: 1 }));
  assert.equal(await external.getAnilistBanner(5114), null);
});

test('a provider failure is null and is not cached', async () => {
  reset();
  handler = anilistResponse({}, 500);
  assert.equal(await external.getAnilistBanner(5114), null);
  assert.equal(await external.getAnilistBanner(5114), null);
  assert.equal(calls.length, 2);
});

test('a hanging provider is aborted within the configured budget', async () => {
  reset();
  handler = (url, options) =>
    new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  const started = Date.now();
  assert.equal(await external.getAnilistBanner(5114), null);
  assert.ok(Date.now() - started < 1000);
  assert.equal(calls.length, 1);
  assert.equal(await external.getAnilistBanner(5114), null);
  assert.equal(calls.length, 2); // failures are not cached
});

test('concurrent banner lookups share one request', async () => {
  reset();
  handler = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ok: true, status: 200, json: async () => bannerPayload() };
  };
  const [a, b] = await Promise.all([external.getAnilistBanner(5114), external.getAnilistBanner(5114)]);
  assert.equal(a, 'https://cdn.example/banner.jpg');
  assert.equal(b, a);
  assert.equal(calls.length, 1);
});

test('provider warnings never echo URLs or raw error messages', async () => {
  reset();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    handler = anilistResponse({}, 503);
    assert.equal(await external.getAnilistBanner(5114), null);
    handler = anilistResponse({}, 500);
    assert.equal(await external.findLogoByTvdbId(99), null);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /anilist banner failed \(status 503\)/);
  assert.match(warnings[1], /fanart logo failed \(status 500\)/);
  for (const line of warnings) {
    assert.doesNotMatch(line, /https?:/);
    assert.doesNotMatch(line, /5114/);
    assert.doesNotMatch(line, /tv\/99/);
  }
});

test('the meta pipeline passes the banner as background and survives artwork failure', async () => {
  reset();
  handler = async (url) => {
    if (url.includes('/episodes')) {
      return { ok: true, status: 200, json: async () => ({ data: [], meta: { count: 0 } }) };
    }
    if (url.includes('fanart')) return { ok: true, status: 200, json: async () => ({ clearlogo: [] }) };
    return { ok: true, status: 200, json: async () => bannerPayload() };
  };
  const originalBanner = external.getAnilistBanner;
  const seen = [];
  try {
    external.getAnilistBanner = async (malId) => {
      seen.push(malId);
      return 'https://cdn.example/banner.jpg';
    };
    let meta = await loadMeta(metaState(), 'series', 'mal:5114', null, metaFetcher());
    assert.equal(meta.id, 'mal:5114');
    assert.equal(meta.background, 'https://cdn.example/banner.jpg');
    assert.deepEqual(seen, [5114]);

    external.getAnilistBanner = async () => {
      throw new Error('artwork down');
    };
    meta = await loadMeta(metaState(), 'series', 'mal:5114', null, metaFetcher());
    assert.equal(meta.id, 'mal:5114');
    assert.equal(meta.background, 'https://cdn.example/poster.jpg');
    assert.equal(meta.videos.length, 2); // synthesized from Yomi's episode count
  } finally {
    external.getAnilistBanner = originalBanner;
  }
});
