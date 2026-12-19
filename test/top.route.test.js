const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Local MAL stand-in for topanime.php. MAL paginates with ?limit=<offset>
// in 50-entry chunks and ignores any "p" parameter, so the fake does the
// same: this is what catches a route that paginates with "p".
const TOTAL = 175; // 3 full 50-entry chunks + one partial chunk of 25
const MAL_PAGE_SIZE = 50;
const hits = [];

function row(rank) {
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

const animeHits = [];
const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/anime.php') {
    animeHits.push(url.search);
    const rows = Array.from({ length: 8 }, (_, i) => {
      const n = i + 1;
      return `<tr>
        <td><a href="https://myanimelist.net/anime/${n}/S_${n}"><img data-src="https://cdn.myanimelist.net/images/anime/${n}.jpg"></a></td>
        <td><a href="https://myanimelist.net/anime/${n}/S_${n}"><strong>S ${n}</strong></a><div class="pt4">S.</div></td>
        <td>TV</td><td>12</td><td>8.00</td><td>01-01-20</td><td>03-01-20</td><td>1,000</td><td>G</td>
      </tr>`;
    }).join('');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<div class="normal_header"><div><div><span>Pages: [1]</span></div></div></div><div class="js-categories-seasonal"><table><tr><td>h</td></tr>${rows}</table></div>`);
  }
  if (url.pathname !== '/topanime.php') {
    res.writeHead(404);
    return res.end('not found');
  }
  hits.push(url.search);
  const offset = Number.parseInt(url.searchParams.get('limit'), 10) || 0;
  const rows = [];
  for (let rank = offset + 1; rank <= Math.min(offset + MAL_PAGE_SIZE, TOTAL); rank++) {
    rows.push(row(rank));
  }
  const lastChunk = Math.ceil(TOTAL / MAL_PAGE_SIZE);
  const pagination = Array.from({ length: lastChunk }, (_, i) => `<a>${i + 1}</a>`).join('');
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<table><tbody>${rows.join('')}</tbody></table><div class="pagination">${pagination}</div>`);
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-top-route-${Date.now()}.db`);
  process.env.CACHE_STALE_GRACE_MS = '0';

  const app = require('../src/server');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cache: res.headers.get('x-cache'), body: await res.json() };
  };
  const ids = (r) => r.body.data.map((d) => d.mal_id);
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

  // Page 1 serves the first chunk of the ranked list.
  let r = await get('/top/anime?page=1&limit=25');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), range(1, 25));
  assert.strictEqual(r.body.pagination.current_page, 1);
  assert.strictEqual(r.body.pagination.last_visible_page, 7, 'ceil(175/25)');
  assert.strictEqual(r.body.pagination.has_next_page, true);
  assert.strictEqual(r.body.data[0].rank, 1);

  // Page 2 must continue the list, not repeat page 1 (MAL limit offset).
  r = await get('/top/anime?page=2&limit=25');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), range(26, 50), 'page 2 must not repeat page 1');
  assert.strictEqual(r.body.pagination.current_page, 2);

  // A page that fits inside the first MAL chunk slices that chunk.
  r = await get('/top/anime?page=3&limit=10');
  assert.deepStrictEqual(ids(r), range(21, 30));

  // A page straddling two MAL chunks stitches them together.
  r = await get('/top/anime?page=4&limit=15');
  assert.deepStrictEqual(ids(r), range(46, 60), 'page must stitch across MAL chunks');

  // The partial final chunk yields a short last page with no next page.
  r = await get('/top/anime?page=7&limit=25');
  assert.deepStrictEqual(ids(r), range(151, 175));
  assert.strictEqual(r.body.pagination.has_next_page, false);
  assert.strictEqual(r.body.pagination.items.count, 25);

  // Beyond the end: empty page, still well-formed.
  r = await get('/top/anime?page=8&limit=25');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data, []);
  assert.strictEqual(r.body.pagination.items.count, 0);

  // type+filter are honoured through the shared search pipeline; unknown values stay 400.
  animeHits.length = 0;
  r = await get('/top/anime?type=tv&filter=airing&page=1&limit=5');
  assert.strictEqual(r.status, 200);
  const combo = new URLSearchParams(animeHits.at(-1));
  assert.strictEqual(combo.get('type'), '1', 'type must reach the search pipeline');
  assert.strictEqual(combo.get('status'), '1', 'airing must reach the search pipeline');
  assert.strictEqual(combo.get('o'), '3', 'airing ranks by score');
  r = await get('/top/anime?type=bogus');
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.type, 'BadRequestException');

  // Repeated request is served from cache without another MAL hit.
  const hitsBefore = hits.length;
  r = await get('/top/anime?page=2&limit=25');
  assert.strictEqual(r.cache, 'HIT');
  assert.deepStrictEqual(ids(r), range(26, 50));
  assert.strictEqual(hits.length, hitsBefore, 'cached page must not refetch MAL');

  server.close();
  mal.close();
  console.log('top.route.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
