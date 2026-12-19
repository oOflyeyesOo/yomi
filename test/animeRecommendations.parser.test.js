const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeRecommendations } = require('../src/parsers/animeRecommendations');
const { MalPageError } = require('../src/parsers/detailCommon');

const html = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'anime_31240_recommendations.html'),
  'utf-8'
);
const d = parseAnimeRecommendations(html, { id: 31240 });

assert.strictEqual(d.length, 3);

// Jikan's Model\Common\Recommendation: entry (CommonMeta) + permalink + votes.
assert.deepStrictEqual(d[0], {
  entry: {
    mal_id: 9253,
    url: 'https://myanimelist.net/anime/9253/Steins_Gate',
    images: {
      jpg: {
        image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974.jpg',
        small_image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974t.jpg',
        large_image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974l.jpg',
      },
      webp: {
        image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974.webp',
        small_image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974t.webp',
        large_image_url: 'https://cdn.myanimelist.net/images/anime/1935/127974l.webp',
      },
    },
    title: 'Steins;Gate',
  },
  url: 'https://myanimelist.net/recommendations/anime/9253-31240',
  votes: 140, // MAL shows "139 more users"; Jikan stores the strong count + 1
});
assert.strictEqual(d[1].entry.mal_id, 30831);
assert.strictEqual(d[1].entry.title, 'Kono Subarashii Sekai ni Shukufuku wo!');
assert.strictEqual(d[1].votes, 53);
assert.strictEqual(d[2].entry.mal_id, 31043);
assert.strictEqual(d[2].url, 'https://myanimelist.net/recommendations/anime/31043-31240');
assert.strictEqual(d[2].votes, 51);

// Challenge page / wrong entry are upstream failures, never an empty list.
assert.throws(
  () => parseAnimeRecommendations('<html><head><title>Just a moment...</title></head></html>', { id: 31240 }),
  (err) => err instanceof MalPageError && err.status === 502
);
assert.throws(
  () => parseAnimeRecommendations(html.replace('/anime/31240/', '/anime/99999/'), { id: 31240 }),
  (err) => err instanceof MalPageError && err.status === 502
);

console.log('animeRecommendations.parser.test.js: OK');
