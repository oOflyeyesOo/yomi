const assert = require('node:assert');
const { test } = require('node:test');
const { toPreview, toMeta, kitsuEpisodeVideos, anilistPreview } = require('../src/addon/mapping');
const { titleIdOf } = require('../src/addon/ids');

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
  assert.strictEqual(meta.runtime, '24 min'); // normalized from "24 min per ep"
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

test('preview type follows the requested catalog type', () => {
  assert.strictEqual(toPreview(TOP_ENTRY, 'series').type, 'series');
  assert.strictEqual(toPreview(TOP_ENTRY, 'movie').type, 'movie');
  assert.strictEqual(toPreview(TOP_ENTRY, 'anime').type, 'anime');
});

test('imdb episode mapping is skipped when the lookup has no imdb id', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 1, seasonNumber: 2 } }],
    'mal:5114',
    () => ({ imdbSeason: 1, imdbEpisode: 2 })
  );
  assert.strictEqual('imdb_id' in videos[0], false);
  assert.strictEqual('imdbSeason' in videos[0], false);
  assert.strictEqual('imdbEpisode' in videos[0], false);
  assert.strictEqual(videos[0].season, 2);
  assert.strictEqual(videos[0].episode, 1);
});

test('imdb episode mapping rejects a malformed imdb id', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 1 } }],
    'mal:5114',
    () => ({ imdbId: '12345', imdbSeason: 1, imdbEpisode: 2 })
  );
  assert.strictEqual('imdb_id' in videos[0], false);
  assert.strictEqual('imdbSeason' in videos[0], false);
  assert.strictEqual('imdbEpisode' in videos[0], false);
});

test('valid imdb episode mapping sets ids and aligns season/episode', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 3, seasonNumber: 2 } }],
    'mal:5114',
    () => ({ imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 3 })
  );
  assert.strictEqual(videos[0].imdb_id, 'tt1355642');
  assert.strictEqual(videos[0].imdbSeason, 1);
  assert.strictEqual(videos[0].imdbEpisode, 3);
  assert.strictEqual(videos[0].season, 1);
  assert.strictEqual(videos[0].episode, 3);
});

test('synthesized videos skip imdb fields when the lookup has no imdb id', () => {
  const meta = toMeta({ ...FULL, episodes: 2 }, [], {
    imdbLookup: () => ({ imdbSeason: 1, imdbEpisode: 2 }),
  });
  assert.strictEqual('imdbSeason' in meta.videos[1], false);
  assert.strictEqual('imdbEpisode' in meta.videos[1], false);
});

test('tt base video ids use imdb season:episode form', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 1, seasonNumber: 2 } }],
    'tt1355642'
  );
  assert.strictEqual(videos[0].id, 'tt1355642:2:1');
});

test('tt base video ids follow the imdb mapping when applied', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 3, seasonNumber: 2 } }],
    'tt1355642',
    () => ({ imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 3 })
  );
  assert.strictEqual(videos[0].id, 'tt1355642:1:3');
});

test('non-tt video ids keep the requested id space', () => {
  for (const base of ['mal:5114', 'kitsu:42', 'anilist:1', 'anidb:2']) {
    const videos = kitsuEpisodeVideos([{ attributes: { number: 3 } }], base);
    assert.strictEqual(videos[0].id, `${base}:3`);
  }
});

test('tvdb and tmdb video ids carry season:episode and stay in the titleIdOf family', () => {
  const tvdb = kitsuEpisodeVideos([{ attributes: { number: 5, seasonNumber: 2 } }], 'tvdb:123');
  assert.strictEqual(tvdb[0].id, 'tvdb:123:2:5');
  // titleIdOf validates the suffix and returns the title base.
  assert.strictEqual(titleIdOf(tvdb[0].id), 'tvdb:123');
  // Repeated numbers across seasons stay unique inside the season:episode family.
  const tmdb = kitsuEpisodeVideos(
    [
      { attributes: { number: 1, seasonNumber: 1 } },
      { attributes: { number: 1, seasonNumber: 2 } },
    ],
    'tmdb:456'
  );
  assert.deepStrictEqual(tmdb.map((video) => video.id), ['tmdb:456:1:1', 'tmdb:456:2:1']);
  for (const video of tmdb) assert.strictEqual(titleIdOf(video.id), 'tmdb:456');
});

