// Canonical Stremio title ids for the addon surfaces.
//
// Stremio ids are "<namespace>:<value>" with an optional video suffix:
//   anime id spaces (mal/kitsu/anilist/anidb/simkl): mal:5114:3
//   imdb:  tt0133093 (title) or tt0133093:1:2 (season:episode)
//   tvdb/tmdb: tvdb:123:1:2
//   animeplanet: animeplanet:naruto-shippuden (slug, optional :episode ordinal)
//
// titleIdOf() returns the base title id in canonical form (mal:5114,
// tt0133093, tvdb:123, animeplanet:naruto) or null. Any video suffix is
// validated and then dropped - callers resolve a title, not an episode. It
// deliberately accepts the shapes AIOStreams forwards (":" or "-"
// separators, "imdb:tt..." aliases) while rejecting anything ambiguous:
// non-digit or unsafe integers, zero title ids, missing/extra suffix parts
// and trailing garbage. IMDb digits are kept verbatim (leading zeros are
// meaningful); every other numeric id is canonicalized through Number.
// Anime-Planet slugs keep their hyphens: they are matched before the generic
// separator split, which would otherwise split a slug into parts.

const ANIME_PREFIXES = new Set(['mal', 'kitsu', 'anilist', 'anidb', 'simkl']);
const SEASON_EPISODE_PREFIXES = new Set(['tvdb', 'tmdb']);
const ID_PREFIXES = Object.freeze(['kitsu:', 'mal:', 'anilist:', 'anidb:']);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const DIGITS = /^[0-9]+$/;
const SEPARATOR = /[:-]/;
const ANIME_PLANET_SLUG = /^[a-z0-9-]{1,128}$/;

/** True for a canonical Anime-Planet slug: 1-128 chars of [a-z0-9-]. */
function isAnimePlanetSlug(value) {
  return typeof value === 'string' && ANIME_PLANET_SLUG.test(value);
}

// Parse a run of ASCII digits into a Number, rejecting values that cannot be
// represented exactly. Leading zeros are insignificant here; callers that must
// preserve them (IMDb) keep the original string.
function integerOf(digits, allowZero) {
  if (typeof digits !== 'string' || !DIGITS.test(digits)) return null;
  const significant = digits.replace(/^0+/, '');
  if (!significant) return allowZero ? 0 : null;
  // Number.MAX_SAFE_INTEGER has 16 digits; anything longer is too big.
  if (significant.length > 16) return null;
  const value = BigInt(significant);
  if (value > MAX_SAFE) return null;
  return Number(value);
}

// Slugs contain hyphens, so they cannot go through SEPARATOR. Accept
// "animeplanet:<slug>", "animeplanet-<slug>", "anime-planet:<slug>" and
// "anime-planet-<slug>", plus one optional ":<ordinal>" video suffix (what
// videoIdOf emits for episodes). Only ":" delimits the ordinal: a trailing
// "-3" is part of the slug. The canonical form is animeplanet:<slug>.
function animePlanetIdOf(normalized) {
  const match = /^(animeplanet|anime-planet)([:-])(.*)$/.exec(normalized);
  if (!match) return null;
  const parts = match[3].split(':');
  if (parts.length > 2 || !isAnimePlanetSlug(parts[0])) return null;
  if (parts.length === 2 && integerOf(parts[1], false) === null) return null;
  return `animeplanet:${parts[0]}`;
}

// Resolve the title part of the id. Returns the canonical base id, its suffix
// family and how many separator-delimited parts it consumed, or null.
function baseIdOf(parts) {
  const [head, next] = parts;
  if (/^tt[0-9]+$/.test(head)) {
    if (integerOf(head.slice(2), false) === null) return null;
    return { id: head, family: 'season', consumed: 1 };
  }
  if (head === 'tt') {
    if (integerOf(next, false) === null) return null;
    return { id: `tt${next}`, family: 'season', consumed: 2 };
  }
  if (head === 'imdb') {
    const match = typeof next === 'string' ? /^tt([0-9]+)$/.exec(next) : null;
    if (!match || integerOf(match[1], false) === null) return null;
    return { id: next, family: 'season', consumed: 2 };
  }
  if (ANIME_PREFIXES.has(head) || SEASON_EPISODE_PREFIXES.has(head)) {
    const id = integerOf(next, false);
    if (id === null) return null;
    return {
      id: `${head}:${id}`,
      family: SEASON_EPISODE_PREFIXES.has(head) ? 'season' : 'anime',
      consumed: 2,
    };
  }
  return null;
}

/**
 * Base title id for a Stremio/AIOStreams id, or null when the id is not one
 * this addon understands. The video suffix is validated but discarded: an
 * anime id takes at most one ":episode" part, tt/tvdb/tmdb take either none or
 * exactly ":season:episode". Anime-Planet slugs take no suffix.
 */
function titleIdOf(input) {
  if (typeof input !== 'string') return null;
  const normalized = input.trim().toLowerCase();
  if (!normalized) return null;
  const animePlanet = animePlanetIdOf(normalized);
  if (animePlanet) return animePlanet;
  const parts = normalized.split(SEPARATOR);
  if (parts.some((part) => part === '')) return null;
  const base = baseIdOf(parts);
  if (!base) return null;
  const suffix = parts.slice(base.consumed);
  if (suffix.length === 0) return base.id;
  const numbers = suffix.map((part) => integerOf(part, true));
  if (numbers.some((number) => number === null)) return null;
  if (base.family === 'anime') return numbers.length === 1 ? base.id : null;
  return numbers.length === 2 ? base.id : null;
}

function indexedCount(crosswalk, kind) {
  const indexed = crosswalk && crosswalk.stats && crosswalk.stats.indexed;
  return indexed && typeof indexed[kind] === 'number' && Number.isFinite(indexed[kind])
    ? indexed[kind]
    : null;
}

// A reverse index is "populated" when it has at least one entry. Accepts the
// plain objects refresh.js writes as well as Maps from localMappings.
function hasEntries(value) {
  if (!value) return false;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

/**
 * Stremio idPrefixes the addon can serve. The base four are always served.
 * Extras are advertised only when their data is actually populated:
 * - "tt" when the crosswalk reports IMDb records (or, without stats, exposes
 *   byImdbId);
 * - tvdb:/tmdb: when the crosswalk indexes them or the AniBridge id index
 *   (anibridge-ids.json) has reverse entries;
 * - simkl:/animeplanet: when operator local mappings or the id index have
 *   entries.
 */
function prefixesFor(crosswalk, localMappings, idIndex) {
  const prefixes = [...ID_PREFIXES];
  const imdbCount = indexedCount(crosswalk, 'imdb');
  if (crosswalk && typeof crosswalk.byImdbId === 'function' && (imdbCount === null || imdbCount > 0)) {
    prefixes.push('tt');
  }
  if (indexedCount(crosswalk, 'tvdb') > 0 || hasEntries(idIndex && idIndex.byTvdbId)) prefixes.push('tvdb:');
  if (indexedCount(crosswalk, 'tmdb') > 0 || hasEntries(idIndex && idIndex.byTmdbId)) prefixes.push('tmdb:');
  if (hasEntries(localMappings && localMappings.bySimklId) || hasEntries(idIndex && idIndex.bySimklId)) {
    prefixes.push('simkl:');
  }
  if (
    hasEntries(localMappings && localMappings.byAnimePlanetSlug) ||
    hasEntries(idIndex && idIndex.byAnimeplanetId)
  ) {
    prefixes.push('animeplanet:');
  }
  return prefixes;
}

module.exports = { titleIdOf, prefixesFor, isAnimePlanetSlug };
