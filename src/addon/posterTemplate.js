'use strict';

// Universal poster URL template helper for Pictorium, Posters+, RPDB,
// Top Posters, and any other URL-based poster overlay service.
//
// Supported placeholders:
//   {imdb_id}  - canonical IMDb tt id (e.g. tt1355642)
//   {tmdb_id}  - numeric TMDB id
//   {tvdb_id}  - numeric TVDB id
//   {mal_id}   - numeric MyAnimeList id
//   {type}     - 'movie' or 'series'
//
// Only applies when the template is a valid http(s) URL and every placeholder
// referenced by it has a known non-empty value.

const PLACEHOLDER_RE = /\{(imdb_id|tmdb_id|tvdb_id|mal_id|type)\}/g;

function normalizeTemplate(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || !/^https?:\/\/\S+$/i.test(text)) return null;
  if (/[\r\n]/.test(text)) return null;
  return text;
}

function buildPosterUrl(template, ids = {}, mediaType = 'series') {
  const normalized = normalizeTemplate(template);
  if (!normalized) return null;

  const type = mediaType === 'movie' ? 'movie' : 'series';
  const values = {
    imdb_id: typeof ids.imdbId === 'string' && /^tt\d+$/i.test(ids.imdbId.trim()) ? ids.imdbId.trim().toLowerCase() : null,
    tmdb_id: Number.isSafeInteger(Number(ids.tmdbId)) && Number(ids.tmdbId) > 0 ? String(Number(ids.tmdbId)) : null,
    tvdb_id: Number.isSafeInteger(Number(ids.tvdbId)) && Number(ids.tvdbId) > 0 ? String(Number(ids.tvdbId)) : null,
    mal_id: Number.isSafeInteger(Number(ids.malId)) && Number(ids.malId) > 0 ? String(Number(ids.malId)) : null,
    type,
  };

  let missing = false;
  const replaced = normalized.replace(PLACEHOLDER_RE, (_full, key) => {
    const val = values[key];
    if (!val) {
      missing = true;
      return '';
    }
    return encodeURIComponent(val);
  });
  if (missing) return null;
  try {
    const parsed = new URL(replaced);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolvePosterTemplate(settings) {
  const fallback = process.env.POSTER_URL_TEMPLATE || '';
  try {
    const store = settings || require('../settings');
    const resolved = store.resolve('yomi:posterUrlTemplate', fallback);
    return normalizeTemplate(resolved && resolved.value);
  } catch {
    return normalizeTemplate(fallback);
  }
}

module.exports = { normalizeTemplate, buildPosterUrl, resolvePosterTemplate };
