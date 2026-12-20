const assert = require('node:assert');
const { test } = require('node:test');
const { extractFribbTuples, mergeTuples, buildEpisodeIndex, makeEpisodeLookup } = require('../src/addon/refresh');

test('extractFribbTuples dedups by first present id and skips empties', () => {
  const tuples = extractFribbTuples([
    { mal_id: 5114, anilist_id: 5114, kitsu_id: 3936, anidb_id: 6107 },
    { mal_id: 5114, anilist_id: 9999 }, // duplicate mal key: first wins
    { anilist_id: 1, kitsu_id: 1, anidb_id: 23 },
    { mal_id: 0, anilist_id: 0 },
    {},
  ]);
  assert.deepStrictEqual(tuples, [
    [5114, 5114, 3936, 6107],
    [0, 1, 1, 23],
  ]);
});

test('mergeTuples is Fribb-primary, fills from Otaku, applies edits last', () => {
  const fribb = [
    [5114, 5114, 3936, 6107],
    [1, 1, 1, 23],
    [0, 77, 0, 0],
  ];
  const otaku = [
    { malId: 5114, anilistId: 5114, kitsuId: 3936, anidbId: 6107, imdbId: 'tt1355642' },
    { malId: 1, anilistId: 1, kitsuId: 1, anidbId: 23, imdbId: 'tt0213338' },
    { malId: 999, anilistId: 999, kitsuId: 888, anidbId: 0, imdbId: null },
  ];
  const merged = mergeTuples(fribb, otaku, {
    999: { anidb_id: 777 },
    12345: { anilist_id: 12345 },
    5114: { kitsu_id: null },
  });
  assert.deepStrictEqual(merged[0], [5114, 5114, 0, 6107, 'tt1355642']);
  assert.deepStrictEqual(merged[1], [1, 1, 1, 23, 'tt0213338']);
  assert.deepStrictEqual(merged[2], [0, 77, 0, 0, null]);
  assert.deepStrictEqual(merged[3], [999, 999, 888, 777, null]);
  assert.deepStrictEqual(merged[4], [12345, 12345, 0, 0, null]);
});

test('buildEpisodeIndex + lookup handle multi-season MAL entries', () => {
  const index = buildEpisodeIndex({
    'mal:20958': {
      'tmdb_show:99999:s1': { '1-13': '1-13' },
      'tmdb_show:99999:s2': { '14-25': '1-12' },
      'tvdb_show:81012:s1': { '1-13': '1-13' },
      'anidb:10667:R': { '1-13': '1-13' },
    },
    'mal:5114': { 'tmdb_show:31911:s1': { '1-64': '1-64' } },
  });
  assert.strictEqual(index['20958'].tmdbId, 99999);
  assert.strictEqual(index['20958'].tvdbId, 81012);
  const lookup = makeEpisodeLookup(index, 20958, 'tt15153470');
  assert.deepStrictEqual(lookup(1), { imdbId: 'tt15153470', imdbSeason: 1, imdbEpisode: 1 });
  assert.deepStrictEqual(lookup(14), { imdbId: 'tt15153470', imdbSeason: 2, imdbEpisode: 1 });
  assert.strictEqual(lookup(99), null);
  assert.strictEqual(makeEpisodeLookup(index, 5114, 'tt1355642')(64).imdbEpisode, 64);
});

test('makeEpisodeLookup returns null when overlapping ranges disagree', () => {
  const index = {
    '1': {
      tmdbId: 100,
      tvdbId: null,
      ranges: [
        { s: 1, a: 1, b: 12, o: 0 },
        { s: 2, a: 10, b: 20, o: -9 },
      ],
    },
    '2': {
      tmdbId: 101,
      tvdbId: null,
      ranges: [
        { s: 1, a: 1, b: 12, o: 0 },
        { s: 1, a: 10, b: 20, o: 0 },
      ],
    },
  };
  const disagreeing = makeEpisodeLookup(index, 1, 'tt0000001');
  assert.deepStrictEqual(disagreeing(5), { imdbId: 'tt0000001', imdbSeason: 1, imdbEpisode: 5 });
  assert.strictEqual(disagreeing(10), null);
  assert.strictEqual(disagreeing(12), null);
  assert.deepStrictEqual(disagreeing(13), { imdbId: 'tt0000001', imdbSeason: 2, imdbEpisode: 4 });

  const agreeing = makeEpisodeLookup(index, 2, 'tt0000002');
  assert.deepStrictEqual(agreeing(10), { imdbId: 'tt0000002', imdbSeason: 1, imdbEpisode: 10 });
});
