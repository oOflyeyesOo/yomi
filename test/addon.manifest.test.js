const assert = require('node:assert');
const { test } = require('node:test');
const { buildManifest, discoveryCatalogs, discoveryPath } = require('../src/addon/manifest');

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

function withPublicUrl(value, fn) {
  const previous = process.env.YOMI_PUBLIC_URL;
  if (value === undefined) delete process.env.YOMI_PUBLIC_URL;
  else process.env.YOMI_PUBLIC_URL = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.YOMI_PUBLIC_URL;
    else process.env.YOMI_PUBLIC_URL = previous;
  }
}

const build = (base = BASE, req = makeReq(), preferences = null) =>
  withPublicUrl(undefined, () => buildManifest(base, req, preferences));

test('buildManifest preserves base fields and does not mutate the base', () => {
  const base = clone(BASE);
  const snapshot = clone(BASE);
  const manifest = withPublicUrl('https://cdn.example/yomi', () => buildManifest(base, makeReq()));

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

test('buildManifest prefers YOMI_PUBLIC_URL, including a proxy path', () => {
  withPublicUrl('https://public.example/yomi///', () => {
    const manifest = buildManifest(BASE, makeReq({ host: 'internal:3000' }));
    assert.strictEqual(manifest.logo, 'https://public.example/yomi/yomi-logo.svg');
    assert.strictEqual(manifest.background, 'https://public.example/yomi/yomi-banner.svg');
  });
});

test('buildManifest ignores invalid YOMI_PUBLIC_URL values and falls back to the request', () => {
  const invalid = [
    'javascript:alert(1)',
    'ftp://example.com/yomi',
    'https://user:pass@example.com/yomi',
    'https://example.com/yomi?x=1',
    'https://example.com/yomi#fragment',
    'not a url',
  ];
  for (const value of invalid) {
    withPublicUrl(value, () => {
      const manifest = buildManifest(BASE, makeReq({ protocol: 'http', host: 'localhost:3000' }));
      assert.strictEqual(manifest.logo, 'http://localhost:3000/yomi-logo.svg', value);
    });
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
