// Linked-account admin API: token-guarded JSON routes over the accounts store
// and the linking flow. The provider fetch is mocked, so nothing here touches
// the network.
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, before, after } = require('node:test');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-admin-accounts-'));
const ADMIN_TOKEN = 'admin-accounts-token-SENTINEL-7d2';
const TRAKT_ACCESS = 'trakt-access-SENTINEL-4e1';
const TRAKT_REFRESH = 'trakt-refresh-SENTINEL-9b3';

process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = path.join(tmpDir, 'data');
process['env'].ADMIN_TOKEN = ADMIN_TOKEN;
process['env'].TRAKT_CLIENT_ID = 'trakt-client-SENTINEL';
process['env'].TRAKT_CLIENT_SECRET = 'trakt-secret-SENTINEL';
process['env'].RATE_LIMIT_PER_MIN = '0';
process['env'].ANIME_META_REFRESH_DISABLED = 'true';
process['env'].CACHE_PRUNE_INTERVAL_MS = '0';
process['env'].INDEXER_ENABLED = 'false';
delete process['env'].YOMI_SECRET_KEY;
delete process['env'].ANILIST_CLIENT_ID;
delete process['env'].ANILIST_CLIENT_SECRET;

// server.js builds the linking flow with the global fetch at load time, so the
// mock has to be installed before the require below.
let traktTokenPolls = 0;
const fetchCalls = [];

function fakeResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

global.fetch = async (url, options = {}) => {
  fetchCalls.push({ url, options });
  if (url === 'https://auth.trakt.tv/oauth/device/code') {
    return fakeResponse({
      device_code: 'device-SENTINEL',
      user_code: 'USERCODE',
      verification_url: 'https://trakt.tv/activate',
      expires_in: 600,
      interval: 5,
    });
  }
  if (url === 'https://auth.trakt.tv/oauth/device/token') {
    traktTokenPolls += 1;
    if (traktTokenPolls === 1) return fakeResponse({}, 400);
    return fakeResponse({
      access_token: TRAKT_ACCESS,
      refresh_token: TRAKT_REFRESH,
      token_type: 'bearer',
      expires_in: 7200,
      scope: 'public',
    });
  }
  throw new Error(`unexpected fetch: ${url}`);
};

const app = require('../src/server');
const db = require('../src/db');
const settings = require('../src/settings');
const { decodePreferences } = require('../src/addon/preferences');
const { CATALOGS } = require('../src/addon/router');
const { accountCatalogs } = require('../src/addon/manifest');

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

function postJson(p, payload) {
  return request(p, { method: 'POST', headers: jsonAuth(), body: JSON.stringify(payload) });
}

function assertFixedError(response, status) {
  assert.strictEqual(response.status, status);
  assert.strictEqual(response.headers['cache-control'], 'no-store');
  const payload = JSON.parse(response.body);
  assert.strictEqual(payload.status, status);
  assert.strictEqual(payload.error, null);
  assert.strictEqual(typeof payload.type, 'string');
  assert.ok(!response.body.includes('SENTINEL'), 'fixed error text only');
  return payload;
}

test('the accounts API fails closed without a valid token', async () => {
  const attempts = [
    await request('/api/accounts'),
    await request('/api/accounts', { headers: { 'x-admin-token': 'wrong-SENTINEL' } }),
    await request('/api/accounts/trakt/start', { method: 'POST' }),
    await request('/api/accounts/trakt/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"handle":"ya_x"}',
    }),
    await request('/api/accounts/trakt/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"handle":"ya_x","code":"code"}',
    }),
    await request('/api/accounts/ya_AAAA', { method: 'DELETE' }),
    await request('/api/accounts/list', { method: 'POST' }),
    await request('/api/accounts/ya_AAAA/manifest-url', { method: 'POST' }),
  ];
  for (const response of attempts) {
    assert.strictEqual(response.status, 401);
    assert.strictEqual(response.headers['access-control-allow-origin'], undefined, 'no CORS wildcard');
    assert.ok(!response.body.includes(ADMIN_TOKEN), 'the token is never echoed');
    const payload = JSON.parse(response.body);
    assert.strictEqual(payload.message, 'Unauthorized');
    assert.strictEqual(payload.error, null);
  }
});

