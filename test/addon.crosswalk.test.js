const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadCrosswalk, normalizeImdbId, normalizeCrosswalkId, idKindOf } = require('../src/addon/crosswalk');

function fixture(tuples) {
  const file = path.join(os.tmpdir(), `yomi-crosswalk-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(tuples));
  return file;
}

test('byImdbId resolves a unique imdb id and normalizes case/whitespace', () => {
  const index = loadCrosswalk(fixture([[5114, 9999, 42, 777, ' tt1355642 ']]));
  const record = index.byImdbId('TT1355642');
  assert.ok(record);
  assert.strictEqual(record.malId, 5114);
  assert.strictEqual(record.imdbId, 'tt1355642');
  assert.strictEqual(index.byImdbId('tt0000000'), null);
});

test('ambiguous imdb ids never return a false match', () => {
  const index = loadCrosswalk(fixture([[1, 0, 0, 0, 'tt100'], [2, 0, 0, 0, 'tt100']]));
  assert.strictEqual(index.byImdbId('tt100'), null);
  assert.deepStrictEqual(index.candidates('imdb', 'tt100').map((r) => r.malId).sort(), [1, 2]);
  const resolved = index.resolve('imdb', 'tt100');
  assert.strictEqual(resolved.record, null);
  assert.strictEqual(resolved.ambiguous, true);
  assert.strictEqual(resolved.candidates.length, 2);
  assert.strictEqual(resolved.provenance, 'crosswalk');
});

test('invalid imdb ids are ignored instead of trusted', () => {
  const index = loadCrosswalk(fixture([
    [1, 0, 0, 0, '1355642'],
    [2, 0, 0, 0, 'ttabc'],
    [3, 0, 0, 0, 0],
    [4, 0, 0, 0, 'tt100:2:5'],
  ]));
  assert.strictEqual(index.entries, 4);
  assert.strictEqual(index.stats.indexed.imdb, 0);
  assert.strictEqual(index.byImdbId('1355642'), null);
  assert.strictEqual(index.byImdbId('ttabc'), null);
});

test('numeric ids are normalized and legacy lookups keep working', () => {
  const index = loadCrosswalk(fixture([['5114', '9999', '42', '777', 'tt1355642']]));
  assert.strictEqual(index.byMalId(5114).kitsuId, 42);
  assert.strictEqual(index.byMalId('5114').anilistId, 9999);
  assert.strictEqual(index.byAnilistId(9999).malId, 5114);
  assert.strictEqual(index.byKitsuId(42).malId, 5114);
  assert.strictEqual(index.byAnidbId(777).malId, 5114);
});

test('extended tuples index tvdb and tmdb when present', () => {
  const index = loadCrosswalk(fixture([[1, 0, 0, 0, 'tt1', 111, 222]]));
  assert.strictEqual(index.byTvdbId(111).malId, 1);
  assert.strictEqual(index.byTmdbId('222').malId, 1);
  assert.strictEqual(index.byTvdbId(999), null);
});

test('provenance and stats describe the loaded dataset', () => {
  const index = loadCrosswalk(fixture([[1, 0, 0, 0, 'tt100'], [2, 0, 0, 0, 'tt100']]));
  assert.strictEqual(index.provenance.source, 'crosswalk');
  assert.strictEqual(index.provenance.entries, 2);
  assert.strictEqual(index.byMalId(1).provenance.source, 'crosswalk');
  assert.strictEqual(index.stats.indexed.mal, 2);
  assert.strictEqual(index.stats.ambiguous.imdb, 1);
  assert.strictEqual(index.stats.indexed.imdb, 1);
});

test('a missing crosswalk file yields an empty, still-callable index', () => {
  const index = loadCrosswalk(path.join(os.tmpdir(), `does-not-exist-${Date.now()}.json`));
  assert.strictEqual(index.entries, 0);
  assert.strictEqual(index.byImdbId('tt1'), null);
  assert.deepStrictEqual(index.candidates('imdb', 'tt1'), []);
  assert.deepStrictEqual(index.resolve('tvdb', 1).candidates, []);
});

test('idKindOf maps prefixes and imdb aliases', () => {
  assert.strictEqual(idKindOf('tt1355642'), 'imdb');
  assert.strictEqual(idKindOf('imdb'), 'imdb');
  assert.strictEqual(idKindOf('mal:'), 'mal');
  assert.strictEqual(idKindOf('TVDB'), 'tvdb');
  assert.strictEqual(idKindOf('nope'), null);
  assert.strictEqual(normalizeImdbId('TT0133093'), 'tt0133093');
  assert.strictEqual(normalizeImdbId('tt'), null);
});

test('a duplicate row for the same mal id is not treated as ambiguity', () => {
  const index = loadCrosswalk(fixture([[1, 0, 0, 0, 'tt100'], [1, 0, 5, 0, 'tt100']]));
  assert.strictEqual(index.byImdbId('tt100').malId, 1);
  assert.strictEqual(index.resolve('imdb', 'tt100').ambiguous, false);
});

test('ids canonicalize tt and numeric prefixes and reject unsafe integers', () => {
  assert.strictEqual(normalizeCrosswalkId('imdb', 'IMDB:TT0133093'), 'tt0133093');
  assert.strictEqual(normalizeCrosswalkId('imdb', 'tt:0133093'), 'tt0133093');
  assert.strictEqual(normalizeCrosswalkId('imdb', '0133093'), null);
  assert.strictEqual(normalizeCrosswalkId('mal', 'mal:5114'), 5114);
  assert.strictEqual(normalizeCrosswalkId('tvdb', 'tvdb:42'), 42);
  assert.strictEqual(normalizeCrosswalkId('mal', 'kitsu:42'), null);
  assert.strictEqual(normalizeCrosswalkId('mal', '9007199254740993'), null);
  assert.strictEqual(normalizeCrosswalkId('mal', 1e21), null);
  const index = loadCrosswalk(fixture([[5114, 0, 0, 0, 'tt0133093']]));
  assert.strictEqual(index.byImdbId('imdb:tt0133093').malId, 5114);
  assert.strictEqual(index.byMalId('mal:5114').malId, 5114);
});

test('kind aliases canonicalize in candidates and resolve', () => {
  const index = loadCrosswalk(fixture([[1, 0, 0, 0, 'tt100']]));
  assert.strictEqual(index.candidates('tt', 'tt100').length, 1);
  assert.strictEqual(index.resolve('tt', 'tt100').record.malId, 1);
  assert.strictEqual(index.resolve('IMDB', 'imdb:tt100').record.malId, 1);
  assert.deepStrictEqual(index.candidates('tt', 'nope'), []);
});

test('legacy duplicate getters keep last-wins while resolve stays ambiguity-aware', () => {
  const index = loadCrosswalk(fixture([[1, 10, 0, 0], [2, 10, 0, 0]]));
  assert.strictEqual(index.byAnilistId(10).malId, 2);
  const resolved = index.resolve('anilist', 10);
  assert.strictEqual(resolved.record, null);
  assert.strictEqual(resolved.ambiguous, true);
  assert.deepStrictEqual(resolved.candidates.map((r) => r.malId).sort(), [1, 2]);
});

test('load warnings never echo the dataset path', () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    loadCrosswalk(path.join(os.tmpdir(), `missing-${Date.now()}.json`));
  } finally {
    console.warn = originalWarn;
  }
  assert.strictEqual(warnings.length, 1);
  assert.ok(!warnings[0].includes(os.tmpdir()), warnings[0]);
  assert.ok(!warnings[0].includes('missing-'), warnings[0]);
});
