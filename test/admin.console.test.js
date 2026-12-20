// Admin console: the token-guarded settings API, refresh coalescing, the
// /admin page and the additive /health posture fields.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, before, after } = require('node:test');
const { execFileSync } = require('node:child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-admin-console-'));
const ADMIN_TOKEN = 'admin-console-token-SENTINEL-4f1';
const ENV_FANART = 'fanart-env-SENTINEL-8a1';
const STORED_SECRET = 'stored-secret-SENTINEL-2c9';

process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
process['env'].ADMIN_TOKEN = ADMIN_TOKEN;
process['env'].FANART_APIKEY = ENV_FANART;
process['env'].RATE_LIMIT_PER_MIN = '0';
process['env'].ANIME_META_REFRESH_DISABLED = 'true';
process['env'].CACHE_PRUNE_INTERVAL_MS = '0';
delete process['env'].YOMI_SECRET_KEY;
// Hermetic provider posture: ambient keys from the developer shell must not
// flip the /health booleans this file asserts.
delete process['env'].LUMIERE_API_BASE;
delete process['env'].TMDB_TOKEN;
delete process['env'].TVDB_APIKEY;

const app = require('../src/server');
const db = require('../src/db');
const settings = require('../src/settings');
const refresh = require('../src/addon/refresh');
const { getAddonState } = require('../src/addon/state');

let server;
let port;

before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  port = server.address().port;
});

after(() => {
  if (server) server.close();
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function request(p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const auth = (extra = {}) => ({ 'x-admin-token': ADMIN_TOKEN, ...extra });
const jsonAuth = () => auth({ 'content-type': 'application/json' });

// Runs an isolated server in a child process (config is read once per process)
// and returns the RESULT payload it prints after the checks.
function runChild(script, extraEnv = {}) {
  const output = execFileSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process['env'], ...extraEnv },
    encoding: 'utf8',
    timeout: 60000,
  });
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith('RESULT:'));
  assert.ok(line, 'the child reported a result');
  return JSON.parse(line.slice('RESULT:'.length));
}

// Child-process server helper shared by the scripts below.
const CHILD_BOOTSTRAP = [
  "const http = require('node:http');",
  "const os = require('node:os');",
  "const path = require('node:path');",
  "const fs = require('node:fs');",
].join('\n');

test('the admin API fails closed without a valid token', async () => {
  const attempts = [
    await request('/api/settings'),
    await request('/api/settings', { headers: { 'x-admin-token': 'wrong-SENTINEL' } }),
    await request('/api/settings', { headers: { authorization: 'Bearer wrong-SENTINEL' } }),
    // The token is a header credential only: a query string never authorizes.
    await request('/api/settings?token=' + encodeURIComponent(ADMIN_TOKEN)),
    await request('/api/settings/fanart:apiKey', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{"value":"x"}',
    }),
    await request('/api/settings/fanart:apiKey', { method: 'DELETE' }),
    await request('/api/refresh', { method: 'POST' }),
  ];
  for (const response of attempts) {
    assert.strictEqual(response.status, 401);
    assert.ok(!response.body.includes(ADMIN_TOKEN), 'the token is never echoed');
    assert.strictEqual(response.headers['access-control-allow-origin'], undefined, 'no CORS wildcard');
    assert.strictEqual(response.headers['set-cookie'], undefined, 'never a cookie');
  }
});

