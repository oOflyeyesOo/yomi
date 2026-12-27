const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { test, before, after } = require('node:test');

let malServer;
let evilServer;
let evilBaseUrl;
let evilConnections = 0;
let evilRequests = 0;
let fetchPage;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function closeServer(server) {
  if (!server || !server.listening) return Promise.resolve();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

// Raw node:http stand-in for MAL, plus a second listener as the "evil"
// off-origin host that must never be contacted.
malServer = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  const redirect = (location) => {
    res.writeHead(302, { Location: location });
    res.end();
  };

  if (pathname === '/ok') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('ok-body');
  }
  if (pathname === '/target') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('final-body');
  }
  if (pathname === '/redirect') {
    return redirect(`http://127.0.0.1:${malServer.address().port}/target`);
  }
  if (pathname === '/next') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('relative-body');
  }
  if (pathname === '/relative') {
    return redirect('/next');
  }
  if (pathname === '/evil') {
    return redirect(`${evilBaseUrl}/evil-landing`);
  }
  if (pathname === '/evil-hostname') {
    return redirect('http://evil.invalid/');
  }
  const loop = pathname.match(/^\/loop\/(\d+)$/);
  if (loop) {
    return redirect(`/loop/${Number(loop[1]) + 1}`);
  }
  if (pathname === '/not-found') {
    res.writeHead(404);
    return res.end('not found');
  }
  if (pathname === '/error') {
    res.writeHead(500);
    return res.end('oops');
  }
  if (pathname === '/deep') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<div>'.repeat(300) + 'x' + '</div>'.repeat(300));
  }
  if (pathname === '/huge') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(17 * 1024 * 1024) });
    return res.end('x');
  }
  res.writeHead(404);
  res.end('not found');
});

evilServer = http.createServer((req, res) => {
  evilRequests++;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('evil-body');
});
evilServer.on('connection', () => {
  evilConnections++;
});

before(async () => {
  await listen(malServer);
  await listen(evilServer);
  evilBaseUrl = `http://127.0.0.1:${evilServer.address().port}`;

  // Environment must be set before requiring the client: it computes
  // MAL_ORIGIN from MAL_BASE_URL at require time (same pattern as
  // test/cache.test.js, which sets its env vars then requires).
  process.env.MAL_BASE_URL = `http://127.0.0.1:${malServer.address().port}`;
  process.env.DB_PATH = path.join(
    os.tmpdir(),
    `yomi-transport-test-${Date.now()}.db`
  );
  ({ fetchPage } = require('../src/mal/client'));
});

after(async () => {
  try {
    await closeServer(malServer);
  } finally {
    await closeServer(evilServer);
  }
  console.log('transport.test.js: OK');
  // Under `node --test` the runner owns reporting/exit; calling
  // process.exit(0) here truncates the last test report (and could mask a
  // failure), so exit explicitly only on a direct `node` run, like the
  // other repo tests.
  if (!process.env.NODE_TEST_CONTEXT) process.exit(0);
});

async function captureError(promise) {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

test('same-origin 200 returns the body', async () => {
  assert.strictEqual(await fetchPage('/ok'), 'ok-body');
});

test('same-origin 302 -> 200 returns the final body', async () => {
  assert.strictEqual(await fetchPage('/redirect'), 'final-body');
});

test('relative Location: /next is followed correctly', async () => {
  assert.strictEqual(await fetchPage('/relative'), 'relative-body');
});

test('off-origin 302 rejects with 502 and the evil server is never contacted', async () => {
  let err = await captureError(fetchPage('/evil'));
  assert.ok(err, 'expected /evil to reject');
  assert.strictEqual(err.status, 502);
  assert.strictEqual(err.type, 'BadResponseException');
  assert.match(err.message, /outside the configured origin/);

  err = await captureError(fetchPage('/evil-hostname'));
  assert.ok(err, 'expected /evil-hostname to reject');
  assert.strictEqual(err.status, 502);
  assert.strictEqual(err.type, 'BadResponseException');

  assert.strictEqual(evilConnections, 0, 'evil server must never be contacted');
  assert.strictEqual(evilRequests, 0, 'evil server must never receive a request');
});

test('redirect chain longer than 5 rejects with 502', async () => {
  const err = await captureError(fetchPage('/loop/0'));
  assert.ok(err, 'expected a redirect loop to reject');
  assert.strictEqual(err.status, 502);
  assert.strictEqual(err.type, 'BadResponseException');
  assert.match(err.message, /maximum of 5 hops/);
});

test('404 -> ApiError 404', async () => {
  const err = await captureError(fetchPage('/not-found'));
  assert.ok(err, 'expected /not-found to reject');
  assert.strictEqual(err.status, 404);
  assert.strictEqual(err.type, 'BadResponseException');
  assert.strictEqual(err.message, 'Resource does not exist');
});

test('500 -> ApiError 503', async () => {
  const err = await captureError(fetchPage('/error'));
  assert.ok(err, 'expected /error to reject');
  assert.strictEqual(err.status, 503);
  assert.strictEqual(err.type, 'BadResponseException');
});

test('deeply nested HTML (>256) rejects with 502 before Cheerio parsing', async () => {
  const err = await captureError(fetchPage('/deep'));
  assert.ok(err, 'expected /deep to reject');
  assert.strictEqual(err.status, 502);
  assert.match(err.message, /nesting limit/);
});

test('oversized Content-Length (>16 MiB) rejects with 502', async () => {
  const err = await captureError(fetchPage('/huge'));
  assert.ok(err, 'expected /huge to reject');
  assert.strictEqual(err.status, 502);
  assert.match(err.message, /size limit/);
});