test('synthesized tvdb and tmdb videos carry season:episode ids', () => {
  const tvdb = toMeta({ ...FULL, episodes: 2 }, [], { metaId: 'tvdb:123' });
  assert.deepStrictEqual(tvdb.videos.map((video) => video.id), ['tvdb:123:1:1', 'tvdb:123:1:2']);
  const tmdb = toMeta({ ...FULL, episodes: 1 }, [], { metaId: 'tmdb:456' });
  assert.strictEqual(tmdb.videos[0].id, 'tmdb:456:1:1');
});

test('synthesized videos use tt:season:episode ids for a tt meta', () => {
  const meta = toMeta(FULL, [], {
    metaId: 'tt1355642',
    // season 2 cannot collide with the unmapped season 1 videos
    imdbLookup: (abs) => (abs === 2 ? { imdbId: 'tt1355642', imdbSeason: 2, imdbEpisode: 5 } : null),
  });
  assert.strictEqual(meta.videos[0].id, 'tt1355642:1:1');
  assert.strictEqual(meta.videos[1].id, 'tt1355642:2:5');
});

test('synthesized videos keep the non-tt meta id space', () => {
  const meta = toMeta(FULL, [], { metaId: 'mal:5114' });
  assert.strictEqual(meta.videos[0].id, 'mal:5114:1');
});

test('meta background prefers a landscape trailer image over the poster', () => {
  const meta = toMeta(
    {
      ...FULL,
      trailer: {
        youtube_id: 'abc123',
        images: { maximum_image_url: 'https://img.youtube.com/vi/abc123/maxresdefault.jpg' },
      },
    },
    []
  );
  assert.strictEqual(meta.background, 'https://img.youtube.com/vi/abc123/maxresdefault.jpg');
  assert.strictEqual(meta.poster, 'https://cdn.example/large.jpg');
});

test('meta background accepts an explicit landscape from opts', () => {
  const meta = toMeta(FULL, [], { background: 'https://cdn.example/banner.jpg' });
  assert.strictEqual(meta.background, 'https://cdn.example/banner.jpg');
});

test('meta links carry mal, anilist, kitsu, official and streaming sources', () => {
  const meta = toMeta(
    {
      ...FULL,
      url: 'https://myanimelist.net/anime/5114',
      external: [{ name: 'Official Site', url: 'https://example.com/fma' }],
      streaming: [{ name: 'Crunchyroll', url: 'https://crunchyroll.example/fma' }],
    },
    [],
    { imdbId: 'tt1355642', anilistId: 5114, kitsuId: 42 }
  );
  const byCategory = Object.fromEntries(meta.links.map((l) => [l.category, l.url]));
  assert.strictEqual(byCategory.imdb, 'https://www.imdb.com/title/tt1355642');
  assert.strictEqual(byCategory.mal, 'https://myanimelist.net/anime/5114');
  assert.strictEqual(byCategory.anilist, 'https://anilist.co/anime/5114');
  assert.strictEqual(byCategory.kitsu, 'https://kitsu.app/anime/42');
  assert.strictEqual(byCategory.official, 'https://example.com/fma');
  assert.strictEqual(byCategory.streaming, 'https://crunchyroll.example/fma');
});

test('meta website prefers the official site and falls back to the mal url', () => {
  const withOfficial = toMeta(
    {
      ...FULL,
      url: 'https://myanimelist.net/anime/5114',
      external: [{ name: 'Official Site', url: 'https://example.com/fma' }],
    },
    []
  );
  assert.strictEqual(withOfficial.website, 'https://example.com/fma');
  const malOnly = toMeta({ ...FULL, url: 'https://myanimelist.net/anime/5114' }, []);
  assert.strictEqual(malOnly.website, 'https://myanimelist.net/anime/5114');
});

