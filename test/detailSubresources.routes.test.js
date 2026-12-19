const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Local MAL stand-in: every subresource must reuse the parent page fetch.
const fixtures = {
  '/anime/31240': 'anime_31240.html',
  '/character/118737': 'character_118737.html',
};
const malHits = {};
const mal = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  malHits[url] = (malHits[url] || 0) + 1;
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
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-detail-subresources-${Date.now()}.db`);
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

  // ---- anime subresources, projected from the cached /anime/:id/full parse ----
  let r = await get('/anime/31240/relations');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.deepStrictEqual(Object.keys(r.body), ['data']);
  assert.deepStrictEqual(r.body.data.map((x) => x.relation), ['Adaptation', 'Sequel', 'Side story']);
  assert.strictEqual(r.body.data[0].entry[0].mal_id, 74697);
  assert.strictEqual(r.body.data[0].entry[0].type, 'manga');

  r = await get('/anime/31240/themes');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT', 'themes must reuse the anime page cache entry');
  assert.strictEqual(r.body.data.openings.length, 2);
  assert.ok(r.body.data.openings[0].includes('"Redo" by Konomi Suzuki'));
  assert.strictEqual(r.body.data.endings.length, 2);

  r = await get('/anime/31240/external');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((x) => x.name), ['Official Site', 'Wikipedia']);

  r = await get('/anime/31240/streaming');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((x) => x.name), ['Crunchyroll', 'HIDIVE']);

  assert.strictEqual(malHits['/anime/31240'], 1, 'all anime subresources share one MAL fetch');

  // ---- character subresources, projected from the cached /characters/:id/full ----
  r = await get('/characters/118737/anime');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.body.data.length, 2);
  assert.strictEqual(r.body.data[0].role, 'Main');
  assert.strictEqual(r.body.data[0].anime.mal_id, 31240);
  assert.strictEqual(r.body.data[0].anime.title, 'Re:Zero kara Hajimeru Isekai Seikatsu');

  r = await get('/characters/118737/manga');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(r.body.data.length, 1);
  assert.strictEqual(r.body.data[0].manga.mal_id, 74697);

  r = await get('/characters/118737/voices');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT');
  assert.strictEqual(r.body.data.length, 2);
  assert.strictEqual(r.body.data[0].language, 'Japanese');
  assert.strictEqual(r.body.data[0].person.mal_id, 34785);

  assert.strictEqual(malHits['/character/118737'], 1, 'all character subresources share one MAL fetch');

  // ---- invalid ids are 400 on every subresource ----
  for (const p of [
    '/anime/abc/relations',
    '/anime/0/themes',
    '/anime/-1/external',
    '/characters/0/anime',
    '/characters/abc/manga',
    '/characters/-1/voices',
  ]) {
    r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400`);
    assert.strictEqual(r.body.type, 'BadRequestException');
  }

  server.close();
  mal.close();
  console.log('detailSubresources.routes.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
