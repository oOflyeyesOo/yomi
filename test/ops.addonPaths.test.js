const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Strict origin, addon CORS and configured (/y1-<token>/) addon paths.
// TRUST_PROXY is deliberately on: the origin gate must still never derive
// identity from a forwarded header.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-addon-paths-${Date.now()}.db`);
process.env.STRICT_ORIGIN = 'true';
process.env.TRUST_PROXY = 'true';
process.env.RATE_LIMIT_PER_MIN = '0';
process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.CACHE_PRUNE_INTERVAL_MS = '0';

const app = require('../src/server');
const { INTERNAL_TOKEN } = require('../src/config');
const { encodePreferences } = require('../src/addon/preferences');

const VALID_TOKEN = encodePreferences({
  catalogs: ['yomi-popular'],
  sfw: false,
  language: 'english',
  pageSize: 25,
  idPreference: 'mal',
});

function request(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = server.address().port;

  // ---- strict origin: only the internal token opens /v4 ----
  assert.strictEqual((await request(port, '/v4')).status, 403);
  assert.strictEqual(
    (await request(port, '/v4', { headers: { 'x-forwarded-for': '127.0.0.1' } })).status,
    403,
    'a forwarded IP must never satisfy the origin gate'
  );
  assert.strictEqual((await request(port, '/v4', { headers: { 'x-yomi-internal': 'wrong' } })).status, 403);
  assert.strictEqual(
    (await request(port, '/v4', { headers: { 'x-yomi-internal': INTERNAL_TOKEN } })).status,
    200,
    'the per-process internal token is the only no-Origin bypass'
  );

  // /v4/mappings is a strict /v4-style route (documented in the OpenAPI
  // surface): it is never addon-exempt, and only the internal token opens it.
  assert.strictEqual((await request(port, '/v4/mappings/mal/5114')).status, 403);
  assert.notStrictEqual(
    (await request(port, '/v4/mappings/mal/5114', { headers: { 'x-yomi-internal': INTERNAL_TOKEN } })).status,
    403
  );

  // ---- scoped strict-origin exemptions for router-served pages/assets ----
  for (const p of ['/configure', `/${VALID_TOKEN}/configure`, '/yomi-logo.svg', '/yomi-banner.svg']) {
    assert.notStrictEqual((await request(port, p)).status, 403, `${p} must pass the strict origin gate`);
  }
  // ...but an arbitrary prefix is not exempt.
  assert.strictEqual((await request(port, '/not-a-config/manifest.json')).status, 403);

  // Manifest is a terminal route: lookalike paths are not exempt.
  for (const p of [
    '/manifest.jsonanything',
    '/manifest.jsonfoo/',
    '/manifest.json/extra',
    '/y1-abc/manifest.jsonanything',
  ]) {
    assert.strictEqual((await request(port, p)).status, 403, `${p} must not be treated as the addon manifest`);
  }
  // Express matches the manifest route with a trailing slash too.
  assert.notStrictEqual((await request(port, '/manifest.json/')).status, 403);

  // ---- configured addon paths: the router validates the y1- token ----
  let r = await request(port, '/y1-not-a-token/manifest.json');
  assert.strictEqual(r.status, 400, 'an invalid config token is a 400, not a silent fallback');
  r = await request(port, '/y1-not-a-token/catalog/anime/yomi-popular.json');
  assert.strictEqual(r.status, 400);

  r = await request(port, `/${VALID_TOKEN}/manifest.json`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(r.body).name, 'Yomi');

  r = await request(port, `/${VALID_TOKEN}/catalog/anime/unknown-catalog.json`);
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(JSON.parse(r.body).metas, []);

  r = await request(port, `/${VALID_TOKEN}/meta/series/not-an-id.json`);
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(JSON.parse(r.body), { meta: {} });

  // ---- CORS is addon-only, wildcard, and never credentialed ----
  r = await request(port, '/manifest.json', { headers: { origin: 'https://evil.example' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');
  assert.strictEqual(r.headers['access-control-allow-credentials'], undefined);

  r = await request(port, `/${VALID_TOKEN}/manifest.json`, { headers: { origin: 'https://evil.example' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  r = await request(port, '/catalog/anime/yomi-popular.json', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
  });
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], '*');

  r = await request(port, '/v4', { headers: { origin: 'https://evil.example' } });
  assert.strictEqual(r.status, 403, '/v4 keeps the origin allow-list');
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);

  server.close();
  console.log('ops.addonPaths.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
