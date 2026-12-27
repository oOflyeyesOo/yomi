'use strict';

// Focused tests for src/addon/meta.js: id canonicalization, the upstream
// error contract, parallel payload fetches, crosswalk/external enrichment,
// partial Kitsu episode lists, type compatibility and alias-index upkeep.
// External lookups are replaced so the file stays offline; the Yomi API is an
// injected getJson.

// A short shared artwork budget keeps the timeout test fast; the settings
// store is isolated so no live DB can ever be opened.
process.env.DB_PATH = ':memory:';
process.env.ARTWORK_FALLBACK_BUDGET_MS = '80';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadMeta } = require('../src/addon/meta');
const external = require('../src/addon/external');

const externalStubs = {};
for (const name of ['findImdbIdByTitle', 'findKitsuIdByMalId', 'getEpisodes', 'findLogoByTvdbId', 'getAnilistBanner', 'tmdbFindByImdb', 'findTvdbPoster']) {
  externalStubs[name] = async () => null;
  external[name] = (...args) => externalStubs[name](...args);
}

function resetStubs() {
  externalStubs.findImdbIdByTitle = async () => null;
  externalStubs.findKitsuIdByMalId = async () => null;
  externalStubs.getEpisodes = async () => [];
  externalStubs.findLogoByTvdbId = async () => null;
  externalStubs.getAnilistBanner = async () => null;
  externalStubs.tmdbFindByImdb = async () => null;
  externalStubs.findTvdbPoster = async () => null;
}

function makeState(options = {}) {
  const records = options.records || {};
  return {
    crosswalk: {
      byMalId: (id) => records[id] || null,
      byKitsuId: (id) => (options.kitsuRecords || {})[id] || null,
      byImdbId: (id) => (options.imdbRecords || {})[id] || null,
      byAnilistId: () => null,
      byAnidbId: () => null,
    },
    episodeIndex: options.episodeIndex || {},
    aliasIndex: options.aliasIndex,
  };
}

function fullEntry(overrides = {}) {
  return {
    mal_id: 5114,
    title: 'Fullmetal Alchemist: Brotherhood',
    title_english: 'Fullmetal Alchemist: Brotherhood',
    title_japanese: '鋼の錬金術師',
    title_synonyms: ['Hagane no Renkinjutsushi'],
    images: { jpg: { large_image_url: 'https://cdn.example/l.jpg' } },
    trailer: { youtube_id: 'abc123' },
    type: 'TV',
    episodes: 64,
    synopsis: 'Two brothers pay the price.',
    score: 9.09,
    year: 2009,
    aired: { from: '2009-04-05T00:00:00+00:00', prop: { from: { year: 2009 }, to: { year: null } } },
    genres: [{ name: 'Action' }],
    url: 'https://myanimelist.net/anime/5114',
    ...overrides,
  };
}

function jsonFetcher(routes) {
  const calls = [];
  const getJson = async (path) => {
    calls.push(path);
    const entry = routes[path];
    if (entry === undefined) {
      const err = new Error(`Yomi ${path} -> 404`);
      err.status = 404;
      throw err;
    }
    if (entry instanceof Error) throw entry;
    return typeof entry === 'function' ? entry() : entry;
  };
  getJson.calls = calls;
  return getJson;
}

test('ids that cannot be canonicalized return null before any work', async () => {
  resetStubs();
  let fetched = 0;
  const getJson = async () => {
    fetched += 1;
    return { data: fullEntry() };
  };
  assert.equal(await loadMeta(makeState(), 'anime', 'not-an-id', null, getJson), null);
  assert.equal(await loadMeta(makeState(), 'anime', 'mal:0', null, getJson), null);
  assert.equal(fetched, 0);
});

test('an unknown upstream title is null, other upstream failures propagate', async () => {
  resetStubs();
  assert.equal(await loadMeta(makeState(), 'anime', 'mal:5114', null, jsonFetcher({})), null);

  const boom = new Error('Yomi /anime/5114/full -> 500');
  boom.status = 500;
  await assert.rejects(
    () => loadMeta(makeState(), 'anime', 'mal:5114', null, jsonFetcher({ '/anime/5114/full': boom })),
    /500/
  );
});

