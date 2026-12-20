// STRICT_ORIGIN blocks Origin-less requests, but the configure page and the
// catalog list it fetches are loaded by plain browser GETs (no Origin header).
// The exemption must cover exactly those two paths - not other subpaths.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test } = require('node:test');
const { env } = require('node:process');

function request(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('STRICT_ORIGIN exempts exactly the configure page and its catalog list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-configure-origin-'));
  const original = {
    DB_PATH: env.DB_PATH,
    STRICT_ORIGIN: env.STRICT_ORIGIN,
    ANIME_META_DATA_DIR: env.ANIME_META_DATA_DIR,
    ANIME_META_REFRESH_DISABLED: env.ANIME_META_REFRESH_DISABLED,
    CACHE_PRUNE_INTERVAL_MS: env.CACHE_PRUNE_INTERVAL_MS,
    INDEXER_ENABLED: env.INDEXER_ENABLED,
    RATE_LIMIT_PER_MIN: env.RATE_LIMIT_PER_MIN,
  };
  env.STRICT_ORIGIN = 'true';
  env.DB_PATH = path.join(dir, 'cache.db');
  env.ANIME_META_DATA_DIR = path.join(dir, 'data');
  env.ANIME_META_REFRESH_DISABLED = 'true';
  env.CACHE_PRUNE_INTERVAL_MS = '0';
  env.INDEXER_ENABLED = 'false';
  env.RATE_LIMIT_PER_MIN = '0';

  const app = require('../src/server');
  const db = require('../src/db');
  const { encodePreferences } = require('../src/addon/preferences');
  const token = encodePreferences({
    catalogs: ['yomi-popular'],
    sfw: true,
    language: 'english',
    pageSize: 25,
    idPreference: 'mal',
  });
  assert.match(token, /^y1-/);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    const plain = await request(port, '/configure/catalogs.json');
    assert.strictEqual(plain.status, 200, plain.body);
    assert.strictEqual(plain.headers['cache-control'], 'no-store');
    assert.ok(Array.isArray(JSON.parse(plain.body).catalogs));

    const scoped = await request(port, '/' + token + '/configure/catalogs.json');
    assert.strictEqual(scoped.status, 200, scoped.body);
    assert.ok(Array.isArray(JSON.parse(scoped.body).catalogs));

    // The page itself stays exempt as before.
    const page = await request(port, '/configure');
    assert.strictEqual(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);

    // Lookalikes are still blocked: only the exact file is exempt.
    for (const lookalike of [
      '/configure/catalogs.json/extra',
      '/configure/other.json',
      '/configure/catalogsXjson',
      '/configure/catalogs.jsonx',
      '/' + token + '/configure/other.json',
    ]) {
      const blocked = await request(port, lookalike);
      assert.strictEqual(blocked.status, 403, lookalike + ' must stay blocked, got ' + blocked.status);
      assert.strictEqual(JSON.parse(blocked.body).message, 'Origin required');
    }
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    server.closeAllConnections();
    try { if (typeof db.close === 'function') db.close(); } catch { /* ignore */ }
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
