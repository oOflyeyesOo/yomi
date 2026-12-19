const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

// Integration contract for the P2 list endpoints: seasons/upcoming,
// schedules, top characters/people and random/anime, plus top/anime parity.

const SEASON_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'season_2026_summer.html'), 'utf8');
const SCHEDULE_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'schedule_fall_2026.html'), 'utf8');
const ANIME_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240.html'), 'utf8');
const CHAR_TOTAL = 75;
const PEOPLE_TOTAL = 75;

// Deterministic current-season page for /random/anime: one real card.
const NOW_HTML = `<!DOCTYPE html><html><head><title>Summer 2026 - Anime - MyAnimeList.net</title></head><body>
<div class="seasonal-anime-list js-seasonal-anime-list">
  <div class="anime-header">TV (New)</div>
  <div class="js-anime-category-producer seasonal-anime js-seasonal-anime js-anime-type-all js-anime-type-1">
    <div>
      <div class="title"><div class="title-text">
        <h2 class="h2_anime_title"><a href="https://myanimelist.net/anime/31240/Re_Zero" class="link-title">Re:Zero</a></h2>
      </div><span class="js-members">100</span><span class="js-score">8.20</span><span class="js-start_date">20160404</span></div>
      <div class="prodsrc"><div class="info"><span class="item">Apr 4, 2016</span><span class="item">, <span>25 eps</span>, <span>23 min</span></span></div></div>
    </div>
    <div class="image"><a href="https://myanimelist.net/anime/31240/Re_Zero"><img src="https://cdn.myanimelist.net/images/anime/11/79410.webp"></a></div>
  </div>
</div></body></html>`;

function charRow(rank) {
  return `<tr class="ranking-list">
    <td class="rank"><span>${rank}</span></td>
    <td class="people">
      <a href="https://myanimelist.net/character/${rank}/C_${rank}"><img alt="C ${rank}" data-src="https://cdn.myanimelist.net/r/50x78/images/characters/${rank}.jpg?s=x"></a>
      <div class="information mt24">
        <a href="https://myanimelist.net/character/${rank}/C_${rank}" class="fs14 fw-b">C ${rank}</a>
        <div class="fs12 fn-grey6 text-ellipsis">(シー ${rank})</div>
      </div>
    </td>
    <td class="favorites">${rank * 100}</td>
  </tr>`;
}

function personRow(rank) {
  return `<tr class="ranking-list">
    <td class="rank"><span>${rank}</span></td>
    <td class="people">
      <a href="https://myanimelist.net/people/${rank}/P_${rank}"><img alt="P ${rank}" data-src="https://cdn.myanimelist.net/r/50x78/images/voiceactors/${rank}.jpg?s=x"></a>
      <div class="information mt24">
        <a href="https://myanimelist.net/people/${rank}/P_${rank}" class="fs14 fw-b">Family${rank}, Given${rank}</a>
        <div class="fs12 fn-grey6 text-ellipsis">(カンジ ${rank})</div>
      </div>
    </td>
    <td class="birthday">Jan  1, 1970</td>
    <td class="favorites">${rank * 10}</td>
  </tr>`;
}

function topRow(rank) {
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

function searchRow(n) {
  const score = [9.5, 8.0, 7.2][(n - 1) % 3];
  const rating = n % 4 === 0 ? 'Rx' : 'G';
  return `<tr>
    <td class="borderClass"><div class="picSurround"><a href="https://myanimelist.net/anime/${n}/Result_${n}"><img src="data:image/gif;base64,R0" data-src="https://cdn.myanimelist.net/images/anime/${n}.jpg"></a></div></td>
    <td class="borderClass"><a href="https://myanimelist.net/anime/${n}/Result_${n}"><strong>Result ${n}</strong></a><div class="pt4">Synopsis ${n}.</div></td>
    <td class="borderClass ac">TV</td>
    <td class="borderClass ac">12</td>
    <td class="borderClass ac">${score.toFixed(2)}</td>
    <td class="borderClass ac">01-01-20</td>
    <td class="borderClass ac">03-01-20</td>
    <td class="borderClass ac">10,000</td>
    <td class="borderClass ac">${rating}</td>
  </tr>`;
}

const malHits = [];
const mal = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  malHits.push(url.pathname + url.search);
  const html = (body) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(body);
  };
  switch (url.pathname) {
    case '/anime/season':
      return html(NOW_HTML);
    case '/anime/season/later':
      return html(SEASON_HTML);
    case '/anime/season/schedule':
      return html(SCHEDULE_HTML);
    case '/anime/31240':
      return html(ANIME_HTML);
    case '/character.php': {
      const offset = Number.parseInt(url.searchParams.get('limit'), 10) || 0;
      const rows = Array.from({ length: Math.max(Math.min(50, CHAR_TOTAL - offset), 0) }, (_, i) => charRow(offset + i + 1)).join('');
      return html(`<table class="characters-favorites-ranking-table">${rows}</table>`);
    }
    case '/people.php': {
      const offset = Number.parseInt(url.searchParams.get('limit'), 10) || 0;
      const rows = Array.from({ length: Math.max(Math.min(50, PEOPLE_TOTAL - offset), 0) }, (_, i) => personRow(offset + i + 1)).join('');
      return html(`<table class="people-favorites-ranking-table">${rows}</table>`);
    }
    case '/anime.php': {
      const show = Number.parseInt(url.searchParams.get('show'), 10) || 0;
      const rows = Array.from({ length: 30 }, (_, i) => i + 1).slice(show).map(searchRow).join('');
      const header = '<div class="normal_header"><div><div><span>Pages: [1]</span></div></div></div>';
      return html(`${header}<div class="js-categories-seasonal"><table><tr><td>h</td></tr>${rows}</table></div>`);
    }
    case '/topanime.php': {
      const rows = Array.from({ length: 25 }, (_, i) => topRow(i + 1)).join('');
      return html(`<table><tbody>${rows}</tbody></table><div class="pagination"><a>1</a></div>`);
    }
    default:
      res.writeHead(404);
      return res.end('not found');
  }
});

