const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Parameter parity for /v4/anime: strict validation, order_by/sort mapping,
// max_score and exact decimal score bounds applied to the paginated view.

const TOTAL = 30;
// Scores cycle 9.5, 8.0, 7.2, null; every fifth row is Rx.
const scoreOf = (n) => [9.5, 8.0, 7.2, null][(n - 1) % 4];
const ratingOf = (n) => (n % 5 === 0 ? 'Rx' : 'G');
const rows = Array.from({ length: TOTAL }, (_, i) => i + 1);

function searchRow(n) {
  const score = scoreOf(n);
  return `<tr>
    <td class="borderClass"><div class="picSurround"><a href="https://myanimelist.net/anime/${n}/Result_${n}"><img src="data:image/gif;base64,R0" data-src="https://cdn.myanimelist.net/images/anime/${n}.jpg"></a></div></td>
    <td class="borderClass">
      <a href="https://myanimelist.net/anime/${n}/Result_${n}"><strong>Result ${n}</strong></a>
      <div class="pt4">Synopsis ${n}.</div>
    </td>
    <td class="borderClass ac">TV</td>
    <td class="borderClass ac">12</td>
    <td class="borderClass ac">${score === null ? 'N/A' : score.toFixed(2)}</td>
    <td class="borderClass ac">01-01-20</td>
    <td class="borderClass ac">03-01-20</td>
    <td class="borderClass ac">10,000</td>
    <td class="borderClass ac">${ratingOf(n)}</td>
  </tr>`;
}

const requests = [];
const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/anime.php') {
    res.writeHead(404);
    return res.end('not found');
  }
  requests.push(url.searchParams);
  const show = Number.parseInt(url.searchParams.get('show'), 10) || 0;
  const page = rows.slice(show, show + 50).map(searchRow).join('');
  const header = '<div class="normal_header"><div><div><span>Pages: [1]</span></div></div></div>';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<html><body>${header}<div class="js-categories-seasonal"><table><tr><td>h</td></tr>${page}</table></div></body></html>`);
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-search-params-${Date.now()}.db`);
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
  };
  const lastQuery = () => requests[requests.length - 1];

  // order_by / sort validation
  for (const p of ['/anime?order_by=bogus', '/anime?sort=bogus', '/anime?order_by=mal_id']) {
    await expect400(p);
  }
  let r = await get('/anime?order_by=popularity');
  assert.strictEqual(r.status, 400);
  assert.match(r.body.message, /not supported/);

  requests.length = 0;
  r = await get('/anime?order_by=members&sort=asc&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastQuery().get('o'), '7');
  assert.strictEqual(lastQuery().get('w'), '2');

  requests.length = 0;
  r = await get('/anime?order_by=score&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastQuery().get('o'), '3');
  assert.strictEqual(lastQuery().get('w'), '1');

  r = await get('/anime?sort=asc&limit=5');
  assert.strictEqual(r.status, 200, 'sort without order_by is ignored, as in Jikan');
  assert.strictEqual(lastQuery().get('o'), null);

  // max_score filters the paginated view; page 2 continues it
  const expectedMax8 = rows.filter((n) => scoreOf(n) !== null && scoreOf(n) <= 8);
  r = await get('/anime?max_score=8&limit=10&page=1');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), expectedMax8.slice(0, 10));
  assert.strictEqual(r.body.pagination.items.per_page, 10);
  r = await get('/anime?max_score=8&limit=10&page=2');
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), expectedMax8.slice(10, 20));

  // max_score combined with sfw
  const expectedMax8Sfw = expectedMax8.filter((n) => ratingOf(n) !== 'Rx');
  r = await get('/anime?max_score=8&sfw=true&limit=10&page=1');
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), expectedMax8Sfw.slice(0, 10));

  // exact decimal min_score is applied locally on top of MAL's integer floor
  requests.length = 0;
  r = await get('/anime?min_score=8.5&limit=10');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastQuery().get('score'), '8', 'MAL still narrows with the integer floor');
  assert.deepStrictEqual(r.body.data.map((e) => e.mal_id), rows.filter((n) => scoreOf(n) !== null && scoreOf(n) >= 8.5).slice(0, 10));

  // score / min_score / max_score validation
  for (const p of [
    '/anime?score=10', '/anime?score=0', '/anime?max_score=0', '/anime?max_score=11',
    '/anime?min_score=-1', '/anime?min_score=abc', '/anime?score=8&min_score=7',
    '/anime?score=8&max_score=9', '/anime?min_score=9&max_score=8',
  ]) await expect400(p);

  // q / letter
  for (const p of ['/anime?q=abc&letter=a', '/anime?letter=ab', '/anime?letter=1']) await expect400(p);

  // type / status / rating enums
  for (const p of ['/anime?type=bogus', '/anime?status=bogus', '/anime?rating=bogus']) await expect400(p);

  for (const name of ['genres', 'genres_exclude', 'producer', 'producers']) {
    await expect400('/anime?' + name + '=9007199254740993');
  }

  // genres parsing
  for (const p of ['/anime?genres=abc', '/anime?genres=0', '/anime?genres_exclude=-1', '/anime?genres=1&genres_exclude=2']) {
    await expect400(p);
  }
  requests.length = 0;
  r = await get('/anime?genres=1,2&limit=5');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(lastQuery().getAll('genre[]'), ['1', '2']);

  // sfw boolean validation
  for (const p of ['/anime?sfw=bogus', '/anime?sfw=yes']) await expect400(p);
  r = await get('/anime?sfw=false&limit=5');
  assert.strictEqual(r.status, 200);
  r = await get('/anime?sfw&limit=5');
  assert.strictEqual(r.status, 200);

  // dates
  for (const p of [
    '/anime?start_date=2020-13-01', '/anime?start_date=2020-02-30', '/anime?start_date=nope',
    '/anime?start_date=2021-01-01&end_date=2020-01-01',
  ]) await expect400(p);
  requests.length = 0;
  r = await get('/anime?start_date=2020&end_date=2021-06&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastQuery().get('sy'), '2020');
  assert.strictEqual(lastQuery().get('ey'), '2021');
  assert.strictEqual(lastQuery().get('em'), '6');

  // unapproved cannot be honoured from MAL search pages
  await expect400('/anime?unapproved=true');
  r = await get('/anime?unapproved=false&limit=5');
  assert.strictEqual(r.status, 200);

  // producer / producers
  await expect400('/anime?producer=1&producers=2');
  requests.length = 0;
  r = await get('/anime?producer=1&limit=5');
  assert.strictEqual(lastQuery().get('p'), '1');
  await expect400('/anime?producers=3,4');
  r = await get('/anime?producers=3&limit=5');
  assert.strictEqual(lastQuery().get('p'), '3');

  server.close();
  mal.close();
  console.log('animeSearchParams.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
