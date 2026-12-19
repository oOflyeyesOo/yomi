const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Regression: a later MAL chunk without a pagination block must not downgrade
// the last-page bound learned from an earlier chunk.

const TOTAL = 200;
const MAL_PAGE_SIZE = 50;

function row(rank) {
  return `<tr class="ranking-list">
    <td class="rank ac"><span>${rank}</span></td>
    <td class="title al va-t word-break">
      <a class="hoverinfo_trigger" href="https://myanimelist.net/anime/${rank}/Title_${rank}"><img data-src="https://cdn.myanimelist.net/images/anime/${rank}.jpg"></a>
      <h3 class="anime_ranking_h3"><a href="https://myanimelist.net/anime/${rank}/Title_${rank}">Title ${rank}</a></h3>
      <div class="information di-ib">TV (12 eps)<br>Jan 2020 - Mar 2020<br>1,000 members</div>
    </td>
    <td class="score al ac"><span class="score-label">8.00</span></td>
  </tr>`;
}

const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/topanime.php') {
    res.writeHead(404);
    return res.end('not found');
  }
  const offset = Number.parseInt(url.searchParams.get('limit'), 10) || 0;
  const rows = Array.from(
    { length: Math.max(Math.min(MAL_PAGE_SIZE, TOTAL - offset), 0) },
    (_, i) => row(offset + i + 1)
  ).join('');
  // Only the first chunk carries the pagination block (4 chunks of 50).
  const pagination = offset === 0 ? '<div class="pagination"><a>1</a><a>2</a><a>3</a><a>4</a></div>' : '';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<table><tbody>${rows}</tbody></table>${pagination}`);
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-top-pager-${Date.now()}.db`);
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

  // Page 1 fills from the first chunk; the probe of the last chunk has no
  // pagination block, which used to reset the bound to 1 (total 50).
  let r = await get('/top/anime?page=1&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.pagination.last_visible_page, 20, '4 MAL chunks of 50 at limit 10');
  assert.strictEqual(r.body.pagination.has_next_page, true);

  // Page 2 lives entirely in the first chunk; the bound must survive the probe.
  r = await get('/top/anime?page=2&limit=25');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), Array.from({ length: 25 }, (_, i) => i + 26));
  assert.strictEqual(r.body.pagination.last_visible_page, 8, 'ceil(200/25)');
  assert.strictEqual(r.body.pagination.has_next_page, true, 'a missing pager must not end the list');

  server.close();
  mal.close();
  console.log('top.pagerBound.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
