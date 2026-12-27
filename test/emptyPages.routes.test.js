const http = require('node:http');
const assert = require('node:assert');

// Empty upstream pages must not be cached by the per-page routes: a repeated
// empty-page request refetches MAL and never grows the cache table.
const EMPTY = '<html><body></body></html>';
const detail = (ogUrl) =>
  `<html><head><meta property="og:url" content="${ogUrl}"></head><body></body></html>`;

const pages = {
  '/anime/1/_/episode': detail('https://myanimelist.net/anime/1/_/episode'),
  '/anime/1/_/news': detail('https://myanimelist.net/anime/1/_/news'),
  '/anime/1/_/video': detail('https://myanimelist.net/anime/1/_/video'),
  '/topanime.php': EMPTY,
  '/character.php': EMPTY,
  '/people.php': EMPTY,
  '/recommendations.php': EMPTY,
  '/anime/season': EMPTY,
  '/anime/season/archive': EMPTY,
  '/anime/season/later': EMPTY,
  '/anime/season/2020/winter': EMPTY,
  '/anime/season/schedule': EMPTY,
  '/anime.php': EMPTY,
  '/anime/producer/1':
    '<html><head><meta property="og:url" content="https://myanimelist.net/anime/producer/1"></head>' +
    '<body><h1 class="title-name">Empty Studio</h1></body></html>',
};

const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const page = pages[url.pathname];
  if (!page) {
    res.writeHead(404);
    return res.end('not found');
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(page);
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = ':memory:';
  process.env.CACHE_STALE_GRACE_MS = '0';

  const app = require('../src/server');
  const { cacheStatsLight } = require('../src/cache');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cache: res.headers.get('x-cache'), body: await res.json() };
  };

  async function expectNoCacheGrowth(label, route, check) {
    const before = cacheStatsLight().entries;
    let r = await get(route);
    assert.strictEqual(r.status, 200, `${label}: first request must succeed: ${JSON.stringify(r.body)}`);
    if (check) check(r.body);
    assert.strictEqual(cacheStatsLight().entries, before, `${label}: an empty page must not be cached`);
    r = await get(route);
    assert.strictEqual(r.status, 200, `${label}: repeat request must succeed`);
    assert.strictEqual(r.cache, 'MISS', `${label}: an empty page must be refetched`);
    assert.strictEqual(cacheStatsLight().entries, before, `${label}: repeated empty pages must not grow the cache`);
  }

  const emptyData = (body) => assert.deepStrictEqual(body.data, []);

  await expectNoCacheGrowth('anime episodes', '/anime/1/episodes', emptyData);
  await expectNoCacheGrowth('anime news', '/anime/1/news', emptyData);
  await expectNoCacheGrowth('anime videos', '/anime/1/videos', (body) =>
    assert.deepStrictEqual(body.data, { promo: [], episodes: [], music_videos: [] })
  );
  await expectNoCacheGrowth('anime video episodes', '/anime/1/videos/episodes', emptyData);
  await expectNoCacheGrowth('top anime', '/top/anime?page=1&limit=25', emptyData);
  await expectNoCacheGrowth('top characters', '/top/characters', emptyData);
  await expectNoCacheGrowth('top people', '/top/people', emptyData);
  await expectNoCacheGrowth('recommendations', '/recommendations/anime', emptyData);
  await expectNoCacheGrowth('seasons archive', '/seasons', emptyData);
  await expectNoCacheGrowth('seasons now', '/seasons/now', emptyData);
  await expectNoCacheGrowth('seasons upcoming', '/seasons/upcoming', emptyData);
  await expectNoCacheGrowth('season page', '/seasons/2020/winter', emptyData);
  await expectNoCacheGrowth('genres', '/genres/anime', emptyData);
  await expectNoCacheGrowth('schedules', '/schedules', emptyData);
  await expectNoCacheGrowth('anime search', '/anime?q=empty', emptyData);
  await expectNoCacheGrowth('producer titles', '/producers/1/anime', emptyData);

  server.close();
  mal.close();
  console.log('emptyPages.routes.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});