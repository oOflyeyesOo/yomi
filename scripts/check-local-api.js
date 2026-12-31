'use strict';

// Exercise an already running Yomi without accepting remote hosts or redirects.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const base = new URL(process.argv[2] || 'http://127.0.0.1:3000');
assert.ok(base.protocol === 'http:' && /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/.test(base.hostname)
  && !base.username && !base.password && base.href === base.origin + '/', 'Use a loopback HTTP origin');

const cases = [
  '', 'openapi.json', 'anime', 'mappings/{kind}/{value}', 'genres/anime',
  'producers', 'random/anime', 'recommendations/anime', 'schedules', 'schedules/{filter}',
  'seasons', 'seasons/now', 'seasons/upcoming', 'seasons/{year}/{season}',
  'top/anime', 'top/characters', 'top/people',
  ...['', '/anime', '/similar', '/full'].map(s => 'producers/{id}' + s),
  ...['', '/anime', '/manga', '/full', '/pictures', '/voices'].map(s => 'characters/{id}' + s),
  ...['', 'characters', 'episodes', 'episodes/{episode}', 'external', 'forum', 'full',
    'mappings', 'moreinfo', 'news', 'pictures', 'recommendations', 'relations', 'reviews',
    'staff', 'statistics', 'streaming', 'themes', 'userupdates', 'videos', 'videos/episodes']
    .map(s => 'anime/{id}' + (s ? '/' + s : '')),
].map(s => '/v4' + (s ? '/' + s : ''));

async function read(path, status = 200, headers = {}) {
  const r = await fetch(base.origin + path, {
    // Prevent fetch from adding Cache-Control: no-cache to If-None-Match.
    cache: status === 304 ? 'force-cache' : 'default',
    headers, redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  assert.equal(r.status, status, path + ' HTTP ' + r.status + ' (expected ' + status + ')');
  if (status === 304) return assert.equal(await r.text(), '');
  const body = await r.json();
  if (status >= 400) {
    if (path.startsWith('/v4/mappings/')) assert.ok(body.error);
    else assert.ok(body.status === status && body.message && body.type);
  }
  return { body, headers: r.headers };
}

async function run() {
  const spec = (await read('/v4/openapi.json')).body;
  assert.deepEqual(Object.keys(spec.paths).filter(k => spec.paths[k].get).sort(), [...cases].sort());
  let passed = 0;
  for (const route of cases) {
    const path = route.replace('{id}', route.startsWith('/v4/producers/') ? '14' : '1')
      .replace('{episode}', '1').replace('{year}/{season}', '2023/fall')
      .replace('{filter}', 'monday').replace('{kind}/{value}', 'mal/1')
      + (route === '/v4/anime' ? '?q=Cowboy%20Bebop&limit=5' : '');
    try {
      const { body, headers } = await read(path);
      const d = body.data;
      if (route === '/v4') assert.equal(body.name, 'Yomi');
      else if (route === '/v4/openapi.json') assert.ok(body.openapi && body.paths);
      else assert.ok(d && typeof d === 'object', 'Missing data');
      if (['/v4/anime/1/episodes', '/v4/anime/1/characters', '/v4/anime/1/staff',
        '/v4/genres/anime', '/v4/seasons', '/v4/producers', '/v4/producers/14/anime',
        '/v4/top/anime', '/v4/top/characters', '/v4/top/people'].includes(path)) {
        assert.ok(Array.isArray(d) && d.length, 'Expected a populated list');
      }
      if (path.endsWith('/mappings') || path.includes('/mappings/')) assert.equal(d.malId, 1);
      if (['/v4/anime/1', '/v4/anime/1/full', '/v4/characters/1'].includes(path)) assert.equal(d.mal_id, 1);
      if (route === '/v4/anime') assert.ok(d.some(a => a.mal_id === 1));
      if (route === '/v4/random/anime') {
        assert.ok(d.mal_id && d.title);
        assert.match(headers.get('cache-control'), /no-store/);
      }
      if (path === '/v4/anime/1') {
        const etag = headers.get('etag');
        assert.ok(etag);
        await read(path, 304, { 'If-None-Match': etag });
      }
      console.log('OK', route, Array.isArray(d) ? d.length : '');
      passed++;
    } catch (error) {
      console.error('FAIL', route, error.message);
      process.exitCode = 1;
    }
    await delay(300);
  }
  console.log(passed + '/' + cases.length + ' local GET routes passed');
  const pages = [];
  for (const page of [1, 2]) {
    const { body } = await read('/v4/top/anime?limit=5&page=' + page);
    assert.equal(body.pagination.current_page, page);
    assert.equal(body.data.length, 5);
    pages.push(...body.data.map(a => a.mal_id));
  }
  assert.equal(new Set(pages).size, 10);
  for (const path of ['/anime?q=ab', '/anime/0', '/seasons/1800/fall', '/top/anime?limit=26',
    '/schedules/invalid', '/mappings/mal/1?include=invalid']) await read('/v4' + path, 400);
  const credits = (await read('/v4/anime/1/characters?include=staff')).body;
  assert.ok(credits.data.length && credits.staff.length);
  const mapping = await read('/v4/mappings/mal/1?include=episodes');
  assert.ok(Object.hasOwn(mapping.body.data, 'episodes'));
  assert.match(mapping.headers.get('cache-control'), /no-store/);
  console.log('Pagination, combined credits, mapping options and six validation cases passed');
  if (process.argv.includes('--catalogs')) await checkCatalogs();
}

async function checkCatalogs() {
  const { catalogs } = (await read('/manifest.json')).body;
  const builtins = catalogs.filter(c => /^(yomi-|anilist-)/.test(c.id) && !/^yomi-(acct|custom)-/.test(c.id));
  assert.ok(builtins.length);
  for (const c of builtins) {
    const extra = c.id === 'yomi-last-videos' ? '/lastVideosIds=mal:1:1,mal:1:2,mal:5114:1'
      : c.id === 'yomi-studio' ? '/studio=14'
      : c.extra?.some(e => e.name === 'search') ? '/search=Naruto' : '';
    const { body: { metas }, headers } = await read('/catalog/' + c.type + '/' + c.id + extra + '.json');
    assert.ok(Array.isArray(metas) && metas.every(m => m.name && m.id && m.type), c.id);
    assert.equal(new Set(metas.map(m => m.id)).size, metas.length, c.id + ' repeats a card');
    if (c.id === 'yomi-last-videos') assert.match(headers.get('cache-control'), /private, no-store/);
    console.log(metas.length ? 'OK' : 'EMPTY', c.id, metas.length);
    await delay(500);
  }
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