test('meta normalizes runtime and carries released from aired.from', () => {
  const meta = toMeta(
    {
      ...FULL,
      duration: '24 min per ep',
      aired: { from: '2009-04-05T00:00:00+00:00', to: null, prop: { from: { year: 2009 }, to: { year: null } } },
    },
    []
  );
  assert.strictEqual(meta.runtime, '24 min');
  assert.strictEqual(meta.released, '2009-04-05T00:00:00+00:00');
});

test('meta omits released for an unparseable aired date', () => {
  const meta = toMeta(
    { ...FULL, aired: { from: 'not-a-date', to: null, prop: { from: { year: null }, to: { year: null } } } },
    []
  );
  assert.strictEqual('released' in meta, false);
});

test('meta releaseInfo spans multiple years when the run ended later', () => {
  const meta = toMeta(
    {
      ...FULL,
      year: 2009,
      aired: {
        from: '2009-04-05T00:00:00+00:00',
        to: '2010-07-04T00:00:00+00:00',
        prop: { from: { year: 2009 }, to: { year: 2010 } },
      },
    },
    []
  );
  assert.strictEqual(meta.releaseInfo, '2009-2010');
  assert.strictEqual(meta.year, 2009);
});

test('meta description strips the MAL rewrite credit', () => {
  const meta = toMeta({ ...FULL, synopsis: 'Two brothers.\n\n[Written by MAL Rewrite]' }, []);
  assert.strictEqual(meta.description, 'Two brothers.');
});

test('meta description falls back to background text when there is no synopsis', () => {
  const meta = toMeta({ ...FULL, synopsis: null, background: 'A behind-the-scenes note.' }, []);
  assert.strictEqual(meta.description, 'A behind-the-scenes note.');
});

test('cast prefers voice actors over character names', () => {
  const meta = toMeta(FULL, [
    {
      character: { name: 'Elric, Edward' },
      voice_actors: [
        { person: { name: 'Mignogna, Vic' }, language: 'English' },
        { person: { name: 'Park, Romi' }, language: 'Japanese' },
      ],
    },
    {
      character: { name: 'Elric, Alphonse' },
      voice_actors: [{ person: { name: 'Kugimiya, Rie' }, language: 'Japanese' }],
    },
    { character: { name: 'Mustang, Roy' } },
  ]);
  assert.deepStrictEqual(meta.cast, ['Vic Mignogna', 'Rie Kugimiya', 'Roy Mustang']);
});

test('cast dedupes repeated voice actors', () => {
  const meta = toMeta(FULL, [
    { character: { name: 'A, A' }, voice_actors: [{ person: { name: 'Actor, One' }, language: 'Japanese' }] },
    { character: { name: 'B, B' }, voice_actors: [{ person: { name: 'Actor, One' }, language: 'Japanese' }] },
  ]);
  assert.deepStrictEqual(meta.cast, ['One Actor']);
});

test('cast falls back to the character name when a voice actor has no usable name', () => {
  const meta = toMeta(FULL, [
    { character: { name: 'Elric, Edward' }, voice_actors: [{ person: { name: '  ' }, language: 'English' }] },
  ]);
  assert.deepStrictEqual(meta.cast, ['Edward Elric']);
});

test('kitsu episode videos fall back safely for missing or invalid fields', () => {
  const videos = kitsuEpisodeVideos(
    [
      {
        attributes: {
          number: 1,
          canonicalTitle: '',
          titles: { en_jp: 'JP Title' },
          airdate: 'not-a-date',
          thumbnail: { original: 'not-a-url' },
          length: 0,
          synopsis: 42,
        },
      },
      {
        attributes: {
          number: 2,
          canonicalTitle: '  ',
          titles: null,
          airdate: '2020-01-02T03:04:05.000Z',
          thumbnail: { original: 'ftp://x/y.jpg' },
        },
      },
    ],
    'kitsu:1'
  );
  assert.strictEqual(videos[0].title, 'JP Title');
  assert.strictEqual('released' in videos[0], false);
  assert.strictEqual('thumbnail' in videos[0], false);
  assert.strictEqual('runtime' in videos[0], false);
  assert.strictEqual('overview' in videos[0], false);
  assert.strictEqual(videos[1].title, 'Episode 2');
  assert.strictEqual(videos[1].released, '2020-01-02T03:04:05.000Z');
  assert.strictEqual('thumbnail' in videos[1], false);
});