test('GET /api/settings lists names and sources but never values', async () => {
  settings.set('trakt:clientSecret', STORED_SECRET);

  const response = await request('/api/settings', { headers: auth() });
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers['cache-control'], 'no-store');
  assert.ok(!response.body.includes(STORED_SECRET), 'no value');
  assert.ok(!response.body.includes('SENTINEL'), 'no fragment');

  const payload = JSON.parse(response.body);
  assert.ok(Array.isArray(payload.data));
  for (const entry of payload.data) {
    assert.deepStrictEqual(Object.keys(entry).sort(), ['name', 'set', 'source']);
  }
  assert.deepStrictEqual(payload.data.find((entry) => entry.name === 'trakt:clientSecret'), {
    name: 'trakt:clientSecret',
    set: true,
    source: 'stored',
  });
  assert.deepStrictEqual(payload.data.find((entry) => entry.name === 'mal:clientId'), {
    name: 'mal:clientId',
    set: false,
    source: 'default',
  });

  // The shared guard also accepts the documented Authorization bearer form.
  const bearer = await request('/api/settings', { headers: { authorization: 'Bearer ' + ADMIN_TOKEN } });
  assert.strictEqual(bearer.status, 200);
});

test('POST /api/settings/list serves the same read for browsers', async () => {
  const get = await request('/api/settings', { headers: auth() });
  const post = await request('/api/settings/list', { method: 'POST', headers: auth() });
  assert.strictEqual(post.status, 200);
  assert.strictEqual(post.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(JSON.parse(post.body), JSON.parse(get.body));
  assert.ok(!post.body.includes(STORED_SECRET), 'no value');
  assert.ok(!post.body.includes('SENTINEL'), 'no fragment');

  const unauthenticated = await request('/api/settings/list', { method: 'POST' });
  assert.strictEqual(unauthenticated.status, 401);
});

test('PUT then DELETE roundtrip reverts the setting to its env source', async () => {
  let response = await request('/api/settings/fanart:apiKey', {
    method: 'PUT',
    headers: jsonAuth(),
    body: JSON.stringify({ value: STORED_SECRET }),
  });
  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(JSON.parse(response.body), { data: { name: 'fanart:apiKey', set: true } });
  assert.deepStrictEqual(settings.resolve('fanart:apiKey', process['env'].FANART_APIKEY), {
    value: STORED_SECRET,
    source: 'stored',
  });

  const listed = JSON.parse((await request('/api/settings', { headers: auth() })).body);
  assert.deepStrictEqual(listed.data.find((entry) => entry.name === 'fanart:apiKey'), {
    name: 'fanart:apiKey',
    set: true,
    source: 'stored',
  });

  response = await request('/api/settings/fanart:apiKey', { method: 'DELETE', headers: auth() });
  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(JSON.parse(response.body), { data: { name: 'fanart:apiKey', set: false } });
  assert.deepStrictEqual(settings.resolve('fanart:apiKey', process['env'].FANART_APIKEY), {
    value: ENV_FANART,
    source: 'env',
  });

  // Deleting again is idempotent from the API's point of view.
  response = await request('/api/settings/fanart:apiKey', { method: 'DELETE', headers: auth() });
  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(JSON.parse(response.body), { data: { name: 'fanart:apiKey', set: false } });
});

test('invalid names, values and bodies are fixed 400s', async () => {
  const cases = [
    await request('/api/settings/not-a-name', { method: 'PUT', headers: jsonAuth(), body: '{"value":"x"}' }),
    await request('/api/settings/fanart:apiKey', { method: 'PUT', headers: jsonAuth(), body: '{"value":""}' }),
    await request('/api/settings/fanart:apiKey', { method: 'PUT', headers: jsonAuth(), body: '{}' }),
    await request('/api/settings/fanart:apiKey', { method: 'PUT', headers: jsonAuth(), body: '{' }),
    await request('/api/settings/not-a-name', { method: 'DELETE', headers: auth() }),
  ];
  for (const response of cases) {
    assert.strictEqual(response.status, 400);
    assert.strictEqual(response.headers['cache-control'], 'no-store');
    assert.ok(!response.body.includes('SENTINEL'), 'fixed error text only');
    assert.strictEqual(JSON.parse(response.body).status, 400);
  }
});

test('/health reports posture as booleans and fixed labels only', async () => {
  settings.set('tmdb:token', STORED_SECRET);

  const response = await request('/health');
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers['cache-control'], 'no-store');
  const body = JSON.parse(response.body);

  assert.deepStrictEqual(body.db, { mode: 'sqlite', fallback: false });
  assert.deepStrictEqual(Object.keys(body.providers).sort(), ['fanart', 'lumiere', 'tmdb', 'tvdb']);
  for (const enabled of Object.values(body.providers)) assert.strictEqual(typeof enabled, 'boolean');
  assert.strictEqual(body.providers.fanart, true, 'env key counts as configured');
  assert.strictEqual(body.providers.tmdb, true, 'stored key counts as configured');
  assert.strictEqual(body.providers.lumiere, false);

  assert.deepStrictEqual(Object.keys(body.settings).sort(), ['key', 'persistent']);
  assert.strictEqual(body.settings.persistent, true);
  assert.ok(['env', 'file', 'unavailable'].includes(body.settings.key));

  const serialized = JSON.stringify(body);
  for (const secret of [ADMIN_TOKEN, ENV_FANART, STORED_SECRET, tmpDir]) {
    assert.ok(!serialized.includes(secret), '/health carries no token, value or path');
  }

  // A malformed Lumiere base can never be used, so it must not count as
  // configured - and the raw value is never echoed back.
  process['env'].LUMIERE_API_BASE = 'not a valid base SENTINEL-lumiere';
  try {
    const invalid = JSON.parse((await request('/health')).body);
    assert.strictEqual(invalid.providers.lumiere, false);
    assert.ok(!JSON.stringify(invalid).includes('SENTINEL-lumiere'), 'the raw base is never echoed');
  } finally {
    delete process['env'].LUMIERE_API_BASE;
  }
});

