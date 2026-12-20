const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Opt-in observability: Prometheus-style /metrics, JSON request lines that
// carry no query strings/headers/client addresses, and richer /health.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-observability-${Date.now()}.db`);
process.env.METRICS_ENABLED = 'true';
process.env.REQUEST_LOG = 'true';
process.env.RATE_LIMIT_PER_MIN = '0';
process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.CACHE_PRUNE_INTERVAL_MS = '0';

const app = require('../src/server');
const { INTERNAL_TOKEN } = require('../src/config');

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

  // Metrics are never public: with METRICS_ENABLED=true and ADMIN_TOKEN
  // unset, a request without a token is 401 instead of 200.
  let r = await request(port, '/metrics');
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.body, 'Unauthorized\n');
  r = await request(port, '/metrics', { headers: { 'x-admin-token': 'not-the-token' } });
  assert.strictEqual(r.status, 401);

  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    r = await request(port, '/metrics?token=super-secret', { headers: { 'x-yomi-internal': INTERNAL_TOKEN } });
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    console.log = originalLog;
  }

  assert.strictEqual(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/plain/);
  assert.match(r.body, /yomi_cache_entries \d+/);
  assert.match(r.body, /yomi_cache_events_total\{event="hits"\} \d+/);
  assert.match(r.body, /yomi_process_uptime_seconds \d+/);
  assert.match(r.body, /yomi_rate_limit_buckets \d+/);
  assert.ok(!r.body.includes('127.0.0.1'), 'metrics carry no client addresses');
  assert.ok(!r.body.includes('super-secret'), 'metrics carry no query strings');

  const requestLine = logs
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry && entry.msg === 'request')
    .pop();
  assert.ok(requestLine, 'a structured request line was logged');
  assert.strictEqual(requestLine.path, '/metrics');
  assert.strictEqual(requestLine.method, 'GET');
  assert.strictEqual(requestLine.status, 200);
  assert.strictEqual(typeof requestLine.duration_ms, 'number');
  const serialized = JSON.stringify(requestLine);
  assert.ok(!serialized.includes('super-secret'), 'query strings are not logged');
  assert.ok(!serialized.includes('127.0.0.1'), 'client addresses are not logged');

  // Only the registered route template is logged (or a constant for
  // unmatched requests); request values are never interpolated.
  const { safeLogPath } = app.__test;
  const req = (routePath, { v4Route = false, path = '/' } = {}) => ({
    route: routePath ? { path: routePath } : undefined,
    v4Route,
    path,
  });
  const redacted = [
    req('/anime/:id', { v4Route: true, path: '/v4/anime/anime' }),
    req('/catalog/*', { path: '/catalog/anime/yomi-search/search=SECRET+TERM.json' }),
    req(['/catalog/*', '/meta/*'], { path: '/meta/series/mal:5114.json' }),
    req('/meta/:type/:id.json', { path: '/meta/series/mal:5114.json' }),
    req('/manifest.json'),
    req(),
  ].map(safeLogPath);
  assert.deepStrictEqual(redacted, [
    '/v4/anime/:id',
    '/catalog/*',
    '/catalog/*|/meta/*',
    '/meta/:type/:id.json',
    '/manifest.json',
    'unmatched',
  ]);
  assert.ok(!redacted.join(' ').includes('SECRET'));
  assert.ok(!redacted.join(' ').includes('lastVideosIds'));
  assert.ok(!redacted.join(' ').includes('anime/anime'), 'a private value that is a dictionary word is not logged');

  // A private dynamic value that happens to be a dictionary word must not
  // survive through the HTTP path either.
  const dictionaryLogs = [];
  const dictionaryLog = console.log;
  console.log = (...args) => dictionaryLogs.push(args.join(' '));
  let dictionaryRes;
  try {
    dictionaryRes = await request(port, '/v4/anime/anime');
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    console.log = dictionaryLog;
  }
  assert.strictEqual(dictionaryRes.status, 400);
  const dictionaryLine = dictionaryLogs
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry && entry.msg === 'request')
    .pop();
  assert.strictEqual(dictionaryLine.path, '/v4/anime/:id');
  assert.ok(!JSON.stringify(dictionaryLine).includes('anime/anime'));

  // Malformed percent-escapes are a client error, never echoed into logs.
  const errorLogs = [];
  const errorLog = console.error;
  console.error = (...args) => errorLogs.push(args.join(' '));
  let malformed;
  try {
    malformed = await request(port, '/v4/anime/%zz');
  } finally {
    console.error = errorLog;
  }
  assert.strictEqual(malformed.status, 400);
  assert.strictEqual(JSON.parse(malformed.body).type, 'BadRequestException');
  assert.deepStrictEqual(errorLogs, [], 'malformed paths are not logged raw');

  const health = await request(port, '/health');
  const body = JSON.parse(health.body);
  assert.strictEqual(health.status, 200);
  assert.ok('datasetAgeSeconds' in body);
  assert.ok('refresh' in body);
  assert.ok('lastUpstreamError' in body);

  // Additive posture fields: fixed labels and booleans only, never values,
  // paths or key material.
  assert.deepStrictEqual(body.db, { mode: 'sqlite', fallback: false });
  assert.ok(!JSON.stringify(body.db).includes(os.tmpdir()), 'no database path');
  assert.deepStrictEqual(Object.keys(body.providers).sort(), ['fanart', 'lumiere', 'tmdb', 'tvdb']);
  for (const enabled of Object.values(body.providers)) assert.strictEqual(typeof enabled, 'boolean');
  assert.deepStrictEqual(Object.keys(body.settings).sort(), ['key', 'persistent']);
  assert.strictEqual(typeof body.settings.persistent, 'boolean');
  assert.ok(['env', 'file', 'unavailable'].includes(body.settings.key));

  // Refresh detail is whitelisted and capped: /health is public.
  const { safeRefreshStatus } = app.__test;
  const refresh = safeRefreshStatus({
    running: true,
    lastStartedAt: '2026-01-01T00:00:00.000Z',
    lastFinishedAt: '2026-01-01T00:01:00.000Z',
    lastError: 'x'.repeat(500),
    secret: 'must-not-leak',
    steps: {
      crosswalk: { ok: false, at: '2026-01-01T00:00:30.000Z', error: 'boom', secret: 'nope' },
      broken: 'not-an-object',
    },
  });
  assert.strictEqual(refresh.running, true);
  assert.strictEqual(refresh.lastError.length, 200);
  assert.deepStrictEqual(refresh.steps.crosswalk, {
    ok: false,
    at: '2026-01-01T00:00:30.000Z',
    error: 'boom',
  });
  assert.strictEqual('secret' in refresh, false);
  assert.strictEqual('broken' in refresh.steps, false);

  // The sanitizer must match the real status shape from refresh.js (which
  // state.js hands to getAddonState().refresh).
  const { getRefreshStatus } = require('../src/addon/refresh');
  assert.deepStrictEqual(safeRefreshStatus(getRefreshStatus()), {
    running: false,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastError: null,
    steps: {},
  });
  assert.deepStrictEqual(Object.keys(body.cache).sort(), ['entries', 'pending'], 'probe stays light');

  server.close();
  console.log('ops.observability.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
