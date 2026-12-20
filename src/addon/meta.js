'use strict';

// Meta pipeline for the Yomi addon, extracted from the router so one /meta
// request can be tested without Express or the dataset singletons.
//
// loadMeta() owns the whole request:
//   1. canonicalize the Stremio id (ids.titleIdOf) and resolve it to MAL
//      (resolution.resolveTitleId also yields a known Kitsu id),
//   2. fetch the Yomi full + characters payloads in parallel,
//   3. enrich from the local crosswalk/episode index and the best-effort
//      external sources (IMDb title match, Kitsu episodes, fanart logo) in
//      parallel,
//   4. map everything through mapping.toMeta.
//
// Return contract: a Stremio meta object, or null when the title is unknown
// (including an upstream 404). Any other upstream failure propagates so the
// router can answer 502.

const mapping = require('./mapping');
const external = require('./external');
const resolution = require('./resolution');
const ids = require('./ids');
const { makeEpisodeLookup } = require('./refresh');

// Optional artwork fallbacks (TMDB backdrop, TheTVDB poster) share one wait
// budget so a slow provider can never hold a meta longer than this; tunable
// for tests and ops.
const ARTWORK_FALLBACK_BUDGET_MS = (() => {
  const value = Number.parseInt(process.env.ARTWORK_FALLBACK_BUDGET_MS, 10);
  return Number.isInteger(value) && value >= 50 ? value : 1000;
})();

function artworkBudget(ms) {
  const expiresAt = Date.now() + ms;
  return function within(promise) {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return Promise.resolve(null);
    let timer;
    const expiry = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), remaining);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([Promise.resolve(promise).catch(() => null), expiry]).finally(() =>
      clearTimeout(timer)
    );
  };
}

function positiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/** Trustworthy IMDb ids only: tt followed by digits, lowercased. */
function canonicalImdbId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  return /^tt\d+$/.test(id) ? id : null;
}

function crosswalkRecord(state, malId) {
  try {
    const crosswalk = state && state.crosswalk;
    return crosswalk && typeof crosswalk.byMalId === 'function' ? crosswalk.byMalId(malId) : null;
  } catch {
    return null;
  }
}

/**
 * Title part of a canonical Stremio id: drops a validated :episode /
 * :season:episode suffix, because meta is a title-level resource and video ids
 * are built from the title id.
 */
function titleBaseOf(canonicalId) {
  if (typeof canonicalId !== 'string' || !canonicalId) return null;
  const parts = canonicalId.split(':');
  if (/^tt\d+$/.test(parts[0])) return parts[0];
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : canonicalId;
}

/** Alternate titles for the IMDb title match, most useful first. */
function alternateTitlesOf(full, primaryTitle) {
  const seen = new Set();
  const titles = [];
  const primary = String(primaryTitle || '').trim().toLowerCase();
  const push = (value) => {
    if (typeof value !== 'string') return;
    const title = value.trim();
    const key = title.toLowerCase();
    if (!title || key === primary || seen.has(key)) return;
    seen.add(key);
    titles.push(title);
  };
  push(full.title_english);
  push(full.title);
  for (const synonym of Array.isArray(full.title_synonyms) ? full.title_synonyms : []) push(synonym);
  push(full.title_japanese);
  return titles;
}

/** Title type guard for the IMDb title match; MAL knows the real kind. */
function titleTypeOf(full, requestedType) {
  const malType = String((full && full.type) || '').toLowerCase();
  if (malType === 'movie') return 'movie';
  if (malType) return 'series';
  if (requestedType === 'movie') return 'movie';
  return requestedType === 'series' || requestedType === 'anime' ? 'series' : null;
}

/**
 * Stremio addresses meta by (type, id), so keep the "anime" namespace the
 * caller used; concrete movie/series requests keep MAL's real kind.
 */
function compatibleType(requested, mapped) {
  return requested === 'anime' ? 'anime' : mapped;
}

/**
 * Best-effort feed of the title's known names into the local alias index.
 * The stored type is MAL's real kind (movie/series): the "anime" umbrella a
 * client may request is too broad to filter on later.
 */