test('the /admin page is served directly and under a path prefix', async () => {
  const direct = await request('/admin');
  assert.strictEqual(direct.status, 200);
  assert.match(direct.headers['content-type'], /text\/html/);
  assert.strictEqual(direct.headers['cache-control'], 'no-store');
  assert.match(direct.body, /Admin console/);
  assert.match(direct.body, /sessionStorage/);
  assert.ok(!/localStorage/.test(direct.body), 'the token is never kept in localStorage');
  assert.ok(!/document\.cookie/.test(direct.body), 'the token is never kept in a cookie');
  assert.match(direct.body, /location\.pathname\.replace/, 'the page detects a proxy prefix');

  const prefixed = await request('/yomi/admin');
  assert.strictEqual(prefixed.status, 200);
  assert.strictEqual(prefixed.body, direct.body);
});

test('POST /api/refresh coalesces concurrent requests', async () => {
  const original = refresh.refreshAll;
  let calls = 0;
  let release;
  let callbacks = null;
  refresh.refreshAll = (given) => {
    calls += 1;
    callbacks = given;
    return new Promise((resolve) => { release = resolve; });
  };
  try {
    const first = await request('/api/refresh', { method: 'POST', headers: auth() });
    assert.strictEqual(first.status, 202);
    assert.deepStrictEqual(JSON.parse(first.body), { data: { started: true } });

    // The manual run must reuse the scheduled refresh callbacks, or the
    // router keeps serving stale indexes and snapshots after the refresh.
    assert.ok(callbacks, 'refreshAll received callbacks');
    for (const name of ['onCrosswalk', 'onEpisodeIndex', 'onEpisodeIdIndex', 'onSnapshots', 'onAliasIndex']) {
      assert.strictEqual(typeof callbacks[name], 'function', `${name} is wired`);
    }
    callbacks.onCrosswalk({ entries: 41 });
    assert.strictEqual(getAddonState().crosswalkEntries, 41);

    const second = await request('/api/refresh', { method: 'POST', headers: auth() });
    assert.strictEqual(second.status, 202);
    assert.deepStrictEqual(JSON.parse(second.body), { data: { started: false } });
    assert.strictEqual(calls, 1, 'the second call never starts another refresh');
  } finally {
    if (release) release();
    await new Promise((resolve) => setImmediate(resolve));
    refresh.refreshAll = original;
  }
});

