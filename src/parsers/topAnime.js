const cheerio = require('cheerio');
const { parseImageQuality, idFromUrl, imageSrc, commonImages } = require('../mal/utils');

/**
 * Parses MAL's top list (https://myanimelist.net/topanime.php) into the
 * shape of Jikan v4 /top/anime.
 *
 * Row markup: tr.ranking-list
 *   td.rank span                      rank
 *   a.hoverinfo_trigger[href]         /anime/{id}/ + poster
 *   h3.anime_ranking_h3 a             title
 *   div.information                   "TV (64 eps)" / "Apr 2009 - Jul 2010" / "2,123,456 members"
 *   td.score span.score-label         score
 */
function parseTopAnime(html) {
  const $ = cheerio.load(html);
  const entries = [];

  $('tr.ranking-list').each((_, tr) => {
    const $tr = $(tr);

    const link = $tr.find('a.hoverinfo_trigger').first();
    const href = link.attr('href') || $tr.find('a[href*="/anime/"]').first().attr('href');
    const malId = idFromUrl(href);
    if (!malId) return;

    const title =
      clean($tr.find('h3.anime_ranking_h3 a').first().text()) ||
      clean(link.attr('title')) ||
      clean(link.text());
    if (!title) return;

    const rank = intOrNull(clean($tr.find('td.rank span').first().text()));
    const scoreText = clean($tr.find('td.score span.score-label').first().text());
    const score = /^\d/.test(scoreText) ? Number.parseFloat(scoreText) : null;

    const image = parseImageQuality(imageSrc($tr.find('td.title img').first()));
    // Cheerio's .text() concatenates <br> without a separator, which glues
    // "Jul 2010" to "2,123,456 members". Strip tags with a space instead.
    const info = clean(
      ($tr.find('div.information').first().html() || '')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
    );

    // "TV (64 eps)" — linear scan for the episode parenthetical instead of
    // a backtracking-prone regex over the whole info string.
    const openParen = info.indexOf('(');
    const closeParen = openParen >= 0 ? info.indexOf(')', openParen + 1) : -1;
    const typeCandidate = openParen > 0 ? info.slice(0, openParen).trim() : '';
    const type = /^[A-Za-z ]+$/.test(typeCandidate) ? typeCandidate : null;
    const episodes =
      type !== null && closeParen > openParen
        ? intOrNull(info.slice(openParen + 1, closeParen))
        : null;

    const membersMatch = info.match(/([\d,]+)\s*members/);
    const members = membersMatch
      ? Number.parseInt(membersMatch[1].replace(/,/g, ''), 10)
      : null;

    entries.push({
      mal_id: malId,
      url: `https://myanimelist.net/anime/${malId}`,
      images: commonImages(image),
      title,
      titles: [{ type: 'Default', title }],
      type,
      episodes,
      score,
      rank,
      members,
      aired: parseAired(info),
    });
  });

  return { entries, lastPage: parseLastPage($) };
}

/** "Oct 2006 - Mar 2007" (end may be missing or "?") -> Jikan aired object. */
function parseAired(info) {
  const empty = () => ({ day: null, month: null, year: null });
  const match = info.match(/([A-Z][a-z]{2}) (\d{4})\s*-\s*(?:([A-Z][a-z]{2}) (\d{4}))?/);
  if (!match) {
    return { from: null, to: null, prop: { from: empty(), to: empty() }, string: null };
  }

  const from = { day: null, month: monthNumber(match[1]), year: Number.parseInt(match[2], 10) };
  const to =
    match[3] && match[4]
      ? { day: null, month: monthNumber(match[3]), year: Number.parseInt(match[4], 10) }
      : { day: null, month: null, year: null };

  const string = to.year
    ? `${match[1]} ${match[2]} - ${match[3]} ${match[4]}`
    : `${match[1]} ${match[2]} - ?`;

  return { from: isoFromProp(from), to: isoFromProp(to), prop: { from, to }, string };
}

function monthNumber(abbr) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return months.indexOf(abbr) + 1 || null;
}

function isoFromProp(prop) {
  if (!prop || !prop.year) return null;
  const month = String(prop.month || 1).padStart(2, '0');
  return `${prop.year}-${month}-01T00:00:00+00:00`;
}

/** Highest page number linked in MAL's pagination block. */
function parseLastPage($) {
  let last = 1;
  $('div.pagination a, a.link-blue-box').each((_, a) => {
    const n = Number.parseInt(clean($(a).text()), 10);
    if (Number.isFinite(n) && n > last) last = n;
  });
  return last;
}

function intOrNull(str) {
  if (!str) return null;
  const digits = str.replace(/\D/g, '');
  return digits ? Number.parseInt(digits, 10) : null;
}

function clean(s) {
  if (s == null) return '';
  return s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { parseTopAnime };
