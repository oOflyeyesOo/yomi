const assert = require('node:assert');
const { after, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCrosswalk } = require('../src/addon/crosswalk');
const { resolveTitleId, preferredPreview, SUPPORTED_ID_KINDS } = require('../src/addon/resolution');
// Scratch dirs are owned by this file: track every mkdtemp so both a passing
// run (after hook) and a failed or aborted run (exit hook) remove exactly what
// this file created and never an unrelated leftover with a similar name.
const ownedTempDirs = [];
function makeOwnedTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ownedTempDirs.push({ dir, prefix });
  return dir;
}
function removeOwnedTempDirs() {
  for (const { dir, prefix } of ownedTempDirs.splice(0)) {
    // Ownership check: the mkdtemp basename must still carry our prefix.
    if (!path.basename(dir).startsWith(prefix)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A locked leftover must never mask the test or exit result.
    }
  }
}
after(removeOwnedTempDirs);
process.on('exit', removeOwnedTempDirs);

// Real crosswalk fixture: [mal, anilist, kitsu, anidb, imdb, tvdb, tmdb].
// tt100/tvdb 10 are shared by mal 1 and 2, tmdb 20 by mal 1 and 3, kitsu 100
// by mal 1 and 5 and anilist 101 by mal 1 and 6, so every ambiguity path has
// data behind it.
const TUPLES = [
  [5114, 9999, 42, 777, 'tt1355642', 111, 222],
  [1, 101, 100, 0, 'tt100', 10, 20],
  [2, 102, 0, 0, 'tt100', 10, 21],
  [3, 103, 0, 0, 'tt300', 12, 20],
  [4, 0, 0, 0, 'tt400', 13, 23],
  [5, 105, 100, 0, 'tt500', 15, 25],
  [6, 101, 0, 0, 'tt600', 16, 26],
];

function loadFixture(tuples) {
  const dir = makeOwnedTempDir('yomi-resolution-');
  const file = path.join(dir, 'crosswalk.json');
  fs.writeFileSync(file, JSON.stringify(tuples));
  return loadCrosswalk(file);
}

const crosswalk = loadFixture(TUPLES);

// External lookups are injected through state.lookups: tests never hit the
// network, and calls prove which source was consulted (or skipped).
function fakeLookups(overrides = {}) {
  const calls = [];
  const wrap = (name) => (...args) => {
    calls.push([name, ...args]);
    return overrides[name] ? overrides[name](...args) : null;
  };
  return {
    calls,
    getMappings: wrap('getMappings'),
    getAnilistMalId: wrap('getAnilistMalId'),
    getRelations: wrap('getRelations'),
    getByAnidbId: wrap('getByAnidbId'),
  };
}

function stateWith(overrides = {}) {
  return {
    crosswalk,
    episodeIndex: {
      5: { tmdbId: 30, tvdbId: 31, ranges: [] },
      6: { tmdbId: 30, tvdbId: null, ranges: [] },
    },
    idIndex: {
      byTvdbId: { 41: [7] },
      byTmdbId: { 40: [7] },
      bySimklId: { 9: [9] },
    },
    localMappings: {
      bySimklId: new Map([['9', [9]]]),
      byAnimePlanetSlug: new Map([['naruto', [11]]]),
    },
    lookups: fakeLookups(),
    ...overrides,
  };
}

test('SUPPORTED_ID_KINDS lists every accepted id space', () => {
  assert.deepStrictEqual(
    [...SUPPORTED_ID_KINDS].sort(),
    ['anidb', 'anilist', 'animeplanet', 'imdb', 'kitsu', 'mal', 'simkl', 'tmdb', 'tvdb']
  );
  assert.ok(Object.isFrozen(SUPPORTED_ID_KINDS));
});

test('mal input is authoritative and the crosswalk fills kitsu', async () => {
  const state = stateWith();
  assert.deepStrictEqual(await resolveTitleId(state, 'mal:5114'), {
    malId: 5114,
    kitsuId: 42,
    provenance: 'crosswalk',
    ambiguous: false,
    candidates: [5114],
  });
  // titleIdOf owns canonicalization; an episode/video suffix must not change
  // the title-level answer.
  assert.deepStrictEqual(await resolveTitleId(state, 'mal:5114:3'), await resolveTitleId(state, 'mal:5114'));
  assert.deepStrictEqual(await resolveTitleId(state, 'mal-5114'), await resolveTitleId(state, 'mal:5114'));
  assert.deepStrictEqual(await resolveTitleId(state, 'mal:999999'), {
    malId: 999999,
    kitsuId: null,
    provenance: 'input',
    ambiguous: false,
    candidates: [999999],
  });
});