test('strict origin: the browser POST read works with an allowed Origin', () => {
  const script = [
    CHILD_BOOTSTRAP,
    "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-strict-origin-'));",
    "process['env'].DB_PATH = path.join(dir, 'cache.db');",
    "process['env'].ANIME_META_DATA_DIR = path.join(dir, 'data');",
    "process['env'].ADMIN_TOKEN = 'strict-token';",
    "process['env'].RATE_LIMIT_PER_MIN = '0';",
    "process['env'].ANIME_META_REFRESH_DISABLED = 'true';",
    "process['env'].CACHE_PRUNE_INTERVAL_MS = '0';",
    "const app = require('./src/server');",
    "function call(port, p, method, headers) {",
    "  return new Promise((resolve, reject) => {",
    "    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {",
    "      let body = '';",
    "      res.on('data', (chunk) => (body += chunk));",
    "      res.on('end', () => resolve({ status: res.statusCode, cacheControl: res.headers['cache-control'], body }));",
    "    });",
    "    req.on('error', reject);",
    "    req.end();",
    "  });",
    "}",
    "const server = app.listen(0, '127.0.0.1', async () => {",
    "  const port = server.address().port;",
    "  const origin = 'https://allowed.example';",
    "  const token = { 'x-admin-token': 'strict-token' };",
    "  const result = {",
    "    getNoOrigin: (await call(port, '/api/settings', 'GET', token)).status,",
    "    getAllowedOrigin: (await call(port, '/api/settings', 'GET', { ...token, origin })).status,",
    "    listNoOrigin: (await call(port, '/api/settings/list', 'POST', token)).status,",
    "    listNoToken: (await call(port, '/api/settings/list', 'POST', { origin })).status,",
    "    listAllowedOrigin: await call(port, '/api/settings/list', 'POST', { ...token, origin }),",
    "  };",
    "  console.log('RESULT:' + JSON.stringify(result));",
    "  server.close();",
    "  try { require('./src/db').close(); } catch {}",
    "  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}",
    "});",
  ].join('\n');
  const result = runChild(script, { STRICT_ORIGIN: 'true', ALLOWED_ORIGINS: 'https://allowed.example' });

  // A same-origin browser GET fetch carries no Origin header, which strict
  // mode rejects even with a valid token: that is why the console reads via POST.
  assert.strictEqual(result.getNoOrigin, 403);
  assert.strictEqual(result.getAllowedOrigin, 200);
  assert.strictEqual(result.listNoOrigin, 403);
  assert.strictEqual(result.listNoToken, 401);
  assert.strictEqual(result.listAllowedOrigin.status, 200);
  assert.strictEqual(result.listAllowedOrigin.cacheControl, 'no-store');
  assert.deepStrictEqual(Object.keys(JSON.parse(result.listAllowedOrigin.body)), ['data']);
});

const CHILD_PUT = [
  "function put(port, name, value) {",
  "  return new Promise((resolve, reject) => {",
  "    const body = JSON.stringify({ value });",
  "    const req = http.request({",
  "      host: '127.0.0.1', port,",
  "      path: '/api/settings/' + encodeURIComponent(name),",
  "      method: 'PUT',",
  "      headers: { 'x-admin-token': 'settings-token', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },",
  "    }, (res) => {",
  "      let text = '';",
  "      res.on('data', (chunk) => (text += chunk));",
  "      res.on('end', () => resolve({ status: res.statusCode, body: text }));",
  "    });",
  "    req.on('error', reject);",
  "    req.write(body);",
  "    req.end();",
  "  });",
  "}",
].join('\n');

