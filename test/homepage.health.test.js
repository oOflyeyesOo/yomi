const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { setImmediate } = require('node:timers/promises');

const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

async function homepage(fetch, timers = {}, pathname = '/') {
  const elements = {};
  const document = {
    getElementById(id) {
      return elements[id] ??= { dataset: {}, querySelector: () => ({}), addEventListener() {} };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  vm.runInNewContext(script, {
    document, location: { origin: 'https://example.org', pathname }, fetch,
    AbortController, setTimeout, clearTimeout, ...timers,
  });
  await setImmediate();
  return elements;
}

for (const [status, body] of [[502, '<html>Bad gateway</html>'], [500, '{"error":"proxy"}']]) {
  test(`homepage retains HTTP ${status} without a health payload`, async () => {
    const page = await homepage(async () => new Response(body, { status }));
    assert.match(page['health-summary'].textContent, new RegExp(`HTTP ${status}`));
  });
}

test('invalid HTTP 200 is not healthy', async () => {
  const page = await homepage(async () => new Response('not JSON'));
  assert.equal(page['health-state'].dataset.state, 'unreadable');
});

test('health deadline covers a stalled body without AbortSignal.timeout', async () => {
  let expire;
  const page = await homepage(async (_, { signal }) => ({
    ok: true, status: 200,
    json: () => new Promise((resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
  }), {
    setTimeout(fn, ms) { assert.equal(ms, 5000); expire = fn; return 1; },
    clearTimeout() { expire = undefined; },
  });
  assert.equal(typeof expire, 'function');
  expire();
  await setImmediate();
  assert.equal(page['health-state'].dataset.state, 'offline');
  assert.equal(expire, undefined);
});

test('health check follows a reverse-proxy path prefix', async () => {
  const requested = [];
  await homepage(async (url) => {
    requested.push(url);
    return new Response('{}', { status: 500 });
  }, {}, '/yomi/');
  assert.deepEqual(requested, ['/yomi/health']);
});
