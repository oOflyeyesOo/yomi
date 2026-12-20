const http = require('node:http');
const assert = require('node:assert');
const { after, test } = require('node:test');
const { env } = require('node:process');

// apiClient reads src/config at require time, so each case reloads both
// modules with the environment it wants (implicit loopback vs configured base).

const ORIGINAL_ENV = { PORT: env.PORT, YOMI_BASE_URL: env.YOMI_BASE_URL };

after(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/addon/apiClient')];
});

function loadClient({ port, baseUrl }) {
  env.PORT = String(port);
  if (baseUrl === undefined) delete env.YOMI_BASE_URL;
  else env.YOMI_BASE_URL = baseUrl;
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/addon/apiClient')];
  return { client: require('../src/addon/apiClient'), config: require('../src/config') };
}

async function startServer() {
  const seen = [];
  const slowRequests = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === '/v4/slow') {
      // Answers late unless the caller aborts first: records whether the
      // request was aborted (closed before the answer) or completed.
      const entry = { closedAt: 0, answered: false };
      slowRequests.push(entry);
      res.on('close', () => {
        entry.closedAt = Date.now();
      });
      setTimeout(() => {
        if (res.destroyed) return;
        entry.answered = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ slow: true }));
      }, 400);
      return;
    }
    if (req.url === '/v4/redirect') {
      res.writeHead(302, { location: '/v4/ok' });
      return res.end();
    }
    if (req.url === '/v4/missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    if (req.url === '/v4/badjson') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>proxy error for /v4/private?secret=1</body></html>');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, slowRequests, port: server.address().port };
}

function stopServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeAllConnections();
  });
}

async function closedPort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

test('implicit loopback sends x-yomi-internal and returns parsed JSON', async () => {
  const { server, seen, port } = await startServer();
  try {
    const { client, config } = loadClient({ port });
    assert.deepStrictEqual(await client.getJson('/ok'), { path: '/v4/ok' });
    assert.strictEqual(seen[0].headers['x-yomi-internal'], config.INTERNAL_TOKEN);
    assert.strictEqual(seen[0].headers.accept, 'application/json');
  } finally {
    await stopServer(server);
  }
});

test('non-ok responses throw with the upstream status attached', async () => {
  const { server, port } = await startServer();
  try {
    const { client } = loadClient({ port });
    await assert.rejects(client.getJson('/missing'), (err) => {
      assert.strictEqual(err.status, 404);
      assert.strictEqual(err.message, 'Yomi request failed -> 404');
      assert.strictEqual(err.cause, undefined);
      return true;
    });
  } finally {
    await stopServer(server);
  }
});

test('implicit loopback rejects a redirect instead of following it', async () => {
  const { server, seen, port } = await startServer();
  try {
    const { client } = loadClient({ port });
    await assert.rejects(client.getJson('/redirect'), (err) => {
      assert.strictEqual(err.message, 'Yomi request failed');
      assert.strictEqual(err.cause, undefined);
      return true;
    });
    assert.deepStrictEqual(seen.map((r) => r.url), ['/v4/redirect']);
  } finally {
    await stopServer(server);
  }
});

test('configured base gets no internal token and follows redirects', async () => {
  const { server, seen, port } = await startServer();
  try {
    const { client } = loadClient({ port, baseUrl: `http://127.0.0.1:${port}/v4/` });
    assert.deepStrictEqual(await client.getJson('/redirect'), { path: '/v4/ok' });
    assert.deepStrictEqual(seen.map((r) => r.url), ['/v4/redirect', '/v4/ok']);
    for (const request of seen) assert.strictEqual(request.headers['x-yomi-internal'], undefined);
  } finally {
    await stopServer(server);
  }
});

test('network failure throws a redacted error without the target or raw cause', async () => {
  const port = await closedPort();
  const { client } = loadClient({ port });
  await assert.rejects(client.getJson('/v4/private/123?query=secret'), (err) => {
    assert.strictEqual(err.message, 'Yomi request failed');
    assert.strictEqual(err.status, undefined);
    assert.strictEqual(err.cause, undefined);
    for (const fragment of ['private', '123', 'secret', String(port)]) {
      assert.ok(!err.message.includes(fragment));
    }
    return true;
  });
});

test('timeout throws a redacted error without the target or raw cause', async () => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const realTimeout = AbortSignal.timeout;
  // Keep the real fetch abort path but shorten the wait to a few milliseconds.
  AbortSignal.timeout = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 25);
    return controller.signal;
  };
  try {
    const { client } = loadClient({ port: server.address().port });
    await assert.rejects(client.getJson('/v4/private/123?query=secret'), (err) => {
      assert.strictEqual(err.message, 'Yomi request timed out');
      assert.strictEqual(err.status, undefined);
      assert.strictEqual(err.cause, undefined);
      return true;
    });
  } finally {
    AbortSignal.timeout = realTimeout;
    await stopServer(server);
  }
});

test('invalid JSON throws a redacted error instead of quoting the body', async () => {
  const { server, port } = await startServer();
  try {
    const { client } = loadClient({ port });
    await assert.rejects(client.getJson('/badjson'), (err) => {
      assert.strictEqual(err.message, 'Yomi request returned invalid JSON -> 200');
      assert.strictEqual(err.status, 200);
      assert.ok(!err.message.includes('proxy error'));
      return true;
    });
  } finally {
    await stopServer(server);
  }
});

test('an external signal aborts an in-flight request and stays redacted', async () => {
  const { server, seen, slowRequests, port } = await startServer();
  try {
    const { client } = loadClient({ port });
    const controller = new AbortController();
    const pending = client.getJson('/slow', { signal: controller.signal });
    const timer = setTimeout(() => controller.abort(), 25);
    try {
      await assert.rejects(pending, (err) => {
        assert.strictEqual(err.message, 'Yomi request timed out');
        assert.strictEqual(err.status, undefined);
        assert.strictEqual(err.cause, undefined);
        return true;
      });
    } finally {
      clearTimeout(timer);
    }
    assert.deepStrictEqual(seen.map((r) => r.url), ['/v4/slow']);
    // The server saw the connection close before it could answer.
    const waitUntil = Date.now() + 1000;
    while (!slowRequests[0].closedAt && Date.now() < waitUntil) await new Promise((done) => setTimeout(done, 25));
    assert.strictEqual(slowRequests[0].answered, false, 'the request was aborted, not completed');
    assert.ok(slowRequests[0].closedAt, 'the aborted request closed its connection');
  } finally {
    await stopServer(server);
  }
});

test('an already-aborted signal rejects before any request', async () => {
  const { server, seen, port } = await startServer();
  try {
    const { client } = loadClient({ port });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.getJson('/ok', { signal: controller.signal }), (err) => {
      assert.strictEqual(err.message, 'Yomi request timed out');
      return true;
    });
    assert.deepStrictEqual(seen, []);
  } finally {
    await stopServer(server);
  }
});
