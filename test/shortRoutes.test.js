const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Local MAL stand-in: both the short and the full route must reuse one fetch.
const fixtures = {
  '/anime/31240': 'anime_31240.html',
  '/character/118737': 'character_118737.html',
};
const malHits = {};
const mal = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = fixtures[url];
  malHits[url] = (malHits[url] || 0) + 1;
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
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-short-routes-${Date.now()}.db`);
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

  // ---- /anime/:id (short) shares the /full cache entry ----
  let r = await get('/anime/31240');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.body.data.mal_id, 31240);
  for (const k of ['relations', 'theme', 'external', 'streaming']) {
    assert.ok(!(k in r.body.data), `short form must not include ${k}`);
  }

  r = await get('/anime/31240/full');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT', 'full route must reuse the short route cache entry');
  assert.ok('relations' in r.body.data);
  assert.ok('streaming' in r.body.data);

  assert.strictEqual(malHits['/anime/31240'], 1, 'MAL must be hit once for both routes');

  // ---- /characters/:id (short) ----
  r = await get('/characters/118737');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'MISS');
  assert.strictEqual(r.body.data.mal_id, 118737);
  for (const k of ['anime', 'manga', 'voices']) {
    assert.ok(!(k in r.body.data), `short form must not include ${k}`);
  }

  r = await get('/characters/118737/full');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'HIT');
  assert.ok(Array.isArray(r.body.data.voices));
  assert.strictEqual(malHits['/character/118737'], 1);

  // ---- invalid ids stay 400 on both forms ----
  for (const p of ['/anime/0', '/anime/abc/full', '/characters/0', '/characters/-1']) {
    r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400`);
    assert.strictEqual(r.body.type, 'BadRequestException');
  }

  server.close();
  mal.close();
  console.log('shortRoutes.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
