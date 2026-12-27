const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const pkg = require('../package.json');
const { buildOpenApi } = require('../src/lib/openapi');

let server;
let base;

before(async () => {
  const env = process.env;
  env.DB_PATH = ':memory:';
  env.ANIME_META_REFRESH_DISABLED = 'true';
  // Enforcement is opt-in in production; enable it here so the documented
  // 429 envelope is exercised (the budget is spent by the last test only).
  env.RATE_LIMIT_PER_MIN = '60';
  env.RATE_LIMIT_ENFORCE = 'true';
  const app = require('../src/server');
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function get(pathname, headers = {}) {
  const res = await fetch(base + pathname, { headers });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('buildOpenApi reads the router stack at call time and documents GET only', () => {
  const router = express.Router();
  router.get('/alpha/:id', (req, res) => res.end());
  router.post('/alpha/:id', (req, res) => res.end());

  let spec = buildOpenApi(router);
  assert.ok(spec.paths['/alpha/{id}'], 'Express :id must become {id}');
  assert.ok(!spec.paths['/alpha/{id}'].post, 'non-GET operations are not documented');
  assert.deepEqual(
    spec.paths['/alpha/{id}'].get.parameters.map((p) => p.name),
    ['id']
  );

  router.get('/beta/:name/details', (req, res) => res.end());
  // Express accepts an array of paths for one handler; each alias is a route.
  router.get(['/gamma/:id', '/delta'], (req, res) => res.end());
  spec = buildOpenApi(router);
  assert.ok(spec.paths['/beta/{name}/details'], 'routes added after the first call must appear');
  assert.ok(spec.paths['/gamma/{id}'], 'first alias of a route array must appear');
  assert.ok(spec.paths['/delta'], 'second alias of a route array must appear');

  const prefixed = buildOpenApi(router, { basePath: '/v4' });
  assert.ok(prefixed.paths['/v4/alpha/{id}']);
});

test('/v4 advertises the OpenAPI document and serves a real one', async () => {
  const index = await get('/v4');
  assert.equal(index.status, 200);
  const descriptor = JSON.parse(index.text);
  assert.equal(descriptor.openapi, '/v4/openapi.json');

  const response = await get(descriptor.openapi);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const spec = JSON.parse(response.text);
  assert.equal(spec.openapi, '3.0.3');
  assert.equal(spec.info.version, pkg.version);
});

test('documented paths cover the core routes and stay valid', async () => {
  const { text } = await get('/v4/openapi.json');
  const spec = JSON.parse(text);
  const paths = Object.keys(spec.paths);

  // Core surface clients rely on. Kept as a subset: the document is generated
  // from the router, so concurrent route additions must not make this stale.
  const core = [
    '/v4',
    '/v4/anime',
    '/v4/anime/{id}',
    '/v4/anime/{id}/full',
    '/v4/anime/{id}/characters',
    '/v4/anime/{id}/staff',
    '/v4/anime/{id}/forum',
    '/v4/anime/{id}/userupdates',
    '/v4/anime/{id}/reviews',
    '/v4/characters/{id}',
    '/v4/characters/{id}/pictures',
    '/v4/genres/anime',
    '/v4/mappings/{kind}/{value}',
    '/v4/openapi.json',
    '/v4/producers',
    '/v4/producers/{id}/similar',
    '/v4/recommendations/anime',
    '/v4/seasons',
    '/v4/seasons/now',
    '/v4/seasons/{year}/{season}',
    '/v4/top/anime',
  ];
  for (const pathname of core) {
    assert.ok(pathname in spec.paths, `missing core path ${pathname}`);
  }

  // Every documented path must be a /v4 GET whose path parameters exactly
  // match its template, with no leftover Express syntax.
  for (const [pathname, item] of Object.entries(spec.paths)) {
    assert.match(pathname, /^\/v4(\/|$)/, `${pathname} must live under /v4`);
    assert.ok(item.get, `${pathname} must document GET`);
    const template = [...pathname.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const declared = (item.get.parameters || []).filter((p) => p.in === 'path').map((p) => p.name);
    assert.deepEqual(declared, template, `${pathname} path parameters must match the template`);
    for (const parameter of item.get.parameters || []) {
      if (parameter.in === 'path') {
        assert.equal(parameter.required, true);
      } else {
        assert.equal(parameter.in, 'query');
        assert.equal(parameter.required, false);
      }
    }
    assert.ok(!pathname.includes(':'), `${pathname} must not keep Express parameter syntax`);
  }

  // Non-/v4 surfaces and unregistered routes must never leak into the document.
  assert.ok(!paths.some((p) => p.startsWith('/api')), 'admin/app routes are not under /v4');
  assert.ok(!('/v4/manga' in spec.paths), 'unregistered list route must not be documented');
  assert.ok(!('/v4/manga/{id}' in spec.paths), 'unregistered detail route must not be documented');
});

test('catalog query schemas describe real limits and compact pagination', async () => {
  const spec = JSON.parse((await get('/v4/openapi.json')).text);
  const query = (path) => Object.fromEntries(spec.paths['/v4' + path].get.parameters
    .filter((param) => param.in === 'query').map((param) => [param.name, param.schema]));
  const search = query('/anime');
  assert.equal(search.q.minLength, 3);
  assert.equal(search.limit.maximum, 50);
  assert.equal(search.page.maximum, 500);
  assert.ok(search.order_by.enum.includes('members'));
  assert.ok(!search.order_by.enum.includes('popularity'));
  assert.equal(query('/seasons/now').continuing.type, 'boolean');
  assert.equal(query('/top/anime').limit.maximum, 25);
  assert.equal(query('/producers/{id}/anime').limit.maximum, 100);
  assert.deepEqual(Object.keys(query('/anime/{id}/episodes')), ['page']);
  assert.deepEqual(spec.components.schemas.Pagination.required, ['last_visible_page', 'has_next_page']);
});

test('/v4/mappings is documented although it is registered outside the v4 router', async () => {
  const { text } = await get('/v4/openapi.json');
  const spec = JSON.parse(text);

  const operation = spec.paths['/v4/mappings/{kind}/{value}'];
  assert.ok(operation, 'mapping route must be documented');
  assert.deepEqual(
    operation.get.parameters.map((p) => p.name),
    ['kind', 'value', 'include']
  );
  for (const parameter of operation.get.parameters) {
    if (parameter.name === 'include') {
      assert.equal(parameter.in, 'query');
      assert.equal(parameter.required, false);
    } else {
      assert.equal(parameter.in, 'path');
      assert.equal(parameter.required, true);
    }
  }

  const animeMappings = spec.paths['/v4/anime/{id}/mappings'];
  assert.ok(animeMappings, 'anime mappings route must be documented');
  assert.deepEqual(
    animeMappings.get.parameters.map((p) => p.name),
    ['id']
  );

  const mappingEnvelope = '#/components/schemas/MappingEnvelope';
  assert.equal(operation.get.responses['200'].content['application/json'].schema.$ref, mappingEnvelope);
  assert.equal(operation.get.responses['409'].content['application/json'].schema.$ref, mappingEnvelope);
  for (const status of ['400', '404']) {
    assert.equal(
      operation.get.responses[status].content['application/json'].schema.$ref,
      '#/components/schemas/MappingError'
    );
  }
  assert.equal(
    operation.get.responses['500'].content['application/json'].schema.$ref,
    '#/components/schemas/Error'
  );

  const mapping = spec.components.schemas.Mapping;
  assert.deepEqual(
    Object.keys(mapping.properties).sort(),
    ['ambiguous', 'candidates', 'episodes', 'kitsuId', 'malId', 'provenance']
  );
});
test('response envelopes and common errors match the real wire format', async () => {
  const { text } = await get('/v4/openapi.json');
  const spec = JSON.parse(text);

  const detail = spec.paths['/v4/anime/{id}'].get;
  assert.equal(
    detail.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/DataEnvelope'
  );
  for (const status of ['400', '403', '429', '500']) {
    const response = detail.responses[status];
    assert.ok(response, `missing ${status} response`);
    assert.equal(response.content['application/json'].schema.$ref, '#/components/schemas/Error');
  }
  // Type names follow Jikan's actual handler: RateLimitException for 429 and
  // Exception for unhandled 500s.
  assert.ok(detail.responses['429'].description.startsWith('RateLimitException'));
  assert.ok(detail.responses['500'].description.startsWith('Exception'));
  assert.ok(detail.responses.default, 'unlisted upstream errors are covered by default');

  const descriptor = spec.paths['/v4'].get.responses['200'];
  assert.equal(
    descriptor.content['application/json'].schema.$ref,
    '#/components/schemas/ServiceDescriptor'
  );

  const error = spec.components.schemas.Error;
  assert.deepEqual(Object.keys(error.properties).sort(), ['error', 'message', 'status', 'type']);
  assert.equal(error.properties.status.type, 'integer');
  assert.deepEqual(Object.keys(spec.components.schemas.DataEnvelope.properties).sort(), ['data', 'pagination']);
  assert.equal(spec.components.schemas.Pagination.properties.items.properties.total.nullable, true);
});

test('Express conditional GET already answers 304 for /v4 and /v4/openapi.json', async () => {
  for (const pathname of ['/v4', '/v4/openapi.json']) {
    const first = await get(pathname);
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag, `${pathname} must send an ETag`);

    // undici adds `cache-control: no-cache` to conditional requests, which
    // Express's freshness check correctly treats as "always revalidate";
    // a normal client revalidates without it.
    const conditional = await get(pathname, { 'if-none-match': etag, 'cache-control': 'max-age=0' });
    assert.equal(conditional.status, 304, `${pathname} must answer 304 for a matching If-None-Match`);
    assert.equal(conditional.text, '');

    const stale = await get(pathname, { 'if-none-match': 'W/"not-the-current-tag"' });
    assert.equal(stale.status, 200, `${pathname} must answer 200 for a non-matching If-None-Match`);
  }
});
function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

// The generic error handler is only reachable when a handler throws a
// non-ApiError; pull the registered Express 4 error layer so tests can feed it
// such an error directly instead of adding a throw-only route.
function errorHandler() {
  const app = require('../src/server');
  const layer = app._router.stack.find((l) => !l.route && l.handle.length === 4);
  assert.ok(layer, 'server must register an error handler');
  return layer.handle;
}

test('explicit ApiError responses keep their status, including 502', () => {
  const { ApiError } = require('../src/errors');
  const res = fakeResponse();
  errorHandler()(new ApiError(502, 'BadResponseException', 'Upstream page was unexpected'), {}, res, () => {});
  assert.equal(res.statusCode, 502);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.body, {
    status: 502,
    type: 'BadResponseException',
    message: 'Upstream page was unexpected',
    error: null,
  });
});

test('unhandled errors use the Jikan Exception envelope without traces', () => {
  const res = fakeResponse();
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    errorHandler()(new Error('secret /etc/passwd SELECT * FROM users'), {}, res, () => {});
  } finally {
    console.error = original;
  }
  assert.equal(res.statusCode, 500);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.body, {
    status: 500,
    type: 'Exception',
    message: 'Internal Server Error',
    error: null,
  });
  const wire = JSON.stringify(res.body);
  assert.ok(!wire.includes('secret'));
  assert.ok(!wire.includes('trace'));
  assert.ok(!wire.includes('report_url'));
  assert.deepEqual(logged, [['[server] unhandled error']]);
});

