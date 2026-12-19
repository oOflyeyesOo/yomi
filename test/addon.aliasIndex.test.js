const assert = require('node:assert');
const { test } = require('node:test');
const { normalizeTitle, createAliasIndex, buildAliasIndex } = require('../src/addon/aliasIndex');

test('normalizeTitle folds case, diacritics and punctuation', () => {
  assert.strictEqual(normalizeTitle('  Kōtetsu no Kabaneri!! '), 'kotetsu no kabaneri');
  assert.strictEqual(normalizeTitle('Re:Zero'), 're zero');
  assert.strictEqual(normalizeTitle('Fate & Void'), 'fate and void');
  assert.strictEqual(normalizeTitle(null), '');
});

test('search prefers exact, then prefix, then token matches', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Cowboy Bebop'] });
  index.add({ malId: 2, titles: ['Cowboy Bebop: The Movie'] });
  index.add({ malId: 3, titles: ['Bebop Cowboy'] });
  assert.deepStrictEqual(index.search('cowboy bebop').map((r) => r.malId), [1, 2, 3]);
});

test('search requires every query token and never invents matches', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Attack on Titan'] });
  assert.deepStrictEqual(index.search('titan attack').map((r) => r.malId), [1]);
  assert.deepStrictEqual(index.search('attack naruto'), []);
  assert.deepStrictEqual(index.search('one piece'), []);
  assert.deepStrictEqual(index.search('   '), []);
});

test('shared titles keep every mal id as a candidate', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Fullmetal Alchemist'] });
  index.add({ malId: 2, titles: ['Fullmetal Alchemist: Brotherhood'] });
  assert.deepStrictEqual(index.search('fullmetal alchemist').map((r) => r.malId).sort(), [1, 2]);
});

test('aliases from the same mal id are merged', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Shingeki no Kyojin'] });
  index.add({ malId: 1, titles: ['Attack on Titan'] });
  assert.strictEqual(index.size, 1);
  assert.deepStrictEqual(index.search('attack on titan').map((r) => r.malId), [1]);
  assert.deepStrictEqual(index.search('shingeki').map((r) => r.malId), [1]);
});

test('JSON round-trip preserves searchable entries', () => {
  const index = createAliasIndex();
  index.add({ malId: 5, titles: ['Steins;Gate'], year: 2011 });
  const restored = createAliasIndex(index.toJSON());
  assert.strictEqual(restored.size, 1);
  assert.deepStrictEqual(restored.search('steins gate').map((r) => r.malId), [5]);
});

test('maxEntries evicts the oldest entries', () => {
  const index = createAliasIndex({ maxEntries: 2 });
  index.add({ malId: 1, titles: ['One Piece'] });
  index.add({ malId: 2, titles: ['Naruto'] });
  index.add({ malId: 3, titles: ['Bleach'] });
  assert.strictEqual(index.size, 2);
  assert.deepStrictEqual(index.search('one piece'), []);
  assert.deepStrictEqual(index.search('bleach').map((r) => r.malId), [3]);
});

test('buildAliasIndex keeps only records with a trustworthy mal id', () => {
  const index = buildAliasIndex([
    { malId: 1, titles: ['Cowboy Bebop', '', null] },
    { malId: null, titles: ['No id'] },
    { malId: '2', titles: ['Trigun'] },
    { malId: 0, titles: ['Zero'] },
  ]);
  assert.strictEqual(index.size, 2);
  assert.deepStrictEqual(index.search('trigun').map((r) => r.malId), [2]);
});

const { MAX_QUERY_LENGTH, MAX_QUERY_TOKENS } = require('../src/addon/aliasIndex');

test('displayTitle keeps the first original spelling and survives persistence', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['Shingeki no Kyojin'] });
  index.add({ malId: 1, titles: ['Attack on Titan'] });
  assert.strictEqual(index.get(1).displayTitle, 'Shingeki no Kyojin');
  const restored = createAliasIndex(index.toJSON());
  assert.strictEqual(restored.get(1).displayTitle, 'Shingeki no Kyojin');
  assert.deepStrictEqual(restored.search('attack on titan').map((r) => r.malId), [1]);
});

test('displayTitle stays null for legacy payloads without an original spelling', () => {
  const restored = createAliasIndex({ version: 1, entries: [{ malId: 7, titles: ['cowboy bebop'] }] });
  assert.strictEqual(restored.get(7).displayTitle, null);
});

test('displayTitle skips empty original titles', () => {
  const index = buildAliasIndex([{ malId: 3, titles: ['', null, 'Trigun'] }]);
  assert.strictEqual(index.get(3).displayTitle, 'Trigun');
});

test('normalization preserves Japanese scripts and folds width variants', () => {
  assert.strictEqual(normalizeTitle('進撃の巨人'), '進撃の巨人');
  assert.strictEqual(normalizeTitle('ガンダム'), normalizeTitle('ｶﾞﾝﾀﾞﾑ'));
  assert.strictEqual(normalizeTitle('Ｆａｔｅ／ゼロ'), 'fate ゼロ');
  const index = createAliasIndex();
  index.add({ malId: 21, titles: ['ガンダム'] });
  assert.deepStrictEqual(index.search('ｶﾞﾝﾀﾞﾑ').map((r) => r.malId), [21]);
  assert.deepStrictEqual(index.search('進撃').map((r) => r.malId), []);
});

test('query length and token count are bounded', () => {
  const index = createAliasIndex();
  index.add({ malId: 1, titles: ['one two three four five six seven eight nine'] });
  index.add({ malId: 2, titles: ['a'.repeat(300)] });
  // The 9th token cannot veto a match once the query is capped.
  assert.deepStrictEqual(index.search('one two three four five six seven eight zzz').map((r) => r.malId), [1]);
  assert.deepStrictEqual(index.search('one two three four five six seven eight nine').map((r) => r.malId), [1]);
  // Longer queries are truncated instead of scanning unbounded input.
  assert.deepStrictEqual(index.search('a'.repeat(MAX_QUERY_LENGTH + 200)).map((r) => r.malId), [2]);
  assert.strictEqual(MAX_QUERY_TOKENS, 8);
});
