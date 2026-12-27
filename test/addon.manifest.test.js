const assert = require('node:assert');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const { buildManifest, discoveryCatalogs, discoveryPath } = require('../src/addon/manifest');
const { addonRoutes } = require('../src/addon/routes');

const BASE = {
  id: 'yomi.anime-meta',
  version: '1.1.0',
  name: 'Yomi',
  description: 'Self-hosted anime catalogs and metadata.',
  resources: ['catalog', 'meta'],
  types: ['anime', 'series', 'movie'],
  idPrefixes: ['kitsu:', 'mal:', 'anilist:', 'anidb:'],
  catalogs: [
    { type: 'anime', id: 'yomi-top-airing', name: 'Yomi Top Airing', extra: [{ name: 'genre' }, { name: 'skip' }] },
    { type: 'anime', id: 'yomi-popular', name: 'Yomi Most Popular', extra: [{ name: 'genre', options: ['Old'] }, { name: 'skip' }] },
    { type: 'anime', id: 'anilist-trending', name: 'AniList Trending', extra: [{ name: 'skip' }] },
    { type: 'series', id: 'yomi-last-videos', name: 'Yomi', extra: [] },
  ],
  behaviorHints: { configurable: false, other: 'keep' },
};

const clone = (value) => JSON.parse(JSON.stringify(value));

function makeReq({ protocol = 'https', host = 'example.com:8443', headers = {} } = {}) {
  const all = { host, ...headers };
  return {
    protocol,
    headers: all,
    get(name) {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : undefined;
    },
  };
}

// The addon route resolves the public URL (stored yomi:publicUrl setting,
// then YOMI_PUBLIC_URL) at call time and injects it into the pure helper.
const build = (base = BASE, req = makeReq(), preferences = null, publicUrl = null) =>
  buildManifest(base, req, preferences, publicUrl);

test('buildManifest preserves base fields and does not mutate the base', () => {
  const base = clone(BASE);
  const snapshot = clone(BASE);
  const manifest = buildManifest(base, makeReq(), null, 'https://cdn.example/yomi');

  assert.strictEqual(manifest.id, snapshot.id);
  assert.strictEqual(manifest.version, snapshot.version);
  assert.strictEqual(manifest.name, 'Yomi');
  assert.deepStrictEqual(manifest.resources, snapshot.resources);
  assert.deepStrictEqual(manifest.types, snapshot.types);
  assert.deepStrictEqual(manifest.idPrefixes, snapshot.idPrefixes);
  assert.deepStrictEqual(base, snapshot, 'input base stays untouched');
  assert.notStrictEqual(manifest, base);
  assert.notStrictEqual(manifest.catalogs, base.catalogs);
  assert.notStrictEqual(manifest.catalogs[0], base.catalogs[0]);
  assert.notStrictEqual(manifest.catalogs[0].extra, base.catalogs[0].extra);
});

test('buildManifest strips only redundant Yomi catalog names', () => {
  const manifest = build();
  assert.deepStrictEqual(
    manifest.catalogs.map((c) => c.name),
    ['Top Airing', 'Most Popular', 'AniList Trending', 'Yomi']
  );
  assert.strictEqual(manifest.name, 'Yomi');
});

test('buildManifest adds curated nonexplicit genre options to every genre extra', () => {
  const manifest = build();
  const genreExtras = manifest.catalogs
    .flatMap((c) => c.extra || [])
    .filter((e) => e.name === 'genre');

  assert.strictEqual(genreExtras.length, 2);
  for (const extra of genreExtras) {
    assert.ok(Array.isArray(extra.options));
    assert.ok(extra.options.length > 0);
    assert.ok(extra.options.includes('Action'), 'genre bucket');
    assert.ok(extra.options.includes('School'), 'theme bucket');
    assert.ok(extra.options.includes('Shounen'), 'demographic bucket');
    assert.ok(!extra.options.includes('Hentai'));
    assert.ok(!extra.options.includes('Erotica'));
    assert.ok(!extra.options.includes('Ecchi'));
    assert.strictEqual(new Set(extra.options).size, extra.options.length, 'no duplicates');
    assert.ok(extra.options.every((o) => typeof o === 'string' && o.length > 0));
  }
  assert.ok(!genreExtras[1].options.includes('Old'), 'existing options are replaced');
  assert.notStrictEqual(genreExtras[0].options, genreExtras[1].options, 'each extra owns its array');
  assert.deepStrictEqual(
    manifest.catalogs[0].extra.find((e) => e.name === 'skip'),
    { name: 'skip' },
    'non-genre extras are preserved'
  );
});

