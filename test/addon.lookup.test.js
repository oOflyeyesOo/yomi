'use strict';

// Lookup contract for addonRoutes(): a local-mappings endpoint under /v4.
// state.localMappings is plain data and fetch is stubbed to throw, so a
// lookup can only succeed from what the test put in memory.

const http = require('node:http');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');

const { addonRoutes } = require('../src/addon/routes');

const localMappings = {
  bySimklId: { 12: [1] },
  byAnimePlanetSlug: { 'a-b': [2], ambiguous: [3, 4] },
};

let server;
let port;

before(async () => {
  const app = express();
  app.use(
    addonRoutes({
      manifest: {
        id: 'yomi.test',
        version: '0.0.0',
        name: 'Yomi',
        resources: ['catalog', 'meta'],
        types: ['anime'],
        catalogs: [],
      },
      state: { localMappings },
      handler: (_req, res) => res.status(599).json({ error: 'addon handler must not serve mapping lookups' }),
    })
  );
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  port = server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

// No lookup may reach the network: every fetch is a test failure.
function blockNetwork(t) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    throw new Error(`network disabled in lookup test: ${String(input)}`);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
}

function request(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const contentType = String(res.headers['content-type'] || '');
        let body = text;
        if (contentType.includes('json')) {
          try {
            body = JSON.parse(text);
          } catch {
            // Keep the raw text: a non-JSON body is itself worth asserting on.
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /v4/mappings/simkl/12 resolves from localMappings', async (t) => {
  blockNetwork(t);

  const res = await request('/v4/mappings/simkl/12');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.malId, 1);
  assert.equal(typeof res.body.data.provenance, 'string');
  assert.ok(res.body.data.provenance.length > 0, 'a resolved lookup reports provenance');
});

test('GET /v4/mappings/animeplanet/a-b resolves from localMappings', async (t) => {
  blockNetwork(t);

  const res = await request('/v4/mappings/animeplanet/a-b');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.malId, 2);
  assert.equal(typeof res.body.data.provenance, 'string');
  assert.ok(res.body.data.provenance.length > 0, 'a resolved lookup reports provenance');
});

test('an ambiguous local mapping returns 409 with data.ambiguous', async (t) => {
  blockNetwork(t);

  const res = await request('/v4/mappings/animeplanet/ambiguous');
  assert.equal(res.status, 409);
  assert.equal(res.body.data.ambiguous, true);
});

test('unknown ids return 404', async (t) => {
  blockNetwork(t);

  // Control: the route is live for known ids before asserting the miss.
  assert.equal((await request('/v4/mappings/simkl/12')).status, 200);

  const simkl = await request('/v4/mappings/simkl/999');
  assert.equal(simkl.status, 404);
  const animeplanet = await request('/v4/mappings/animeplanet/no-such-slug');
  assert.equal(animeplanet.status, 404);
});

test('malformed id syntax returns 400', async (t) => {
  blockNetwork(t);

  for (const pathname of ['/v4/mappings/simkl/abc', '/v4/mappings/animeplanet/bad_slug']) {
    const res = await request(pathname);
    assert.equal(res.status, 400, pathname);
  }
});