test('kitsu episode videos drop duplicates that would share a video id', () => {
  const videos = kitsuEpisodeVideos(
    [
      { attributes: { number: 1, canonicalTitle: 'First' } },
      { attributes: { number: 1, canonicalTitle: 'Duplicate' } },
    ],
    'kitsu:1'
  );
  assert.strictEqual(videos.length, 1);
  assert.strictEqual(videos[0].title, 'First');
});

test('full meta ignores malformed provided videos and synthesizes instead', () => {
  const meta = toMeta({ ...FULL, episodes: 2 }, [], { videos: [{ title: 'no id' }, null] });
  assert.strictEqual(meta.videos.length, 2);
  assert.strictEqual(meta.videos[0].id, 'mal:5114:1');
});

test('yearOf reads a year from an ISO aired.from string', () => {
  const preview = toPreview(
    { ...TOP_ENTRY, year: null, aired: { from: '2009-04-05T00:00:00+00:00', prop: { from: { year: null } } } },
    'anime'
  );
  assert.strictEqual(preview.releaseInfo, '2009');
});

test('kitsu episode videos drop impossible date-only airdates', () => {
  const videos = kitsuEpisodeVideos([{ attributes: { number: 1, airdate: '2020-13-40' } }], 'kitsu:1');
  assert.strictEqual('released' in videos[0], false);
});

test('cast ignores a non-string character name without throwing', () => {
  const meta = toMeta(FULL, [{ character: { name: 42 } }]);
  assert.strictEqual('cast' in meta, false);
});

test('toPreview honors a japanese language preference with fallbacks', () => {
  const entry = {
    ...TOP_ENTRY,
    title: 'Hagane no Renkinjutsushi',
    title_english: 'Fullmetal Alchemist: Brotherhood',
    title_japanese: '鋼の錬金術師',
  };
  assert.strictEqual(toPreview(entry, 'anime', { language: 'japanese' }).name, '鋼の錬金術師');
  assert.strictEqual(
    toPreview(
      { ...entry, title_japanese: null, titles: [{ type: 'Japanese', title: '鋼の錬金術師 (JP)' }] },
      'anime',
      { language: 'japanese' }
    ).name,
    '鋼の錬金術師 (JP)'
  );
});

test('toPreview honors romaji and english preferences', () => {
  const entry = {
    ...TOP_ENTRY,
    title: 'Hagane no Renkinjutsushi',
    title_english: 'Fullmetal Alchemist: Brotherhood',
  };
  assert.strictEqual(toPreview(entry, 'anime', { language: 'romaji' }).name, 'Hagane no Renkinjutsushi');
  assert.strictEqual(toPreview(entry, 'anime', { language: 'english' }).name, 'Fullmetal Alchemist: Brotherhood');
});

test('toPreview falls back when the preferred language is unavailable', () => {
  const entry = { ...TOP_ENTRY, title: 'Only Romaji', title_english: null, title_japanese: null };
  assert.strictEqual(toPreview(entry, 'anime', { language: 'japanese' }).name, 'Only Romaji');
  assert.strictEqual(toPreview(entry, 'anime', { language: 'klingon' }).name, 'Only Romaji');
});

test('anilistPreview honors language preferences and series type', () => {
  const media = {
    idMal: 1,
    title: { english: 'English Title', romaji: 'Romaji Title', native: '日本語タイトル' },
  };
  assert.strictEqual(anilistPreview(media, 'anime', { language: 'japanese' }).name, '日本語タイトル');
  assert.strictEqual(anilistPreview(media, 'anime', { language: 'romaji' }).name, 'Romaji Title');
  assert.strictEqual(anilistPreview(media, 'anime', { language: 'english' }).name, 'English Title');
  assert.strictEqual(anilistPreview(media, 'series', { language: 'romaji' }).type, 'series');
  assert.strictEqual(anilistPreview(media, 'movie').type, 'movie');
  assert.strictEqual(
    anilistPreview({ idMal: 2, title: { romaji: 'Romaji Only' } }, 'anime', { language: 'japanese' }).name,
    'Romaji Only'
  );
});

