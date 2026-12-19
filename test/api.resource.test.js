const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const ENV = process['env'];

(async () => {
  // Fake MAL stand-in that records every upstream URL.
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

  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  ENV.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  ENV.DB_PATH = path.join(os.tmpdir(), `yomi-api-resource-${Date.now()}.db`);
  ENV.CACHE_STALE_GRACE_MS = '0';

  // ---- shared resource module contract ----
  const resource = require('../src/lib/animeResource');
  const { ApiError } = require('../src/errors');

  assert.strictEqual(typeof resource.validId, 'function', 'validId export');
  assert.strictEqual(typeof resource.loadAnimeFull, 'function', 'loadAnimeFull export');
  assert.strictEqual(typeof resource.projectShort, 'function', 'projectShort export');

  // validId accepts canonical ids and rejects parseInt-prefix junk,
  // floats and unsafe integers with the existing 400 ApiError.
  assert.strictEqual(resource.validId('31240'), 31240);
  assert.strictEqual(resource.validId('1'), 1);
  for (const bad of ['5114abc', '1.2', 'abc', '', '0', '-1', '1e3', '9007199254740993', '99999999999999999999', null, undefined, 5114]) {
    assert.throws(
      () => resource.validId(bad),
      (err) => err instanceof ApiError && err.status === 400 && err.type === 'BadRequestException' && err.message === 'Invalid id',
      `validId must reject ${JSON.stringify(bad)}`
    );
  }

  // projectShort drops the detail-only sections of the full anime payload.
  const full = { mal_id: 31240, title: 'A', relations: [], theme: [], external: [], streaming: [], extra: 1 };
  assert.deepStrictEqual(resource.projectShort(full), { mal_id: 31240, title: 'A', extra: 1 });

  // The api modules keep exporting their register functions.
  assert.strictEqual(typeof require('../src/api/anime'), 'function');
  assert.strictEqual(typeof require('../src/api/characters'), 'function');
  assert.strictEqual(typeof require('../src/api/random'), 'function');

  // ---- routes: invalid ids are 400 and never reach upstream ----
  const app = require('../src/server');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, body: await res.json() };
  };

  // sanity: the shared loadAnimeFull/projectShort wiring still serves /anime/:id
  let r = await get('/anime/31240');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.mal_id, 31240);

  // sanity: character routes still serve with the shared validId
  r = await get('/characters/118737');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.mal_id, 118737);

  // invalid path ids: 400 BadRequestException, and no upstream request
  for (const p of [
    '/anime/5114abc',
    '/anime/1.2',
    '/anime/9007199254740993/statistics',
    '/anime/31240/episodes/1.2',
    '/characters/abc',
  ]) {
    r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400`);
    assert.strictEqual(r.body.type, 'BadRequestException');
  }
  for (const key of ['/anime/5114abc', '/anime/1.2', '/anime/9007199254740993', '/character/abc']) {
    assert.ok(!(key in malHits), `no upstream for ${key}`);
  }

  server.close();
  mal.close();
  console.log('api.resource.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
