'use strict';

const { loadPage, isoDate, cleanse } = require('./detailCommon');
const { imageSrc } = require('../mal/utils');

function urlOf(link) {
  const href = link.attr('href');
  if (!href) return null;
  try {
    const url = new URL(href, 'https://myanimelist.net');
    return url.origin === 'https://myanimelist.net' ? url.href : null;
  } catch {
    return null;
  }
}

function number(text) {
  const raw = String(text ?? '').trim().replaceAll(',', '');
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

function user(link, image) {
  const src = image && /^https:\/\//.test(image) ? image : null;
  return {
    username: link.text().trim(), url: urlOf(link),
    images: { jpg: { image_url: src }, webp: { image_url: src?.replace(/\.jpg(?=\?|$)/i, '.webp') || null } },
  };
}

// MAL also shows relative timestamps and omits the year for recent posts.
// Resolve against the fetch time, never against the time a cache hit is read.
function formatIsoUtc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

function validIsoDate(text) {
  const iso = isoDate(text);
  if (!iso) return null;
  const full = /^([A-Za-z]{3})[A-Za-z]* (\d{1,2}), (\d{4})/.exec(text);
  if (full) {
    const day = Number.parseInt(full[2], 10);
    if (Number.parseInt(iso.slice(8, 10), 10) !== day) return null;
  }
  return iso;
}

function dateOf(raw, now) {
  const text = cleanse(raw);
  if (!text) return null;
  const relative = /^(\d+) (second|minute|hour|day)s? ago$/i.exec(text);
  if (relative) {
    const unit = { second: 1, minute: 60, hour: 3600, day: 86400 }[relative[2].toLowerCase()];
    const date = new Date(now - Number(relative[1]) * unit * 1000);
    return Number.isFinite(date.getTime()) ? formatIsoUtc(date) : null;
  }
  const relDay = /^(Today|Yesterday), (\d{1,2}:\d{2} [AP]M)$/i.exec(text);
  if (relDay) {
    const base = new Date(relDay[1].toLowerCase() === 'yesterday' ? now - 86400000 : now);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label = `${months[base.getUTCMonth()]} ${base.getUTCDate()}, ${base.getUTCFullYear()} ${relDay[2]}`;
    return validIsoDate(label);
  }
  const recent = /^([a-z]+ \d{1,2}), (\d{1,2}:\d{2} [AP]M)$/i.exec(text);
  if (!recent) return validIsoDate(text);
  const year = new Date(now).getUTCFullYear();
  const stamp = (y) => validIsoDate(recent[1] + ', ' + y + ' ' + recent[2]);
  const date = stamp(year);
  if (!date) return stamp(year - 1);
  return Date.parse(date) > now + 86400000 ? stamp(year - 1) : date;
}

function lastCommentDate(last, $, now) {
  const nodes = last.contents().toArray();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const text = cleanse($(nodes[i]).text());
    if (!text) continue;
    const parsed = dateOf(text, now);
    if (parsed) return parsed;
  }
  return null;
}

function parseForum(html, { id, now = Date.now() }) {
  const $ = loadPage(html, { id, section: 'forum' });
  const topics = [];
  $('td[id^="topicrow"]').each((_, el) => {
    const cells = $(el).parent().children('td');
    const body = cells.eq(1);
    const link = body.find('a[href*="topicid="]').first();
    const url = urlOf(link);
    const malId = url && number(new URL(url).searchParams.get('topicid'));
    if (!malId) return;
    const author = body.find('.forum_postusername a').first();
    const last = cells.eq(3);
    const reply = last.find('a[href*="/profile/"]').first();
    topics.push({
      mal_id: malId, url, title: link.text().trim(),
      date: dateOf(body.find('.lightLink').first().text(), now),
      author_username: author.text().trim() || null, author_url: urlOf(author),
      comments: number(cells.eq(2).text()) ?? 0,
      last_comment: {
        url: urlOf(last.find('a[href*="lastpost"]').first()),
        author_username: reply.text().trim() || null, author_url: urlOf(reply),
        date: lastCommentDate(last, $, now),
      },
    });
  });
  return topics;
}

