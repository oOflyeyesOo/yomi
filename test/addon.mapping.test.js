const assert = require('node:assert');
const { test } = require('node:test');
const { toPreview, toMeta, kitsuEpisodeVideos, anilistPreview } = require('../src/addon/mapping');

const TOP_ENTRY = {
  mal_id: 5114,
  title: 'Fullmetal Alchemist: Brotherhood',
  title_english: 'Fullmetal Alchemist: Brotherhood',
  images: { jpg: { image_url: 'https://cdn.example/small.jpg', large_image_url: 'https://cdn.example/large.jpg' } },
  score: 9.09,
  aired: { from: { day: null, month: 4, year: 2009 } },
};

const FULL = {
  mal_id: 5114,
  title: 'Fullmetal Alchemist: Brotherhood',
  title_english: 'Fullmetal Alchemist: Brotherhood',
  images: { jpg: { image_url: 'https://cdn.example/small.jpg', large_image_url: 'https://cdn.example/large.jpg' } },
  trailer: { youtube_id: 'abc123' },
  type: 'TV',
  episodes: 64,
  synopsis: 'Two brothers pay the price.',
  score: 9.09,
  year: 2009,
  genres: [{ name: 'Action' }, { name: 'Adventure' }],
  themes: [{ name: 'Military' }],
  demographics: [{ name: 'Shounen' }],
};

const CHARACTERS = [
  { character: { name: 'Elric, Edward' }, role: 'Main' },
  { character: { name: 'Elric, Alphonse' }, role: 'Main' },
];

test('preview maps mal id, poster, year and rating', () => {
  const preview = toPreview(TOP_ENTRY, 'anime');
  assert.strictEqual(preview.id, 'mal:5114');
  assert.strictEqual(preview.type, 'anime');
  assert.strictEqual(preview.name, 'Fullmetal Alchemist: Brotherhood');
  assert.strictEqual(preview.poster, 'https://cdn.example/large.jpg');
  assert.strictEqual(preview.posterShape, 'poster');
  assert.strictEqual(preview.releaseInfo, '2009');
  assert.strictEqual(preview.imdbRating, '9.09');
});

test('preview rejects entries without an integer mal_id', () => {
  assert.strictEqual(toPreview({ title: 'No id' }, 'anime'), null);
  assert.strictEqual(toPreview({ mal_id: '5114' }, 'anime'), null);
  assert.strictEqual(toPreview(null, 'anime'), null);
});

test('full meta maps TV to series with synthesized episode videos', () => {
  const meta = toMeta(FULL, CHARACTERS);
  assert.strictEqual(meta.id, 'mal:5114');
  assert.strictEqual(meta.type, 'series');
  assert.strictEqual(meta.description, 'Two brothers pay the price.');
  assert.deepStrictEqual(meta.genres, ['Action', 'Adventure', 'Military', 'Shounen']);
  assert.strictEqual(meta.imdbRating, '9.09');
  assert.strictEqual(meta.releaseInfo, '2009');
  assert.strictEqual(meta.year, 2009);
  assert.deepStrictEqual(meta.cast, ['Edward Elric', 'Alphonse Elric']);
  assert.deepStrictEqual(meta.trailers, [{ source: 'abc123', type: 'Trailer' }]);
  assert.strictEqual(meta.videos.length, 64);
  assert.deepStrictEqual(meta.videos[0], { id: 'mal:5114:1', title: 'Episode 1', season: 1, episode: 1, absoluteEpisode: 1 });
  assert.strictEqual(meta.videos[63].id, 'mal:5114:64');
  assert.strictEqual(meta.background, 'https://cdn.example/large.jpg');
});

test('full meta carries aliases/status/runtime/userCount and requested id', () => {
  const meta = toMeta(
    {
      ...FULL,
      title_synonyms: ['Hagane no Renkinjutsushi'],
      status: 'Finished Airing',
      duration: '24 min per ep',
      members: 3000000,
    },
    [],
    { metaId: 'kitsu:42' }
  );
  assert.strictEqual(meta.id, 'kitsu:42');
  assert.deepStrictEqual(meta.aliases, ['Hagane no Renkinjutsushi']);
  assert.strictEqual(meta.status, 'Finished Airing');
  assert.strictEqual(meta.runtime, '24 min per ep');
  assert.strictEqual(meta.userCount, 3000000);
  assert.strictEqual(meta.videos[0].id, 'kitsu:42:1');
});

test('kitsu episode videos map titles, dates, thumbnails and runtime', () => {
  const videos = kitsuEpisodeVideos(
    [
      {
        attributes: {
          number: 2,
          seasonNumber: 1,
          canonicalTitle: 'Second',
          airdate: '2020-04-08',
          length: 24,
          thumbnail: { original: 'https://cdn.example/ep2.jpg' },
          synopsis: 'Second episode.',
        },
      },
      {
        attributes: {
          number: 1,
          seasonNumber: 1,
          canonicalTitle: 'First',
          airdate: '2020-04-01T00:00:00.000Z',
          thumbnail: { original: 'https://cdn.example/ep1.jpg' },
        },
      },
      { attributes: { number: null } },
    ],
    'kitsu:42'
  );
  assert.strictEqual(videos.length, 2);
  assert.deepStrictEqual(videos[0], {
    id: 'kitsu:42:1',
    title: 'First',
    season: 1,
    episode: 1,
    absoluteEpisode: 1,
    released: '2020-04-01T00:00:00.000Z',
    thumbnail: 'https://cdn.example/ep1.jpg',
  });
  assert.strictEqual(videos[1].title, 'Second');
  assert.strictEqual(videos[1].released, '2020-04-08T00:00:00.000Z');
  assert.strictEqual(videos[1].overview, 'Second episode.');
  assert.strictEqual(videos[1].runtime, '24 min');
});

