'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { expandQuery, rankPage } = require('../src/addon/search');
const { createAliasIndex } = require('../src/addon/aliasIndex');
const { localSearch } = require('../src/addon/localSearch');
const { fillByBroadcastDate, toMeta } = require('../src/addon/mapping');
const { fillEpisodeGaps } = require('../src/addon/meta');

test('rank exact hits, typos and title fragments without mutating the fetched page', () => {
  const examples = [
    ['Cowboy Bebop', 'Cowboy Bebop: Tengoku no Tobira', 'Cowboy Bebop'],
    ['Frieren', 'Sousou no Frieren 2nd Season', 'Sousou no Frieren'],
    ['narutp', 'Naruto: Shippuuden', 'Naruto'],
    ['進撃の巨人', 'Shingeki no Kyojin OVA', 'Shingeki no Kyojin'],
    ['Re:Zero', 'Re:Zero kara Hajimeru Break Time', 'Re:Zero kara Hajimeru Isekai Seikatsu'],
    ['86', '86 Part 2', '86'],
    ['FMAB', 'Fullmetal Alchemist', 'Fullmetal Alchemist: Brotherhood'],
  ];
  for (const [query, other, expected] of examples) {
    const rows = [{ title: other }, { title: expected }];
    assert.equal(rankPage(rows, query)[0].title, expected);
    assert.equal(rows[0].title, other);
  }
  assert.equal(expandQuery('AoT Season 2'), 'AoT Season 2');
  assert.equal(expandQuery('Cowboy+Bebop'), 'Cowboy+Bebop');
});

test('alias vocabulary invalidates on insertion and eviction, and local posters survive restarts', () => {
  const index = createAliasIndex({ maxEntries: 2 });
  index.add({ malId: 1, titles: ['Cowboy Bebop'] });
  assert.equal(index.search('cow').length, 1);
  index.add({ malId: 21, titles: ['One Piece'], poster: 'https://example.org/poster.jpg' });
  assert.equal(index.search('pie')[0].malId, 21);
  index.add({ malId: 20, titles: ['Naruto'] });
  assert.equal(index.search('cow').length, 0);
  const restored = createAliasIndex(index.toJSON());
  assert.equal(localSearch(restored, { term: 'OnePiece' })[0].poster, 'https://example.org/poster.jpg');
  assert.deepEqual(localSearch(restored, { term: 'OnePiece', sfw: true }), []);
});

test('credits use exact roles, distinct names and alternate spellings', () => {
  const meta = toMeta({ mal_id: 1, title: 'Original', title_english: 'English', title_japanese: '日本語',
    title_synonyms: ['Original', ' ', 'English'], images: { webp: { image_url: 'https://example.org/a.webp' } } }, [], {
    staff: [
      { person: { name: 'Smith, Dana' }, positions: ['Director', 'Series Composition'] },
      { person: { name: 'Smith, Dana' }, positions: ['Script'] },
      { person: { name: 'Other' }, positions: ['Episode Director', 'Sound Director'] },
    ],
  });
  assert.deepEqual(meta.director, ['Dana Smith']);
  assert.deepEqual(meta.writer, ['Dana Smith']);
  assert.deepEqual(meta.aliases, ['Original', '日本語']);
  assert.equal(meta.poster, 'https://example.org/a.webp');
});

test('different season layouts join on unique dates only, preserving IDs and richer fields', () => {
  const videos = [1, 2, 2, 3, 4].map((day, i) => ({
    id: 'mal:21:' + (i + 1), title: 'Episode ' + (i + 1), released: '2020-01-0' + day,
  }));
  videos[0].overview = 'existing';
  const source = new Map([1, 2, 3, 3].map((day, i) => ['tt1:17:' + (i + 1),
    { released: '2020-01-0' + day, title: 'Extra', overview: 'new', thumbnail: 'image' }]));
  fillByBroadcastDate(videos, source);
  assert.equal(videos[0].id, 'mal:21:1');
  assert.equal(videos[0].overview, 'existing');
  assert.equal(videos[0].title, 'Extra');
  assert.equal(videos[0].thumbnail, 'image');
  assert.ok(videos.slice(1).every(v => !v.thumbnail && !v.overview));
});

test('gap repair caps requests, ignores shifted pages and tolerates a failing page', async () => {
  const videos = Array.from({ length: 600 }, (_, i) => ({ season: 1, episode: i + 1, title: 'Episode ' + (i + 1) }));
  videos[0].released = '2000-01-01';
  const calls = [];
  await fillEpisodeGaps(async path => {
    const page = Number(path.split('=')[1]);
    calls.push(page);
    if (page === 2) throw Error('offline');
    return { data: [{ mal_id: (page - 1) * 100 + (page === 3 ? 2 : 1), aired: '2020-01-01', title: 'Confirmed' }] };
  }, 21, videos);
  assert.deepEqual(calls, [1, 2, 3, 4]);
  assert.equal(videos[0].released, '2000-01-01');
  assert.equal(videos[201].released, undefined);
  assert.equal(videos[300].title, 'Confirmed');
  assert.equal(videos[300].released, '2020-01-01T00:00:00.000Z');
});

test('suggest ranks acronym/spaceless matches past 100 typo hits and rejects credentialed posters', () => {
  const index = createAliasIndex({ maxEntries: 200 });
  for (let i = 1; i <= 105; i++) {
    index.add({ malId: i, titles: ['Shingeko Alpha ' + i] });
  }
  index.add({ malId: 999, titles: ['Shingeki no Kyojin'], poster: 'https://user:pass@example.org/bad.jpg' });
  const hits = index.suggest('snk', { limit: 5 });
  assert.equal(hits[0].malId, 999);
  assert.equal(index.get(999).poster, undefined);
});

test('smartLists ignores null resume entries and does not invent phantom recommendation votes', async () => {
  const { resume, picks } = require('../src/addon/smartLists');
  assert.deepEqual(resume([null, undefined, { malId: 1, progress: 3, total: 12 }]).map((i) => i.malId), [1]);
  const ranked = await picks([{ malId: 1 }], async () => [
    { entry: { mal_id: 2, title: 'Zero', images: { webp: { image_url: 'https://example.org/z.webp' } } }, votes: 0 },
    { entry: { mal_id: 3, title: 'One' }, votes: 1 },
  ]);
  assert.equal(ranked[0].malId, 3);
  assert.equal(ranked[1].votes, 0);
  assert.equal(ranked[1].poster, 'https://example.org/z.webp');
});