function addAliases(aliasIndex, malId, full) {
  if (!aliasIndex || typeof aliasIndex.add !== 'function') return;
  const titles = [];
  const push = (value) => {
    if (typeof value !== 'string') return;
    const title = value.trim();
    if (title && !titles.includes(title)) titles.push(title);
  };
  push(full.title);
  push(full.title_english);
  push(full.title_japanese);
  for (const synonym of Array.isArray(full.title_synonyms) ? full.title_synonyms : []) push(synonym);
  if (!titles.length) return;
  const malType = String(full.type || '').toLowerCase();
  try {
    aliasIndex.add({
      malId,
      titles,
      type: malType === 'movie' ? 'movie' : malType ? 'series' : undefined,
      year: mapping.yearOf(full),
    });
  } catch {
    // Search-index upkeep is an optimization; it must never fail the meta.
  }
}

/** Merge rich Kitsu videos with synthesized fallbacks, one video per episode. */
function mergeVideos(primary, fallback) {
  // Stremio matches streams and resume state by video id, so ids are the
  // primary key: a partial Kitsu list can number later-season episodes with
  // the same numbers as the season-1 fallback, and a duplicate id silently
  // hides one of them. Coordinates stay a second key for entries whose ids
  // differ but describe the same slot.
  const seenIds = new Set();
  const seenCoordinates = new Set();
  const merged = [];
  for (const video of [...primary, ...fallback]) {
    if (!video || typeof video.id !== 'string') continue;
    const coordinates =
      Number.isInteger(video.season) && Number.isInteger(video.episode)
        ? `${video.season}:${video.episode}`
        : null;
    if (seenIds.has(video.id)) continue;
    if (coordinates && seenCoordinates.has(coordinates)) continue;
    seenIds.add(video.id);
    if (coordinates) seenCoordinates.add(coordinates);
    merged.push(video);
  }
  return merged.sort((a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0));
}

/**
 * Load one Stremio meta.
 *
 * @param {{crosswalk?: object, episodeIndex?: object, aliasIndex?: object}} state
 * @param {string} type Stremio request type (anime/series/movie).
 * @param {string} input Raw id from /meta/:type/:id.json.
 * @param {{language?: string, idPreference?: string}|null} preferences
 * @param {(path: string) => Promise<{data: any}>} getJson Fetcher for the Yomi /v4 API.
 * @returns {Promise<object|null>} Stremio meta, or null when unknown.
 */
