// Contract tests for src/addon/ids.js: canonical Stremio title ids.
const assert = require('node:assert');
const { test } = require('node:test');
const { titleIdOf, prefixesFor } = require('../src/addon/ids');
const { toMeta } = require('../src/addon/mapping');

function check(cases) {
  for (const [input, expected] of cases) {
    assert.strictEqual(titleIdOf(input), expected, `titleIdOf(${JSON.stringify(input)})`);
  }
}

test('anime id spaces keep the prefix and drop the validated episode suffix', () => {
  check([
    ['mal:5114', 'mal:5114'],
    ['kitsu:42', 'kitsu:42'],
    ['anilist:21', 'anilist:21'],
    ['anidb:777', 'anidb:777'],
    ['simkl:99', 'simkl:99'],
    ['mal:5114:3', 'mal:5114'],
    ['kitsu:42:12', 'kitsu:42'],
    ['mal:007', 'mal:7'],
    ['mal:7:03', 'mal:7'],
    ['  mal:5114  ', 'mal:5114'],
    ['MAL:5114', 'mal:5114'],
  ]);
});

test('imdb ids stay tt-prefixed, keep leading zeros and drop the suffix', () => {
  check([
    ['tt0133093', 'tt0133093'],
    ['tt0000001', 'tt0000001'],
    ['tt0133093:1:2', 'tt0133093'],
    ['imdb:tt0133093', 'tt0133093'],
    ['imdb:tt0133093:2:5', 'tt0133093'],
    ['TT0133093', 'tt0133093'],
    ['tt0133093:0:5', 'tt0133093'],
  ]);
});

test('tvdb and tmdb ids validate an optional season:episode suffix and return the title', () => {
  check([
    ['tvdb:123', 'tvdb:123'],
    ['tmdb:456', 'tmdb:456'],
    ['tvdb:123:1:2', 'tvdb:123'],
    ['tmdb:456:0:3', 'tmdb:456'],
  ]);
});

test('AIOStreams hyphen separators normalize to colons', () => {
  check([
    ['mal-5114', 'mal:5114'],
    ['kitsu-42-7', 'kitsu:42'],
    ['anilist-21', 'anilist:21'],
    ['tt-0133093', 'tt0133093'],
    ['tt0133093-1-2', 'tt0133093'],
    ['imdb-tt0133093', 'tt0133093'],
    ['tvdb-123-1-2', 'tvdb:123'],
    ['tmdb-456', 'tmdb:456'],
  ]);
});

test('zero titles, unsafe integers, malformed parts and trailing garbage are rejected', () => {
  const bad = [
    '',
    '   ',
    'mal',
    'mal:',
    'mal::1',
    ':mal:1',
    'mal:0',
    'mal:000',
    'mal:1e3',
    'mal:1.5',
    'mal:0x10',
    'mal:+1',
    'mal:-1',
    'mal: 1',
    'mal:12abc',
    'mal:123:4:5',
    'mal:123:4:5:6',
    'mal:9007199254740992',
    'mal:12345678901234567890',
    'mal:123:9007199254740992',
    'unknown:123',
    '123',
    'tt',
    'ttabc',
    'tt123abc',
    'tt0',
    'tt000',
    'tt123:1',
    'tt123:1:2:3',
    'imdb:123',
    'imdb:tt',
    'imdb:ttabc',
    'tvdb:0',
    'tvdb:0:1:2',
    'tvdb:123:1',
    'tmdb:123:1:2:3',
  ];
  for (const input of bad) {
    assert.strictEqual(titleIdOf(input), null, `titleIdOf(${JSON.stringify(input)})`);
  }
});

test('non-string inputs are rejected', () => {
  for (const input of [null, undefined, 123, 0, {}, { id: 'mal:1' }, ['mal:1'], true]) {
    assert.strictEqual(titleIdOf(input), null);
  }
});