test('buildManifest sets behaviorHints.configurable without dropping other hints', () => {
  const manifest = build();
  assert.deepStrictEqual(manifest.behaviorHints, { configurable: true, other: 'keep' });
});

test('buildManifest uses an injected public URL, including a proxy path', () => {
  const manifest = buildManifest(BASE, makeReq({ host: 'internal:3000' }), null, 'https://public.example/yomi///');
  assert.strictEqual(manifest.logo, 'https://public.example/yomi/yomi-logo.svg');
  assert.strictEqual(manifest.background, 'https://public.example/yomi/yomi-banner.svg');
});

test('buildManifest ignores invalid injected public URLs and falls back to the request', () => {
  const invalid = [
    'javascript:alert(1)',
    'ftp://example.com/yomi',
    'https://user:pass@example.com/yomi',
    'https://example.com/yomi?x=1',
    'https://example.com/yomi#fragment',
    'not a url',
    '',
    '   ',
  ];
  for (const value of invalid) {
    const manifest = buildManifest(BASE, makeReq({ protocol: 'http', host: 'localhost:3000' }), null, value);
    assert.strictEqual(manifest.logo, 'http://localhost:3000/yomi-logo.svg', value);
  }
});

test('buildManifest never reads YOMI_PUBLIC_URL itself', () => {
  const previous = process.env.YOMI_PUBLIC_URL;
  process.env.YOMI_PUBLIC_URL = 'https://env.example/yomi';
  try {
    const req = makeReq({ protocol: 'http', host: 'localhost:3000' });
    assert.strictEqual(
      buildManifest(BASE, req).logo,
      'http://localhost:3000/yomi-logo.svg',
      'only the route injects the resolved value'
    );
    assert.strictEqual(
      buildManifest(BASE, req, null, 'https://set.example/yomi').logo,
      'https://set.example/yomi/yomi-logo.svg'
    );
  } finally {
    if (previous === undefined) delete process.env.YOMI_PUBLIC_URL;
    else process.env.YOMI_PUBLIC_URL = previous;
  }
});

test('buildManifest derives an absolute origin from req.protocol and a validated Host', () => {
  let manifest = build(BASE, makeReq({ protocol: 'https', host: 'media.example.com:8443' }));
  assert.strictEqual(manifest.logo, 'https://media.example.com:8443/yomi-logo.svg');
  assert.strictEqual(manifest.background, 'https://media.example.com:8443/yomi-banner.svg');

  manifest = build(BASE, makeReq({ protocol: 'http', host: '[::1]:3000' }));
  assert.strictEqual(manifest.logo, 'http://[::1]:3000/yomi-logo.svg');

  manifest = build(BASE, null);
  assert.ok(!('logo' in manifest));
  assert.ok(!('background' in manifest));
});

test('buildManifest never trusts forwarded headers and rejects malformed Host values', () => {
  const req = makeReq({
    host: 'good.example',
    headers: {
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'javascript',
      forwarded: 'host=evil.example;proto=https',
    },
  });
  assert.strictEqual(build(BASE, req).logo, 'https://good.example/yomi-logo.svg');

  const badHosts = [
    '',
    'evil.example/../internal',
    'user:pass@evil.example',
    'evil.example#@good.example',
    'evil.example?x=1',
    'evil.example\\@good.example',
    'exa mple.example',
    'evil.example:not-a-port',
  ];
  for (const host of badHosts) {
    const manifest = build(BASE, makeReq({ host }));
    assert.ok(!('logo' in manifest), `rejects ${JSON.stringify(host)}`);
    assert.ok(!('background' in manifest));
  }

  const badProtocol = build(BASE, makeReq({ protocol: 'file' }));
  assert.ok(!('logo' in badProtocol));
});