// MAL exposes a next link but no total for these feeds.
function paged($, id, section, page, results) {
  const prefix = `/anime/${id}/`;
  const next = results.length > 0 && $('a[href]').toArray().some((el) => {
    const href = urlOf($(el));
    if (!href) return false;
    const url = new URL(href);
    if (!url.pathname.startsWith(prefix) || !url.pathname.endsWith('/' + section)) return false;
    return section === 'stats' ? number(url.searchParams.get('show')) === page * 75
      : number(url.searchParams.get('p')) === page + 1;
  });
  return { results, lastPage: page + Number(next), hasNextPage: next };
}

function parseUserUpdates(html, { id, page, now = Date.now() }) {
  const $ = loadPage(html, { id, section: 'stats' });
  const results = [];
  $('table.table-recently-updated tr').each((_, tr) => {
    const cells = $(tr).children('td');
    const link = cells.first().find('a[href*="/profile/"]').last();
    if (!link.length || cells.length < 5) return;
    const style = cells.first().find('.image-member').attr('style') || '';
    const avatar = /url\(['"]?([^'")]+)/.exec(style)?.[1];
    const [seen, total] = cells.eq(3).text().split('/');
    results.push({
      user: user(link, avatar), score: number(cells.eq(1).text()),
      status: cells.eq(2).text().trim(), episodes_seen: number(seen), episodes_total: number(total),
      date: dateOf(cells.eq(4).text(), now),
    });
  });
  return paged($, id, 'stats', page, results);
}

const REACTIONS = ['nice', 'love_it', 'funny', 'confusing', 'informative', 'well_written', 'creative'];

function parseReviews(html, { id, page, preliminary, spoilers, now = Date.now() }) {
  const $ = loadPage(html, { id, section: 'reviews' });
  const results = [];
  $('.review-element').each((_, el) => {
    const row = $(el);
    const url = urlOf(row.find('a[href*="reviews.php?id="]').first());
    const malId = url && number(new URL(url).searchParams.get('id'));
    if (!malId) return;
    const tags = row.find('.tags .tag').toArray().map((tag) => cleanse($(tag).text())).filter(Boolean);
    const hasTag = (label) => tags.some((tag) => {
      const normalized = tag.toLowerCase();
      return normalized === label || normalized.startsWith(label + ' ');
    });
    const spoiler = hasTag('spoiler') || !!row.find('.tag.spoiler').length;
    const early = hasTag('preliminary') || !!row.find('.tag.preliminary').length;
    if ((spoiler && !spoilers) || (early && !preliminary)) return;
    const text = row.find('.text').first().clone();
    text.find('.js-visible').remove();
    text.find('br').replaceWith('\n');
    const stamp = row.find('.update_at').first();
    const watched = /(?:\b|\()(\d+)\s*(?:\/|eps?\b|episodes?\b)/i.exec(row.find('.tags').text());
    let counts;
    try { counts = JSON.parse(row.attr('data-reactions') || '{}'); } catch { counts = {}; }
    const countList = Array.isArray(counts?.count) ? counts.count : [];
    const reactions = { overall: number(counts?.num) ?? 0 };
    REACTIONS.forEach((name, i) => { reactions[name] = number(countList[i]) ?? 0; });
    results.push({
      user: user(row.find('.username a').first(), imageSrc(row.find('.thumb img').first())),
      mal_id: malId, url, type: 'anime', reactions,
      date: dateOf(stamp.text().trim() + ' ' + (stamp.attr('title') || ''), now) || dateOf(stamp.text(), now),
      review: cleanse(text.text()), score: number(row.find('.rating .num').first().text()),
      tags, is_spoiler: spoiler, is_preliminary: early, episodes_watched: number(watched?.[1]),
    });
  });
  return paged($, id, 'reviews', page, results);
}

module.exports = { parseForum, parseUserUpdates, parseReviews };
