const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const assert = require('node:assert');
const { test } = require('node:test');
const { env } = require('node:process');

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function request(port, reqPath, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('real app addon self-call works under STRICT_ORIGIN with default loopback', async () => {
  const port = await freePort();
  const dbPath = path.join(os.tmpdir(), `yomi-strict-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  const original = {
    PORT: env.PORT,
    DB_PATH: env.DB_PATH,
    STRICT_ORIGIN: env.STRICT_ORIGIN,
    ANIME_META_DATA_DIR: env.ANIME_META_DATA_DIR,
    ANIME_META_REFRESH_DISABLED: env.ANIME_META_REFRESH_DISABLED,
    CACHE_PRUNE_INTERVAL_MS: env.CACHE_PRUNE_INTERVAL_MS,
    INDEXER_ENABLED: env.INDEXER_ENABLED,
    RATE_LIMIT_PER_MIN: env.RATE_LIMIT_PER_MIN,
    YOMI_BASE_URL: env.YOMI_BASE_URL,
  };

  env.PORT = String(port);
  env.DB_PATH = dbPath;
  env.STRICT_ORIGIN = 'true';
  env.ANIME_META_DATA_DIR = '.test-nodata';
  env.ANIME_META_REFRESH_DISABLED = 'true';
  env.CACHE_PRUNE_INTERVAL_MS = '0';
  env.INDEXER_ENABLED = 'false';
  env.RATE_LIMIT_PER_MIN = '0';
  delete env.YOMI_BASE_URL;

  // Real modules load against the isolated environment: the addon router
  // (with the real state/refresh modules) is required without cache surgery.
  const app = require('../src/server');
  const db = require('../src/db');

  // Seed deterministic catalog data so /v4/top/anime (filter=bypopularity)
  // is served from the cache when the addon self-calls its own /v4.
  const seeded = {
    entries: [
      {
        mal_id: 1,
        url: 'https://myanimelist.net/anime/1',
        images: { jpg: { image_url: 'https://cdn.example/1.jpg', large_image_url: 'https://cdn.example/1l.jpg' } },
        title: 'Cowboy Bebop',
        title_english: 'Cowboy Bebop',
        type: 'TV',
        episodes: 26,
        score: 8.75,
        synopsis: 'Space western.',
        year: 1998,
        genres: [{ name: 'Action' }],
        themes: [],
        demographics: [],
      },
    ],
    lastPage: 1,
  };
  db.prepare(
    `INSERT INTO cache (key, data, cached_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET data = excluded.data, cached_at = excluded.cached_at`
  ).run('top/anime?type=bypopularity', JSON.stringify(seeded), Date.now());

  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  const actualPort = server.address().port;

  // The addon apiClient loaded with the real router chain targets the
  // loopback default derived from config.PORT, i.e. the port above.
  const apiClient = require('../src/addon/apiClient');
  assert.strictEqual(typeof apiClient.getJson, 'function');

  try {
    // External direct /v4 call is blocked under STRICT_ORIGIN (no Origin, no internal header).
    const external = await request(actualPort, '/v4/top/anime?filter=bypopularity&page=1&limit=25');
    assert.strictEqual(external.status, 403, `external /v4 should be blocked, got ${external.status}: ${external.body}`);
    const externalBody = JSON.parse(external.body);
    assert.strictEqual(externalBody.message, 'Origin required');

    // Real addon request goes through the app; the addon fetches its own /v4
    // over loopback (default base) as an internal self-call.
    const addon = await request(actualPort, '/catalog/anime/yomi-popular.json');
    assert.strictEqual(addon.status, 200, `addon catalog should succeed, got ${addon.status}: ${addon.body}`);
    const addonBody = JSON.parse(addon.body);
    assert.ok(Array.isArray(addonBody.metas), 'metas array');
    assert.strictEqual(addonBody.metas.length, 1);
    assert.strictEqual(addonBody.metas[0].id, 'mal:1');
    assert.strictEqual(addonBody.metas[0].name, 'Cowboy Bebop');
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    server.closeAllConnections();
    try { if (typeof db.close === 'function') db.close(); } catch { /* ignore */ }
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
    }
  }
});
