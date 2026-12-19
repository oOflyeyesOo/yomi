const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const fixtures = {
  '/anime/31240': 'anime_31240.html',
  '/anime/31240/_/episode': 'anime_31240_episodes.html',
  '/anime/31240/_/episode/1': 'anime_31240_episode_1.html',
  '/anime/31240/_/video': 'anime_31240_videos.html',
  '/anime/31240/jikan/stats': 'anime_31240_stats.html',
  '/anime/31240/_/moreinfo': 'anime_31240_moreinfo.html',
  '/anime/31240/_/news': 'anime_31240_news.html',
  '/anime/31240/jikan/userrecs': 'anime_31240_recommendations.html',
  '/anime/21/_/video': 'anime_21_videos.html',
};
const overrides = {};
const malHits = {};
const malRequests = [];
const mal = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  malHits[url] = (malHits[url] || 0) + 1;
  if (Object.prototype.hasOwnProperty.call(overrides, url)) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(overrides[url]);
  }
  const file = fixtures[url];
  if (!file) {
    res.writeHead(404);
    return res.end('not found');
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(fs.readFileSync(path.join(__dirname, 'fixtures', file)));
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-detail-routes-${Date.now()}.db`);
  process.env.CACHE_STALE_GRACE_MS = '0';

  const app = require('../src/server');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cache: res.headers.get('x-cache'), body: await res.json() };
  };

  // ---- statistics ----
  let r = await get('/anime/31240/statistics');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.body.data.watching, 160610);
  assert.strictEqual(r.body.data.on_hold, 53097);
  assert.strictEqual(r.body.data.plan_to_watch, 284258);
  assert.strictEqual(r.body.data.scores.length, 10);
  assert.deepStrictEqual(r.body.data.scores[9], { score: 10, votes: 318638, percentage: 19.7 });
  r = await get('/anime/31240/statistics');
  assert.strictEqual(r.cache, 'HIT');

  // ---- moreinfo ----
  r = await get('/anime/31240/moreinfo');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(Object.keys(r.body), ['data']);
  assert.ok(r.body.data.moreinfo.startsWith('Episode 1 was previewed at a screening'));

  // ---- episodes (paginated) ----
  r = await get('/anime/31240/episodes');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.body.data.length, 25);
  assert.strictEqual(r.body.data[0].mal_id, 1);
  assert.deepStrictEqual(r.body.pagination, { last_visible_page: 1, has_next_page: false });
  r = await get('/anime/31240/episodes');
  assert.strictEqual(r.cache, 'HIT');

  // ---- single episode ----
  r = await get('/anime/31240/episodes/1');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.mal_id, 1);
  assert.strictEqual(r.body.data.duration, 2946);
  assert.strictEqual(r.body.data.title_romanji, 'Hajimari no Owari to Owari no Hajimari');

  // ---- videos ----
  r = await get('/anime/31240/videos');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(Object.keys(r.body.data), ['promo', 'episodes', 'music_videos']);
  assert.strictEqual(r.body.data.promo.length, 2);
  assert.strictEqual(r.body.data.music_videos.length, 3);
  assert.deepStrictEqual(r.body.data.episodes, []);
  r = await get('/anime/31240/videos/episodes');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT', 'page 1 of videos/episodes reuses the /videos page');
  assert.deepStrictEqual(r.body.data, []);
  assert.deepStrictEqual(r.body.pagination, { last_visible_page: 1, has_next_page: false });

  // ---- videos/episodes on a series with episode videos ----
  r = await get('/anime/21/videos/episodes');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 40);
  assert.strictEqual(r.body.data[0].mal_id, 1123);
  assert.deepStrictEqual(r.body.pagination, { last_visible_page: 28, has_next_page: true });
  r = await get('/anime/21/videos/episodes?page=28');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.pagination, { last_visible_page: 28, has_next_page: false });

  // ---- news ----
  r = await get('/anime/31240/news');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 23);
  assert.strictEqual(r.body.data[0].mal_id, 73560387);
  assert.deepStrictEqual(r.body.pagination, { last_visible_page: 1, has_next_page: false });

  // ---- recommendations: bare list wrapped once by the serializer contract ----
  r = await get('/anime/31240/recommendations');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.deepStrictEqual(Object.keys(r.body), ['data']);
  assert.strictEqual(r.body.data.length, 3);
  assert.strictEqual(r.body.data[0].entry.mal_id, 9253);
  assert.strictEqual(r.body.data[0].entry.title, 'Steins;Gate');
  assert.strictEqual(r.body.data[0].url, 'https://myanimelist.net/recommendations/anime/9253-31240');
  assert.strictEqual(r.body.data[0].votes, 140);
  r = await get('/anime/31240/recommendations');
  assert.strictEqual(r.cache, 'HIT');

  // ---- pictures route already exists: it serves the parsed gallery ----
  overrides['/anime/31240/_/pics'] =
    '<div id="content"><div class="picSurround"><a class="js-picture-gallery" href="https://cdn.myanimelist.net/images/anime/1522/128039l.jpg"><img src="https://cdn.myanimelist.net/images/anime/1522/128039.jpg"></a></div></div>';
  r = await get('/anime/31240/pictures');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 1);
  assert.strictEqual(r.body.data[0].jpg.image_url, 'https://cdn.myanimelist.net/images/anime/1522/128039.jpg');
  // ---- missing upstream resources stay 404 ----
  r = await get('/anime/31240/episodes/999');
  assert.strictEqual(r.status, 404);

  // ---- validation ----
  for (const p of [
    '/anime/abc/statistics',
    '/anime/abc/recommendations',
    '/anime/0/moreinfo',
    '/anime/-1/episodes',
    '/anime/31240/episodes/abc',
    '/anime/31240/episodes/0',
    '/anime/31240/episodes?page=0',
    '/anime/31240/episodes?page=abc',
    '/anime/31240/videos/episodes?page=-2',
    '/anime/31240/news?page=0',
  ]) {
    r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400`);
    assert.strictEqual(r.body.type, 'BadRequestException');
  }

  // ---- challenge HTML: 502 and never cached ----
  const challenge = '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>';
  overrides['/anime/900001/jikan/stats'] = challenge;
  r = await get('/anime/900001/statistics');
  assert.strictEqual(r.status, 502);
  assert.strictEqual(r.body.type, 'BadResponseException');
  r = await get('/anime/900001/statistics');
  assert.strictEqual(r.status, 502);
  assert.strictEqual(malHits['/anime/900001/jikan/stats'], 2, 'bad pages are not cached');

  // ---- MAL 200 page for a missing episode is reported as 404 ----
  overrides['/anime/31240/_/episode/999'] = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'anime_31240.html'),
    'utf8'
  );
  r = await get('/anime/31240/episodes/999');
  assert.strictEqual(r.status, 404);

  server.close();
  mal.close();
  console.log('animeDetail.routes.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