test('kitsu resolves from the crosswalk without any external call', async () => {
  const lookups = fakeLookups();
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups }), 'kitsu:42'), {
    malId: 5114,
    kitsuId: 42,
    provenance: 'crosswalk',
    ambiguous: false,
    candidates: [5114],
  });
  assert.deepStrictEqual(lookups.calls, []);
});

test('kitsu falls back to Kitsu mappings, then Yuna, then gives up', async () => {
  const mappings = fakeLookups({ getMappings: (id) => (id === 999 ? { malId: 123 } : null) });
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups: mappings }), 'kitsu:999'), {
    malId: 123,
    kitsuId: 999,
    provenance: 'kitsu',
    ambiguous: false,
    candidates: [123],
  });

  const yuna = fakeLookups({ getRelations: (source, id) => (id === 998 ? { myanimelist: '124' } : null) });
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups: yuna }), 'kitsu:998'), {
    malId: 124,
    kitsuId: 998,
    provenance: 'yuna',
    ambiguous: false,
    candidates: [124],
  });
  assert.deepStrictEqual(yuna.calls.find(([name]) => name === 'getRelations'), ['getRelations', 'kitsu', 998, 'myanimelist']);

  assert.strictEqual(await resolveTitleId(stateWith(), 'kitsu:997'), null);
});

test('an ambiguous kitsu id is reported, never guessed or sent upstream', async () => {
  const lookups = fakeLookups();
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups }), 'kitsu:100'), {
    malId: null,
    kitsuId: null,
    provenance: 'crosswalk',
    ambiguous: true,
    candidates: [1, 5],
  });
  assert.deepStrictEqual(lookups.calls, []);
});

test('anilist resolves from the crosswalk, AniList GraphQL, then Yuna', async () => {
  assert.strictEqual((await resolveTitleId(stateWith(), 'anilist:9999')).malId, 5114);
  assert.strictEqual((await resolveTitleId(stateWith(), 'anilist:9999')).kitsuId, 42);

  const graphql = fakeLookups({ getAnilistMalId: (id) => (id === 8888 ? 321 : null) });
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups: graphql }), 'anilist:8888'), {
    malId: 321,
    kitsuId: null,
    provenance: 'anilist',
    ambiguous: false,
    candidates: [321],
  });

  const yuna = fakeLookups({
    getRelations: (source, id) => (id === 8887 ? { myanimelist: '322', kitsu: '43' } : null),
  });
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups: yuna }), 'anilist:8887'), {
    malId: 322,
    kitsuId: 43,
    provenance: 'yuna',
    ambiguous: false,
    candidates: [322],
  });
  assert.deepStrictEqual(yuna.calls.find(([name]) => name === 'getRelations'), ['getRelations', 'anilist', 8887, 'myanimelist,kitsu']);

  assert.strictEqual(await resolveTitleId(stateWith(), 'anilist:8886'), null);
});

test('anidb resolves from the crosswalk, then Yuna', async () => {
  assert.strictEqual((await resolveTitleId(stateWith(), 'anidb:777')).malId, 5114);

  const yuna = fakeLookups({ getByAnidbId: (id) => (id === 778 ? { malId: 400, kitsuId: 44 } : null) });
  assert.deepStrictEqual(await resolveTitleId(stateWith({ lookups: yuna }), 'anidb:778'), {
    malId: 400,
    kitsuId: 44,
    provenance: 'yuna',
    ambiguous: false,
    candidates: [400],
  });
  assert.strictEqual(await resolveTitleId(stateWith(), 'anidb:779'), null);
});

test('imdb (tt) ids resolve only through the crosswalk, unambiguously', async () => {
  const state = stateWith();
  assert.deepStrictEqual(await resolveTitleId(state, 'tt1355642'), {
    malId: 5114,
    kitsuId: 42,
    provenance: 'crosswalk',
    ambiguous: false,
    candidates: [5114],
  });
  // Video suffix and the imdb: alias are canonicalized by titleIdOf.
  assert.deepStrictEqual(await resolveTitleId(state, 'tt1355642:2:1'), await resolveTitleId(state, 'tt1355642'));
  assert.deepStrictEqual(await resolveTitleId(state, 'imdb:tt1355642'), await resolveTitleId(state, 'tt1355642'));
  assert.deepStrictEqual(await resolveTitleId(state, 'tt100'), {
    malId: null,
    kitsuId: null,
    provenance: 'crosswalk',
    ambiguous: true,
    candidates: [1, 2],
  });
  assert.strictEqual(await resolveTitleId(state, 'tt999999'), null);
});

