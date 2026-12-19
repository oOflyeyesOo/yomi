const cheerio = require('cheerio');
const { parseImageQuality, idFromUrl, imageSrc, characterImages, personImages } = require('../mal/utils');

/**
 * Parses MAL's most-favorited rankings:
 *   characters: https://myanimelist.net/character.php?limit=<offset>
 *   people:     https://myanimelist.net/people.php?limit=<offset>
 *
 * Both pages list 50 rows per request and expose only a "Next 50" link, so
 * there is no total/page count to parse - callers paginate the offsets.
 * Entries carry the Jikan v4 Character/Person resource fields that the row
 * actually shows; fields that need the detail page (about, nicknames,
 * website_url) stay null/empty instead of being invented.
 */

function parseTopCharacters(html) {
  const $ = cheerio.load(html);
  const entries = [];

  $('table.characters-favorites-ranking-table tr.ranking-list').each((_, tr) => {
    const $tr = $(tr);
    const link = $tr.find('td.people a[href*="/character/"]').first();
    const href = link.attr('href');
    const malId = idFromUrl(href);
    if (!malId) return;

    const nameLink = $tr.find('td.people a.fs14').first();
    const name = clean(nameLink.text()) || clean($tr.find('td.people img').first().attr('alt'));
    if (!name) return;

    entries.push({
      mal_id: malId,
      url: href,
      images: characterImages(parseImageQuality(imageSrc($tr.find('td.people img').first()))),
      name,
      name_kanji: kanjiOf($tr),
      nicknames: [],
      favorites: intOrZero($tr.find('td.favorites').first().text()),
      about: null,
    });
  });

  return { entries };
}

function parseTopPeople(html) {
  const $ = cheerio.load(html);
  const entries = [];

  $('table.people-favorites-ranking-table tr.ranking-list').each((_, tr) => {
    const $tr = $(tr);
    const link = $tr.find('td.people a[href*="/people/"]').first();
    const href = link.attr('href');
    const malId = idFromUrl(href);
    if (!malId) return;

    const nameLink = $tr.find('td.people a.fs14').first();
    const name = clean(nameLink.text()) || clean($tr.find('td.people img').first().attr('alt'));
    if (!name) return;

    const { familyName, givenName } = splitName(name);
    const kanji = kanjiOf($tr);

    entries.push({
      mal_id: malId,
      url: href,
      website_url: null,
      images: personImages(parseImageQuality(imageSrc($tr.find('td.people img').first()))),
      name,
      given_name: givenName,
      family_name: familyName,
      alternate_names: kanji ? [kanji] : [],
      birthday: parseBirthday($tr.find('td.birthday').first().text()),
      favorites: intOrZero($tr.find('td.favorites').first().text()),
      about: null,
    });
  });

  return { entries };
}

/** "Family, Given" as MAL writes names; unknown shapes keep nulls. */
function splitName(name) {
  const comma = name.indexOf(',');
  if (comma < 0) return { familyName: null, givenName: null };
  const familyName = name.slice(0, comma).trim() || null;
  const givenName = name.slice(comma + 1).trim() || null;
  return { familyName, givenName };
}

/** Japanese name in the grey "(...)" line under the romanized name. */
function kanjiOf($tr) {
  const text = clean($tr.find('td.people div.fs12').first().text());
  const match = text.match(/^\((.*)\)$/);
  return match ? match[1].trim() || null : text || null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Jan  28, 1975" -> "1975-01-28T00:00:00+00:00" (ISO8601, as Jikan serves it). */
function parseBirthday(text) {
  const m = clean(text).match(/^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})$/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].toLowerCase()) + 1;
  if (!month) return null;
  const day = Number.parseInt(m[2], 10);
  const year = Number.parseInt(m[3], 10);
  if (day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00+00:00`;
}

function intOrZero(str) {
  const digits = String(str || '').replace(/\D/g, '');
  return digits ? Number.parseInt(digits, 10) : 0;
}

function clean(s) {
  if (s == null) return '';
  return s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { parseTopCharacters, parseTopPeople };
