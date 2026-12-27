const http = require('node:http');
const assert = require('node:assert');

// Strict pagination params: non-integer or out-of-range page/limit must be
// a 400 BadRequestException (Jikan v4 behaviour), never silently clamped.
// Also pins the recommendations pagination.items shape, the optional
// final-chunk fallback, the beyond-end probe and the sfw filtered view.
function topRow(rank) {
  return `<tr class="ranking-list">
    <td class="rank ac"><span>${rank}</span></td>
    <td class="title al va-t word-break">
      <a class="hoverinfo_trigger" href="https://myanimelist.net/anime/${rank}/Title_${rank}">
        <img data-src="https://cdn.myanimelist.net/images/anime/${rank}.jpg">
      </a>
      <h3 class="anime_ranking_h3"><a href="https://myanimelist.net/anime/${rank}/Title_${rank}">Title ${rank}</a></h3>
      <div class="information di-ib">TV (12 eps)<br>Jan 2020 - Mar 2020<br>1,000 members</div>
    </td>
    <td class="score al ac"><span class="score-label">8.00</span></td>
  </tr>`;
}

// Ordered search results in MAL's 50-row pages, numbered 1..total.
function searchRow(n, rating = 'G') {
  return `<tr>
    <td class="borderClass"><div class="picSurround"><a href="https://myanimelist.net/anime/${n}/Result_${n}"><img src="data:image/gif;base64,R0" data-src="https://cdn.myanimelist.net/images/anime/${n}.jpg"></a></div></td>
    <td class="borderClass">
      <a href="https://myanimelist.net/anime/${n}/Result_${n}"><strong>Result ${n}</strong></a>
      <div class="pt4">Synopsis ${n}.</div>
    </td>
    <td class="borderClass ac">TV</td>
    <td class="borderClass ac">12</td>
    <td class="borderClass ac">8.00</td>
    <td class="borderClass ac">01-01-20</td>
    <td class="borderClass ac">03-01-20</td>
    <td class="borderClass ac">10,000</td>
    <td class="borderClass ac">${rating}</td>
  </tr>`;
}

function searchPageHtml(show, {
  total = 57,
  includePagination = true,
  lastPage = Math.ceil(total / 50),
  ratingFor = () => 'G',
} = {}) {
  const start = Number.parseInt(show, 10) || 0;
  const rows = Array.from({ length: total }, (_, i) => i + 1)
    .slice(start, start + 50)
    .map((n) => searchRow(n, ratingFor(n)))
    .join('');
  const tail = lastPage > 2 ? ` ... ${lastPage}` : '';
  const header = !includePagination
    ? ''
    : start === 0
      ? `<div class="normal_header"><div><div><span>Pages: [1]${lastPage > 1 ? ' 2' : ''}${tail}</span></div></div></div>`
      : `<div class="normal_header"><div><div><span>Pages: 1 [2]${tail}</span></div></div></div>`;
  return `<html><body>${header}<div class="js-categories-seasonal"><table><tr><td>header</td></tr>${rows}</table></div></body></html>`;
}

// Per-query MAL fixtures. Sfw marks raw rows 5, 6 (lowercase rx) and 55 as Rx;
// SfwLarge is a 24-page corpus so the sfw estimate path stays bounded.
const SEARCH_FIXTURES = {
  ExactHundred: { total: 100 },
  ExactHundredProbe: { total: 100, paginateAll: true },
  KnownProbe: { total: 100, paginateAll: true },
  Sfw: { total: 57, ratingFor: (n) => (n === 5 ? 'Rx' : n === 6 ? 'rx' : n === 55 ? 'Rx' : 'G') },
  SfwAllRx: { total: 57, ratingFor: () => 'Rx' },
  SfwLarge: { total: 1200, ratingFor: (n) => (n % 7 === 0 ? 'Rx' : 'G') },
  SfwCold: { total: 1051 },
};