test('buildManifest filters catalogs by preferences.catalogs', () => {
  const ids = (preferences) => build(BASE, makeReq(), preferences).catalogs.map((c) => c.id);

  assert.deepStrictEqual(ids({ catalogs: ['yomi-top-airing', 'anilist-trending', 'missing'] }), [
    'yomi-top-airing',
    'anilist-trending',
  ]);
  assert.deepStrictEqual(ids({ catalogs: { 'yomi-popular': true, 'yomi-top-airing': false } }), ['yomi-popular']);
  assert.deepStrictEqual(ids({ catalogs: [{ id: 'yomi-popular' }, { id: 'yomi-top-airing', enabled: false }] }), [
    'yomi-popular',
  ]);
  assert.deepStrictEqual(ids({ catalogs: 'yomi-popular, anilist-trending' }), ['yomi-popular', 'anilist-trending']);
  assert.deepStrictEqual(ids({ catalogs: [] }), []);
  assert.deepStrictEqual(ids({ catalogs: {} }), ['yomi-top-airing', 'yomi-popular', 'anilist-trending', 'yomi-last-videos']);
  assert.deepStrictEqual(ids({ catalogs: '' }), ['yomi-top-airing', 'yomi-popular', 'anilist-trending', 'yomi-last-videos']);
  assert.deepStrictEqual(ids({ catalogs: 42 }), ['yomi-top-airing', 'yomi-popular', 'anilist-trending', 'yomi-last-videos']);
  assert.deepStrictEqual(ids(null), ['yomi-top-airing', 'yomi-popular', 'anilist-trending', 'yomi-last-videos']);
});

test('buildManifest returns null for a non-object base', () => {
  for (const base of [null, undefined, 'manifest', 42, []]) {
    assert.strictEqual(buildManifest(base, makeReq()), null);
  }
});

test('discoveryCatalogs returns fresh CATALOGS-compatible definitions', () => {
  const catalogs = discoveryCatalogs();
  assert.deepStrictEqual(
    catalogs.map((c) => c.id),
    ['yomi-seasonal', 'yomi-airing-today', 'yomi-studio', 'yomi-hidden-gems', 'yomi-random']
  );
  for (const catalog of catalogs) {
    assert.strictEqual(catalog.type, 'anime');
    assert.ok(Array.isArray(catalog.extra));
    assert.strictEqual(catalog.discovery, true);
    assert.strictEqual(catalog.pageSize, 25);
    assert.strictEqual(typeof catalog.path, 'function');
    assert.ok(!/^Yomi\b/.test(catalog.name));
  }
  const seasonal = catalogs.find((c) => c.id === 'yomi-seasonal');
  assert.deepStrictEqual(seasonal.extra.map((e) => e.name), ['year', 'season', 'skip']);
  assert.ok(seasonal.extra.find((e) => e.name === 'season').options.includes('Winter'));
  assert.strictEqual(seasonal.path(1), discoveryPath(seasonal, {}, 1));

  const fresh = discoveryCatalogs();
  assert.notStrictEqual(fresh, catalogs);
  assert.notStrictEqual(fresh[0], catalogs[0]);
  assert.notStrictEqual(fresh[0].extra, catalogs[0].extra);
});

test('discoveryCatalogs normalizes pageSize to 1..25', () => {
  assert.strictEqual(discoveryCatalogs(10)[0].pageSize, 10);
  assert.strictEqual(discoveryCatalogs('10')[0].pageSize, 10);
  assert.strictEqual(discoveryCatalogs(0)[0].pageSize, 25);
  assert.strictEqual(discoveryCatalogs(-5)[0].pageSize, 25);
  assert.strictEqual(discoveryCatalogs(50)[0].pageSize, 25);
  assert.strictEqual(discoveryCatalogs('nope')[0].pageSize, 25);
});

test('discoveryPath builds seasonal, airing, studio, hidden-gem and random paths', () => {
  const byId = Object.fromEntries(discoveryCatalogs(10).map((c) => [c.id, c]));

  assert.strictEqual(
    discoveryPath(byId['yomi-seasonal'], {}, 1),
    '/seasons/now?page=1&limit=10&continuing=true'
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-seasonal'], null, 1),
    '/seasons/now?page=1&limit=10&continuing=true'
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-seasonal'], { year: '2026', season: 'Fall' }, 2),
    '/seasons/2026/fall?page=2&limit=10&continuing=true'
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-seasonal'], { year: 2026, season: 'WINTER' }, '3'),
    '/seasons/2026/winter?page=3&limit=10&continuing=true'
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-airing-today'], {}, 1, new Date('2026-12-18T12:00:00Z')),
    '/schedules?filter=friday&page=1&limit=10'
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-studio'], { studio: '1' }, 1),
    '/producers/1/anime?page=1&limit=10&order_by=members&sort=desc'
  );
  assert.match(
    discoveryPath(byId['yomi-studio'], { studio: String(Number.MAX_SAFE_INTEGER) }, 1),
    /^\/producers\/9007199254740991\/anime\?page=1&limit=10/
  );
  assert.match(
    discoveryPath(byId['yomi-hidden-gems'], {}, Number.MAX_SAFE_INTEGER),
    /page=9007199254740991&limit=10$/
  );
  assert.strictEqual(
    discoveryPath(byId['yomi-hidden-gems'], {}, 1),
    '/anime?order_by=members&sort=asc&min_score=8&page=1&limit=10'
  );
});

