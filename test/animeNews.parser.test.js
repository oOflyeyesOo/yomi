const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeNews } = require('../src/parsers/animeNews');

const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240_news.html'), 'utf-8');
const d = parseAnimeNews(html, { id: 31240, page: 1 });

assert.strictEqual(d.results.length, 23);
assert.deepStrictEqual(d.results[0], {
  mal_id: 73560387,
  url: 'https://myanimelist.net/news/73560387',
  title: 'North American Anime & Manga Releases for December',
  date: '2025-12-01T09:50:00+00:00',
  author_username: 'Aiimee',
  author_url: 'https://myanimelist.net/profile/Aiimee',
  forum_url: 'https://myanimelist.net/forum/?topicid=2243304',
  images: {
    jpg: {
      image_url:
        'https://cdn.myanimelist.net/s/common/uploaded_files/1764608878-eb8a160166bac35bcda318ccedd7bc64.jpeg',
    },
  },
  comments: 2,
  excerpt:
    'Here are the North American anime, manga, and light novel releases for December. Week 1: December 2 - 8 Anime Releases Azumanga Daiou The Animation (Azumanga Daioh: ...',
});
assert.strictEqual(d.results[1].title, 'North American Anime & Manga Releases for June');
assert.strictEqual(d.results[1].date, '2020-06-02T08:32:00+00:00');
assert.strictEqual(d.results[1].comments, 5);

assert.strictEqual(d.lastPage, 1);
assert.strictEqual(d.hasNextPage, false);

// A "More News" link is what makes MAL say there is another page.
const more = html.replace(
  '<h2 class="mb8">News</h2>',
  '<h2 class="mb8">News</h2><a href="/anime/31240/x/news?p=2">More News</a>'
);
const next = parseAnimeNews(more, { id: 31240, page: 1 });
assert.strictEqual(next.lastPage, 2);
assert.strictEqual(next.hasNextPage, true);

console.log('animeNews.parser.test.js: OK');