const RECS_HTML = `
<html><body>
<div id="horiznav_nav"><div><span>[1] 2 3</span></div></div>
<div id="content">
<div class="spaceit borderClass">
  <table><tr>
    <td><a href="https://myanimelist.net/anime/31240/Re_Zero"><img data-src="https://cdn.myanimelist.net/images/anime/11/79410.webp"></a>
        <a href="https://myanimelist.net/anime/31240/Re_Zero"><strong>Re:Zero</strong></a></td>
    <td><a href="https://myanimelist.net/anime/9253/Steins_Gate"><img data-src="https://cdn.myanimelist.net/images/anime/5/73199.webp"></a>
        <a href="https://myanimelist.net/anime/9253/Steins_Gate"><strong>Steins;Gate</strong></a></td>
  </tr></table>
  <div class="recommendations-user-recs-text">Both are great.</div>
  <div class="lightLink">Anime rec by <a href="/profile/someuser">someuser</a> - Nov 2, 2021</div>
</div>
</div>
</body></html>`;

const PRODUCERS_LIST_HTML = `<html><body>
  <a class="genre-name-link" href="/anime/producer/1/Studio_One">Studio One (300)</a>
  <a class="genre-name-link" href="/anime/producer/2/Studio_Two">Studio Two (200)</a>
</body></html>`;

const producerPageHtml = (id, slug, name) => `<html><head>
  <meta property="og:url" content="https://myanimelist.net/anime/producer/${id}/${slug}">
  <title>${name}</title></head><body>
  <h1 class="title-name">${name}</h1>
</body></html>`;
const PRODUCER_PAGES = {
  '/anime/producer/1': producerPageHtml(1, 'Studio_One', 'Studio One'),
  '/anime/producer/2': producerPageHtml(2, 'Studio_Two', 'Studio Two'),
};