test('full meta prefers provided videos over synthesized ones', () => {
  const provided = [{ id: 'mal:5114:1', title: 'Real Title', season: 1, episode: 1 }];
  const meta = toMeta(FULL, [], { videos: provided });
  assert.deepStrictEqual(meta.videos, provided);
});

test('anilist preview maps idMal, score/10 and stripped description', () => {
  const preview = anilistPreview(
    {
      idMal: 64340,
      title: { english: 'Overgeared', romaji: 'Tempal' },
      coverImage: { extraLarge: 'https://cdn.example/a.jpg' },
      averageScore: 80,
      seasonYear: 2026,
      genres: ['Action'],
      description: 'A gamer<br>plays.',
    },
    'anime'
  );
  assert.strictEqual(preview.id, 'mal:64340');
  assert.strictEqual(preview.name, 'Overgeared');
  assert.strictEqual(preview.imdbRating, '8');
  assert.strictEqual(preview.releaseInfo, '2026');
  assert.strictEqual(preview.description, 'A gamer plays.');
  assert.strictEqual(anilistPreview({ idMal: null }, 'anime'), null);
});

test('full meta maps Movie type and emits no videos', () => {
  const meta = toMeta({ ...FULL, type: 'Movie', episodes: 1, trailer: { youtube_id: null } }, []);
  assert.strictEqual(meta.type, 'movie');
  assert.strictEqual(meta.videos, undefined);
  assert.strictEqual(meta.trailers, undefined);
  assert.strictEqual(meta.cast, undefined);
});

test('full meta carries imdb_id only from a valid opts.imdbId', () => {
  assert.strictEqual(toMeta(FULL, [], { imdbId: 'tt1355642' }).imdb_id, 'tt1355642');
  assert.strictEqual('imdb_id' in toMeta(FULL, []), false);
  assert.strictEqual('imdb_id' in toMeta(FULL, [], { imdbId: '12345' }), false);
  assert.strictEqual('imdb_id' in toMeta(FULL, [], { imdbId: '' }), false);
});

test('full meta carries slug and imdb links', () => {
  const meta = toMeta(FULL, [], { imdbId: 'tt1355642' });
  assert.strictEqual(meta.slug, 'fullmetal-alchemist-brotherhood');
  assert.deepStrictEqual(meta.links, [
    { name: '9.09', category: 'imdb', url: 'https://www.imdb.com/title/tt1355642' },
  ]);
  const noImdb = toMeta(FULL, []);
  assert.strictEqual(noImdb.slug, 'fullmetal-alchemist-brotherhood');
  assert.strictEqual('links' in noImdb, false);
});

test('kitsu episode videos carry absoluteEpisode and imdb lookup fields', () => {
  const episodes = [
    { attributes: { number: 2, seasonNumber: 1, canonicalTitle: 'Second' } },
    { attributes: { number: 1, seasonNumber: 1, canonicalTitle: 'First' } },
  ];
  const lookup = (abs) => (abs === 2 ? { imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 2 } : null);
  const videos = kitsuEpisodeVideos(episodes, 'mal:5114', lookup);
  assert.strictEqual(videos[0].absoluteEpisode, 1);
  assert.strictEqual(videos[0].title, 'First');
  assert.strictEqual('imdb_id' in videos[0], false);
  assert.strictEqual(videos[1].absoluteEpisode, 2);
  assert.strictEqual(videos[1].imdb_id, 'tt1355642');
  assert.strictEqual(videos[1].imdbEpisode, 2);
});

test('synthesized fallback videos carry absoluteEpisode and lookup fields', () => {
  const meta = toMeta(
    { ...FULL, episodes: 3 },
    [],
    { imdbLookup: (abs) => (abs === 3 ? { imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 3 } : null) }
  );
  assert.strictEqual(meta.videos[2].absoluteEpisode, 3);
  assert.strictEqual(meta.videos[2].imdbEpisode, 3);
});


test('yearOf reads a parsed aired.prop.from.year when year is absent', () => {
  const aired = {
    from: null,
    to: null,
    prop: { from: { day: 4, month: 4, year: 2009 }, to: { day: null, month: null, year: null } },
    string: 'Apr 4, 2009 to ?',
  };
  const preview = toPreview({ ...TOP_ENTRY, year: null, aired }, 'anime');
  assert.strictEqual(preview.releaseInfo, '2009');
  const meta = toMeta({ ...FULL, year: null, aired }, []);
  assert.strictEqual(meta.releaseInfo, '2009');
  assert.strictEqual(meta.year, 2009);
});

test('preview and meta omit release year when no year data is present', () => {
  const aired = {
    from: null,
    to: null,
    prop: { from: { day: null, month: null, year: null }, to: { day: null, month: null, year: null } },
    string: null,
  };
  const preview = toPreview({ ...TOP_ENTRY, year: null, aired }, 'anime');
  assert.strictEqual('releaseInfo' in preview, false);
  const meta = toMeta({ ...FULL, year: null, aired }, []);
  assert.strictEqual('releaseInfo' in meta, false);
  assert.strictEqual('year' in meta, false);
});
