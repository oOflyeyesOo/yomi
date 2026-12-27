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
const goodAnimeHtml = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240.html'), 'utf8');
const overrides = {};
const malHits = {};
const mal = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = fixtures[url];
  malHits[url] = (malHits[url] || 0) + 1;
  if (Object.prototype.hasOwnProperty.call(overrides, url)) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(overrides[url]);
  }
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
  const db = require('../src/db');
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

  const credits = '/anime/31240/_/characters';
  overrides[credits] = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240_characters.html'), 'utf8')
    .replace('</body>', '<div class="border_solid"><h2>Staff</h2></div>' +
      '<table><tr><td><img data-src="https://cdn.myanimelist.net/r/42x62/images/voiceactors/1/76252.jpg?s=x"></td>' +
      '<td><a href="/people/62837/Yoshikazu_Beniya">Beniya, Yoshikazu</a><small>Producer, Planning</small></td></tr></table></body>');
  const staff = await get('/anime/31240/staff');
  assert.strictEqual(staff.status, 200);
  assert.deepStrictEqual(staff.body.data, [{
    person: { mal_id: 62837, name: 'Beniya, Yoshikazu', url: 'https://myanimelist.net/people/62837/Yoshikazu_Beniya',
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/voiceactors/1/76252.jpg' } } },
    positions: ['Producer', 'Planning'],
  }]);
  assert.ok((await get('/anime/31240/characters')).body.data.length);
  assert.strictEqual(malHits[credits], 1);
  overrides['/anime/900003/_/characters'] = overrides[credits];
  assert.strictEqual((await get('/anime/900003/staff')).status, 502);

  // ---- invalid or mismatched anime HTML is rejected before caching ----
  const challengeHtml = '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing myanimelist.net.</body></html>';
  overrides['/anime/900001'] = challengeHtml;
  r = await get('/anime/900001');
  assert.strictEqual(r.status, 502, 'challenge HTML must be 502 on a cold cache');
  assert.strictEqual(r.body.type, 'BadResponseException');
  r = await get('/anime/900001');
  assert.strictEqual(r.status, 502, 'invalid HTML must not be cached');
  assert.strictEqual(malHits['/anime/900001'], 2);

  overrides['/anime/900002'] = goodAnimeHtml;
  r = await get('/anime/900002/full');
  assert.strictEqual(r.status, 502, 'mismatched anime ID must be 502 on a cold cache');
  assert.strictEqual(r.body.type, 'BadResponseException');
  r = await get('/anime/900002/full');
  assert.strictEqual(r.status, 502, 'mismatched HTML must not be cached');
  assert.strictEqual(malHits['/anime/900002'], 2);

  // ---- refresh keeps the last good anime record when MAL returns bad HTML ----
  const lastGood = (await get('/anime/31240')).body.data;
  const expireAnime = () => db.prepare('UPDATE cache SET cached_at = 0 WHERE key = ?').run('anime/31240/full');

  expireAnime();
  overrides['/anime/31240'] = challengeHtml;
  r = await get('/anime/31240');
  assert.strictEqual(r.status, 200, 'challenge HTML must not replace a good cached record');
  assert.strictEqual(r.cache, 'STALE');
  assert.deepStrictEqual(r.body.data, lastGood);
  assert.strictEqual(malHits['/anime/31240'], 2);

  expireAnime();
  overrides['/anime/31240'] = goodAnimeHtml.replace(
    'https://myanimelist.net/anime/31240/',
    'https://myanimelist.net/anime/99999/'
  );
  r = await get('/anime/31240');
  assert.strictEqual(r.status, 200, 'mismatched HTML must not replace a good cached record');
  assert.strictEqual(r.cache, 'STALE');
  assert.deepStrictEqual(r.body.data, lastGood);
  assert.strictEqual(malHits['/anime/31240'], 3);

  delete overrides['/anime/31240'];
  expireAnime();
  r = await get('/anime/31240');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.cache, 'UPDATED');
  assert.deepStrictEqual(r.body.data, lastGood);
  assert.strictEqual(malHits['/anime/31240'], 4);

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
