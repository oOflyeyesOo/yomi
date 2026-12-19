const cheerio = require('cheerio');

/**
 * Shared helpers for the detail pages scraped one per Jikan endpoint.
 *
 * A detail page is only trusted after its og:url proves MAL served the page we
 * asked for: a challenge page, a login wall or another entry must never be
 * parsed into empty arrays and cached as if it were real data.
 */
class MalPageError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'MalPageError';
    this.status = status;
  }
}

/**
 * Loads a MAL detail page and checks that it belongs to the requested entry.
 *
 * @param {string} html
 * @param {{id: number, section?: string, episode?: number}} expected
 *   id: anime id, section: URL segment the page must contain (stats, episode,
 *   video, news, moreinfo), episode: episode number for single episode pages.
 * @returns {import('cheerio').CheerioAPI}
 */
function loadPage(html, { id, section, episode } = {}) {
  const $ = cheerio.load(html);
  const ogUrl = $('meta[property="og:url"]').attr('content');
  if (!ogUrl) {
    throw new MalPageError(502, 'MyAnimeList returned an unexpected page');
  }

  let pathname;
  try {
    pathname = new URL(ogUrl).pathname.replace(/\/+$/, '');
  } catch {
    throw new MalPageError(502, 'MyAnimeList returned an unexpected page');
  }

  const base = `/anime/${id}`;
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    throw new MalPageError(502, 'MyAnimeList returned an unexpected page');
  }

  const segments = pathname.split('/');
  if (section && !segments.includes(section)) {
    throw new MalPageError(502, 'MyAnimeList returned an unexpected page');
  }

  // MAL answers HTTP 200 for a page that does not exist; the missing entry is
  // only visible in the breadcrumb, so report it as the 404 it really is.
  if (episode !== undefined && !pathname.endsWith(`/episode/${episode}`)) {
    throw new MalPageError(404, 'Resource does not exist');
  }

  return $;
}

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parses MAL date strings ("Apr 4, 2016", "Dec 1, 2025 9:50 AM", "May 1979")
 * into Jikan's ISO8601 UTC form, or null when the string is not a date.
 */
function isoDate(str) {
  if (!str) return null;
  const s = String(str).replace(/\s+/g, ' ').trim();
  if (!s || s === 'N/A' || s === '-') return null;

  let day;
  let month;
  let year;
  let hour = 0;
  let minute = 0;

  let m = s.match(/^([A-Za-z]{3})[A-Za-z]* (\d{1,2}), (\d{4})(?: (\d{1,2}):(\d{2}) (AM|PM))?$/);
  if (m) {
    month = MONTHS[m[1].toLowerCase()];
    day = Number.parseInt(m[2], 10);
    year = Number.parseInt(m[3], 10);
    if (m[4]) {
      hour = Number.parseInt(m[4], 10) % 12;
      minute = Number.parseInt(m[5], 10);
      if (m[6].toUpperCase() === 'PM') hour += 12;
    }
  } else {
    m = s.match(/^([A-Za-z]{3})[A-Za-z]*,? (\d{4})$/);
    if (!m) return null;
    month = MONTHS[m[1].toLowerCase()];
    day = 1;
    year = Number.parseInt(m[2], 10);
  }

  if (month === undefined) return null;
  const d = new Date(Date.UTC(year, month, day, hour, minute));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:00+00:00`;
}

/** Port of Jikan's JString::cleanse: collapses whitespace and blank lines. */
function cleanse(text) {
  if (!text) return '';
  return text
    .replace(/\r/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Jikan's YoutubeMeta: youtube_id/url/embed_url plus the five thumbnail sizes. */
function youtubeMeta(embedUrl) {
  const m = embedUrl ? String(embedUrl).match(/\/embed\/([\w-]+)/) : null;
  const id = m ? m[1] : null;
  return {
    youtube_id: id,
    url: id ? `https://www.youtube.com/watch?v=${id}` : null,
    embed_url: embedUrl || null,
    images: {
      image_url: id ? `https://img.youtube.com/vi/${id}/default.jpg` : null,
      small_image_url: id ? `https://img.youtube.com/vi/${id}/sddefault.jpg` : null,
      medium_image_url: id ? `https://img.youtube.com/vi/${id}/mqdefault.jpg` : null,
      large_image_url: id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null,
      maximum_image_url: id ? `https://img.youtube.com/vi/${id}/maxresdefault.jpg` : null,
    },
  };
}

/**
 * Jikan's removeChildNodes: keeps text and the inline tags it allows, drops
 * everything else (ads, headings, layout divs). <br> becomes a newline.
 */
function removeChildNodes($, node) {
  const ALLOWED = new Set(['p', 'i', 'b', 'br', 'strong', 'u']);
  const clone = node.clone();
  clone.find('br').replaceWith('\n');
  clone.children().each((_, el) => {
    if (!ALLOWED.has(el.tagName)) $(el).remove();
  });
  return clone;
}

module.exports = {
  MalPageError,
  loadPage,
  isoDate,
  cleanse,
  youtubeMeta,
  removeChildNodes,
};