test('discoveryPath uses the UTC weekday for airing today', () => {
  const airing = discoveryCatalogs(5).find((c) => c.id === 'yomi-airing-today');
  assert.strictEqual(
    discoveryPath(airing, {}, 1, new Date('2026-12-18T00:00:00Z')),
    '/schedules?filter=friday&page=1&limit=5'
  );
  assert.strictEqual(
    discoveryPath(airing, {}, 1, new Date('2026-12-18T23:59:59Z')),
    '/schedules?filter=friday&page=1&limit=5'
  );
  assert.strictEqual(
    discoveryPath(airing, {}, 1, new Date('2026-12-19T00:00:00Z')),
    '/schedules?filter=saturday&page=1&limit=5'
  );
});

test('discoveryPath randomizes the first Top Anime page per UTC day and keeps skip consistent', () => {
  const random = discoveryCatalogs(10).find((c) => c.id === 'yomi-random');
  const pageOf = (path) => Number(new URL(path, 'http://x').searchParams.get('page'));
  const day = new Date('2026-12-18T05:00:00Z');
  const sameDay = new Date('2026-12-18T23:59:59Z');
  const nextDay = new Date('2026-12-19T05:00:00Z');

  const first = discoveryPath(random, {}, 1, day);
  assert.match(first, /^\/top\/anime\?page=\d+&limit=10$/);
  assert.strictEqual(pageOf(discoveryPath(random, {}, 1, sameDay)), pageOf(first));
  assert.notStrictEqual(pageOf(discoveryPath(random, {}, 1, nextDay)), pageOf(first));

  const pages = [1, 2, 3].map((p) => pageOf(discoveryPath(random, {}, p, day)));
  assert.strictEqual((pages[1] - pages[0] + 500) % 500, 137);
  assert.strictEqual((pages[2] - pages[1] + 500) % 500, 137);

  const allPages = new Set();
  for (let p = 1; p <= 500; p++) allPages.add(pageOf(discoveryPath(random, {}, p, day)));
  assert.strictEqual(allPages.size, 500, 'every Top Anime page is used once');
  assert.strictEqual(discoveryPath(random, {}, 501, day), null, 'the sequence stops after 500 pages');
});

test('discoveryPath returns null for invalid catalogs, extras or pages', () => {
  const byId = Object.fromEntries(discoveryCatalogs().map((c) => [c.id, c]));
  const cases = [
    [null, {}, 1],
    [{ id: 'nope' }, {}, 1],
    [byId['yomi-seasonal'], { year: '2026' }, 1],
    [byId['yomi-seasonal'], { season: 'fall' }, 1],
    [byId['yomi-seasonal'], { year: '1900', season: 'fall' }, 1],
    [byId['yomi-seasonal'], { year: '2026', season: 'monsoon' }, 1],
    [byId['yomi-seasonal'], { year: '2026', season: 'fall' }, 0],
    [byId['yomi-seasonal'], { year: '2026', season: 'fall' }, '1.5'],
    [byId['yomi-seasonal'], [], 1],
    [byId['yomi-studio'], {}, 1],
    [byId['yomi-studio'], { studio: '12abc' }, 1],
    [byId['yomi-studio'], { studio: '0' }, 1],
    [byId['yomi-hidden-gems'], {}, -1],
    [byId['yomi-random'], {}, null],
    [byId['yomi-random'], {}, 1, new Date('invalid')],
    [byId['yomi-studio'], { studio: Number.MAX_SAFE_INTEGER + 1 }, 1],
    [byId['yomi-studio'], { studio: '9007199254740992' }, 1],
    [byId['yomi-studio'], { studio: '9'.repeat(400) }, 1],
    [byId['yomi-hidden-gems'], {}, Number.MAX_SAFE_INTEGER + 1],
    [byId['yomi-hidden-gems'], {}, '9'.repeat(400)],
    [byId['yomi-hidden-gems'], {}, Number.POSITIVE_INFINITY],
  ];
  for (const [catalog, extras, page, now] of cases) {
    assert.strictEqual(discoveryPath(catalog, extras, page, now), null);
  }
});

// --- manifest route: settings resolution -> pure helper ---------------------

