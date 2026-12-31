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
const { franchise, groupedVideos, addonImdbId } = require('./franchise');
const external = require('./external');
const resolution = require('./resolution');
const ids = require('./ids');
const { makeEpisodeLookup } = require('./refresh');
const { createTtlCache } = require('../lib/ttlCache');
const episodePages = createTtlCache({ maxSize: 48, defaultTtlMs: 30 * 60_000 });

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
  for (const row of Array.isArray(full.titles) ? full.titles : []) push(row?.title);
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
      poster: mapping.posterOf(full),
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

// An ongoing show has no final count. Kitsu may preallocate hundreds of
// empty future rows. Bound the list using the first and last local MAL
// pages, sharing a single deadline, without fetching every intervening page.
async function ongoingEpisodes(getJson, malId) {
  const signal = AbortSignal.timeout(4500);
  const page = (n) => getJson('/anime/' + malId + '/episodes?page=' + n, { signal });
  try {
    const first = await page(1);
    const last = first.pagination?.last_visible_page;
    if (!Number.isSafeInteger(last) || last < 1 || last > 50) return null;
    const tail = last === 1 ? first : await page(last);
    if (tail.pagination?.has_next_page !== false || !tail.data?.length) return null;
    const offset = (last - 1) * 100;
    if (!tail.data.every((row, i) => row.mal_id === offset + i + 1) || tail.data.length > 100) return null;
    if (!Array.isArray(first.data) || first.data.length > 100 ||
        !first.data.every((row, i) => row?.mal_id === i + 1)) return null;
    const rows = new Map();
    for (const row of [...first.data, ...tail.data]) rows.set(row.mal_id, row);
    return { count: offset + tail.data.length, rows };
  } catch {
    return null;
  }
}

// Fill gaps only when MAL numbering and the returned video list line up.
// Never spend one request per episode, or move an existing playable ID.
async function fillEpisodeGaps(getJson, malId, videos, listing, pagesCache) {
  if (!videos?.length || (!pagesCache && !videos.some(v => v.released && !listing?.rows.has(v.episode)))) return;
  const direct = videos.every((v, i) => v.season === 1 && v.episode === i + 1);
  // Split seasons can display S3E13 while retaining the MAL entry's :1
  // stream ID. Require consecutive coordinates and independent date anchors.
  const first = videos[0];
  if (!direct && (listing || !Number.isSafeInteger(first.season) || first.season < 1 ||
      !Number.isSafeInteger(first.episode) || first.episode < 1 ||
      !videos.every((v, i) => v.id === 'mal:' + malId + ':' + (i + 1) &&
        v.absoluteEpisode === i + 1 && v.season === first.season && v.episode === first.episode + i))) return;
  const apply = data => {
    for (const row of data) {
      const video = videos[row.mal_id - 1];
      if (!video || video.released) continue;
      const date = mapping.normalizeAirdate(row.aired);
      if (date) video.released = date;
      if (row.title && /^Episode \d+$/.test(video.title)) video.title = row.title;
    }
  };
  // Only the projection of validated, complete interior pages is reused.
  // Incremental reads advance to the next gap without refetching all pages.
  const cache = direct && listing && pagesCache;
  const key = page => malId + ':' + page;
  if (cache) {
    for (let page = 2; page < Math.ceil(videos.length / 100); page++) {
      const cached = cache.get(key(page));
      if (cached) apply(cached);
    }
  }
  const pages = new Set();
  for (const [i, video] of videos.entries()) {
    if (!video.released && !listing?.rows.has(i + 1)) pages.add(Math.ceil((i + 1) / 100));
    if (pages.size === 4) break;
  }
  if (!pages.size) return;
  const queue = [...pages];
  const signal = AbortSignal.timeout(2000);
  async function worker() {
    while (queue.length && !signal.aborted) {
      const page = queue.shift();
      const start = (page - 1) * 100;
      try {
        const { data } = await getJson('/anime/' + malId + '/episodes?page=' + page, { signal });
        if (signal.aborted || !Array.isArray(data) || data.length > 100 ||
            !data.every((row, i) => row?.mal_id === start + i + 1)) continue;
        if (!direct) {
          const anchors = new Set();
          const conflict = data.some(row => {
            const known = mapping.normalizeAirdate(videos[row.mal_id - 1]?.released);
            const aired = mapping.normalizeAirdate(row.aired);
            if (!known || !aired) return false;
            anchors.add(aired.slice(0, 10));
            return known.slice(0, 10) !== aired.slice(0, 10);
          });
          if (conflict || anchors.size < 2) continue;
        }
        if (cache && data.length === 100 && data.every(row => mapping.normalizeAirdate(row.aired))) {
          cache.set(key(page), data.map(({ mal_id, title, aired }) => ({ mal_id, title, aired })));
        }
        apply(data);
      } catch { /* optional page, keep available fields */ }
    }
  }
  await Promise.all([worker(), worker()]);
}