test('validation errors use the Jikan v4 error envelope', async () => {
  let response = await get('/v4/anime/abc');
  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse(response.text), {
    status: 400,
    type: 'BadRequestException',
    message: 'Invalid id',
    error: null,
  });

  response = await get('/v4/anime?q=ab');
  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse(response.text), {
    status: 400,
    type: 'BadRequestException',
    message: 'Search queries require at least 3 characters',
    error: null,
  });
});

test('unknown routes use the Jikan v4 404 envelope', async () => {
  const response = await get('/v4/does-not-exist');
  assert.equal(response.status, 404);
  assert.deepEqual(JSON.parse(response.text), {
    status: 404,
    type: 'HttpException',
    message: 'Not Found',
    error: null,
  });
});

test('successful API responses keep cache headers while errors are no-store', async () => {
  const ok = await get('/v4');
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('cache-control'), /^public, max-age=/);

  const spec = await get('/v4/openapi.json');
  assert.equal(spec.status, 200);
  assert.match(spec.headers.get('cache-control'), /^public, max-age=/);

  const invalid = await get('/v4/anime/abc');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('cache-control'), 'no-store');

  const missing = await get('/v4/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
});

test('rate limiting answers 429 with the documented envelope and headers', async () => {
  let response = await get('/v4');
  const limit = Number(response.headers.get('x-ratelimit-limit'));
  assert.ok(limit > 0, 'rate limit headers must be present');
  // Keep requesting until the limiter rejects: the exact cutoff (at zero or
  // one past the budget) is an implementation detail of the fixed window.
  for (let attempt = 0; response.status === 200 && attempt <= limit; attempt++) {
    response = await get('/v4');
  }
  assert.equal(response.status, 429);
  assert.deepEqual(JSON.parse(response.text), {
    status: 429,
    type: 'RateLimitException',
    message: 'Rate limit exceeded',
    error: null,
  });
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