// Isolated settings fixture: no database, no files. Mirrors the store contract
// (stored value, then the env fallback, then the default).
function settingsFixture(initial = {}) {
  const stored = { ...initial };
  const calls = [];
  return {
    stored,
    calls,
    resolve(name, fallback) {
      calls.push({ name, fallback });
      if (Object.prototype.hasOwnProperty.call(stored, name) && stored[name]) {
        return { value: stored[name], source: 'stored' };
      }
      if (fallback) return { value: fallback, source: 'env' };
      return { value: undefined, source: 'default' };
    },
  };
}

async function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function requestManifest(port, pathname = '/manifest.json') {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

function requestRaw(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: body }));
    });
    req.on('error', reject);
  });
}

async function withManifestRoute(settings, fn, options = {}) {
  const app = express();
  const handler = (_req, res) => res.status(404).end();
  app.use(addonRoutes({ manifest: BASE, state: {}, handler, settings, ...options }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    return await fn(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the manifest route resolves yomi:publicUrl on every request, env fallback first', () =>
  withEnv('YOMI_PUBLIC_URL', 'https://env.example/yomi', async () => {
    const settings = settingsFixture();
    await withManifestRoute(settings, async (port) => {
      let res = await requestManifest(port);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.logo, 'https://env.example/yomi/yomi-logo.svg');
      assert.strictEqual(res.body.background, 'https://env.example/yomi/yomi-banner.svg');

      settings.stored['yomi:publicUrl'] = 'https://stored.example/yomi///';
      res = await requestManifest(port);
      assert.strictEqual(res.body.logo, 'https://stored.example/yomi/yomi-logo.svg');
      assert.strictEqual(res.body.background, 'https://stored.example/yomi/yomi-banner.svg');

      assert.deepStrictEqual(
        settings.calls,
        [
          { name: 'yomi:publicUrl', fallback: 'https://env.example/yomi' },
          { name: 'yomi:publicUrl', fallback: 'https://env.example/yomi' },
        ],
        'the setting is read at call time with the env value as fallback'
      );
    });
  }));

test('the manifest route falls back to the request origin without a stored or env value', () =>
  withEnv('YOMI_PUBLIC_URL', undefined, async () => {
    const settings = settingsFixture();
    await withManifestRoute(settings, async (port) => {
      const res = await requestManifest(port);
      assert.strictEqual(res.body.logo, 'http://127.0.0.1:' + port + '/yomi-logo.svg');
      assert.strictEqual(res.body.background, 'http://127.0.0.1:' + port + '/yomi-banner.svg');
      assert.deepStrictEqual(settings.calls, [{ name: 'yomi:publicUrl', fallback: '' }]);
    });
  }));

test('the manifest route rejects credential, query and fragment values from the store', () =>
  withEnv('YOMI_PUBLIC_URL', undefined, async () => {
    const settings = settingsFixture({ 'yomi:publicUrl': 'https://user:secret@stored.example/yomi?token=1#f' });
    await withManifestRoute(settings, async (port) => {
      const res = await requestManifest(port);
      assert.strictEqual(res.body.logo, 'http://127.0.0.1:' + port + '/yomi-logo.svg');
      const serialized = JSON.stringify(res.body);
      assert.ok(!serialized.includes('secret'));
      assert.ok(!serialized.includes('stored.example'));
    });
  }));

test('the manifest route falls back to the env value when the settings store is unavailable', () =>
  withEnv('YOMI_PUBLIC_URL', 'https://env.example/yomi', async () => {
    const settings = {
      resolve() {
        throw new Error('database locked');
      },
    };
    await withManifestRoute(settings, async (port) => {
      const res = await requestManifest(port);
      assert.strictEqual(res.body.logo, 'https://env.example/yomi/yomi-logo.svg');
    });
  }));


// --- account catalogs and the configure catalog list ------------------------

const ACCOUNT_HANDLE = 'ya_' + 'a'.repeat(24);
const ACCOUNT_IDS = ['yomi-acct-watching', 'yomi-acct-plan', 'yomi-acct-completed', 'yomi-acct-hold', 'yomi-acct-dropped'];
const ACCOUNT_PREFS = {
  catalogs: ['yomi-popular', 'yomi-acct-watching'],
  sfw: false,
  language: 'english',
  pageSize: 25,
  idPreference: 'mal',
  account: ACCOUNT_HANDLE,
};
const tokenFor = (value) => 'y1-' + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

test('buildManifest exposes account rows only when the selection allows them', () => {
  const accountRows = [{ id: 'yomi-acct-watching', name: 'Watching', type: 'anime', extra: [{ name: 'skip' }] }];
  const ids = (preferences) =>
    buildManifest(BASE, makeReq(), preferences, null, { accountCatalogs: accountRows }).catalogs.map((c) => c.id);

  const ordered = ['yomi-acct-watching', 'anilist-trending', 'yomi-popular'];
  assert.deepStrictEqual(ids({ catalogs: ordered }), ordered);
  assert.ok(ids(null).includes('yomi-acct-watching'), 'no selection means every row');
  assert.deepStrictEqual(ids({ catalogs: ['yomi-popular'] }), ['yomi-popular'], 'an unselected account row is filtered out');
  assert.deepStrictEqual(ids({ catalogs: ['yomi-acct-watching'] }), ['yomi-acct-watching']);
  assert.deepStrictEqual(ids({ catalogs: [] }), []);
});

test('the manifest route exposes account catalogs only for a linked account', async () => {
  const token = tokenFor(ACCOUNT_PREFS);
  const cases = [
    ['linked', { status: 'linked' }, true],
    ['pending', { status: 'pending' }, false],
    ['expired', { status: 'expired' }, false],
    ['errored', { status: 'error' }, false],
    ['missing', null, false],
  ];
  for (const [label, account, expected] of cases) {
    const seen = [];
    const accountStore = {
      get(handle) {
        seen.push(handle);
        return account;
      },
    };
    await withManifestRoute(settingsFixture(), async (port) => {
      const res = await requestManifest(port, `/${token}/manifest.json`);
      assert.strictEqual(res.status, 200, label);
      const has = res.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-'));
      assert.strictEqual(has, expected, label);
      assert.deepStrictEqual(seen, [ACCOUNT_HANDLE], label);
    }, { accountStore });
  }
});

test('a token without an account never queries the account store', async () => {
  const token = tokenFor({ ...ACCOUNT_PREFS, account: undefined });
  let calls = 0;
  const accountStore = {
    get() {
      calls += 1;
      return { status: 'linked' };
    },
  };
  await withManifestRoute(settingsFixture(), async (port) => {
    const res = await requestManifest(port, `/${token}/manifest.json`);
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));
    assert.strictEqual(calls, 0);
  }, { accountStore });
});