test('toMeta honors opts.language and opts.preferences.language', () => {
  const full = {
    ...FULL,
    title: 'Hagane no Renkinjutsushi',
    title_english: 'Fullmetal Alchemist: Brotherhood',
    title_japanese: '鋼の錬金術師',
  };
  assert.strictEqual(toMeta(full, [], { language: 'japanese' }).name, '鋼の錬金術師');
  assert.strictEqual(toMeta(full, [], { preferences: { language: 'romaji' } }).name, 'Hagane no Renkinjutsushi');
  assert.strictEqual(toMeta(full, [], { language: 'english' }).name, 'Fullmetal Alchemist: Brotherhood');
  // slug stays canonical even when the display name switches language
  assert.strictEqual(toMeta(full, [], { language: 'japanese' }).slug, 'fullmetal-alchemist-brotherhood');
});

test('toMeta falls back gracefully for unavailable or unknown languages', () => {
  const full = { ...FULL, title: 'Romaji Only', title_english: null, title_japanese: null };
  assert.strictEqual(toMeta(full, [], { language: 'japanese' }).name, 'Romaji Only');
  assert.strictEqual(
    toMeta({ ...FULL, title: 'Romaji', title_english: 'English' }, [], { language: 'klingon' }).name,
    'English'
  );
});

test('repeated numbering across seasons keeps unique non-tt ids via absolute indexes', () => {
  const videos = kitsuEpisodeVideos(
    [
      { attributes: { number: 2, seasonNumber: 1 } },
      { attributes: { number: 1, seasonNumber: 2 } },
      { attributes: { number: 1, seasonNumber: 1 } },
    ],
    'kitsu:42'
  );
  assert.deepStrictEqual(videos.map((v) => v.id), ['kitsu:42:1', 'kitsu:42:2', 'kitsu:42:3']);
  assert.deepStrictEqual(videos.map((v) => v.absoluteEpisode), [1, 2, 3]);
  assert.deepStrictEqual(videos.map((v) => v.season), [1, 1, 2]);
});

test('single-season numbering keeps the familiar base:number ids', () => {
  const videos = kitsuEpisodeVideos(
    [
      { attributes: { number: 2, seasonNumber: 1 } },
      { attributes: { number: 1, seasonNumber: 1 } },
    ],
    'mal:5114'
  );
  assert.deepStrictEqual(videos.map((v) => v.id), ['mal:5114:1', 'mal:5114:2']);
});

test('disjoint multi-season numbering keeps base:number ids', () => {
  const videos = kitsuEpisodeVideos(
    [
      { attributes: { number: 1, seasonNumber: 1 } },
      { attributes: { number: 13, seasonNumber: 2 } },
    ],
    'kitsu:42'
  );
  assert.deepStrictEqual(videos.map((v) => v.id), ['kitsu:42:1', 'kitsu:42:13']);
});

test('collapsed imdb mappings keep every kitsu video via source coordinates', () => {
  const videos = kitsuEpisodeVideos(
    [{ attributes: { number: 1 } }, { attributes: { number: 2 } }],
    'tt1355642',
    () => ({ imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 1 })
  );
  assert.deepStrictEqual(videos.map((v) => v.id), ['tt1355642:1:1', 'tt1355642:1:2']);
  assert.deepStrictEqual(videos.map((v) => v.absoluteEpisode), [1, 2]);
  assert.strictEqual('imdbSeason' in videos[0], false);
});