test('GET /api/accounts starts empty and is no-store', async () => {
  const response = await request('/api/accounts', { headers: auth() });
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(JSON.parse(response.body), { data: [] });

  // The browser console reads through the POST alias (strict-Origin safe).
  const post = await request('/api/accounts/list', { method: 'POST', headers: auth() });
  assert.strictEqual(post.status, 200);
  assert.strictEqual(post.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(JSON.parse(post.body), JSON.parse(response.body));
});

test('trakt device flow: start, pending poll, linked poll, safe list', async () => {
  traktTokenPolls = 0;
  fetchCalls.length = 0;

  const started = await request('/api/accounts/trakt/start', { method: 'POST', headers: auth() });
  assert.strictEqual(started.status, 200);
  assert.strictEqual(started.headers['cache-control'], 'no-store');
  const start = JSON.parse(started.body).data;
  assert.strictEqual(start.provider, 'trakt');
  assert.strictEqual(start.status, 'pending');
  assert.match(start.handle, /^ya_[A-Za-z0-9_-]{20,}$/);
  assert.strictEqual(start.auth.type, 'device');
  assert.strictEqual(start.auth.userCode, 'USERCODE');
  assert.strictEqual(start.auth.verificationUrl, 'https://trakt.tv/activate');
  assert.ok(!started.body.includes('device-SENTINEL'), 'no device code in the response');
  assert.ok(!started.body.includes('trakt-client-SENTINEL'), 'no client id in the response');
  const handle = start.handle;

  // The :provider segment must agree with the stored record: the flow
  // dispatches on the record, not on the URL, so a mismatched path is a
  // fixed 400 instead of silently operating on another provider.
  const mismatched = await postJson('/api/accounts/simkl/poll', { handle });
  assertFixedError(mismatched, 400);
  assert.strictEqual(JSON.parse(mismatched.body).message, 'provider does not match account');
  const completeMismatch = await postJson('/api/accounts/anilist/complete', { handle, code: 'code' });
  assertFixedError(completeMismatch, 400);
  assert.strictEqual(JSON.parse(completeMismatch.body).message, 'provider does not match account');

  const deviceCall = fetchCalls.find((call) => call.url === 'https://auth.trakt.tv/oauth/device/code');
  assert.ok(deviceCall);
  assert.deepStrictEqual(JSON.parse(deviceCall.options.body), { client_id: 'trakt-client-SENTINEL' });

  const first = await postJson('/api/accounts/trakt/poll', { handle });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(JSON.parse(first.body).data, {
    handle,
    provider: 'trakt',
    status: 'pending',
    intervalSeconds: 5,
  });

  const second = await postJson('/api/accounts/trakt/poll', { handle });
  assert.strictEqual(second.status, 200);
  const linked = JSON.parse(second.body).data;
  assert.strictEqual(linked.status, 'linked');
  assert.deepStrictEqual(linked.account, { provider: 'trakt', accountId: null, label: null });
  assert.ok(!second.body.includes(TRAKT_ACCESS));
  assert.ok(!second.body.includes(TRAKT_REFRESH));

  // The store keeps the tokens encrypted; the list route returns safe records.
  const listed = await request('/api/accounts', { headers: auth() });
  assert.strictEqual(listed.status, 200);
  assert.strictEqual(listed.headers['cache-control'], 'no-store');
  const record = JSON.parse(listed.body).data.find((entry) => entry.handle === handle);
  assert.ok(record);
  assert.strictEqual(record.provider, 'trakt');
  assert.strictEqual(record.status, 'linked');
  assert.ok(!('accessToken' in record) && !('refreshToken' in record));
  assert.ok(!('access_token' in record) && !('refresh_token' in record));
  for (const secret of [TRAKT_ACCESS, TRAKT_REFRESH, 'trakt-client-SENTINEL', 'trakt-secret-SENTINEL']) {
    assert.ok(!listed.body.includes(secret), 'no secret in the list');
  }

  // Capability manifest URL: linked only, loopback base unless a public URL
  // is configured, and never the client-supplied Host / X-Forwarded-Proto.
  const manifest = await request('/api/accounts/' + handle + '/manifest-url', {
    method: 'POST',
    headers: auth({ host: 'evil.example', 'x-forwarded-proto': 'https' }),
  });
  assert.strictEqual(manifest.status, 200);
  assert.strictEqual(manifest.headers['cache-control'], 'no-store');
  const manifestUrl = JSON.parse(manifest.body).data.url;
  const loopback = 'http://127.0.0.1:' + port + '/';
  assert.ok(manifestUrl.startsWith(loopback), 'trusted loopback base');
  assert.ok(!manifestUrl.includes('evil.example'), 'Host is never trusted');
  assert.ok(manifestUrl.endsWith('/manifest.json'));
  const decoded = decodePreferences(manifestUrl.slice(loopback.length, -'/manifest.json'.length));
  assert.ok(decoded, 'the token decodes');
  assert.strictEqual(decoded.account, handle);
  const knownCatalogs = new Set([...CATALOGS.map((catalog) => catalog.id), ...accountCatalogs(null, 'trakt').map((catalog) => catalog.id)]);
  assert.ok(decoded.catalogs.includes('yomi-acct-resume'));
  assert.ok(!decoded.catalogs.includes('yomi-acct-dropped'));
  for (const id of decoded.catalogs) assert.ok(knownCatalogs.has(id), id + ' is a real catalog');
  for (const secret of [TRAKT_ACCESS, TRAKT_REFRESH]) {
    assert.ok(!manifest.body.includes(secret), 'no token in the manifest response');
  }

  // A configured public URL (with prefix) wins over the loopback fallback.
  settings.set('yomi:publicUrl', 'https://public.example/yomi/');
  try {
    const configured = await request('/api/accounts/' + handle + '/manifest-url', { headers: auth() });
    assert.strictEqual(configured.status, 200);
    assert.ok(JSON.parse(configured.body).data.url.startsWith('https://public.example/yomi/'));
  } finally {
    settings.remove('yomi:publicUrl');
  }
});

test('invalid input, unsupported providers and unknown handles are fixed errors', async () => {
  assertFixedError(await postJson('/api/accounts/trakt/poll', { handle: 42 }), 400);
  assertFixedError(await postJson('/api/accounts/trakt/poll', {}), 400);
  assertFixedError(await postJson('/api/accounts/trakt/complete', { handle: 'ya_x', code: 42 }), 400);
  assertFixedError(await postJson('/api/accounts/not-a-provider/poll', { handle: 'ya_x' }), 400);
  assertFixedError(
    await request('/api/accounts/trakt/poll', { method: 'POST', headers: jsonAuth(), body: '{' }),
    400
  );
  assertFixedError(await request('/api/accounts/not-a-provider/start', { method: 'POST', headers: auth() }), 400);
  // No AniList client credentials in this environment: start must fail closed.
  assertFixedError(await request('/api/accounts/anilist/start', { method: 'POST', headers: auth() }), 400);
  assertFixedError(await postJson('/api/accounts/trakt/poll', { handle: 'not-a-pending-handle' }), 404);
  assertFixedError(await postJson('/api/accounts/anilist/complete', { handle: 'ya_x', code: 'code' }), 404);
});

test('DELETE /api/accounts/:handle removes the record and is idempotent', async () => {
  const started = await request('/api/accounts/trakt/start', { method: 'POST', headers: auth() });
  assert.strictEqual(started.status, 200);
  const handle = JSON.parse(started.body).data.handle;

  const first = await request(`/api/accounts/${handle}`, { method: 'DELETE', headers: auth() });
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.headers['cache-control'], 'no-store');
  assert.deepStrictEqual(JSON.parse(first.body), { data: { handle, removed: true } });

  const second = await request(`/api/accounts/${handle}`, { method: 'DELETE', headers: auth() });
  assert.deepStrictEqual(JSON.parse(second.body), { data: { handle, removed: false } });

  assertFixedError(await request('/api/accounts/not-a-handle', { method: 'DELETE', headers: auth() }), 400);
});