test('prefixesFor lists only the id spaces the addon can serve', () => {
  assert.deepStrictEqual(prefixesFor({}), ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
  assert.deepStrictEqual(prefixesFor(null), ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
  assert.deepStrictEqual(prefixesFor(undefined), ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
  assert.deepStrictEqual(prefixesFor({ byImdbId: () => null }), ['kitsu:', 'mal:', 'anilist:', 'anidb:', 'tt']);
  assert.deepStrictEqual(prefixesFor({ byImdbId: 'not-a-function' }), ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
});

test('prefixesFor prefers indexed stats over resolver presence', () => {
  const base = ['kitsu:', 'mal:', 'anilist:', 'anidb:'];
  const resolvers = { byImdbId: () => null, byTvdbId: () => null, byTmdbId: () => null };
  assert.deepStrictEqual(
    prefixesFor({ ...resolvers, stats: { indexed: { imdb: 0, tvdb: 0, tmdb: 0 } } }),
    base
  );
  assert.deepStrictEqual(
    prefixesFor({ ...resolvers, stats: { indexed: { imdb: 3 } } }),
    [...base, 'tt']
  );
  assert.deepStrictEqual(
    prefixesFor({ ...resolvers, stats: { indexed: { imdb: 3, tvdb: 2, tmdb: 1 } } }),
    [...base, 'tt', 'tvdb:', 'tmdb:']
  );
  assert.deepStrictEqual(
    prefixesFor({ ...resolvers, stats: { indexed: { imdb: 0, tvdb: 2, tmdb: 0 } } }),
    [...base, 'tvdb:']
  );
});

test('prefixesFor returns a fresh array each call', () => {
  const first = prefixesFor({});
  first.push('tt');
  assert.deepStrictEqual(prefixesFor({}), ['kitsu:', 'mal:', 'anilist:', 'anidb:']);
});

test('animeplanet slugs keep their hyphens and normalize to animeplanet:', () => {
  check([
    ['animeplanet:naruto', 'animeplanet:naruto'],
    ['animeplanet:naruto-shippuden', 'animeplanet:naruto-shippuden'],
    ['ANIMEPLANET:Naruto-SHIPPUDEN', 'animeplanet:naruto-shippuden'],
    ['animeplanet-a-b-c', 'animeplanet:a-b-c'],
    ['anime-planet:cowboy-bebop', 'animeplanet:cowboy-bebop'],
    ['anime-planet-12', 'animeplanet:12'],
    // videoIdOf emits "<base>:<ordinal>": the ordinal is validated and dropped.
    ['animeplanet:naruto:2', 'animeplanet:naruto'],
    ['animeplanet:naruto-shippuden:3', 'animeplanet:naruto-shippuden'],
    ['animeplanet:naruto-2:5', 'animeplanet:naruto-2'],
    ['animeplanet:naruto:03', 'animeplanet:naruto'],
    // No ordinal: hyphen-attached digits stay part of the slug.
    ['animeplanet:naruto-shippuden-3', 'animeplanet:naruto-shippuden-3'],
    [`animeplanet:${'a'.repeat(128)}`, `animeplanet:${'a'.repeat(128)}`],
  ]);
  const bad = [
    'animeplanet:',
    'animeplanet',
    'animeplanet:bad_slug',
    'animeplanet:naruto:0',
    'animeplanet:naruto:3:4',
    'animeplanet:naruto:abc',
    'animeplanet:naruto:9007199254740992',
    `animeplanet:${'a'.repeat(129)}`,
  ];
  for (const input of bad) {
    assert.strictEqual(titleIdOf(input), null, `titleIdOf(${JSON.stringify(input)})`);
  }
});

test('prefixesFor advertises local-mapping and AniBridge extras only when populated', () => {
  const base = ['kitsu:', 'mal:', 'anilist:', 'anidb:'];
  const localMappings = {
    bySimklId: new Map([['12', [1]]]),
    byAnimePlanetSlug: new Map([['a-b', [2]]]),
  };
  assert.deepStrictEqual(prefixesFor({}, localMappings), [...base, 'simkl:', 'animeplanet:']);
  assert.deepStrictEqual(prefixesFor({}, { bySimklId: new Map() }, { byTmdbId: { 20: [1] } }), [
    ...base,
    'tmdb:',
  ]);
  assert.deepStrictEqual(
    prefixesFor(
      {},
      undefined,
      { byTvdbId: { 10: [1] }, byTmdbId: { 20: [1] }, bySimklId: { 12: [1] }, byAnimeplanetId: { naruto: [2] } }
    ),
    [...base, 'tvdb:', 'tmdb:', 'simkl:', 'animeplanet:']
  );
  assert.deepStrictEqual(prefixesFor({}, { bySimklId: {}, byAnimePlanetSlug: {} }, { byTvdbId: {} }), base);
});
test('videoIdOf round-trips through titleIdOf for animeplanet, hyphens included', () => {
  // videoIdOf is not exported from mapping.js; toMeta calls it for the
  // synthesized episode videos, which is exactly the production emitter.
  for (const slug of ['naruto', 'naruto-shippuden', 'a-b-c', 'show-2', 'naruto-shippuden-3']) {
    const base = `animeplanet:${slug}`;
    const meta = toMeta({ mal_id: 1, type: 'TV', title: 'T', episodes: 3 }, [], { metaId: base });
    assert.strictEqual(meta.videos.length, 3);
    for (const video of meta.videos) {
      assert.ok(video.id.startsWith(`${base}:`), `emits ${video.id}`);
      assert.strictEqual(titleIdOf(video.id), base, `roundtrip for ${video.id}`);
    }
  }
  // A zero or multi-part ordinal is not a valid video suffix.
  assert.strictEqual(titleIdOf('animeplanet:naruto:0'), null);
  assert.strictEqual(titleIdOf('animeplanet:naruto:1:2'), null);
});