// Some linked providers supply only a show-level IMDb ID. When the local
// mapping has multiple owners and no safe group, keep the exact show ID
// and use verified episode IDs instead of guessing a MAL season.
async function accountSeriesMeta(id, type) {
  const series = await external.getSeriesRecord(id);
  if (!series?.name || series.id !== id || !series.videos.get(id + ':1:1')) return null;
  const videos = [];
  for (const [key, row] of series.videos) {
    if (!row) continue;
    const [, season, episode] = key.split(':');
    const released = mapping.normalizeAirdate(row.released);
    videos.push({
      id: key, season: Number(season), episode: Number(episode),
      title: row.title || 'Episode ' + episode,
      ...(released && { released }),
      ...(row.overview && { overview: row.overview }),
      ...(row.thumbnail && { thumbnail: row.thumbnail }),
    });
  }
  videos.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return {
    id, type: compatibleType(type, 'series'), imdb_id: id, name: series.name, videos,
    ...(series.poster && { poster: series.poster, posterShape: 'poster' }),
    ...(series.background && { background: series.background }),
    ...(series.description && { description: series.description }),
  };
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
  const group = !resolved?.malId ? franchise(state, metaId, preferences) : null;
  const malId = positiveInt(group?.malId || resolved?.malId);
  if (!malId) {
    const personal = preferences?.account || preferences?.accounts?.length;
    if (personal && !preferences.sfw && type !== 'movie' && resolved?.ambiguous && canonicalImdbId(metaId)) {
      return accountSeriesMeta(metaId, type);
    }
    return null;
  }

  // Start alongside MAL so a cache miss does not add a serial round trip.
  const canFetchGroup = group && type !== 'movie';
  const details = canFetchGroup ? external.getSeriesVideos(metaId).catch(() => null) : null;
  const airings = canFetchGroup ? external.getAirings(metaId).catch(() => null) : null;
  const [fullResult, charactersResult] = await Promise.allSettled([
    getJson(`/anime/${malId}/full`),
    getJson(`/anime/${malId}/characters`, { includeStaff: true }),
  ]);

  if (fullResult.status === 'rejected') {
    // Stremio expects a meta-shaped 404 for unknown titles; only a 404 maps
    // to "not found", every other upstream failure is a server error.
    if (fullResult.reason && fullResult.reason.status === 404) return null;
    throw fullResult.reason;
  }

  let full = fullResult.value && fullResult.value.data;
  if (!full || full.mal_id !== malId) return null;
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
  let imdbId = canonicalImdbId(metaId) || addonImdbId(malId, canonicalImdbId(record && record.imdbId));
  const imdbPromise = imdbId
    ? Promise.resolve(imdbId)
    : external
        .findImdbIdByTitle(primaryTitle, mapping.yearOf(full), {
          titleType: titleTypeOf(full, type),
          alternateTitles: alternateTitlesOf(full, primaryTitle),
        })
        .then(canonicalImdbId);

  let kitsuId = positiveInt(resolved?.kitsuId) || positiveInt(record && record.kitsuId);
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

  // Episode listing and Kitsu pagination don't depend on artwork or IMDb.
  const ongoing = !isMovie && full.airing && full.episodes == null;
  const listingPromise = ongoing ? ongoingEpisodes(getJson, malId) : null;
  const episodesPromise = kitsuPromise.then(id => id && !isMovie ? external.getEpisodes(id) : []).catch(() => []);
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

  const [listing, source] = await Promise.all([listingPromise, episodesPromise]);
  if (listing) full = { ...full, episodes: listing.count };
  const expectedEpisodes = Number.isInteger(full.episodes) && full.episodes > 0 ? full.episodes : null;
  let richVideos = [];
  let partialKitsu = false;
  if (kitsuId && !isMovie) {
    let episodes = source;
    if (ongoing) {
      // Only use a numeric cutoff when valid source rows use absolute episode
      // numbers. Season resets must not be mistaken for future episodes.
      const valid = [];
      const numbers = new Set();
      let lastKnown = 0;
      for (const row of source) {
        const a = row?.attributes || row || {};
        if (!Number.isInteger(a.number) || a.number <= 0) continue;
        if (a.airdate || a.canonicalTitle || a.synopsis || Object.values(a.titles || {}).some(Boolean)) {
          lastKnown = Math.max(lastKnown, a.number);
        }
        valid.push(a);
        numbers.add(a.number);
      }
      if (valid.length && numbers.size === valid.length) {
        const limit = listing?.count || lastKnown;
        // Kitsu sometimes switches back to season 1 for placeholders
        // after hundreds of globally numbered episodes. Normalize before
        // sorting so positional IMDb lookups cannot shift titles and IDs.
        episodes = valid
          .filter((a) => a.number <= limit)
          .map((a) => ({ ...a, seasonNumber: 1 }));
      }
    }
    // A partial Kitsu list shifts the positional absolute numbers, so the
    // IMDb episode lookup would attach the wrong season/episode. Only map
    // with imdbLookup once we know the usable row count covers expectedEpisodes.
    const uniqueNumbers = new Set();
    for (const row of episodes) {
      const a = row?.attributes || row || {};
      if (Number.isInteger(a.number) && a.number > 0) uniqueNumbers.add(`${Number.isInteger(a.seasonNumber) && a.seasonNumber > 0 ? a.seasonNumber : 1}:${a.number}`);
    }
    partialKitsu = expectedEpisodes !== null && uniqueNumbers.size < expectedEpisodes;
    richVideos = mapping.kitsuEpisodeVideos(episodes, metaId, partialKitsu ? null : imdbLookup);
    if (!partialKitsu && expectedEpisodes !== null && richVideos.length < expectedEpisodes) {
      partialKitsu = true;
      richVideos = richVideos.length ? mapping.kitsuEpisodeVideos(episodes, metaId, null) : [];
    }
  }
  const artwork = await artworkPromise;

  const anilistId = positiveInt(record && record.anilistId);
  const metaOptions = {
    metaId,
    staff: charactersResult.status === 'fulfilled' ? charactersResult.value?.staff : null,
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

  if (listing && meta.videos?.length &&
      meta.videos.every((v, i) => v.season === 1 && v.episode === i + 1)) {
    for (const video of meta.videos) {
      const row = listing.rows.get(video.episode);
      if (!row) continue;
      if (row.title && (!video.title || /^Episode \d+$/i.test(video.title))) video.title = row.title;
      const date = mapping.normalizeAirdate(row.aired);
      if (date && !video.released) video.released = date;
    }
  }

  if (!group && !isMovie && meta.videos?.length) {
    const supplement = addonImdbId(malId, record?.imdbId) === imdbId && imdbId &&
      meta.videos.some(v => v.released && (!v.thumbnail || !v.overview));
    const [source, schedule] = await Promise.all([
      supplement ? external.getSeriesVideos(imdbId).catch(() => null) : null,
      supplement && meta.videos.length >= 100 ? external.getAirings(imdbId).catch(() => null) : null,
      fillEpisodeGaps(getJson, malId, meta.videos, listing,
        listing && (!richVideos.length || richVideos.some(v => v.released && !listing.rows.has(v.episode))) ? episodePages : null),
    ]);
    mapping.fillByBroadcastDate(meta.videos, source, schedule);
    if (schedule?.url) {
      meta.links = [...(meta.links || []).slice(0, 19), {
        name: 'TVmaze (CC BY-SA)', category: 'external', url: schedule.url,
      }];
    }
  }
  if (group) {
    if (isMovie) return null;
    const [series, schedule] = await Promise.all([details, airings]);
    meta.videos = groupedVideos(group, metaId, meta.videos || [], series, schedule);
    if (schedule && series) {
      meta.links = [...(meta.links || []).slice(0, 19), {
        name: 'TVmaze (CC BY-SA)', category: 'external', url: schedule.url,
      }];
    }
  }

  // The TVDB poster only fills a missing one; ids and videos are untouched.
  if (!meta.poster && artwork.poster) meta.poster = artwork.poster;

  meta.type = compatibleType(type, meta.type);
  addAliases(state && state.aliasIndex, malId, full);
  return meta;
}

module.exports = { loadMeta, fillEpisodeGaps };