test('tvdb resolves crosswalk -> AniBridge id index -> episode index', async () => {
  const state = stateWith();
  assert.strictEqual((await resolveTitleId(state, 'tvdb:111')).malId, 5114);
  assert.strictEqual((await resolveTitleId(state, 'tvdb:111:1:2')).malId, 5114);

  assert.deepStrictEqual(await resolveTitleId(state, 'tvdb:10'), {
    malId: null,
    kitsuId: null,
    provenance: 'crosswalk',
    ambiguous: true,
    candidates: [1, 2],
  });

  assert.deepStrictEqual(await resolveTitleId(state, 'tvdb:41'), {
    malId: 7,
    kitsuId: null,
    provenance: 'anibridge',
    ambiguous: false,
    candidates: [7],
  });

  assert.deepStrictEqual(await resolveTitleId(state, 'tvdb:31'), {
    malId: 5,
    kitsuId: null,
    provenance: 'episode-index',
    ambiguous: false,
    candidates: [5],
  });

  // Crosswalk ambiguity is final: a lower-trust index does not disambiguate it.
  const withIndex = stateWith({ idIndex: { byTvdbId: { 10: [8] } } });
  assert.strictEqual((await resolveTitleId(withIndex, 'tvdb:10')).ambiguous, true);

  // Without an id index the persisted episode index is still consulted...
  assert.strictEqual((await resolveTitleId(stateWith({ idIndex: undefined }), 'tvdb:31')).malId, 5);
  // ...but an unknown id resolves nowhere.
  assert.strictEqual(await resolveTitleId(state, 'tvdb:999'), null);
});

test('tmdb resolves crosswalk -> AniBridge id index -> episode index', async () => {
  const state = stateWith();
  assert.strictEqual((await resolveTitleId(state, 'tmdb:222')).malId, 5114);
  assert.deepStrictEqual(await resolveTitleId(state, 'tmdb:20'), {
    malId: null,
    kitsuId: null,
    provenance: 'crosswalk',
    ambiguous: true,
    candidates: [1, 3],
  });
  assert.strictEqual((await resolveTitleId(state, 'tmdb:40')).malId, 7);
  assert.deepStrictEqual(await resolveTitleId(state, 'tmdb:30'), {
    malId: null,
    kitsuId: null,
    provenance: 'episode-index',
    ambiguous: true,
    candidates: [5, 6],
  });
  assert.strictEqual(await resolveTitleId(state, 'tmdb:999'), null);
});

test('simkl resolves from local mappings, then the id index', async () => {
  assert.deepStrictEqual(await resolveTitleId(stateWith(), 'simkl:9'), {
    malId: 9,
    kitsuId: null,
    provenance: 'local-mappings',
    ambiguous: false,
    candidates: [9],
  });
  // Plain-object indexes are accepted as well as Maps.
  assert.deepStrictEqual(
    await resolveTitleId(stateWith({ localMappings: { bySimklId: { 12: [1] } } }), 'simkl:12'),
    { malId: 1, kitsuId: null, provenance: 'local-mappings', ambiguous: false, candidates: [1] }
  );
  // Explicit operator mappings win over the automated index.
  assert.deepStrictEqual(
    await resolveTitleId(
      stateWith({
        localMappings: { bySimklId: new Map([['9', [9]]]) },
        idIndex: { bySimklId: { 9: [99] } },
      }),
      'simkl:9'
    ),
    { malId: 9, kitsuId: null, provenance: 'local-mappings', ambiguous: false, candidates: [9] }
  );
  assert.deepStrictEqual(await resolveTitleId(stateWith({ localMappings: undefined }), 'simkl:9'), {
    malId: 9,
    kitsuId: null,
    provenance: 'anibridge',
    ambiguous: false,
    candidates: [9],
  });
  assert.strictEqual(
    await resolveTitleId(stateWith({ localMappings: undefined, idIndex: undefined }), 'simkl:9'),
    null
  );
  assert.deepStrictEqual(
    await resolveTitleId(stateWith({ localMappings: { bySimklId: { 7: [7, 8] } } }), 'simkl:7'),
    { malId: null, kitsuId: null, provenance: 'local-mappings', ambiguous: true, candidates: [7, 8] }
  );
  assert.strictEqual(await resolveTitleId(stateWith(), 'simkl:0'), null);
  assert.strictEqual(await resolveTitleId(stateWith(), 'simkl:abc'), null);
});

