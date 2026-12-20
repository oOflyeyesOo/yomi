const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');

// Defaults under test: enforcement is ON unless RATE_LIMIT_ENFORCE=false,
// with a steady per-minute budget plus a startup burst. TRUST_PROXY is on so
// the forwarded-hop parsing is exercised; RATE_LIMIT_ENFORCE stays unset.
process.env.DB_PATH = path.join(os.tmpdir(), `yomi-ratelimit-${Date.now()}.db`);

// The fixture DB is per-run; remove it (and its WAL sidecars) even when an
// assertion aborts the script, so repeated runs stop filling the temp dir.
process.on('exit', () => {
  // Windows cannot delete an open SQLite file, so close the handle first.
  try { require('../src/db').close(); } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { require('node:fs').unlinkSync(process['env'].DB_PATH + suffix); } catch {}
  }
});
process.env.TRUST_PROXY = 'true';
process.env.ANIME_META_DATA_DIR = '.test-nodata';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
process.env.CACHE_PRUNE_INTERVAL_MS = '0';

const app = require('../src/server');
const {
  RATE_LIMIT_PER_MIN,
  RATE_LIMIT_BURST,
  RATE_LIMIT_ENFORCE,
  TRUST_PROXY_HOPS,
  INTERNAL_TOKEN,
} = require('../src/config');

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
  const { rateBuckets, touchRateBucket, evictRateBuckets, forwardedClientIp } = app.__test;
  const windowLimit = RATE_LIMIT_PER_MIN + RATE_LIMIT_BURST;

  // ---- enforcement is the default; the burst widens the first window ----
  assert.strictEqual(RATE_LIMIT_ENFORCE, true, 'enforcement must be on unless explicitly disabled');
  assert.strictEqual(TRUST_PROXY_HOPS, 1, 'one trusted hop by default');

  // The escape hatch stays: RATE_LIMIT_ENFORCE=false switches to report-only.
  // Checked in a child process because config is read once per process.
  function enforceWith(value) {
    const env = { ...process.env };
    if (value === undefined) delete env.RATE_LIMIT_ENFORCE;
    else env.RATE_LIMIT_ENFORCE = value;
    const script = "console.log(JSON.stringify({ enforce: require('./src/config').RATE_LIMIT_ENFORCE }))";
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env,
      encoding: 'utf8',
    });
    return JSON.parse(out).enforce;
  }
  assert.strictEqual(enforceWith(undefined), true, 'enforcement is the default');
  assert.strictEqual(enforceWith('false'), false, 'RATE_LIMIT_ENFORCE=false keeps report-only mode');

  rateBuckets.clear();
  const first = await request(port, '/v4');
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.headers['x-ratelimit-limit'], String(windowLimit));
  assert.strictEqual(first.headers['x-ratelimit-remaining'], String(windowLimit - 1));
  const [socketKey] = [...rateBuckets.keys()];

  // Request N+1 is served from the startup allowance...
  rateBuckets.set(socketKey, {
    reset: Date.now() + 60_000,
    count: RATE_LIMIT_PER_MIN,
    burst: RATE_LIMIT_BURST,
  });
  const burst = await request(port, '/v4');
  assert.strictEqual(burst.status, 200, 'the documented startup burst is served');
  assert.strictEqual(burst.headers['x-ratelimit-remaining'], String(RATE_LIMIT_BURST - 1));

  // ...but request N+1 past the whole allowance is rejected.
  rateBuckets.set(socketKey, { reset: Date.now() + 60_000, count: windowLimit, burst: RATE_LIMIT_BURST });
  const rejected = await request(port, '/v4');
  assert.strictEqual(rejected.status, 429);
  assert.strictEqual(rejected.headers['x-ratelimit-remaining'], '0');
  assert.ok(Number(rejected.headers['retry-after']) > 0);

  // The burst is a startup allowance: the next window drops back to N.
  rateBuckets.set(socketKey, { reset: 0, count: 999, burst: 999 });
  const nextWindow = touchRateBucket(socketKey, Date.now());
  assert.strictEqual(nextWindow.burst, 0);
  assert.strictEqual(nextWindow.count, 1);
  const steady = await request(port, '/v4');
  assert.strictEqual(steady.headers['x-ratelimit-limit'], String(RATE_LIMIT_PER_MIN));

  // ---- authenticated addon self-calls are exempt from the public budget ----
  rateBuckets.clear();
  const internal = await request(port, '/v4', { headers: { 'x-yomi-internal': INTERNAL_TOKEN } });
  assert.strictEqual(internal.status, 200, 'the internal call still reaches the route');
  assert.strictEqual(internal.headers['x-ratelimit-limit'], undefined, 'no public budget headers on the self-call');
  assert.strictEqual(rateBuckets.size, 0, 'the self-call never creates a bucket');

  // Loopback without the token is ordinary traffic...
  const loopback = await request(port, '/v4');
  assert.strictEqual(loopback.headers['x-ratelimit-remaining'], String(windowLimit - 1));
  // ...and a wrong token does not change that.
  const wrongToken = await request(port, '/v4', { headers: { 'x-yomi-internal': 'wrong-SENTINEL' } });
  assert.strictEqual(wrongToken.headers['x-ratelimit-remaining'], String(windowLimit - 2));

  // ---- X-Forwarded-For: only the rightmost untrusted hop counts ----
  rateBuckets.clear();
  const a = await request(port, '/v4', { headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' } });
  const b = await request(port, '/v4', { headers: { 'x-forwarded-for': '198.51.100.2, 203.0.113.9' } });
  assert.strictEqual(a.headers['x-ratelimit-remaining'], String(windowLimit - 1));
  assert.strictEqual(
    b.headers['x-ratelimit-remaining'],
    String(windowLimit - 2),
    'same proxy-appended hop shares one bucket although the leftmost entry differs'
  );
  assert.ok(rateBuckets.has('203.0.113.9'));
  assert.ok(
    !rateBuckets.has('198.51.100.1') && !rateBuckets.has('198.51.100.2'),
    'spoofable leftmost entries are ignored'
  );

  const other = await request(port, '/v4', { headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' } });
  assert.strictEqual(
    other.headers['x-ratelimit-remaining'],
    String(windowLimit - 1),
    'a different proxy hop is a new client'
  );

  // Hop parsing: count from the right, validate, then fall back.
  assert.strictEqual(forwardedClientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' } }, 1), '3.3.3.3');
  assert.strictEqual(forwardedClientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' } }, 2), '2.2.2.2');
  assert.strictEqual(
    forwardedClientIp({ headers: { 'x-forwarded-for': '1.1.1.1' } }, 0),
    null,
    'zero trusted hops ignores the header'
  );
  assert.strictEqual(
    forwardedClientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' } }, 3),
    null,
    'a chain shorter than the hop count is not trusted'
  );
  assert.strictEqual(
    forwardedClientIp({ headers: { 'x-forwarded-for': 'not-an-ip, 2.2.2.2' } }, 2),
    null,
    'the selected hop must be an IP literal'
  );
  assert.strictEqual(forwardedClientIp({ headers: {} }, 1), null);

  // ---- invalid X-Forwarded-For never crashes; it falls back to the socket ----
  rateBuckets.clear();
  for (const bad of ['not-an-ip', '999.999.999.999', ', ,', 'a'.repeat(5000)]) {
    const r = await request(port, '/v4', { headers: { 'x-forwarded-for': bad } });
    assert.strictEqual(r.status, 200, `invalid XFF ${JSON.stringify(bad.slice(0, 20))} must not crash`);
  }
  assert.ok(
    [...rateBuckets.keys()].every((key) => key === socketKey),
    'invalid forwarded values are never used as buckets'
  );

  // ---- the self-call exemption needs the socket, not a header ----
  const { isInternalLoopbackRequest, isLoopbackAddress } = app.__test;
  assert.strictEqual(isLoopbackAddress('127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('127.4.5.6'), true);
  assert.strictEqual(isLoopbackAddress('::1'), true);
  assert.strictEqual(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('203.0.113.5'), false);
  assert.strictEqual(isLoopbackAddress('::ffff:203.0.113.5'), false);
  assert.strictEqual(isLoopbackAddress(undefined), false);
  assert.strictEqual(isLoopbackAddress('not-an-ip'), false);

  const internalHeaders = { 'x-yomi-internal': INTERNAL_TOKEN };
  const fakeRequest = (over = {}) => ({
    path: '/v4/anime/1',
    headers: internalHeaders,
    socket: { remoteAddress: '127.0.0.1' },
    ...over,
  });
  assert.strictEqual(isInternalLoopbackRequest(fakeRequest()), true);
  assert.strictEqual(
    isInternalLoopbackRequest(fakeRequest({ socket: { remoteAddress: '203.0.113.5' } })),
    false,
    'a valid token from a non-loopback socket is not exempt'
  );
  assert.strictEqual(isInternalLoopbackRequest(fakeRequest({ path: '/health' })), false, 'only /v4 is exempt');
  assert.strictEqual(isInternalLoopbackRequest(fakeRequest({ path: '/v4fake' })), false, 'the path match is a segment');
  assert.strictEqual(isInternalLoopbackRequest(fakeRequest({ headers: {} })), false, 'loopback alone is not exempt');
  assert.strictEqual(
    isInternalLoopbackRequest(fakeRequest({
      headers: { 'x-yomi-internal': INTERNAL_TOKEN, 'x-forwarded-for': '127.0.0.1' },
      socket: { remoteAddress: '203.0.113.5' },
    })),
    false,
    'X-Forwarded-For can never substitute for the socket address'
  );

  // ---- eviction ----
  const now = 1_000_000;

  rateBuckets.clear();
  rateBuckets.set('expired-behind-active', { reset: now - 1, count: 1 });
  rateBuckets.set('active', { reset: now + 60_000, count: 3 });
  evictRateBuckets(now, 10, 9);
  assert.strictEqual(rateBuckets.has('expired-behind-active'), false, 'expired bucket removed even behind an active one');
  assert.strictEqual(rateBuckets.has('active'), true, 'active bucket survives');

  rateBuckets.clear();
  for (const id of ['a', 'b', 'c', 'd']) rateBuckets.set(id, { reset: now + 60_000, count: 1 });
  touchRateBucket('a', now); // most recently used must move to the end
  assert.deepStrictEqual([...rateBuckets.keys()], ['b', 'c', 'd', 'a']);
  evictRateBuckets(now, 3, 3);
  assert.deepStrictEqual([...rateBuckets.keys()], ['c', 'd', 'a'], 'least recently used goes first');

  // An expired bucket reused later starts a fresh window instead of staying expired.
  rateBuckets.clear();
  rateBuckets.set('old', { reset: now - 5, count: 99 });
  const fresh = touchRateBucket('old', now);
  assert.strictEqual(fresh.count, 1);
  assert.strictEqual(fresh.reset, now + 60_000);

  server.close();
  console.log('ops.rateLimit.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});