(async () => {
  await new Promise((r) => mal.listen(0, '127.0.0.1', r));
  process.env.MAL_BASE_URL = `http://127.0.0.1:${mal.address().port}`;
  process.env.DB_PATH = path.join(os.tmpdir(), `yomi-list-routes-${Date.now()}.db`);
  process.env.CACHE_STALE_GRACE_MS = '0';

  const app = require('../src/server');
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v4`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, cache: res.headers.get('x-cache'), cc: res.headers.get('cache-control'), body: await res.json() };
  };
  const expect400 = async (p) => {
    const r = await get(p);
    assert.strictEqual(r.status, 400, `${p} must be 400, got ${r.status}`);
    assert.strictEqual(r.body.type, 'BadRequestException', `${p} error type`);
    return r;
  };
  const ids = (r) => r.body.data.map((d) => d.mal_id);

  // ---- /seasons/upcoming ----
  let r = await get('/seasons/upcoming');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), [59193, 60001, 60500], 'continuing is excluded by default');
  assert.strictEqual(r.body.pagination.items.total, 3);

  r = await get('/seasons/upcoming?continuing=true');
  assert.deepStrictEqual(ids(r), [59193, 60001, 21, 60500]);
  r = await get('/seasons/upcoming?continuing=true&sfw=true');
  assert.deepStrictEqual(ids(r), [59193, 21, 60500]);
  r = await get('/seasons/upcoming?continuing=true&filter=ona');
  assert.deepStrictEqual(ids(r), [60500]);
  r = await get('/seasons/upcoming?continuing=true&page=2&limit=2');
  assert.deepStrictEqual(ids(r), [21, 60500]);
  assert.strictEqual(r.body.pagination.current_page, 2);
  for (const p of ['/seasons/upcoming?filter=bogus', '/seasons/upcoming?limit=26', '/seasons/upcoming?sfw=bogus', '/seasons/upcoming?unapproved=true']) {
    await expect400(p);
  }

  // ---- /schedules ----
  r = await get('/schedules');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), [101, 102, 103, 104, 107, 105, 106]);
  assert.strictEqual(r.body.data[0].broadcast.day, 'Mondays');
  for (const key of ['r18', 'kids', 'day']) assert.ok(!(key in r.body.data[0]), `internal ${key} must not leak`);

  r = await get('/schedules?filter=monday');
  assert.deepStrictEqual(ids(r), [101, 102, 103]);
  r = await get('/schedules/tuesday');
  assert.deepStrictEqual(ids(r), [104, 107]);
  r = await get('/schedules/monday?filter=monday');
  assert.strictEqual(r.status, 200);
  await expect400('/schedules/monday?filter=tuesday');
  await expect400('/schedules?filter=bogus');
  await expect400('/schedules/bogus');

  r = await get('/schedules?sfw=true');
  assert.deepStrictEqual(ids(r), [101, 103, 104, 107, 105, 106]);
  r = await get('/schedules?kids=true');
  assert.deepStrictEqual(ids(r), [103]);
  r = await get('/schedules?kids=false');
  assert.strictEqual(r.body.data.length, 6);
  r = await get('/schedules?page=2&limit=2');
  assert.deepStrictEqual(ids(r), [103, 104]);
  assert.strictEqual(r.body.pagination.last_visible_page, 4);
  assert.strictEqual(r.body.pagination.has_next_page, true);

  for (const p of ['/schedules?limit=26', '/schedules?page=0', '/schedules?sfw=bogus', '/schedules?kids=maybe', '/schedules?unapproved=true']) {
    await expect400(p);
  }
  r = await get('/schedules');
  assert.strictEqual(r.cache, 'HIT', 'the schedule page is fetched once');

  // ---- /top/characters, /top/people ----
  r = await get('/top/characters');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ids(r), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.strictEqual(r.body.pagination.last_visible_page, 3);
  assert.strictEqual(r.body.pagination.has_next_page, true);
  assert.strictEqual(r.body.pagination.items.total, CHAR_TOTAL);
  assert.strictEqual(r.body.data[0].name, 'C 1');
  assert.strictEqual(r.body.data[0].name_kanji, 'シー 1');
  assert.strictEqual(r.body.data[0].favorites, 100);

  r = await get('/top/characters?page=2&limit=25');
  assert.deepStrictEqual(ids(r), Array.from({ length: 25 }, (_, i) => i + 26));
  r = await get('/top/characters?page=4&limit=25');
  assert.deepStrictEqual(r.body.data, []);
  assert.strictEqual(r.body.pagination.has_next_page, false);
  await expect400('/top/characters?limit=26');
  await expect400('/top/characters?page=abc');

  r = await get('/top/people?page=2&limit=10');
  assert.deepStrictEqual(ids(r), Array.from({ length: 10 }, (_, i) => i + 11));
  assert.strictEqual(r.body.data[0].family_name, 'Family11');
  assert.strictEqual(r.body.data[0].given_name, 'Given11');
  assert.strictEqual(r.body.data[0].birthday, '1970-01-01T00:00:00+00:00');
  assert.strictEqual(r.body.data[0].favorites, 110);
  await expect400('/top/people?limit=0');

  // ---- /top/anime parity ----
  await expect400('/top/anime?type=cm');
  await expect400('/top/anime?type=music');
  await expect400('/top/anime?limit=26');

  // Unfiltered requests keep the original MAL top-page path.
  let searchRequests = malHits.filter((h) => h.startsWith('/anime.php?')).length;
  r = await get('/top/anime?sfw=false&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(malHits.filter((h) => h.startsWith('/anime.php?')).length, searchRequests, 'sfw=false keeps the top page');
  r = await get('/top/anime?filter=upcoming&limit=5');
  assert.strictEqual(r.status, 200);
  assert.ok(malHits.some((h) => h.startsWith('/topanime.php?') && h.includes('type=upcoming')), 'filter=upcoming must reach MAL as its type selector');
  r = await get('/top/anime?type=movie&limit=5');
  assert.strictEqual(r.status, 200);
  assert.ok(malHits.some((h) => h.startsWith('/topanime.php?') && h.includes('type=movie')), 'type=movie must reach MAL');
  r = await get('/top/anime?filter=favorite&limit=5');
  assert.strictEqual(r.status, 200);

  // sfw, rating and type+filter go through the shared /anime search pipeline.
  const lastSearchQuery = () => new URLSearchParams(malHits.filter((h) => h.startsWith('/anime.php?')).at(-1).split('?')[1]);
  r = await get('/top/anime?sfw=true&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.length, 5);
  assert.ok(r.body.data.every((e) => e.rating !== 'Rx'), 'sfw removes adult rows');
  assert.strictEqual(lastSearchQuery().get('o'), '3', 'the default top list ranks by score');

  r = await get('/top/anime?rating=r&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastSearchQuery().get('r'), '5');

  r = await get('/top/anime?filter=bypopularity&sfw=true&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastSearchQuery().get('o'), '7', 'popularity ranks by members');

  r = await get('/top/anime?filter=airing&sfw=true&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastSearchQuery().get('status'), '1');
  assert.strictEqual(lastSearchQuery().get('o'), '3');

  r = await get('/top/anime?filter=upcoming&sfw=true&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastSearchQuery().get('status'), '3');
  assert.strictEqual(lastSearchQuery().get('o'), '7');

  r = await get('/top/anime?type=movie&filter=bypopularity&sfw=true&limit=5');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastSearchQuery().get('type'), '3');
  assert.strictEqual(lastSearchQuery().get('o'), '7');

  await expect400('/top/anime?filter=favorite&sfw=true');
  await expect400('/top/anime?filter=favorite&type=tv');

  // ---- /random/anime ----
  const animeHitsBefore = malHits.filter((h) => h === '/anime/31240').length;
  r = await get('/random/anime');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.mal_id, 31240);
  assert.strictEqual(r.body.data.title, 'Re:Zero kara Hajimeru Isekai Seikatsu');
  assert.strictEqual(r.cc, 'no-store', 'a random answer must not be cached');
  for (const key of ['relations', 'theme', 'external', 'streaming']) {
    assert.ok(!(key in r.body.data), `random returns the short anime resource (no ${key})`);
  }
  r = await get('/random/anime?sfw=true');
  assert.strictEqual(r.status, 200);
  r = await get('/random/anime');
  assert.strictEqual(
    malHits.filter((h) => h === '/anime/31240').length,
    animeHitsBefore + 1,
    'repeated random requests reuse the cached anime page'
  );
  await expect400('/random/anime?unapproved=true');
  await expect400('/random/anime?sfw=bogus');

  server.close();
  mal.close();
  console.log('listRoutes.test.js: OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