test('animeplanet slugs resolve from local mappings or the id index', async () => {
  assert.deepStrictEqual(await resolveTitleId(stateWith(), 'animeplanet:naruto'), {
    malId: 11,
    kitsuId: null,
    provenance: 'local-mappings',
    ambiguous: false,
    candidates: [11],
  });
  // Hyphens are part of the slug, not a separator.
  assert.deepStrictEqual(
    await resolveTitleId(stateWith({ localMappings: { byAnimePlanetSlug: { 'a-b': [2] } } }), 'animeplanet:a-b'),
    { malId: 2, kitsuId: null, provenance: 'local-mappings', ambiguous: false, candidates: [2] }
  );
  assert.deepStrictEqual(
    await resolveTitleId(
      stateWith({ localMappings: { byAnimePlanetSlug: { ambiguous: [3, 4] } } }),
      'animeplanet:ambiguous'
    ),
    { malId: null, kitsuId: null, provenance: 'local-mappings', ambiguous: true, candidates: [3, 4] }
  );
  assert.deepStrictEqual(
    await resolveTitleId(
      stateWith({ localMappings: undefined, idIndex: { byAnimeplanetId: { naruto: [11] } } }),
      'animeplanet:naruto'
    ),
    { malId: 11, kitsuId: null, provenance: 'anibridge', ambiguous: false, candidates: [11] }
  );
  assert.strictEqual(
    await resolveTitleId(stateWith({ localMappings: undefined, idIndex: undefined }), 'animeplanet:naruto'),
    null
  );
  assert.strictEqual(await resolveTitleId(stateWith(), 'animeplanet:bad_slug'), null);
});

test('resolveTitleId is defensive about state and malformed ids', async () => {
  const state = stateWith();
  assert.strictEqual(await resolveTitleId(state, null), null);
  assert.strictEqual(await resolveTitleId(state, ''), null);
  assert.strictEqual(await resolveTitleId(state, 'garbage'), null);
  assert.strictEqual(await resolveTitleId(state, 'mal:abc'), null);
  assert.strictEqual(await resolveTitleId(state, 'mal:0'), null);
  assert.strictEqual(await resolveTitleId(state, 'mal:1:2:3'), null);
  assert.deepStrictEqual(await resolveTitleId(null, 'mal:5114'), {
    malId: 5114,
    kitsuId: null,
    provenance: 'input',
    ambiguous: false,
    candidates: [5114],
  });
  assert.strictEqual(await resolveTitleId(null, 'tt1'), null);
});

test('preferredPreview remaps mal: previews immutably to the preferred space', () => {
  const state = stateWith();
  const preview = Object.freeze({ id: 'mal:5114', name: 'Unique', poster: 'p.jpg' });

  const kitsu = preferredPreview(state, preview, { idPreference: 'kitsu' });
  assert.deepStrictEqual(kitsu, { id: 'kitsu:42', name: 'Unique', poster: 'p.jpg' });
  assert.notStrictEqual(kitsu, preview);
  assert.strictEqual(preview.id, 'mal:5114', 'input is not mutated');

  assert.strictEqual(preferredPreview(state, preview, { idPreference: 'anilist' }).id, 'anilist:9999');
  assert.strictEqual(preferredPreview(state, { id: 'mal:2' }, { idPreference: 'anilist' }).id, 'anilist:102');

  // Reverse uniqueness: kitsu 100 belongs to mal 1 and 5, anilist 101 to
  // mal 1 and 6, so remapping either would not be playable.
  const shared = { id: 'mal:1' };
  assert.strictEqual(preferredPreview(state, shared, { idPreference: 'kitsu' }), shared);
  assert.strictEqual(preferredPreview(state, shared, { idPreference: 'anilist' }), shared);

  assert.strictEqual(preferredPreview(state, preview, { idPreference: 'mal' }), preview);
  assert.strictEqual(preferredPreview(state, preview, null), preview);
  assert.strictEqual(preferredPreview(state, preview, {}), preview);
  assert.strictEqual(preferredPreview(state, preview, { idPreference: 'tvdb' }), preview);

  const alreadyKitsu = { id: 'kitsu:42' };
  assert.strictEqual(preferredPreview(state, alreadyKitsu, { idPreference: 'anilist' }), alreadyKitsu);

  const noKitsu = { id: 'mal:2' };
  assert.strictEqual(preferredPreview(state, noKitsu, { idPreference: 'kitsu' }), noKitsu);
  const noAnilist = { id: 'mal:4' };
  assert.strictEqual(preferredPreview(state, noAnilist, { idPreference: 'anilist' }), noAnilist);
  const unknown = { id: 'mal:999999' };
  assert.strictEqual(preferredPreview(state, unknown, { idPreference: 'kitsu' }), unknown);

  assert.strictEqual(preferredPreview(state, null, { idPreference: 'kitsu' }), null);
  assert.strictEqual(preferredPreview(null, preview, { idPreference: 'kitsu' }), preview);
});