// ---- Strict Origin and capability-base checks ------------------------------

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

test('cancelling a pending link drops the flow and the stored row', async () => {
  const started = await request('/api/accounts/trakt/start', { method: 'POST', headers: auth() });
  assert.strictEqual(started.status, 200);
  const handle = JSON.parse(started.body).data.handle;

  // A pending row has nothing to serve yet.
  assertFixedError(
    await request('/api/accounts/' + handle + '/manifest-url', { method: 'POST', headers: auth() }),
    409
  );

  const removed = await request('/api/accounts/' + handle, { method: 'DELETE', headers: auth() });
  assert.deepStrictEqual(JSON.parse(removed.body), { data: { handle, removed: true } });

  // The in-memory flow is gone with the row: polling reports an unknown
  // handle and never calls the provider again.
  fetchCalls.length = 0;
  assertFixedError(await postJson('/api/accounts/trakt/poll', { handle }), 404);
  assert.deepStrictEqual(fetchCalls, [], 'a cancelled flow makes no provider request');

  const again = await request('/api/accounts/' + handle, { method: 'DELETE', headers: auth() });
  assert.deepStrictEqual(JSON.parse(again.body), { data: { handle, removed: false } });
});

test('strict origin: POST aliases keep the accounts console usable', () => {
  const script = [
    "const http = require('node:http');",
    "const os = require('node:os');",
    "const path = require('node:path');",
    "const fs = require('node:fs');",
    "const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-accounts-origin-'));",
    "process['env'].DB_PATH = path.join(dir, 'cache.db');",
    "process['env'].ANIME_META_DATA_DIR = path.join(dir, 'data');",
    "process['env'].ADMIN_TOKEN = 'origin-token';",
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
    "  try {",
    "    const port = server.address().port;",
    "    const origin = 'https://allowed.example';",
    "    const token = { 'x-admin-token': 'origin-token' };",
    "    const handle = 'ya_' + 'A'.repeat(40);",
    "    const result = {",
    "      listNoOrigin: (await call(port, '/api/accounts/list', 'POST', token)).status,",
    "      listAllowed: await call(port, '/api/accounts/list', 'POST', { ...token, origin }),",
    "      manifestAllowed: (await call(port, '/api/accounts/' + handle + '/manifest-url', 'POST', { ...token, origin })).status,",
    "      deleteAllowed: (await call(port, '/api/accounts/' + handle, 'DELETE', { ...token, origin })).status,",
    "    };",
    "    console.log('RESULT:' + JSON.stringify(result));",
    "  } finally {",
    "    server.close();",
    "    try { require('./src/db').close(); } catch {}",
    "    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}",
    "  }",
    "});",
  ].join('\n');
  const result = runChild(script, { STRICT_ORIGIN: 'true', ALLOWED_ORIGINS: 'https://allowed.example' });

  // A same-origin browser GET fetch carries no Origin header, which strict
  // mode rejects even with a valid token: that is why the console reads via
  // the POST aliases.
  assert.strictEqual(result.listNoOrigin, 403);
  assert.strictEqual(result.listAllowed.status, 200);
  assert.strictEqual(result.listAllowed.cacheControl, 'no-store');
  assert.deepStrictEqual(JSON.parse(result.listAllowed.body), { data: [] });
  assert.strictEqual(result.manifestAllowed, 404, 'the POST manifest alias passes the origin gate');
  assert.strictEqual(result.deleteAllowed, 200, 'DELETE passes the origin gate');
});
