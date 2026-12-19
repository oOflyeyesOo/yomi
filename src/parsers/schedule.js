const cheerio = require('cheerio');
const { parseImageQuality, idFromUrl, imageSrc, commonImages, malUrlFromLink } = require('../mal/utils');

// Type class on a schedule card: js-anime-type-{MAL type id} (same ids as the
// anime.php search form). The visible header is the broadcast day, not a type.
const TYPE_BY_ID = {
  1: 'TV',
  2: 'OVA',
  3: 'Movie',
  4: 'Special',
  5: 'ONA',
  6: 'Music',
  7: 'CM',
  8: 'PV',
  9: 'TV Special',
};
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/**
 * Parses MAL's weekly schedule (https://myanimelist.net/anime/season/schedule)
 * into a flat list of anime card entries, each tagged with its broadcast day.
 *
 * The page is one .seasonal-anime-list section per day ("Monday" ... "Sunday",
 * "Other", "Unknown"), each holding the same seasonal anime card markup used by
 * /anime/season. It has no pagination of its own.
 */
function parseSchedulePage(html) {
  const $ = cheerio.load(html);
  const entries = [];

  $('div.seasonal-anime-list').each((_, section) => {
    const $section = $(section);
    const header = clean($section.find('.anime-header').first().text());
    if (!header) return;
    const dayKey = header.toLowerCase();
    const broadcastDay = broadcastDayOf(dayKey);

    $section.find('div.seasonal-anime.js-seasonal-anime').each((_, el) => {
      const entry = parseCard($, $(el));
      if (!entry) return;
      entry.day = dayKey;
      entry.broadcast = { day: broadcastDay, time: null, timezone: null };
      entries.push(entry);
    });
  });

  return { entries };
}

function parseCard($, $el) {
  const link = $el.find('h2.h2_anime_title a, div.title a.link-title').first();
  const href = link.attr('href');
  if (!href) return null;

  const title = clean(link.text());
  const image = parseImageQuality(imageSrc($el.find('div.image img').first()));

  const scoreText = clean($el.find('.js-score').first().text());
  const score = /^\d/.test(scoreText) ? Number.parseFloat(scoreText) : null;
  const membersText = clean($el.find('.js-members').first().text());
  const members = /^\d+$/.test(membersText) ? Number.parseInt(membersText, 10) : null;

  const sd = clean($el.find('.js-start_date').first().text());
  const aired = parseStartDate(sd, clean($el.find('div.prodsrc div.info span.item').first().text()));

  let episodes = null;
  let duration = null;
  $el.find('div.prodsrc div.info span').each((_, s) => {
    const text = clean($(s).text());
    const epsMatch = text.match(/^(\d+|\?)\s*eps?$/);
    if (epsMatch) episodes = epsMatch[1] === '?' ? null : Number.parseInt(epsMatch[1], 10);
    const durMatch = text.match(/^(\d+)\s*min$/);
    if (durMatch) duration = `${durMatch[1]} min`;
  });

  const genres = [];
  const explicitGenres = [];
  $el.find('span.genre a').each((_, a) => {
    const item = malUrlFromLink($(a).attr('href'), $(a).text());
    if (!item) return;
    if ($(a).closest('span.genre').hasClass('explicit')) explicitGenres.push(item);
    else genres.push(item);
  });

  const synopsis = clean($el.find('div.synopsis p').first().text()) || null;

  const studios = [];
  const themes = [];
  const demographics = [];
  let source = null;
  $el.find('div.properties div.property').each((_, prop) => {
    const $prop = $(prop);
    const caption = clean($prop.find('span.caption').first().text());
    const links = $prop
      .find('span.item a')
      .map((_, a) => malUrlFromLink($(a).attr('href'), $(a).text()))
      .get()
      .filter(Boolean);
    if (/^Studios?$/i.test(caption)) studios.push(...links);
    else if (/^Source$/i.test(caption)) source = clean($prop.find('span.item').first().text()) || null;
    else if (/^Themes?$/i.test(caption)) themes.push(...links);
    else if (/^Demographics?$/i.test(caption)) demographics.push(...links);
  });

  const classes = ($el.attr('class') || '').split(/\s+/);
  const typeMatch = classes.join(' ').match(/\bjs-anime-type-(\d+)\b/);

  return {
    mal_id: idFromUrl(href),
    url: href,
    images: commonImages(image),
    title,
    titles: [{ type: 'Default', title }],
    type: typeMatch ? TYPE_BY_ID[typeMatch[1]] || null : null,
    source,
    episodes,
    status: 'Currently Airing',
    airing: true,
    aired,
    duration,
    score,
    members,
    synopsis,
    season: null,
    year: null,
    genres,
    explicit_genres: explicitGenres,
    themes,
    demographics,
    studios,
    r18: classes.includes('r18'),
    kids: classes.includes('kids'),
  };
}

/** "Monday" -> "Mondays"; non-weekday sections keep MAL's own label. */
function broadcastDayOf(dayKey) {
  if (WEEKDAYS.includes(dayKey)) return `${dayKey[0].toUpperCase()}${dayKey.slice(1)}s`;
  if (dayKey === 'other') return 'Other';
  if (dayKey === 'unknown') return 'Unknown';
  return dayKey ? `${dayKey[0].toUpperCase()}${dayKey.slice(1)}` : null;
}

function parseStartDate(yyyymmdd, airedString) {
  const empty = { day: null, month: null, year: null };
  let from = null;
  let prop = { ...empty };

  const m = (yyyymmdd || '').match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) {
    const year = Number.parseInt(m[1], 10) || null;
    const month = Number.parseInt(m[2], 10) || null;
    const day = Number.parseInt(m[3], 10) || null;
    if (year) {
      prop = { day, month, year };
      from = `${year}-${String(month || 1).padStart(2, '0')}-${String(day || 1).padStart(2, '0')}T00:00:00+00:00`;
    }
  }

  return {
    from,
    to: null,
    prop: { from: prop, to: { ...empty } },
    string: airedString || null,
  };
}

function clean(s) {
  if (s == null) return '';
  return s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { parseSchedulePage };