test('a locked or keyless store answers fixed 503s, invalid input stays 400', () => {
  const script = [
    CHILD_BOOTSTRAP,
    "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-settings-503-'));",
    "process['env'].DB_PATH = path.join(dir, 'cache.db');",
    "process['env'].ANIME_META_DATA_DIR = path.join(dir, 'data');",
    "process['env'].ADMIN_TOKEN = 'settings-token';",
    "process['env'].RATE_LIMIT_PER_MIN = '0';",
    "process['env'].ANIME_META_REFRESH_DISABLED = 'true';",
    "process['env'].CACHE_PRUNE_INTERVAL_MS = '0';",
    "const KEY_A = 'a'.repeat(64);",
    "const KEY_B = 'b'.repeat(64);",
    "process['env'].YOMI_SECRET_KEY = KEY_A;",
    "const app = require('./src/server');",
    CHILD_PUT,
    "const server = app.listen(0, '127.0.0.1', async () => {",
    "  const port = server.address().port;",
    "  const result = {};",
    "  result.first = (await put(port, 'fanart:apiKey', 'SENTINEL-one')).status;",
    "  process['env'].YOMI_SECRET_KEY = KEY_B;",
    "  result.locked = await put(port, 'tmdb:token', 'SENTINEL-two');",
    "  process['env'].YOMI_SECRET_KEY = 'not-a-valid-key';",
    "  result.secret = await put(port, 'tvdb:apiKey', 'SENTINEL-three');",
    "  process['env'].YOMI_SECRET_KEY = KEY_A;",
    "  result.invalidName = (await put(port, 'not-a-name', 'x')).status;",
    "  result.invalidValue = (await put(port, 'fanart:apiKey', '')).status;",
    "  console.log('RESULT:' + JSON.stringify(result));",
    "  server.close();",
    "  try { require('./src/db').close(); } catch {}",
    "  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}",
    "});",
  ].join('\n');
  const result = runChild(script);

  assert.strictEqual(result.first, 200);
  assert.strictEqual(result.locked.status, 503);
  assert.strictEqual(result.secret.status, 503);
  assert.strictEqual(result.invalidName, 400);
  assert.strictEqual(result.invalidValue, 400);
  for (const entry of [result.locked, result.secret]) {
    const payload = JSON.parse(entry.body);
    assert.strictEqual(payload.status, 503);
    assert.strictEqual(payload.type, 'ServiceUnavailableException');
    assert.ok(!entry.body.includes('SENTINEL'), 'no value');
    assert.ok(!entry.body.includes('secret.key') && !entry.body.includes('cache.db'), 'no path');
  }
});

test('an in-memory fallback database refuses settings writes with a fixed 503', () => {
  const script = [
    CHILD_BOOTSTRAP,
    "// A directory can never be opened as SQLite: db.js falls back to memory.",
    "process['env'].DB_PATH = os.tmpdir();",
    "process['env'].ANIME_META_DATA_DIR = path.join(os.tmpdir(), 'yomi-nonpersistent-' + process.pid);",
    "process['env'].ADMIN_TOKEN = 'settings-token';",
    "process['env'].RATE_LIMIT_PER_MIN = '0';",
    "process['env'].ANIME_META_REFRESH_DISABLED = 'true';",
    "process['env'].CACHE_PRUNE_INTERVAL_MS = '0';",
    "const app = require('./src/server');",
    CHILD_PUT,
    "const server = app.listen(0, '127.0.0.1', async () => {",
    "  const port = server.address().port;",
    "  const response = await put(port, 'fanart:apiKey', 'SENTINEL-nonpersistent');",
    "  console.log('RESULT:' + JSON.stringify({ status: response.status, body: response.body, dbPath: process['env'].DB_PATH }));",
    "  server.close();",
    "  try { require('./src/db').close(); } catch {}",
    "});",
  ].join('\n');
  const result = runChild(script);

  assert.strictEqual(result.status, 503);
  const payload = JSON.parse(result.body);
  assert.strictEqual(payload.status, 503);
  assert.strictEqual(payload.type, 'ServiceUnavailableException');
  assert.ok(!result.body.includes('SENTINEL'));
  assert.ok(!result.body.includes(result.dbPath) && !result.body.includes('cache.db'));
});