test('collapsed imdb mappings keep every synthesized video via source coordinates', () => {
  const meta = toMeta({ ...FULL, episodes: 3 }, [], {
    metaId: 'tt1355642',
    imdbLookup: (abs) => ({ imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: abs === 1 ? 1 : 2 }),
  });
  assert.deepStrictEqual(meta.videos.map((v) => v.id), [
    'tt1355642:1:1',
    'tt1355642:1:2',
    'tt1355642:1:3',
  ]);
  assert.deepStrictEqual(meta.videos.map((v) => v.absoluteEpisode), [1, 2, 3]);
  assert.strictEqual('imdbSeason' in meta.videos[1], false);
});

test('provided videos are deduped by id and invalid entries dropped', () => {
  const meta = toMeta({ ...FULL, episodes: 2 }, [], {
    videos: [
      { id: 'mal:5114:1', title: 'First' },
      { id: 'mal:5114:1', title: 'Duplicate' },
      { title: 'no id' },
      null,
      { id: 'mal:5114:2', title: 'Second' },
    ],
  });
  assert.deepStrictEqual(meta.videos.map((v) => v.id), ['mal:5114:1', 'mal:5114:2']);
  assert.strictEqual(meta.videos[0].title, 'First');
});

test('meta releaseInfo reads the end year from an ISO aired.to', () => {
  const meta = toMeta(
    {
      ...FULL,
      year: 2009,
      aired: {
        from: '2009-04-05T00:00:00+00:00',
        to: '2010-07-04T00:00:00+00:00',
        prop: { from: { year: 2009 }, to: { year: null } },
      },
    },
    []
  );
  assert.strictEqual(meta.releaseInfo, '2009-2010');
});

test('meta omits released for a non-ISO aired date', () => {
  const meta = toMeta(
    { ...FULL, aired: { from: 'April 5, 2009', to: null, prop: { from: { year: 2009 }, to: { year: null } } } },
    []
  );
  assert.strictEqual('released' in meta, false);
});

test('kitsu episode videos drop non-ISO airdates', () => {
  const videos = kitsuEpisodeVideos([{ attributes: { number: 1, airdate: 'April 8, 2020' } }], 'kitsu:1');
  assert.strictEqual('released' in videos[0], false);
});

test('partial imdb mappings fall back to source coordinates instead of colliding', () => {
  const episodes = [1, 2, 3, 4, 5].map((number) => ({ attributes: { number, seasonNumber: 1 } }));
  const videos = kitsuEpisodeVideos(episodes, 'tt1355642', (abs) =>
    abs === 1 ? { imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 5 } : null
  );
  assert.strictEqual(videos.length, 5);
  assert.deepStrictEqual(videos.map((v) => v.id), [
    'tt1355642:1:1',
    'tt1355642:1:2',
    'tt1355642:1:3',
    'tt1355642:1:4',
    'tt1355642:1:5',
  ]);
  assert.deepStrictEqual(videos.map((v) => v.season), [1, 1, 1, 1, 1]);
  assert.deepStrictEqual(videos.map((v) => v.episode), [1, 2, 3, 4, 5]);
  assert.strictEqual('imdbSeason' in videos[0], false);
});

test('synthesized partial imdb mappings fall back instead of losing episodes', () => {
  const meta = toMeta({ ...FULL, episodes: 5 }, [], {
    metaId: 'tt1355642',
    imdbLookup: (abs) => (abs === 1 ? { imdbId: 'tt1355642', imdbSeason: 1, imdbEpisode: 5 } : null),
  });
  assert.strictEqual(meta.videos.length, 5);
  assert.deepStrictEqual(meta.videos.map((v) => v.id), [
    'tt1355642:1:1',
    'tt1355642:1:2',
    'tt1355642:1:3',
    'tt1355642:1:4',
    'tt1355642:1:5',
  ]);
  assert.deepStrictEqual(meta.videos.map((v) => v.episode), [1, 2, 3, 4, 5]);
});

test('imdb hits for a different tt are ignored', () => {
  const videos = kitsuEpisodeVideos([{ attributes: { number: 1, seasonNumber: 1 } }], 'tt1355642', () => ({
    imdbId: 'tt9999999',
    imdbSeason: 2,
    imdbEpisode: 3,
  }));
  assert.strictEqual(videos[0].id, 'tt1355642:1:1');
  assert.strictEqual('imdb_id' in videos[0], false);
  assert.strictEqual(videos[0].season, 1);
});