const animeRequests = [];
const producerRequests = [];
const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/topanime.php') {
    const rows = Array.from({ length: 25 }, (_, i) => topRow(i + 1)).join('');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<table><tbody>${rows}</tbody></table><div class="pagination"><a>1</a></div>`);
  }
  if (url.pathname === '/recommendations.php') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(RECS_HTML);
  }
  if (url.pathname === '/anime.php') {
    animeRequests.push(url.search);
    const q = url.searchParams.get('q');
    const start = Number.parseInt(url.searchParams.get('show'), 10) || 0;
    // Upstream failure on one specific chunk, for the probe/required tests.
    if ((q === 'ProbeFail' || q === 'ReqFail') && start === 50) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('upstream failure');
    }
    const spec = SEARCH_FIXTURES[q] || { total: 57 };
    const includePagination = spec.paginateAll
      ? true
      : q !== 'NoHeader' && !(q === 'ExactHundred' && start > 0);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(searchPageHtml(url.searchParams.get('show'), { ...spec, includePagination }));
  }
  if (url.pathname === '/anime/producer') {
    producerRequests.push(url.pathname);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(PRODUCERS_LIST_HTML);
  }
  if (PRODUCER_PAGES[url.pathname]) {
    producerRequests.push(url.pathname);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(PRODUCER_PAGES[url.pathname]);
  }
  res.writeHead(404);
  res.end('not found');
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = ':memory:';
  process.env.CACHE_STALE_GRACE_MS = '0';

  const app = require('../src/server');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, body: await res.json() };
  };
  const shows = () => animeRequests.map((qs) => new URLSearchParams(qs).get('show') ?? '0');
  const expect400 = async (p) => {
    const r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400, got ${r.status}`);
    assert.strictEqual(r.body.type, 'BadRequestException', `${p} error type`);
    assert.strictEqual(r.body.status, 400, `${p} error status field`);
  };

  // /top/anime - page/limit strict (limit max 25)
  for (const p of [
    '/top/anime?page=abc', '/top/anime?page=0', '/top/anime?page=-1',
    '/top/anime?page=1.5', '/top/anime?limit=0', '/top/anime?limit=-3',
    '/top/anime?limit=26', '/top/anime?limit=abc', '/top/anime?limit=2.5',
  ]) await expect400(p);
  let r = await get('/top/anime?page=1&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 5);
  r = await get('/top/anime');
  assert.strictEqual(r.status, 200, 'defaults still work');
  assert.strictEqual(r.body.pagination.current_page, 1);

  // /anime search - page/limit strict (limit max 50)
  for (const p of [
    '/anime?q=Cowboy&page=abc', '/anime?q=Cowboy&page=0',
    '/anime?q=Cowboy&limit=0', '/anime?q=Cowboy&limit=51', '/anime?q=Cowboy&limit=abc',
  ]) await expect400(p);
  r = await get('/anime?q=Cowboy&page=1&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.pagination.items.per_page, 10);

  // /anime search - client pages straddling MAL's 50-row chunks stay contiguous
  r = await get('/anime?q=Result&page=2&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 10);
  assert.strictEqual(r.body.data[0].mal_id, 11, 'page 2 at limit 10 starts at result 11');
  assert.strictEqual(r.body.data[9].mal_id, 20);
  assert.strictEqual(r.body.pagination.has_next_page, true);

  r = await get('/anime?q=Result&page=2&limit=30');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 27, 'page 2 at limit 30 returns results 31-57');
  assert.strictEqual(r.body.data[0].mal_id, 31);
  assert.strictEqual(r.body.data[r.body.data.length - 1].mal_id, 57);
  assert.strictEqual(r.body.pagination.last_visible_page, 2);
  assert.strictEqual(r.body.pagination.has_next_page, false, 'short final page stops pagination');

  // Missing pagination span must not make a full 50-row chunk look final.
  r = await get('/anime?q=NoHeader&page=2&limit=30');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 27, 'missing header must not truncate a straddling page');
  assert.strictEqual(r.body.data[0].mal_id, 31);
  assert.strictEqual(r.body.data[r.body.data.length - 1].mal_id, 57);
  assert.strictEqual(r.body.pagination.has_next_page, false);

  // A missing header on the final full chunk must not downgrade a known page bound.
  r = await get('/anime?q=ExactHundred&page=1&limit=25');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 25);
  assert.strictEqual(r.body.pagination.last_visible_page, 4, 'known 2-page bound must survive missing final header');
  assert.strictEqual(r.body.pagination.has_next_page, true);

  // Observed nonempty chunk at offset 50 establishes a 100-row lower bound.
  r = await get('/anime?q=ExactHundred&page=3&limit=25');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 25);
  assert.strictEqual(r.body.data[0].mal_id, 51);
  assert.strictEqual(r.body.pagination.current_page, 3);
  assert.strictEqual(r.body.pagination.last_visible_page, 4);
  assert.strictEqual(r.body.pagination.has_next_page, true);

  // Optional final-chunk lookup failure must not fail an assembled page.
  animeRequests.length = 0;
  r = await get('/anime?q=ProbeFail&page=1&limit=10');
  assert.strictEqual(r.status, 200, 'optional final-chunk failure must not fail the page');
  assert.strictEqual(r.body.data.length, 10);
  assert.strictEqual(r.body.data[0].mal_id, 1);
  assert.strictEqual(r.body.data[9].mal_id, 10);
  assert.strictEqual(r.body.pagination.last_visible_page, 10, 'falls back to the page-bound estimate');
  assert.strictEqual(r.body.pagination.has_next_page, true);
  assert.deepStrictEqual(shows(), ['0', '50'], 'the failed probe is attempted once');

  // Required chunk failures still propagate as an upstream error.
  r = await get('/anime?q=ReqFail&page=2&limit=30');
  assert.strictEqual(r.status, 503, 'required chunk failure must surface');
  assert.strictEqual(r.body.type, 'BadResponseException');

  // A page past the end probes the known earlier last chunk for an exact bound.
  animeRequests.length = 0;
  r = await get('/anime?q=Beyond&page=12&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 0, 'a page past the end is empty');
  assert.strictEqual(r.body.pagination.current_page, 12);
  assert.strictEqual(r.body.pagination.last_visible_page, 6, '57 results at limit 10 end on page 6');
  assert.strictEqual(r.body.pagination.has_next_page, false);
  assert.deepStrictEqual(shows(), ['100', '50'], 'beyond-end chunk then the known last chunk, each once');

  // A probe must reuse an already fetched chunk instead of refetching it.
  animeRequests.length = 0;
  r = await get('/anime?q=KnownProbe&page=3&limit=25');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data[0].mal_id, 51);
  assert.strictEqual(r.body.pagination.last_visible_page, 4);
  assert.deepStrictEqual(shows(), ['50'], 'an already seen chunk is never refetched');

  // sfw=true paginates the filtered view: no repeats, no skips, exact total.
  const sfwIds = [];
  for (let p = 1; p <= 6; p += 1) {
    r = await get(`/anime?q=Sfw&sfw=true&page=${p}&limit=10`);
    assert.strictEqual(r.status, 200, `sfw page ${p}`);
    if (p === 1) {
      assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), [1, 2, 3, 4, 7, 8, 9, 10, 11, 12]);
      assert.strictEqual(r.body.pagination.last_visible_page, 6, 'exact filtered total for a small corpus');
    }
    if (p === 5) {
      assert.strictEqual(r.body.data[0].mal_id, 43);
      assert.strictEqual(r.body.data[9].mal_id, 52, 'page 5 crosses MAL 50-row chunk boundary');
    }
    if (p === 6) {
      assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), [53, 54, 56, 57]);
      assert.strictEqual(r.body.pagination.last_visible_page, 6);
      assert.strictEqual(r.body.pagination.has_next_page, false);
    }
    sfwIds.push(...r.body.data.map((e) => e.mal_id));
  }
  const expectedSfw = Array.from({ length: 57 }, (_, i) => i + 1).filter((n) => n !== 5 && n !== 6 && n !== 55);
  assert.deepStrictEqual(sfwIds, expectedSfw, 'sfw pages must be contiguous and complete');

  // An all-Rx corpus must stop at the end, not crawl for safe rows.
  animeRequests.length = 0;
  r = await get('/anime?q=SfwAllRx&sfw=true&page=1&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 0, 'an all-Rx search has no safe rows');
  assert.strictEqual(r.body.pagination.last_visible_page, 1);
  assert.strictEqual(r.body.pagination.has_next_page, false);
  assert.ok(animeRequests.length <= 3, `bounded upstream work, got ${animeRequests.length}`);

  // A large corpus is estimated from the page bound, never crawled.
  animeRequests.length = 0;
  r = await get('/anime?q=SfwLarge&sfw=true&page=1&limit=10');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), [1, 2, 3, 4, 5, 6, 8, 9, 10, 11]);
  assert.strictEqual(r.body.pagination.last_visible_page, 120, 'estimate from the page bound');
  assert.strictEqual(r.body.pagination.has_next_page, true);
  assert.strictEqual(animeRequests.length, 1, 'one chunk is enough for sfw page 1');

  r = await get('/anime?q=SfwLarge&sfw=true&page=60&limit=10');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), [689, 690, 691, 692, 694, 695, 696, 697, 698, 699]);
  assert.strictEqual(r.body.pagination.has_next_page, true);

  r = await get('/anime?q=NoHeader&sfw=true&page=1&limit=50');
  assert.strictEqual(r.body.pagination.last_visible_page, 2);
  assert.strictEqual(r.body.pagination.has_next_page, true);

  // A cold scan must make bounded progress, not return a fake empty page.
  animeRequests.length = 0;
  const deep = '/anime?q=SfwCold&sfw=true&page=22&limit=50';
  r = await get(deep);
  assert.strictEqual(r.status, 503);
  assert.match(r.body.message, /retry/i);
  assert.strictEqual(animeRequests.length, 20);
  r = await get(deep);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), [1051]);
  assert.strictEqual(r.body.pagination.has_next_page, false);
  assert.strictEqual(animeRequests.length, 22, 'retry reuses the first 20 chunks');

  // Mixed include/exclude genres must be rejected, not silently drop exclusions.
  for (const p of [
    '/anime?q=Cowboy&genres=1&genres_exclude=2',
    '/anime?q=Cowboy&genres_exclude=2&genres=1',
  ]) await expect400(p);

  // Whitespace-only ids parse to empty: the non-empty parsed mode must still apply.
  animeRequests.length = 0;
  r = await get('/anime?q=GenreWhitespace&genres=%20&genres_exclude=2&limit=10');
  assert.strictEqual(r.status, 200);
  assert.ok(animeRequests.length > 0, 'expected an upstream search fetch');
  for (const qs of animeRequests) {
    const params = new URLSearchParams(qs);
    assert.strictEqual(params.get('gx'), '1', 'exclusion flag must reach MAL');
    assert.deepStrictEqual(params.getAll('genre[]'), ['2'], 'excluded genre id must reach MAL');
  }

  animeRequests.length = 0;
  r = await get('/anime?q=GenreWhitespaceInclude&genres=1&genres_exclude=%20&limit=10');
  assert.strictEqual(r.status, 200);
  assert.ok(animeRequests.length > 0, 'expected an upstream search fetch');
  for (const qs of animeRequests) {
    const params = new URLSearchParams(qs);
    assert.strictEqual(params.get('gx'), null, 'include mode must not set the exclusion flag');
    assert.deepStrictEqual(params.getAll('genre[]'), ['1'], 'included genre id must reach MAL');
  }

  // /recommendations/anime - page strict + items shape present
  for (const p of ['/recommendations/anime?page=abc', '/recommendations/anime?page=0', '/recommendations/anime?page=-2']) {
    await expect400(p);
  }
  r = await get('/recommendations/anime?page=1');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 1);
  assert.deepStrictEqual(r.body.pagination.items, { count: 1, total: null, per_page: 100 });
  assert.strictEqual(r.body.pagination.current_page, 1);
  assert.strictEqual(r.body.pagination.last_visible_page, 3);

  for (const year of ['2026abc', '2026.5', '2026e2', '02026']) {
    await expect400('/seasons/' + year + '/summer');
    await expect400('/producers?founded_from=' + year);
    await expect400('/producers?founded_to=' + year);
  }

  // Pages have a global cap: every distinct page value would otherwise mint
  // its own permanent cache row (and upstream fetch). 501 is a 400, 500 works.
  for (const p of [
    '/top/anime?page=501', '/anime?q=Cowboy&page=501', '/recommendations/anime?page=501',
    '/seasons/now?page=501', '/schedules?page=501',
  ]) await expect400(p);
  r = await get('/recommendations/anime?page=500');
  assert.strictEqual(r.status, 200, 'the cap itself stays a valid page');
  assert.strictEqual(r.body.pagination.current_page, 500);

  // intParam directly: the default cap applies to `page` only, and an
  // explicit max still wins.
  const { intParam } = require('../src/lib/query');
  const q = (query) => ({ query });
  const is400 = (e) => e.status === 400 && e.type === 'BadRequestException';
  assert.strictEqual(intParam(q({ page: '500' }), 'page', { fallback: 1, min: 1 }), 500);
  assert.throws(() => intParam(q({ page: '501' }), 'page', { fallback: 1, min: 1 }), is400);
  assert.strictEqual(intParam(q({ page: '10' }), 'page', { max: 10 }), 10);
  assert.throws(() => intParam(q({ page: '11' }), 'page', { max: 10 }), is400);
  assert.strictEqual(intParam(q({ limit: '100000' }), 'limit', {}), 100000, 'other params keep their own bounds');
  // ---- /producers and /producers/:id/anime: strict page/limit ----
  // Shared page cap (500) and a strict limit (1..100): malformed or
  // out-of-range values are 400s, never silently clamped.
  for (const p of [
    '/producers?page=abc', '/producers?page=0', '/producers?page=-1', '/producers?page=1.5',
    '/producers?page=501',
    '/producers?limit=0', '/producers?limit=101', '/producers?limit=abc', '/producers?limit=2.5',
  ]) await expect400(p);
  r = await get('/producers');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.pagination.current_page, 1, 'default page');
  assert.strictEqual(r.body.pagination.items.per_page, 25, 'default limit');
  r = await get('/producers?page=500&limit=100');
  assert.strictEqual(r.status, 200, 'the page cap itself is valid');
  assert.strictEqual(r.body.pagination.current_page, 500);

  for (const p of [
    '/producers/1/anime?page=abc', '/producers/1/anime?page=0', '/producers/1/anime?page=-1',
    '/producers/1/anime?page=1.5', '/producers/1/anime?page=501',
    '/producers/1/anime?limit=0', '/producers/1/anime?limit=101', '/producers/1/anime?limit=abc',
    '/producers/1/anime?limit=2.5',
  ]) await expect400(p);
  r = await get('/producers/1/anime');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.pagination.current_page, 1, 'default page');
  assert.strictEqual(r.body.pagination.items.per_page, 25, 'default limit');
  r = await get('/producers/1/anime?page=500&limit=100');
  assert.strictEqual(r.status, 200, 'the page cap itself is valid');
  assert.strictEqual(r.body.pagination.current_page, 500);

  // Invalid values are rejected before any upstream fetch or cache write
  // (id 2 has no cached snapshot yet, so a lenient parser would fetch it).
  const db = require('../src/db');
  const cacheRows = () => db.prepare('SELECT COUNT(*) AS n FROM cache').get().n;
  const upstreamBefore = producerRequests.length;
  const rowsBefore = cacheRows();
  for (const p of [
    '/producers?page=501', '/producers?limit=nope',
    '/producers/2/anime?page=abc', '/producers/2/anime?limit=0',
  ]) await expect400(p);
  assert.strictEqual(producerRequests.length, upstreamBefore, 'no upstream fetch for invalid page/limit');
  assert.strictEqual(cacheRows(), rowsBefore, 'no cache write for invalid page/limit');

  // ---- producer ids: strict positive safe integers ----
  // parseInt would accept '12abc' as 12, '1e3' as 1 and unsafe integers past
  // 2^53; all of them must be 400s before any upstream fetch.
  const upstreamIds = producerRequests.length;
  for (const p of [
    '/producers/12abc', '/producers/1.5', '/producers/1e3', '/producers/0', '/producers/-1',
    '/producers/9007199254740993', '/producers/12abc/anime', '/producers/9007199254740993/full',
  ]) await expect400(p);
  assert.strictEqual(producerRequests.length, upstreamIds, 'no upstream fetch for invalid producer ids');
  r = await get('/producers/01');
  assert.strictEqual(r.status, 200, 'leading zeros address the same id');
  assert.strictEqual(r.body.data.mal_id, 1);

  // ---- /producers/:id/similar: strict limit (default 5, max 20) ----
  for (const p of [
    '/producers/1/similar?limit=0', '/producers/1/similar?limit=21',
    '/producers/1/similar?limit=abc', '/producers/1/similar?limit=2.5',
  ]) await expect400(p);
  const upstreamSimilar = producerRequests.length;
  await expect400('/producers/2/similar?limit=21');
  assert.strictEqual(producerRequests.length, upstreamSimilar, 'limit is validated before the lookup');
  r = await get('/producers/1/similar');
  assert.strictEqual(r.status, 200);
  r = await get('/producers/1/similar?limit=20');
  assert.strictEqual(r.status, 200, 'max limit is valid');

  server.close();
  mal.close();
  console.log('paginationStrict.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