async function loadMeta(state, type, input, preferences, getJson) {
  if (typeof getJson !== 'function') throw new TypeError('loadMeta requires a getJson function');

  const canonicalId = ids.titleIdOf(input);
  const metaId = titleBaseOf(canonicalId);
  if (!metaId) return null;

  const resolved = await resolution.resolveTitleId(state, canonicalId);
  if (!resolved || !positiveInt(resolved.malId)) return null;
  const malId = positiveInt(resolved.malId);

  const [fullResult, charactersResult] = await Promise.allSettled([
    getJson(`/anime/${malId}/full`),
    getJson(`/anime/${malId}/characters`),
  ]);

  if (fullResult.status === 'rejected') {
    // Stremio expects a meta-shaped 404 for unknown titles; only a 404 maps
    // to "not found", every other upstream failure is a server error.
    if (fullResult.reason && fullResult.reason.status === 404) return null;
    throw fullResult.reason;
  }

  const full = fullResult.value && fullResult.value.data;
  if (!full || !Number.isInteger(full.mal_id)) return null;
  const characters =
    charactersResult.status === 'fulfilled' && Array.isArray(charactersResult.value.data)
      ? charactersResult.value.data
      : [];

  const record = crosswalkRecord(state, malId);
  const isMovie = String(full.type || '').toLowerCase() === 'movie';

  // A tt request already names its IMDb id and the crosswalk is
  // authoritative; the title match only fills the remaining gap (exact
  // normalized title, guarded by year and title type).
  const primaryTitle = full.title_english || full.title;
  let imdbId = canonicalImdbId(metaId) || canonicalImdbId(record && record.imdbId);
  const imdbPromise = imdbId
    ? Promise.resolve(imdbId)
    : external
        .findImdbIdByTitle(primaryTitle, mapping.yearOf(full), {
          titleType: titleTypeOf(full, type),
          alternateTitles: alternateTitlesOf(full, primaryTitle),
        })
        .then(canonicalImdbId);

  let kitsuId = positiveInt(resolved.kitsuId) || positiveInt(record && record.kitsuId);
  const kitsuPromise =
    kitsuId || isMovie
      ? Promise.resolve(kitsuId)
      : external.findKitsuIdByMalId(malId, full.title_english || full.title).then(positiveInt);

  const episodeEntry = state && state.episodeIndex ? state.episodeIndex[String(malId)] : null;
  const tvdbId = positiveInt(episodeEntry && episodeEntry.tvdbId) || positiveInt(record && record.tvdbId);
  const logoPromise = tvdbId ? external.findLogoByTvdbId(tvdbId) : Promise.resolve(null);
  // AniList banner for the meta background: keyed by the verified MAL id,
  // bounded to 1s inside external, and never allowed to fail the meta.
  const bannerPromise = external
    .getAnilistBanner(malId)
    .then((url) => (typeof url === 'string' ? url : null))
    .catch(() => null);

  const [resolvedImdb, resolvedKitsu, logo, banner] = await Promise.all([
    imdbPromise,
    kitsuPromise,
    logoPromise,
    bannerPromise,
  ]);
  imdbId = imdbId || resolvedImdb;
  kitsuId = kitsuId || resolvedKitsu;

  // Optional artwork fallbacks run beside the episode fetch: a missing AniList
  // banner falls back to the TMDB backdrop for the verified IMDb id (matching
  // movie/TV kind only), and a TheTVDB poster fills a missing one. Without the
  // relevant key each helper is a no-op, and both share one wait budget.
  const withinArtworkBudget = artworkBudget(ARTWORK_FALLBACK_BUDGET_MS);
  const artworkPromise = Promise.all([
    !banner && imdbId
      ? withinArtworkBudget(
          external.tmdbFindByImdb(imdbId, { titleType: isMovie ? 'movie' : 'series' })
        )
      : null,
    !mapping.posterOf(full) && tvdbId ? withinArtworkBudget(external.findTvdbPoster(tvdbId)) : null,
  ])
    .then(([tmdb, poster]) => ({
      backdrop: tmdb && typeof tmdb.backdrop === 'string' ? tmdb.backdrop : null,
      poster: typeof poster === 'string' ? poster : null,
    }))
    .catch(() => ({ backdrop: null, poster: null }));

  const imdbLookup = makeEpisodeLookup(state && state.episodeIndex, malId, imdbId);

  const expectedEpisodes = Number.isInteger(full.episodes) && full.episodes > 0 ? full.episodes : null;
  let richVideos = [];
  let partialKitsu = false;
  if (kitsuId && !isMovie) {
    const episodes = await external.getEpisodes(kitsuId);
    // A partial Kitsu list shifts the positional absolute numbers, so the
    // IMDb episode lookup would attach the wrong season/episode. Keep the raw
    // Kitsu numbering and let the synthesized fallback fill the gaps.
    partialKitsu = expectedEpisodes !== null && episodes.length < expectedEpisodes;
    richVideos = mapping.kitsuEpisodeVideos(episodes, metaId, partialKitsu ? null : imdbLookup);
  }
  const artwork = await artworkPromise;

  const anilistId = positiveInt(record && record.anilistId);
  const metaOptions = {
    metaId,
    imdbId,
    logo,
    // Landscape AniList banner when available, else the TMDB backdrop; toMeta
    // falls back to the trailer still or poster when both are null.
    background: banner || artwork.backdrop,
    imdbLookup,
    preferences,
    anilistId,
    kitsuId,
  };
  const meta = mapping.toMeta(full, characters, {
    ...metaOptions,
    videos: richVideos.length ? richVideos : null,
  });

  // A partial Kitsu episode list must not hide episodes Yomi knows about:
  // merge the synthesized videos for everything Kitsu did not cover.
  if (richVideos.length && expectedEpisodes !== null && expectedEpisodes > richVideos.length) {
    // The fallback uses the same raw numbering as a partial Kitsu list, so
    // season:episode keys line up and only real gaps are filled.
    const fallback = mapping.toMeta(
      full,
      characters,
      partialKitsu ? { ...metaOptions, imdbLookup: null } : metaOptions
    );
    if (Array.isArray(fallback.videos)) meta.videos = mergeVideos(meta.videos || [], fallback.videos);
  }

  // The TVDB poster only fills a missing one; ids and videos are untouched.
  if (!meta.poster && artwork.poster) meta.poster = artwork.poster;

  meta.type = compatibleType(type, meta.type);
  addAliases(state && state.aliasIndex, malId, full);
  return meta;
}

module.exports = { loadMeta };