test('maps a full meta with crosswalk ids, preferences, links and the anime namespace', async () => {
  resetStubs();
  externalStubs.findImdbIdByTitle = async () => {
    throw new Error('crosswalk imdb must win');
  };
  externalStubs.findKitsuIdByMalId = async () => {
    throw new Error('crosswalk kitsu must win');
  };
  externalStubs.getEpisodes = async () => [
    { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First' } },
  ];
  externalStubs.findLogoByTvdbId = async (id) => (id === 777 ? 'https://cdn.example/logo.png' : null);

  const state = makeState({
    records: { 5114: { malId: 5114, kitsuId: 42, anilistId: 9999, imdbId: 'tt1355642', tvdbId: 777 } },
    episodeIndex: { 5114: { tvdbId: 777 } },
  });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 1 }) },
    '/anime/5114/characters': { data: [{ character: { name: 'Elric, Edward' } }] },
  });

  const meta = await loadMeta(state, 'anime', 'mal:5114', { language: 'japanese' }, getJson);

  assert.equal(meta.id, 'mal:5114');
  assert.equal(meta.type, 'anime');
  assert.equal(meta.name, '鋼の錬金術師');
  assert.equal(meta.logo, 'https://cdn.example/logo.png');
  assert.equal(meta.imdb_id, 'tt1355642');
  assert.deepEqual(meta.cast, ['Edward Elric']);
  assert.equal(meta.videos[0].id, 'mal:5114:1');
  assert.equal(meta.videos[0].title, 'First');

  const links = Object.fromEntries(meta.links.map((link) => [link.category, link.url]));
  assert.equal(links.imdb, 'https://www.imdb.com/title/tt1355642');
  assert.equal(links.mal, 'https://myanimelist.net/anime/5114');
  assert.equal(links.anilist, 'https://anilist.co/anime/9999');
  assert.equal(links.kitsu, 'https://kitsu.app/anime/42');

  // Both payloads are requested for the same title in one pass.
  assert.deepEqual(getJson.calls, ['/anime/5114/full', '/anime/5114/characters']);
});

test('the imdb gap-fill gets primary/alternate titles, year and title type', async () => {
  resetStubs();
  const seen = [];
  externalStubs.findImdbIdByTitle = async (title, year, options) => {
    seen.push({ title, year, options });
    return 'TT1355642';
  };
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJson);

  assert.equal(meta.imdb_id, 'tt1355642');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].title, 'Fullmetal Alchemist: Brotherhood');
  assert.equal(seen[0].year, 2009);
  assert.equal(seen[0].options.titleType, 'series');
  assert.deepEqual(seen[0].options.alternateTitles, ['Hagane no Renkinjutsushi', '鋼の錬金術師']);

  const movieFetcher = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ type: 'Movie', episodes: 1 }) },
    '/anime/5114/characters': { data: [] },
  });
  const movie = await loadMeta(makeState(), 'anime', 'mal:5114', null, movieFetcher);
  assert.equal(seen[1].options.titleType, 'movie');
  assert.equal(movie.type, 'anime');
});

