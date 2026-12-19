const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeEpisodes, parseAnimeEpisode } = require('../src/parsers/animeEpisodes');
const { MalPageError } = require('../src/parsers/detailCommon');

const read = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf-8');

// ---- episode list (25 episodes, one MAL page) ----
const list = parseAnimeEpisodes(read('anime_31240_episodes.html'), { id: 31240, page: 1 });
assert.strictEqual(list.results.length, 25);
assert.deepStrictEqual(list.results[0], {
  mal_id: 1,
  url: null,
  title: 'The End of the Beginning and the Beginning of the End',
  title_japanese: '始まりの終わりと終わりの始まり',
  title_romanji: 'Hajimari no Owari to Owari no Hajimari',
  aired: '2016-04-04T00:00:00+00:00',
  score: 4.37,
  filler: false,
  recap: false,
  forum_url: 'https://myanimelist.net/forum/?topicid=1497710',
});
assert.strictEqual(list.results[24].mal_id, 25);
assert.strictEqual(list.results[24].title, "That's All This Story Is About");
assert.strictEqual(list.results[24].aired, '2016-09-19T00:00:00+00:00');
assert.strictEqual(list.lastPage, 1);
assert.strictEqual(list.hasNextPage, false);

// ---- pagination + filler + episode video link (narrowed real One Piece page) ----
const edge = parseAnimeEpisodes(read('anime_21_episodes_edge.html'), { id: 21, page: 1 });
assert.strictEqual(edge.results.length, 3);
assert.deepStrictEqual(edge.results.map((e) => e.mal_id), [1, 50, 51]);
assert.strictEqual(edge.results[0].url, 'https://myanimelist.net/anime/21/One_Piece/episode/1');
assert.strictEqual(edge.results[0].filler, false);
assert.strictEqual(edge.results[1].filler, true);
assert.strictEqual(edge.results[1].recap, false);
assert.strictEqual(edge.lastPage, 12);
assert.strictEqual(edge.hasNextPage, true, 'page 1 of 12 has a next page');
assert.strictEqual(
  parseAnimeEpisodes(read('anime_21_episodes_edge.html'), { id: 21, page: 12 }).hasNextPage,
  false
);

// Recap uses the same real MAL badge markup, only the label differs.
const asRecap = read('anime_21_episodes_edge.html').replace('>Filler<', '>Recap<');
const recap = parseAnimeEpisodes(asRecap, { id: 21 });
assert.strictEqual(recap.results[1].recap, true);
assert.strictEqual(recap.results[1].filler, false);

// ---- single episode ----
const ep = parseAnimeEpisode(read('anime_31240_episode_1.html'), { id: 31240, episode: 1 });
assert.strictEqual(ep.mal_id, 1);
assert.strictEqual(
  ep.url,
  'https://myanimelist.net/anime/31240/Re_Zero_kara_Hajimeru_Isekai_Seikatsu/episode/1'
);
assert.strictEqual(ep.title, 'The End of the Beginning and the Beginning of the End');
assert.strictEqual(ep.title_japanese, '始まりの終わりと終わりの始まり');
assert.strictEqual(ep.title_romanji, 'Hajimari no Owari to Owari no Hajimari');
assert.strictEqual(ep.duration, 2946);
assert.strictEqual(ep.aired, '2016-04-04T00:00:00+00:00');
assert.strictEqual(ep.filler, false);
assert.strictEqual(ep.recap, false);
assert.ok(ep.synopsis.startsWith('Natsuki Subaru is summoned to a parallel world'));
assert.ok(ep.synopsis.endsWith('(Source: Crunchyroll)'));

// MAL answers 200 for a missing episode: no episode heading => 404, not empty data.
const noHeading = read('anime_31240_episode_1.html').replace(/<h2 class="fs18[\s\S]*?<\/h2>/, '');
assert.throws(
  () => parseAnimeEpisode(noHeading, { id: 31240, episode: 1 }),
  (err) => err instanceof MalPageError && err.status === 404
);
// The main anime page is not an episode page either.
assert.throws(
  () => parseAnimeEpisode(read('anime_31240.html'), { id: 31240, episode: 1 }),
  (err) => err instanceof MalPageError && err.status === 404
);

console.log('animeEpisodes.parser.test.js: OK');