test('an account store failure never breaks the manifest', async () => {
  const token = tokenFor(ACCOUNT_PREFS);
  await withManifestRoute(settingsFixture(), async (port) => {
    const res = await requestManifest(port, `/${token}/manifest.json`);
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));
  }, { accountStore: { get() { throw new Error('database locked'); } } });
});

test('the configure catalog list is the full token-scoped list', async () => {
  const token = tokenFor(ACCOUNT_PREFS);
  await withManifestRoute(settingsFixture(), async (port) => {
    let res = await requestManifest(port, '/configure/catalogs.json');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(
      res.body.catalogs.map((catalog) => catalog.id).sort(),
      BASE.catalogs.map((catalog) => catalog.id).sort(),
      'no token: the plain list without account rows'
    );
    assert.match(String(res.headers['cache-control']), /no-store/);

    res = await requestManifest(port, `/${token}/configure/catalogs.json`);
    assert.strictEqual(res.status, 200);
    const ids = res.body.catalogs.map((catalog) => catalog.id);
    for (const catalog of BASE.catalogs) {
      assert.ok(ids.includes(catalog.id), `${catalog.id} stays listed even when the token does not select it`);
    }
    for (const id of ACCOUNT_IDS) assert.ok(ids.includes(id), id);
    assert.ok(ids.indexOf('yomi-acct-watching') > ids.indexOf('yomi-last-videos'), 'account rows follow base rows');
  }, { accountStore: { get: () => ({ status: 'linked' }) } });
});

test('the configure catalog list hides account rows for an unlinked account', async () => {
  const token = tokenFor(ACCOUNT_PREFS);
  await withManifestRoute(settingsFixture(), async (port) => {
    const res = await requestManifest(port, `/${token}/configure/catalogs.json`);
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.catalogs.some((catalog) => catalog.id.startsWith('yomi-acct-')));
  }, { accountStore: { get: () => ({ status: 'pending' }) } });
});

test('the configure page is served no-store with no Referer', async () => {
  await withManifestRoute(settingsFixture(), async (port) => {
    const res = await requestRaw(port, '/configure');
    assert.strictEqual(res.status, 200);
    assert.match(String(res.headers['cache-control']), /no-store/);
    assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
  });
});