test('a partial Kitsu episode list keeps every episode Yomi knows about', async () => {
  resetStubs();
  externalStubs.getEpisodes = async () => [
    { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First' } },
    { attributes: { number: 2, seasonNumber: 1, canonicalTitle: 'Second' } },
  ];
  const state = makeState({ records: { 5114: { malId: 5114, kitsuId: 42 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 4 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.equal(meta.videos.length, 4);
  assert.deepEqual(meta.videos.map((video) => video.title), ['First', 'Second', 'Episode 3', 'Episode 4']);
});

test('partial Kitsu numbering is deduped against the synthesized fallback', async () => {
  resetStubs();
  externalStubs.getEpisodes = async () => [
    { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First' } },
    { attributes: { number: 3, seasonNumber: 1, canonicalTitle: 'Third' } },
  ];
  // A complete IMDb lookup would map the partial third episode to absolute 2
  // and collide with the synthesized episode 2; the partial guard skips it.
  const state = makeState({
    records: { 5114: { malId: 5114, kitsuId: 42, imdbId: 'tt1355642' } },
    episodeIndex: { 5114: { ranges: [{ s: 1, a: 1, b: 4, o: 0 }] } },
  });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 4 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.deepEqual(meta.videos.map((video) => video.title), [
    'First',
    'Episode 2',
    'Third',
    'Episode 4',
  ]);
  const ids = meta.videos.map((video) => video.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(meta.videos.some((video) => 'imdbEpisode' in video), false);
});

test('a tvdb title id keeps the tvdb season:episode video family', async () => {
  resetStubs();
  const state = makeState({ episodeIndex: { 5114: { tvdbId: 123 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 2 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'tvdb:123:1:2', null, getJson);

  assert.equal(meta.id, 'tvdb:123');
  assert.deepEqual(meta.videos.map((video) => video.id), ['tvdb:123:1:1', 'tvdb:123:1:2']);
});

test('canonical tt ids drive the meta id and the video id space', async () => {
  resetStubs();
  externalStubs.getEpisodes = async () => [
    { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First' } },
  ];
  const state = makeState({
    imdbRecords: { tt0133093: { malId: 5114, kitsuId: 42, imdbId: 'tt0133093' } },
  });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 2 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'tt0133093:2:5', null, getJson);

  assert.equal(meta.id, 'tt0133093');
  assert.equal(meta.imdb_id, 'tt0133093');
  assert.equal(meta.videos[0].id, 'tt0133093:1:1');
});

test('a kitsu input resolves through the crosswalk and keeps its id space', async () => {
  resetStubs();
  externalStubs.getEpisodes = async (id) => {
    assert.equal(id, 42);
    return [{ attributes: { number: 1, canonicalTitle: 'First' } }];
  };
  const state = makeState({ kitsuRecords: { 42: { malId: 5114, kitsuId: 42 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 1 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'kitsu:42', null, getJson);

  assert.equal(meta.id, 'kitsu:42');
  assert.equal(meta.videos[0].id, 'kitsu:42:1');
});

test('alias index upkeep gets the titles and never fails the meta', async () => {
  resetStubs();
  const added = [];
  const aliasIndex = {
    add(record) {
      added.push(record);
      throw new Error('index full');
    },
  };
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  });

  // "anime" is the requested umbrella; the index stores MAL's real kind so
  // later filtering by movie/series still works.
  const meta = await loadMeta(makeState({ aliasIndex }), 'anime', 'mal:5114', null, getJson);

  assert.equal(meta.id, 'mal:5114');
  assert.equal(added.length, 1);
  assert.equal(added[0].malId, 5114);
  assert.equal(added[0].type, 'series');
  assert.equal(added[0].year, 2009);
  assert.ok(added[0].titles.includes('Hagane no Renkinjutsushi'));
});

test('a characters failure keeps the meta with an empty cast', async () => {
  resetStubs();
  const boom = new Error('characters boom');
  boom.status = 500;
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': boom,
  });

  const meta = await loadMeta(makeState(), 'series', 'mal:5114', null, getJson);

  assert.equal(meta.id, 'mal:5114');
  assert.equal('cast' in meta, false);
});

test('a partial Kitsu list from a later season keeps ids unique and every episode', async () => {
  resetStubs();
  // Kitsu returns only seven episodes and numbers them as season 2. The
  // synthesized fallback is season 1, so season:episode keys never collide
  // even though both lists share the same video id space.
  externalStubs.getEpisodes = async () =>
    Array.from({ length: 7 }, (_, i) => ({
      attributes: { number: i + 1, seasonNumber: 2, canonicalTitle: `Second ${i + 1}` },
    }));
  const state = makeState({ records: { 5114: { malId: 5114, kitsuId: 42 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 24 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  const ids = meta.videos.map((video) => video.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(meta.videos.length, 24);
  // Rich Kitsu entries are preserved...
  assert.deepEqual(
    meta.videos.filter((video) => video.season === 2).map((video) => video.title),
    ['Second 1', 'Second 2', 'Second 3', 'Second 4', 'Second 5', 'Second 6', 'Second 7']
  );
  // ...and the synthesized fallback still fills every remaining episode.
  assert.deepEqual(
    meta.videos.map((video) => video.episode).sort((a, b) => a - b),
    Array.from({ length: 24 }, (_, i) => i + 1)
  );
});

test('a missing AniList banner falls back to a kind-matched TMDB backdrop', async () => {
  resetStubs();
  const calls = [];
  externalStubs.tmdbFindByImdb = async (imdbId, options) => {
    calls.push({ imdbId, options });
    return { tmdbId: 77, mediaType: 'tv', backdrop: 'https://image.tmdb.org/t/p/w1280/b.jpg' };
  };
  const state = makeState({ records: { 5114: { malId: 5114, imdbId: 'tt1355642' } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.equal(meta.background, 'https://image.tmdb.org/t/p/w1280/b.jpg');
  assert.deepEqual(calls, [{ imdbId: 'tt1355642', options: { titleType: 'series' } }]);
});

test('an AniList banner wins over the TMDB fallback', async () => {
  resetStubs();
  let tmdbCalls = 0;
  externalStubs.getAnilistBanner = async () => 'https://img.example/banner.jpg';
  externalStubs.tmdbFindByImdb = async () => {
    tmdbCalls += 1;
    return null;
  };
  const state = makeState({ records: { 5114: { malId: 5114, imdbId: 'tt1355642' } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.equal(meta.background, 'https://img.example/banner.jpg');
  assert.equal(tmdbCalls, 0);
});

test('a missing poster falls back to TheTVDB only with a verified tvdb id', async () => {
  resetStubs();
  const calls = [];
  externalStubs.findTvdbPoster = async (id) => {
    calls.push(id);
    return 'https://artworks.thetvdb.com/banners/posters/55.jpg';
  };
  const state = makeState({ records: { 5114: { malId: 5114, tvdbId: 55 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0, images: null }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.equal(meta.id, 'mal:5114');
  assert.equal(meta.poster, 'https://artworks.thetvdb.com/banners/posters/55.jpg');
  assert.deepEqual(calls, [55]);

  // A poster Yomi already has means no provider call.
  calls.length = 0;
  await loadMeta(state, 'series', 'mal:5114', null, jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  }));
  assert.deepEqual(calls, []);
});

test('provider failures leave the meta without artwork', async () => {
  resetStubs();
  externalStubs.tmdbFindByImdb = async () => {
    throw new Error('tmdb down');
  };
  externalStubs.findTvdbPoster = async () => {
    throw new Error('tvdb down');
  };
  const state = makeState({ records: { 5114: { malId: 5114, imdbId: 'tt1355642', tvdbId: 55 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0, images: null }) },
    '/anime/5114/characters': { data: [] },
  });

  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);

  assert.equal(meta.id, 'mal:5114');
  assert.equal('poster' in meta, false);
  assert.equal('background' in meta, false);
});

test('a hanging provider only delays the meta by the shared artwork budget', async () => {
  resetStubs();
  externalStubs.tmdbFindByImdb = () => new Promise(() => {});
  externalStubs.findTvdbPoster = () => new Promise(() => {});
  const state = makeState({ records: { 5114: { malId: 5114, imdbId: 'tt1355642', tvdbId: 55 } } });
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0, images: null }) },
    '/anime/5114/characters': { data: [] },
  });

  const started = Date.now();
  const meta = await loadMeta(state, 'series', 'mal:5114', null, getJson);
  const elapsed = Date.now() - started;

  assert.equal(meta.id, 'mal:5114');
  assert.ok(elapsed < 500, `meta waited ${elapsed}ms for hanging providers`);
});

test('no verified IMDb id means no TMDB call', async () => {
  resetStubs();
  let tmdbCalls = 0;
  externalStubs.tmdbFindByImdb = async () => {
    tmdbCalls += 1;
    return null;
  };
  const getJson = jsonFetcher({
    '/anime/5114/full': { data: fullEntry({ episodes: 0 }) },
    '/anime/5114/characters': { data: [] },
  });

  await loadMeta(makeState(), 'series', 'mal:5114', null, getJson);

  assert.equal(tmdbCalls, 0);
});

test('a mismatched upstream title cannot be served under another MAL id', async () => {
  resetStubs();
  assert.equal(await loadMeta(makeState(), 'anime', 'mal:1', null,
    jsonFetcher({ '/anime/1/full': { data: fullEntry() } })), null);
});

test('duplicate provider rows cannot shift season offsets onto the wrong episodes', async () => {
  resetStubs();
  externalStubs.getEpisodes = async () => [1, 3, 3].map((number) => ({ attributes: { number } }));
  const state = makeState({
    records: { 5114: { malId: 5114, kitsuId: 123, imdbId: 'tt1355642' } },
    episodeIndex: { 5114: { ranges: [{ s: 2, a: 1, b: 3, o: 0 }] } },
  });
  const meta = await loadMeta(state, 'anime', 'mal:5114', null,
    jsonFetcher({ '/anime/5114/full': { data: fullEntry({ episodes: 3 }) } }));
  assert.deepEqual(meta.videos.map((v) => v.episode), [1, 2, 3]);
  assert.ok(meta.videos.every((v) => !v.imdbEpisode));
});