test('synthesized imdb hits for a different tt are ignored', () => {
  const meta = toMeta({ ...FULL, episodes: 2 }, [], {
    metaId: 'tt1355642',
    imdbLookup: () => ({ imdbId: 'tt9999999', imdbSeason: 2, imdbEpisode: 3 }),
  });
  assert.deepStrictEqual(meta.videos.map((v) => v.id), ['tt1355642:1:1', 'tt1355642:1:2']);
  assert.strictEqual('imdb_id' in meta.videos[0], false);
});

test('kitsu episode videos reject impossible ISO dates by round-trip', () => {
  const videos = kitsuEpisodeVideos(
    [
      { attributes: { number: 1, airdate: '2020-02-30' } },
      { attributes: { number: 2, airdate: '2020-02-29' } },
      { attributes: { number: 3, airdate: '2020-02-30T00:00:00Z' } },
    ],
    'kitsu:1'
  );
  const byNumber = Object.fromEntries(videos.map((v) => [v.episode, v]));
  assert.strictEqual('released' in byNumber[1], false);
  assert.strictEqual(byNumber[2].released, '2020-02-29T00:00:00.000Z');
  assert.strictEqual('released' in byNumber[3], false);
});

test('meta omits released for an impossible ISO aired date', () => {
  const meta = toMeta(
    { ...FULL, aired: { from: '2020-02-30', to: null, prop: { from: { year: 2020 }, to: { year: null } } } },
    []
  );
  assert.strictEqual('released' in meta, false);
});

test('non-tt ids keep the source ordinal when imdb renumbers seasons', () => {
  const episodes = Array.from({ length: 24 }, (_, i) => ({ attributes: { number: i + 1, seasonNumber: 1 } }));
  const videos = kitsuEpisodeVideos(episodes, 'mal:1', (abs) =>
    abs <= 12
      ? { imdbId: 'tt1234567', imdbSeason: 1, imdbEpisode: abs }
      : { imdbId: 'tt1234567', imdbSeason: 2, imdbEpisode: abs - 12 }
  );
  assert.strictEqual(videos.length, 24);
  assert.deepStrictEqual(
    videos.map((v) => v.id),
    Array.from({ length: 24 }, (_, i) => `mal:1:${i + 1}`)
  );
  // season/episode stay IMDb-aligned for the player
  assert.deepStrictEqual(videos.map((v) => v.season), [...Array(12).fill(1), ...Array(12).fill(2)]);
  assert.deepStrictEqual(
    videos.map((v) => v.episode),
    [...Array.from({ length: 12 }, (_, i) => i + 1), ...Array.from({ length: 12 }, (_, i) => i + 1)]
  );
});

test('non-tt ids stay unique across imdb mapping gaps', () => {
  const episodes = Array.from({ length: 6 }, (_, i) => ({ attributes: { number: i + 1, seasonNumber: 1 } }));
  const videos = kitsuEpisodeVideos(episodes, 'mal:1', (abs) =>
    abs === 2
      ? { imdbId: 'tt1234567', imdbSeason: 1, imdbEpisode: 5 }
      : abs === 5
        ? { imdbId: 'tt1234567', imdbSeason: 2, imdbEpisode: 1 }
        : null
  );
  assert.strictEqual(videos.length, 6);
  assert.deepStrictEqual(
    videos.map((v) => v.id),
    ['mal:1:1', 'mal:1:2', 'mal:1:3', 'mal:1:4', 'mal:1:5', 'mal:1:6']
  );
  // mapped entries keep aligned coordinates; unmapped ones keep source ones
  assert.deepStrictEqual(videos.map((v) => v.season), [1, 1, 1, 1, 2, 1]);
  assert.deepStrictEqual(videos.map((v) => v.episode), [1, 5, 3, 4, 1, 6]);
});
