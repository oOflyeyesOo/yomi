'use strict';

process.env.DB_PATH = ':memory:';
process.env.ANIME_META_REFRESH_DISABLED = 'true';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const paths = [];
let upstream, server, base;
const link = '<a href="/profile/demo">demo</a>';
function review(id, tags) {
  return `<div class="review-element" data-reactions='{"num":42,"count":["25","17"]}'>
    <div class="username">${link}</div><div class="update_at" title="2:13 AM">Sep 19, 2016</div>
    <div class="tags"><div class="tag">Recommended</div>${tags}</div>
    <div class="text">Start<span class="js-visible">...</span><span class="js-hidden"><br>End</span></div>
    <div class="rating"><span class="num">9</span></div>
    <a href="/reviews.php?id=${id}">Open</a></div>`;
}

before(async () => {
  upstream = http.createServer((req, res) => {
    paths.push(req.url);
    const section = req.url.split('?')[0].split('/').at(-1);
    const head = '<meta property="og:url" content="https://myanimelist.net/anime/1/Bebop/' + section + '">';
    if (section === 'reviews') return res.end(head +
      review(10, '') + review(11, '<div class="tag">Spoiler</div>') +
      review(12, '<div class="tag">Preliminary (5/26)</div>') +
      '<a href="/anime/1/Bebop/reviews?p=2">Next</a>');
    if (section === 'forum') return res.end(head + `<table><tr><td id="topicrow1"></td>
      <td><a href="/forum/?topicid=42">Discussion</a><span class="forum_postusername">${link}</span>
      <span class="lightLink">Feb 1, 2020</span></td><td>1,234</td>
      <td>by ${link}<a href="/forum/?topicid=42&goto=lastpost">Last</a><br>Mar 1, 2020</td></tr></table>`);
    res.end(head + `<table class="table-recently-updated"><tr><td>${link}</td><td>-</td>
      <td>Watching</td><td>4 / 26</td><td>5 minutes ago</td></tr></table>`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  process.env.MAL_BASE_URL = 'http://127.0.0.1:' + upstream.address().port;
  server = require('../src/server').listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/v4/anime/';
});

after(() => { server?.close(); upstream?.close(); });

async function get(path, status = 200) {
  const res = await fetch(base + path);
  assert.equal(res.status, status, path);
  return res.json();
}

test('reviews exclude spoilers and preliminary rows by default and isolate cache variants', async () => {
  const result = await get('1/reviews');
  assert.deepEqual(result.pagination, { has_next_page: true, last_visible_page: 2 });
  assert.deepEqual(result.data.map((r) => r.mal_id), [10]);
  assert.equal(result.data[0].review, 'Start\nEnd');
  assert.equal(result.data[0].reactions.love_it, 17);
  assert.equal(result.data[0].score, 9);
  const all = await get('1/reviews?spoilers=true&preliminary=true');
  assert.equal(all.data.length, 3);
  assert.equal(all.data[1].is_spoiler, true);
  assert.equal(all.data[2].episodes_watched, 5);
  assert.deepEqual(await get('1/reviews'), result);
  assert.equal(paths.length, 2);
  assert.match(paths[1], /preliminary=on&spoiler=on&p=1/);
});

test('forum projects topic, replies and profile URLs', async () => {
  const { data } = await get('1/forum?filter=episode');
  assert.ok(paths.at(-1).endsWith('/forum?topic=episode'));
  assert.equal(data[0].mal_id, 42);
  assert.equal(data[0].comments, 1234);
  assert.equal(data[0].author_username, 'demo');
  assert.equal(data[0].last_comment.author_url, 'https://myanimelist.net/profile/demo');
});

test('recent updates page by 75 and preserve unknown scores', async () => {
  const { data, pagination } = await get('1/userupdates?page=2');
  assert.ok(paths.at(-1).endsWith('/stats?show=75'));
  assert.equal(data[0].score, null);
  assert.equal(data[0].episodes_seen, 4);
  assert.equal(data[0].episodes_total, 26);
  assert.ok(Math.abs(Date.now() - Date.parse(data[0].date) - 300000) < 10000);
  assert.equal(pagination.has_next_page, false);
});

test('bad inputs fail locally and wrong detail pages are never trusted', async () => {
  const calls = paths.length;
  for (const path of ['1/forum?filter=bad', '1/userupdates?page=501', '1/reviews?spoilers=unknown', '0/reviews']) {
    await get(path, 400);
  }
  assert.equal(paths.length, calls);
  await get('2/reviews', 502);
  await get('2/reviews', 502);
  assert.equal(paths.length, calls + 2);
});

test('community parsers handle cross-anime links, trailing whitespace, tags, reactions and dates', () => {
  const { parseForum, parseReviews } = require('../src/parsers/animeCommunity');
  const now = Date.parse('2026-06-15T12:00:00Z');
  const revHtml = '<meta property="og:url" content="https://myanimelist.net/anime/1/Bebop/reviews">' +
    `<div class="review-element" data-reactions='{"num":5,"count":"9876543"}'>
      <div class="username">${link}</div><div class="update_at">Today, 9:30 AM</div>
      <div class="tags"><div class="tag">No Spoilers</div></div>
      <div class="text">Body</div><div class="rating"><span class="num">8</span></div>
      <a href="/reviews.php?id=99">Open</a></div>` +
    '<a href="/anime/9999/Other/reviews?p=2">Other anime next</a>';
  const parsedRev = parseReviews(revHtml, { id: 1, page: 1, preliminary: false, spoilers: false, now });
  assert.equal(parsedRev.results.length, 1);
  assert.equal(parsedRev.results[0].is_spoiler, false);
  assert.equal(parsedRev.results[0].reactions.nice, 0);
  assert.equal(parsedRev.results[0].date, '2026-06-15T09:30:00+00:00');
  assert.equal(parsedRev.hasNextPage, false);

  const forumHtml = '<meta property="og:url" content="https://myanimelist.net/anime/1/Bebop/forum">' +
    `<table><tr><td id="topicrow1"></td>
      <td><a href="/forum/?topicid=7">Topic</a></td><td>0</td>
      <td><a href="/forum/?topicid=7&goto=lastpost">Last</a><br>Yesterday, 3:00 PM<span> </span>\n</td></tr></table>`;
  const [topic] = parseForum(forumHtml, { id: 1, now });
  assert.equal(topic.author_username, null);
  assert.equal(topic.last_comment.date, '2026-06-14T15:00:00+00:00');

  const invalidDateHtml = '<meta property="og:url" content="https://myanimelist.net/anime/1/Bebop/reviews">' +
    `<div class="review-element"><div class="username">${link}</div>
      <div class="update_at">Apr 31, 2026</div><div class="text">x</div>
      <a href="/reviews.php?id=100">Open</a></div>`;
  const badDate = parseReviews(invalidDateHtml, { id: 1, page: 1, preliminary: false, spoilers: false, now });
  assert.equal(badDate.results[0].date, null);

  const leapHtml = '<meta property="og:url" content="https://myanimelist.net/anime/1/Bebop/reviews">' +
    `<div class="review-element"><div class="username">${link}</div>
      <div class="update_at">Feb 29, 10:00 AM</div><div class="text">x</div>
      <a href="/reviews.php?id=101">Open</a></div>`;
  const leap = parseReviews(leapHtml, { id: 1, page: 1, preliminary: false, spoilers: false, now: Date.parse('2025-01-05T12:00:00Z') });
  assert.equal(leap.results[0].date, '2024-02-29T10:00:00+00:00');
});
