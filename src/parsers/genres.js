const cheerio = require('cheerio');

// MAL genre IDs by bucket. MAL IDs are stable and append-only; verified
// 2026-12-13. Anything not listed is a theme (MAL's own classification).
const GENRES = new Set([1, 2, 5, 46, 28, 4, 8, 10, 26, 47, 14, 7, 22, 24, 36, 30, 37, 41, 9]);
const EXPLICIT = new Set([49, 12]);
const DEMOGRAPHICS = new Set([43, 15, 42, 25, 27]);

function bucketFor(id) {
  if (EXPLICIT.has(id)) return 'explicit_genres';
  if (DEMOGRAPHICS.has(id)) return 'demographics';
  if (GENRES.has(id)) return 'genres';
  return 'themes';
}

/**
 * Parses the genre index on https://myanimelist.net/anime.php into
 * [{ mal_id, name, count, url, bucket }].
 *
 * The page links every genre as /anime/genre/{id}/{slug}; the usage count sits
 * next to the link (inside the same list item) in most layouts.
 */
function parseGenres(html) {
  const $ = cheerio.load(html);
  const seen = new Set();
  const entries = [];

  $('a[href*="/anime/genre/"]').each((_, a) => {
    const href = $(a).attr('href') || '';
    const match = href.match(/\/anime\/genre\/(\d+)/);
    if (!match) return;

    const malId = Number.parseInt(match[1], 10);
    if (seen.has(malId)) return;

    const raw = clean($(a).text());
    const name = clean(raw.replace(/\([\d,]+\)/g, ''));
    if (!name) return;

    seen.add(malId);

    const inline = raw.match(/\(([\d,]+)\)/);
    const scope = clean($(a).closest('li').text()) || raw;
    const scopeCount = scope.replace(name, '').match(/([\d,]+)/);
    const countText = inline ? inline[1] : scopeCount ? scopeCount[1] : null;

    entries.push({
      mal_id: malId,
      name,
      count: countText ? Number.parseInt(countText.replace(/,/g, ''), 10) : null,
      url: `https://myanimelist.net/anime/genre/${malId}`,
      bucket: bucketFor(malId),
    });
  });

  entries.sort((a, b) => a.mal_id - b.mal_id);
  return entries;
}

function clean(s) {
  if (s == null) return '';
  return s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { parseGenres, bucketFor };
