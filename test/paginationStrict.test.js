const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Strict pagination params: non-integer or out-of-range page/limit must be
// a 400 BadRequestException (Jikan v4 behaviour), never silently clamped.
// Also pins the recommendations pagination.items shape.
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

// 57 ordered search results in MAL's 50-row pages, numbered 1..57.
function searchRow(n) {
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
    <td class="borderClass ac">G</td>
  </tr>`;
}

function searchPageHtml(show, { total = 57, includePagination = true } = {}) {
  const start = Number.parseInt(show, 10) || 0;
  const rows = Array.from({ length: total }, (_, i) => i + 1)
    .slice(start, start + 50)
    .map(searchRow)
    .join('');
  const header = !includePagination
    ? ''
    : start === 0
      ? '<div class="normal_header"><div><div><span>Pages: [1] 2</span></div></div></div>'
      : '<div class="normal_header"><div><div><span>Pages: 1 [2]</span></div></div></div>';
  return `<html><body>${header}<div class="js-categories-seasonal"><table><tr><td>header</td></tr>${rows}</table></div></body></html>`;
}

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

const animeRequests = [];
const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (url.pathname === '/topanime.php') {
    const rows = Array.from({ length: 25 }, (_, i) => topRow(i + 1)).join('');
    return res.end(`<table><tbody>${rows}</tbody></table><div class="pagination"><a>1</a></div>`);
  }
  if (url.pathname === '/recommendations.php') return res.end(RECS_HTML);
  if (url.pathname === '/anime.php') {
    animeRequests.push(url.search);
    const q = url.searchParams.get('q');
    const show = url.searchParams.get('show');
    const start = Number.parseInt(show, 10) || 0;
    const includePagination = q !== 'NoHeader' && !(q === 'ExactHundred' && start > 0);
    const total = q === 'ExactHundred' ? 100 : 57;
    return res.end(searchPageHtml(show, { total, includePagination }));
  }
  res.writeHead(404);
  res.end('not found');
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-pagination-strict-${Date.now()}.db`);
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
  const expect400 = async (p) => {
    const r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400, got ${r.status}`);
    assert.strictEqual(r.body.type, 'BadRequestException', `${p} error type`);
    assert.strictEqual(r.body.status, 400, `${p} error status field`);
  };

  // /top/anime — page/limit strict (limit max 25)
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

  // /anime search — page/limit strict (limit max 50)
  for (const p of [
    '/anime?q=Cowboy&page=abc', '/anime?q=Cowboy&page=0',
    '/anime?q=Cowboy&limit=0', '/anime?q=Cowboy&limit=51', '/anime?q=Cowboy&limit=abc',
  ]) await expect400(p);
  r = await get('/anime?q=Cowboy&page=1&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.pagination.items.per_page, 10);

  // /anime search — client pages straddling MAL's 50-row chunks stay contiguous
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

  // /recommendations/anime — page strict + items shape present
  for (const p of ['/recommendations/anime?page=abc', '/recommendations/anime?page=0', '/recommendations/anime?page=-2']) {
    await expect400(p);
  }
  r = await get('/recommendations/anime?page=1');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 1);
  assert.deepStrictEqual(r.body.pagination.items, { count: 1, total: null, per_page: 100 });
  assert.strictEqual(r.body.pagination.current_page, 1);
  assert.strictEqual(r.body.pagination.last_visible_page, 3);

  server.close();
  mal.close();
  console.log('paginationStrict.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
