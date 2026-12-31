// Yomi Anime Meta (merged into the Yomi process): a Stremio catalog+meta
// addon backed by this same process's local Jikan-compatible /v4 API.
//
// This module owns the HTTP surface and the catalog definitions. Dataset
// state, upstream HTTP, id parsing, title resolution, the meta pipeline, the
// manifest/configure routes and local search live in their own modules
// (state.js, apiClient.js, ids.js, resolution.js, meta.js, routes.js,
// manifest.js, localSearch.js) and are wired together here.

const { toPreview, anilistPreview } = require('./mapping');
const { state, startAddonRefresh, getAddonState } = require('./state');
const { getJson } = require('./apiClient');
const accounts = require('../accounts');
const session = require('../linking/session');
const smart = require('./smartLists');
const { titleIdOf } = require('./ids');
const { resolveTitleId, preferredPreview } = require('./resolution');
const { franchise } = require('./franchise');
const { loadMeta } = require('./meta');
const { addonRoutes } = require('./routes');
const { discoveryCatalogs } = require('./manifest');
const { localSearch } = require('./localSearch');
const { expandQuery, rankPage } = require('./search');
const { getKitsuCatalog, getAnilistCatalog } = require('./external');
const { skipOf, collectWindow, collectGrouped, snapshotWindow, collectResolved, createExpiringCache } = require('./catalog');

// Provider page sizes differ: Yomi/Jikan and AniList page 25 rows, Kitsu at
// most 20 (external.js), and Kitsu snapshots store page 1 only. skip is an
// item offset, so each provider converts it with its own page size.
const CATALOG_PAGE_SIZE = 25;
const ANILIST_PAGE_SIZE = 25;
const KITSU_PAGE_SIZE = 20;
// Output page size choices (a user preference can cap the returned window).
const PAGE_SIZE_CHOICES = new Set([10, 20, 25]);
const CATALOG_CACHE = 'public, max-age=1800, stale-while-revalidate=86400';
// A catalog request may name a type that differs from the manifest entry
// (AIOStreams forwards type overrides); only the known types are accepted.
const CATALOG_TYPES = new Set(['anime', 'series', 'movie']);
const TITLE_LANGUAGES = new Set(['english', 'romaji', 'japanese']);

const GENRE_EXTRA = [{ name: 'genre' }, { name: 'skip' }];
const SKIP_EXTRA = [{ name: 'skip' }];
const SEARCH_EXTRA = [{ name: 'search', isRequired: true }, { name: 'skip' }];

// Every catalog keeps its identity when a genre is selected: genreQuery
// mirrors its type/status/order instead of collapsing to "most members".
// `sfw` is forwarded to the Jikan-compatible API where it is supported;
// top/anime has no sfw view, so sfwViaSearch swaps in the equivalent /anime
// query (sfw=true, same identity, no genre).
const DECADE_RANGES = Object.freeze({
  '2020s': { start: '2020-01-01', end: '2029-12-31' },
  '2010s': { start: '2010-01-01', end: '2019-12-31' },
  '2000s': { start: '2000-01-01', end: '2009-12-31' },
  '1990s': { start: '1990-01-01', end: '1999-12-31' },
  '1980s': { start: '1980-01-01', end: '1989-12-31' },
  classic: { start: '1917-01-01', end: '1979-12-31' },
});
const DECADE_EXTRA = [{ name: 'decade', options: ['2020s', '2010s', '2000s', '1990s', '1980s', 'Classic'] }];

const CATALOGS = [
  {
    id: 'yomi-top-airing',
    name: 'Yomi Top Airing',
    type: 'anime',
    extra: GENRE_EXTRA,
    // continuing=true keeps long-running shows (seasons/now excludes them by default).
    path: (page, sfw) => `/seasons/now?page=${page}&limit=${CATALOG_PAGE_SIZE}&continuing=true${sfwParam(sfw)}`,
    genreQuery: { status: 'airing', order_by: 'members' },
  },
  {
    id: 'yomi-popular',
    name: 'Yomi Most Popular',
    type: 'anime',
    extra: [...GENRE_EXTRA, ...DECADE_EXTRA],
    path: (page) => `/top/anime?filter=bypopularity&page=${page}&limit=${CATALOG_PAGE_SIZE}`,
    genreQuery: { order_by: 'members' },
    sfwViaSearch: true,
  },
  {
    id: 'yomi-rating',
    name: 'Yomi Highest Rated',
    type: 'anime',
    extra: [...GENRE_EXTRA, ...DECADE_EXTRA],
    path: (page) => `/top/anime?page=${page}&limit=${CATALOG_PAGE_SIZE}`,
    genreQuery: { order_by: 'score' },
    sfwViaSearch: true,
  },
  {
    id: 'yomi-top-movie',
    name: 'Yomi Top Movies',
    type: 'movie',
    extra: [...GENRE_EXTRA, ...DECADE_EXTRA],
    path: (page) => `/top/anime?type=movie&page=${page}&limit=${CATALOG_PAGE_SIZE}`,
    genreQuery: { type: 'movie', order_by: 'score' },
    sfwViaSearch: true,
  },
  {
    id: 'yomi-completed-tv',
    name: 'Yomi Top Completed TV Series',
    type: 'anime',
    extra: [...GENRE_EXTRA, ...DECADE_EXTRA],
    genreQuery: { type: 'tv', status: 'complete', order_by: 'score' },
    viaSearch: true,
  },
  {
    id: 'yomi-rated-ona',
    name: 'Yomi Top Web Series (ONA)',
    type: 'anime',
    extra: [...GENRE_EXTRA, ...DECADE_EXTRA],
    genreQuery: { type: 'ona', order_by: 'score' },
    viaSearch: true,
  },
  {
    id: 'yomi-search',
    name: 'Yomi Anime Search',
    type: 'anime',
    extra: SEARCH_EXTRA,
    search: true,
  },
  {
    id: 'yomi-search-series',
    name: 'Yomi Series Search',
    type: 'series',
    extra: SEARCH_EXTRA,
    search: true,
    // Stremio "series" maps to MAL TV entries.
    searchType: 'tv',
  },
  {
    id: 'yomi-search-movie',
    name: 'Yomi Movie Search',
    type: 'movie',
    extra: SEARCH_EXTRA,
    search: true,
    searchType: 'movie',
  },
  {
    id: 'yomi-last-videos',
    name: 'Last videos',
    type: 'series',
    extra: [{ name: 'lastVideosIds', isRequired: true }, { name: 'skip' }],
    lastVideos: true,
  },
  {
    id: 'anilist-trending',
    name: 'AniList Trending',
    type: 'anime',
    extra: SKIP_EXTRA,
    anilistSort: 'TRENDING_DESC',
  },
  {
    id: 'anilist-popular',
    name: 'AniList Most Popular',
    type: 'anime',
    extra: SKIP_EXTRA,
    anilistSort: 'POPULARITY_DESC',
  },
  {
    id: 'yomi-trending',
    name: 'Yomi Trending',
    type: 'anime',
    extra: GENRE_EXTRA,
    kitsuKind: 'trending',
    genreQuery: { order_by: 'members' },
  },
  {
    id: 'yomi-upcoming',
    name: 'Yomi Upcoming',
    type: 'anime',
    extra: GENRE_EXTRA,
    kitsuKind: 'upcoming',
    genreQuery: { status: 'upcoming', order_by: 'members' },
  },
  {
    id: 'yomi-ova',
    name: 'Yomi OVAs',
    type: 'movie',
    extra: GENRE_EXTRA,
    kitsuKind: 'ova',
    genreQuery: { type: 'ova', order_by: 'score' },
  },
  {
    id: 'yomi-special',
    name: 'Yomi Specials',
    type: 'movie',
    extra: GENRE_EXTRA,
    kitsuKind: 'special',
    genreQuery: { type: 'special', order_by: 'score' },
  },
  // Seasonal/Airing Today/Studio/Hidden Gems/Random definitions live with
  // discoveryPath() in manifest.js.
  ...discoveryCatalogs(CATALOG_PAGE_SIZE),
];

const MANIFEST = {
  id: 'yomi.anime-meta',
  version: require('../../package.json').version,
  name: 'Yomi',
  description: 'Self-hosted anime catalogs and metadata with Kitsu, AniList and AniDB ID support.',
  resources: ['catalog', 'meta'],
  types: ['anime', 'series', 'movie'],
  idPrefixes: ['kitsu:', 'mal:', 'anilist:', 'anidb:'],
  catalogs: CATALOGS.map((c) => ({
    type: c.type,
    id: c.id,
    name: c.name,
    extra: c.extra,
  })),
  behaviorHints: { configurable: false },
};

function sendJson(res, status, body, cacheControl) {
  res.set('Cache-Control', cacheControl || 'no-store');
  res.status(status).json(body);
}

function sfwParam(sfw) {
  return sfw ? '&sfw=true' : '';
}

function isTruthy(value) {
  return value === '' || value === 'true' || value === '1' || value === true;
}

// MAL's most explicit age rating ("Rx - Hentai" from the detail page).
function isExplicitRating(rating) {
  return typeof rating === 'string' && /^rx\b/i.test(rating.trim());
}

// MAL's age-rating vocabulary: G, PG, PG-13, R, R+ and Rx (explicit). SFW
// needs a recognized non-Rx value: a missing, empty or unknown rating cannot
// prove a title is safe.
const SFW_RATING = /^(PG-13|PG|G|R\+|R|Rx)(?![A-Za-z0-9])/i;

/** True for a recognized MAL age rating that is not Rx. */
function isSfwRating(rating) {
  if (typeof rating !== 'string') return false;
  const match = SFW_RATING.exec(rating.trim());
  return Boolean(match) && match[1].toLowerCase() !== 'rx';
}

// Extras can arrive in the path (/catalog/.../genre=Action.json) and as plain
// query parameters (?genre=Action&sfw=true); path values win.
function extrasFromQuery(query) {
  const out = {};
  for (const [key, value] of Object.entries(query || {})) {
    if (Array.isArray(value)) out[key] = value.join(',');
    else if (value !== undefined && value !== null && typeof value !== 'object') out[key] = String(value);
  }
  return out;
}

function parseExtras(extraSegment) {
  const out = {};
  if (!extraSegment) return out;
  // The path segment is passed through raw by addonHandler; URLSearchParams
  // does the single query-layer decode. Decoding anywhere else corrupted
  // values (a '+' became a space) and threw URIError on a literal '%'.
  for (const [key, value] of new URLSearchParams(extraSegment)) {
    out[key] = value;
  }
  return out;
}

/** Output window size: a 10/20/25 preference, else the default 25. */
function outputPageSize(preferences) {
  const size = Number(preferences && preferences.pageSize);
  return PAGE_SIZE_CHOICES.has(size) ? size : CATALOG_PAGE_SIZE;
}

function languageOfPreference(preferences) {
  const language = preferences && typeof preferences.language === 'string' ? preferences.language.toLowerCase() : null;
  return TITLE_LANGUAGES.has(language) ? language : null;
}

/** Configured catalog whitelist: an empty array selects nothing, absent = all. */
function catalogSelected(catalog, preferences) {
  const raw = preferences && preferences.catalogs;
  if (!Array.isArray(raw)) return true;
  return raw.includes(catalog.id);
}

const { resolvePosterTemplate, buildPosterUrl } = require('./posterTemplate');

function applyPosterTemplate(preview, ctx) {
  if (!preview || !preview.id) return preview;
  const template = resolvePosterTemplate();
  if (!template) return preview;
  const ids = {};
  const idStr = String(preview.id);
  const malMatch = /^mal:(\d+)$/.exec(idStr);
  const ttMatch = /^(tt\d+)$/.exec(idStr);
  if (ttMatch) ids.imdbId = ttMatch[1];
  if (malMatch) {
    ids.malId = Number.parseInt(malMatch[1], 10);
    const cw = state && state.crosswalk && typeof state.crosswalk.byMalId === 'function'
      ? state.crosswalk.byMalId(ids.malId)
      : null;
    if (cw) {
      if (cw.imdbId) ids.imdbId = cw.imdbId;
      if (cw.tvdbId) ids.tvdbId = cw.tvdbId;
      if (cw.tmdbId) ids.tmdbId = cw.tmdbId;
    }
    const ep = state && state.episodeIndex ? state.episodeIndex[String(ids.malId)] : null;
    if (ep) {
      if (!ids.tvdbId && ep.tvdbId) ids.tvdbId = ep.tvdbId;
      if (!ids.tmdbId && ep.tmdbId) ids.tmdbId = ep.tmdbId;
    }
  }
  const url = buildPosterUrl(template, ids, preview.type || (ctx && ctx.type));
  return url ? { ...preview, poster: url } : preview;
}

function previewOf(entry, ctx) {
  const preview = toPreview(entry, ctx.type, ctx.preferences);
  if (!preview) return null;
  const remapped = preferredPreview(state, preview, ctx.preferences);
  return applyPosterTemplate(remapped, ctx);
}

function kitsuName(entry, language) {
  const titles = entry.titles || {};
  if (language === 'japanese') return titles.ja_jp || entry.name;
  if (language === 'romaji') return titles.en_jp || entry.name;
  return entry.name;
}

// Each group expires independently so one failed request cannot hide
// themes or demographics for the full six-hour cache lifetime.
async function loadGenreGroup(filter) {
  const map = new Map();
  try {
    const json = await getJson(`/genres/anime?filter=${filter}`);
    for (const g of json.data || []) {
      if (g && g.name && Number.isInteger(g.mal_id)) {
        map.set(String(g.name).toLowerCase(), g.mal_id);
      }
    }
  } catch {
    return { value: map, ok: false };
  }
  return { value: map, ok: map.size > 0 };
}

const genreGroups = ['genres', 'themes', 'demographics'].map((filter) =>
  createExpiringCache(() => loadGenreGroup(filter))
);

async function resolveGenreId(name) {
  const key = String(name || '').trim().toLowerCase();
  const groups = await Promise.all(genreGroups.map((get) => get()));
  // Preserve the original last-group-wins order for duplicate names.
  return groups.findLast((group) => group.has(key))?.get(key) || null;
}

// Genre browsing and sfw browsing of ranked catalogs go through /anime, so
// carry the catalog's identity (type/status/order) into that query.
function identitySearchPath(catalog, page, sfw, genreId, decadeRange = null) {
  const identity = catalog.genreQuery || {};
  const params = new URLSearchParams();
  if (genreId) params.set('genres', String(genreId));
  if (identity.type) params.set('type', identity.type);
  if (identity.status) params.set('status', identity.status);
  if (decadeRange) {
    params.set('start_date', decadeRange.start);
    params.set('end_date', decadeRange.end);
  }
  params.set('order_by', identity.order_by || 'members');
  params.set('sort', identity.sort || 'desc');
  if (sfw) params.set('sfw', 'true');
  params.set('page', String(page));
  params.set('limit', String(CATALOG_PAGE_SIZE));
  return `/anime?${params.toString()}`;
}

const { createTtlCache } = require('../lib/ttlCache');
const groupedCursors = createTtlCache({ maxSize: 64, defaultTtlMs: 30 * 60_000 });

async function previewWindow(ctx, source, pageSize, fetchPage, project) {
  const options = { skip: ctx.skip, pageSize, windowSize: ctx.windowSize };
  if (ctx.preferences?.seasonGrouping !== 'grouped') {
    const entries = await collectWindow(fetchPage, options);
    return (await project(entries)).filter(Boolean);
  }
  // Preserve nulls until after terminal-page detection.
  return collectGrouped(async (page) => {
    const raw = await fetchPage(page);
    return { ...raw, items: await project(raw.items) };
  }, {
    ...options, cache: groupedCursors,
    key: [source, ctx.type, ctx.preferences.idPreference, languageOfPreference(ctx.preferences)],
  });
}

function yomiWindow(ctx, pathForPage, pageSize, emptyOn404 = false) {
  const source = ctx.searchTerm ? [pathForPage(1), ctx.searchTerm] : pathForPage(1);
  return previewWindow(ctx, source, pageSize, async (page) => {
    const path = pathForPage(page);
    if (!path) return { items: [], hasNextPage: false };
    try {
      const json = await getJson(path);
      const rows = Array.isArray(json.data) ? json.data : [];
      return {
        items: ctx.searchTerm ? rankPage(rows, ctx.searchTerm) : rows,
        hasNextPage: json.pagination?.has_next_page,
      };
    } catch (err) {
      if (emptyOn404 && err?.status === 404) return { items: [], hasNextPage: false };
      throw err;
    }
  }, (items) => items.map((entry) => previewOf(entry, ctx)));
}

function searchPathFor(catalog, term, page, sfw) {
  const params = new URLSearchParams();
  params.set('q', term);
  if (catalog.searchType) params.set('type', catalog.searchType);
  if (sfw) params.set('sfw', 'true');
  params.set('page', String(page));
  params.set('limit', String(CATALOG_PAGE_SIZE));
  return `/anime?${params.toString()}`;
}


async function sendYomiCatalog(res, ctx, pathForPage, onEmpty) {
  const metas = await yomiWindow(ctx, pathForPage, CATALOG_PAGE_SIZE);
  if (onEmpty && !metas.length) return onEmpty();
  return sendJson(res, 200, { metas }, CATALOG_CACHE);
}

async function sendAnilistCatalog(res, catalog, ctx, sfw) {
  const metas = await previewWindow(ctx, ['anilist', catalog.anilistSort, sfw], ANILIST_PAGE_SIZE,
    async (page) => ({ items: await getAnilistCatalog(catalog.anilistSort, page, sfw) }),
    (items) => items.map((m) => {
      const preview = anilistPreview(m, ctx.type, ctx.preferences);
      return preview && preferredPreview(state, preview, ctx.preferences);
    }));
  return sendJson(res, 200, { metas }, CATALOG_CACHE);
}

const KITSU_RESOLVE_WORKERS = 4;
const KITSU_RESOLVE_BUDGET_MS = 1500;

// Process-wide live Kitsu catalog resolutions. A slot is held until the
// underlying resolution settles - not until the request stops waiting - so
// stalled upstreams cannot accumulate across pages. Local crosswalk answers
// never take a slot.
let liveKitsuResolutions = 0;

/**
 * Unique local crosswalk answer for a Kitsu id.
 * @returns {{malId: number}|{ambiguous: true}|null}
 */
function localKitsuHit(kitsuId) {
  const crosswalk = state.crosswalk;
  if (!crosswalk) return null;
  if (typeof crosswalk.resolve === 'function') {
    const result = crosswalk.resolve('kitsu', kitsuId) || {};
    const malIds = [];
    for (const record of Array.isArray(result.candidates) ? result.candidates : []) {
      const malId = record && record.malId;
      if (Number.isInteger(malId) && malId > 0 && !malIds.includes(malId)) malIds.push(malId);
    }
    if (malIds.length > 1) return { ambiguous: true };
    return malIds.length === 1 ? { malId: malIds[0] } : null;
  }
  const record = typeof crosswalk.byKitsuId === 'function' ? crosswalk.byKitsuId(kitsuId) : null;
  return record && Number.isInteger(record.malId) && record.malId > 0 ? { malId: record.malId } : null;
}

/**
 * Resolve Kitsu entries with bounded work. At most `workers` live resolutions
 * run concurrently (process-wide) and share one request deadline:
 *  - a unique local crosswalk hit resolves immediately, even when saturated;
 *  - an ambiguous crosswalk id keeps the native kitsu: id;
 *  - with no free live slot the entry keeps its native kitsu: id at once;
 *  - a live resolution that outlives the deadline keeps its slot until it
 *    actually settles, so later pages cannot pile up more work.
 * Results are indexed by entry position, so output order is preserved.
 */
async function resolveKitsuEntries(entries, resolve, { workers = KITSU_RESOLVE_WORKERS, budgetMs = KITSU_RESOLVE_BUDGET_MS } = {}) {
  const malIds = new Array(entries.length).fill(null);
  // Local crosswalk answers are decided up front for every entry, so the same
  // id resolves identically on every page regardless of live-slot pressure.
  const pending = [];
  for (let index = 0; index < entries.length; index += 1) {
    const local = localKitsuHit(entries[index].kitsuId);
    if (local && local.malId) malIds[index] = local.malId;
    else if (!(local && local.ambiguous)) pending.push(index);
  }
  const deadline = Date.now() + budgetMs;
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const index = pending[next];
      next += 1;
      if (liveKitsuResolutions >= KITSU_RESOLVE_WORKERS) continue;

      liveKitsuResolutions += 1;
      let timer;
      // The slot is released in this chain's finally, i.e. only when the real
      // resolution settles - never when the request's race times out.
      const live = Promise.resolve()
        .then(() => resolve(entries[index]))
        .finally(() => {
          liveKitsuResolutions -= 1;
        });
      const timeout = new Promise((done) => {
        timer = setTimeout(() => done(null), remaining);
        if (typeof timer.unref === 'function') timer.unref();
      });
      try {
        const hit = await Promise.race([live, timeout]);
        if (hit && !hit.ambiguous && hit.malId) malIds[index] = hit.malId;
      } catch {
        // Unresolvable keeps the kitsu: fallback.
      } finally {
        clearTimeout(timer);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, entries.length) }, () => worker()));
  return malIds;
}

async function handleKitsuCatalog(res, catalog, ctx, sfw) {
  const language = languageOfPreference(ctx.preferences);
  // Snapshots are English, non-SFW page 1 only: bypass them when the caller
  // asked for sfw or another title language.
  const snapshot = !sfw && (!language || language === 'english') && state.kitsuSnapshots
    ? state.kitsuSnapshots[catalog.kitsuKind]
    : null;
  // A snapshot is built through the crosswalk, so unmapped entries can be
  // dropped: anything shorter than a full raw Kitsu page would shift every
  // later live offset. Only a complete page is trustworthy.
  const complete = Array.isArray(snapshot) && snapshot.length >= KITSU_PAGE_SIZE;
  const grouped = ctx.preferences?.seasonGrouping === 'grouped';
  const fromSnapshot = complete && !grouped && snapshotWindow(snapshot, ctx.skip, ctx.windowSize);
  const projectSnapshot = (items) => items.map((meta) =>
    preferredPreview(state, { ...meta, type: ctx.type }, ctx.preferences)
  );
  if (fromSnapshot) return sendJson(res, 200, { metas: projectSnapshot(fromSnapshot) }, CATALOG_CACHE);

  const metas = await previewWindow(ctx, ['kitsu', catalog.kitsuKind, sfw, Boolean(complete)], KITSU_PAGE_SIZE,
    async (page) => ({
      items: grouped && complete && page === 1 ? snapshot : await getKitsuCatalog(catalog.kitsuKind, page, sfw),
    }),
    (items) => items === snapshot ? projectSnapshot(items) : kitsuPreviews(items, ctx, language));
  return sendJson(res, 200, { metas }, CATALOG_CACHE);
}

async function kitsuPreviews(entries, ctx, language) {
  // One preview per upstream entry: skip is an offset into this list, so an
  // unresolvable id falls back to a kitsu: preview instead of being dropped.
  const malIds = await resolveKitsuEntries(entries, (entry) =>
    resolveTitleId(state, `kitsu:${entry.kitsuId}`)
  );
  const metas = [];
  entries.forEach((entry, index) => {
    const malId = malIds[index];
    const preview = {
      id: malId ? `mal:${malId}` : `kitsu:${entry.kitsuId}`,
      type: ctx.type,
      name: kitsuName(entry, language),
      posterShape: 'poster',
    };
    if (entry.poster) preview.poster = entry.poster;
    if (entry.year) preview.releaseInfo = String(entry.year);
    if (entry.rating) preview.imdbRating = entry.rating;
    if (entry.genres && entry.genres.length) preview.genres = entry.genres;
    metas.push(preferredPreview(state, preview, ctx.preferences));
  });
  return metas;
}

// Keep scrolling on the same index after an empty or unavailable first page.
const localSearchPages = createTtlCache({ maxSize: 128, defaultTtlMs: 5 * 60_000 });

async function handleSearchCatalog(res, catalog, ctx, extras, sfw) {
  const raw = String(extras.search || '').trim();
  if (!raw || raw.length > 256) return sendJson(res, 200, { metas: [] });
  const term = expandQuery(raw);
  const key = JSON.stringify([ctx.type, catalog.searchType, term, sfw, ctx.preferences?.seasonGrouping, ctx.preferences?.idPreference]);
  const fromIndex = () => {
    const metas = localSearch(state.aliasIndex, {
      term,
      type: ctx.type,
      skip: ctx.skip,
      limit: ctx.windowSize,
      sfw,
      project: (preview) => applyPosterTemplate(preferredPreview(state, preview, ctx.preferences), ctx),
    });
    if (!ctx.skip && metas.length && term.length >= 3) localSearchPages.set(key, true);
    return sendJson(res, 200, { metas }, 'private, max-age=30');
  };
  // MAL rejects queries shorter than 3 characters; the local index can match.
  if (term.length < 3 || (ctx.skip && localSearchPages.has(key))) return fromIndex();
  if (!ctx.skip) localSearchPages.delete(key);
  try {
    // Only a first-page miss may start a local search. A terminal page
    // must not silently switch data sources and restart pagination.
    return await sendYomiCatalog(res, { ...ctx, searchTerm: raw }, (page) => searchPathFor(catalog, term, page, sfw),
      !sfw && !ctx.skip ? fromIndex : null);
  } catch {
    if (ctx.skip) return sendJson(res, 200, { metas: [] }, 'private, no-store');
    return fromIndex();
  }
}

const RANDOM_SFW_PAGES = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayNumber(date = new Date()) {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / DAY_MS);
}

// Deterministic Fisher-Yates permutation of 1..count, seeded by the UTC day:
// the same day always yields the same order, so a skip sequence is stable and
// never repeats a page.
function seededPageOrder(seed, count) {
  const order = Array.from({ length: count }, (_, i) => i + 1);
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// SFW Random: /top/anime has no sfw view. Use the first four pages of the
// score-ranked /anime sfw list (100 entries - stopping there stays inside the
// API's deep-filter budget) in a UTC-day-seeded page order.
async function handleRandomSfw(res, ctx, pageSize) {
  const order = seededPageOrder(utcDayNumber(), RANDOM_SFW_PAGES);
  if (ctx.skip >= RANDOM_SFW_PAGES * pageSize) return sendJson(res, 200, { metas: [] }, CATALOG_CACHE);

  const first = Math.floor(ctx.skip / pageSize);
  const within = ctx.skip % pageSize;
  const entries = [];
  for (let index = first; index < order.length && entries.length < within + ctx.windowSize; index += 1) {
    const json = await getJson(
      `/anime?order_by=score&sort=desc&sfw=true&page=${order[index]}&limit=${pageSize}`
    );
    const data = Array.isArray(json.data) ? json.data : [];
    entries.push(...data);
    if (data.length < pageSize) break;
  }
  const metas = entries.slice(within, within + ctx.windowSize).map((entry) => previewOf(entry, ctx)).filter(Boolean);
  return sendJson(res, 200, { metas }, CATALOG_CACHE);
}

async function handleDiscoveryCatalog(res, catalog, ctx, extras, sfw) {
  const pageSize = Number.isInteger(catalog.pageSize) && catalog.pageSize > 0 ? catalog.pageSize : CATALOG_PAGE_SIZE;
  // Random has no sfw view on /top/anime: walk a deterministic UTC-day
  // permutation of the first four score-ranked /anime sfw pages instead.
  if (sfw && catalog.id === 'yomi-random') return handleRandomSfw(res, ctx, pageSize);
  const pathForPage = (page) => {
    const pathname = catalog.path(page, extras);
    if (!pathname) return null;
    if (!sfw) return pathname;
    // /anime, /seasons, /schedules and /producers accept sfw=true; any other
    // discovery endpoint cannot filter, so it stays empty.
    const supportsSfw =
      pathname.startsWith('/anime?') ||
      pathname.startsWith('/seasons/') ||
      pathname.startsWith('/schedules?') ||
      /^\/producers\/\d+\/anime(\?|$)/.test(pathname);
    if (!supportsSfw) return null;
    return pathname + (pathname.includes('?') ? '&sfw=true' : '?sfw=true');
  };
  if (!pathForPage(1)) return sendJson(res, 200, { metas: [] });

  const metas = await yomiWindow(ctx, pathForPage, pageSize, true);
  return sendJson(res, 200, { metas }, CATALOG_CACHE);
}

const ACCOUNT_CATALOG_STATUS = {
  'yomi-acct-resume': 'resume',
  'yomi-acct-airing': 'airing',
  'yomi-acct-picks': 'picks',
  'yomi-acct-watching': 'watching',
  'yomi-acct-plan': 'plan',
  'yomi-acct-completed': 'completed',
  'yomi-acct-hold': 'hold',
  'yomi-acct-dropped': 'dropped',
};

const ACCOUNT_STATUS_SET = new Set(Object.values(ACCOUNT_CATALOG_STATUS));
const ACCOUNT_PROVIDER_SET = new Set(['anilist', 'trakt', 'simkl', 'mal', 'kitsu']);

function parseAccountCatalog(id) {
  if (typeof id !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(ACCOUNT_CATALOG_STATUS, id)) {
    return { provider: null, status: ACCOUNT_CATALOG_STATUS[id] };
  }
  const match = /^yomi-acct-([a-z]+)-([a-z]+)$/.exec(id);
  if (!match) return null;
  const [, provider, status] = match;
  if (!ACCOUNT_PROVIDER_SET.has(provider) || !ACCOUNT_STATUS_SET.has(status)) return null;
  return { provider, status };
}

function accountHandleFor(preferences, provider) {
  if (!preferences || typeof preferences !== 'object') return null;
  if (provider && Array.isArray(preferences.accounts)) {
    for (const handle of preferences.accounts) {
      try {
        const account = accounts.get(handle);
        if (account && account.status === 'linked' && account.provider === provider) return handle;
      } catch {
        // Ignore invalid/missing handles.
      }
    }
    return null;
  }
  return typeof preferences.account === 'string' ? preferences.account : null;
}

// Account catalogs fan out one /full enrichment per returned row on top of the
// provider list call. One request gets a total budget (list + enrichment) and a
// small worker pool, so a slow provider or a huge library cannot hold the
// player; a deep skip only ever enriches the requested window.
const ACCOUNT_CATALOG_DEADLINE_MS = intEnv('ACCOUNT_CATALOG_DEADLINE_MS', 7000, 50, 15000);
const ACCOUNT_RESOLVE_WORKERS = 4;

// Stremio opens several views of the same list simultaneously. Share only
// the pending read, never the finished response or a user's rendered cards.
const pendingLists = new Map();
function readAccountList(handle, status, deadline, allWatched) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(null);
  const key = handle + ':' + (allWatched ? 'watched' : status);
  let entry = pendingLists.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created = { controller, waiters: 0, promise: null, settled: false };
    created.promise = Promise.resolve()
      .then(async () => {
        const options = { handle, status, allWatched, signal: controller.signal };
        try {
          return await session.fetchLinkedList(options);
        } catch (err) {
          // One retry within the original deadline, never on auth or rate limits.
          if (err.code !== 'network_error' || controller.signal.aborted) throw err;
          return session.fetchLinkedList(options);
        }
      })
      .finally(() => {
        created.settled = true;
        if (pendingLists.get(key) === created) pendingLists.delete(key);
      });
    // Prevent unhandled rejection when all waiters timed out or aborted early.
    created.promise.catch(() => {});
    entry = created;
    if (pendingLists.size < 128) pendingLists.set(key, entry);
  }
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    let done = false;
    const leave = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      entry.waiters -= 1;
      if (entry.waiters === 0 && !entry.settled) {
        if (pendingLists.get(key) === entry) pendingLists.delete(key);
        entry.controller.abort();
      }
    };
    const timer = setTimeout(() => {
      leave();
      resolve(null);
    }, remaining);
    if (typeof timer.unref === 'function') timer.unref();
    entry.promise.then(
      (value) => { leave(); resolve(value); },
      (err) => { leave(); reject(err); }
    );
  });
}

/** Positive safe integer from a number or a digit string, else null. */
function positiveId(value) {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number.parseInt(value, 10) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Deterministic card for one account-list entry: no upstream work, so skip
 * offsets stay stable across requests and deep skips stay cheap. Ids are
 * validated into the spaces the addon can serve (mal/kitsu/anilist numbers,
 * canonical tt imdb ids); a title-only entry keeps its display card with a
 * deterministic synthetic id.
 */
function accountCard(item, ctx) {
  if (!item || typeof item !== 'object') return null;
  const malId = positiveId(item.malId);
  const anilistId = positiveId(item.anilistId);
  const kitsuId = positiveId(item.kitsuId);
  const imdbId = typeof item.imdbId === 'string' && /^tt\d+$/.test(item.imdbId) ? item.imdbId : null;
  const id = malId
    ? `mal:${malId}`
    : anilistId
      ? `anilist:${anilistId}`
      : imdbId || (kitsuId ? `kitsu:${kitsuId}` : null);
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 200) : null;
  if (!id && !title) return null;
  const year = positiveId(item.year);
  const poster = typeof item.poster === 'string' && /^https?:\/\//i.test(item.poster) ? item.poster : null;
  return {
    key: id || `title:${title}`,
    note: item.note,
    malId,
    fallback: {
      id: id || `yomi-acct:${Buffer.from(title).toString('base64url').slice(0, 40)}`,
      type: ctx.type,
      name: title || id,
      ...(poster ? { poster } : {}),
      ...(year ? { releaseInfo: String(year) } : {}),
    },
  };
}

/** Return only a currently linked account. */
function linkedAccount(handle) {
  try {
    const account = accounts.get(handle);
    return account?.status === 'linked' ? account : null;
  } catch {
    return null;
  }
}

/**
 * One account-catalog row. A MAL id is enriched through the same /full call
 * the player would make; under SFW only a recognized non-Rx MAL rating is
 * kept - explicit, missing, empty or unknown ratings are dropped. Other id
 * spaces are already a complete card, but under SFW their rating is unknown,
 * so they are dropped too.
 */
async function accountPreview(card, ctx, deadline) {
  if (!card.malId) {
    if (ctx.sfw) return null;
    const preview = preferredPreview(state, card.fallback, ctx.preferences);
    // An IMDb poster needs no crosswalk or episode download. Leave the
    // optional Stremio image service disabled alongside Cinemeta.
    if (!preview.poster && /^tt\d+$/.test(preview.id) && process.env.CINEMETA_EPISODES !== 'false') {
      return { ...preview, poster: 'https://images.metahub.space/poster/medium/' + preview.id + '/img' };
    }
    return preview;
  }
  let full = null;
  try {
    const json = await boundedByDeadline(
      (signal) => getJson(`/anime/${card.malId}/full`, { signal }),
      deadline
    );
    full = json && json.data ? json.data : null;
  } catch {
    full = null;
  }
  if (full) {
    if (ctx.sfw && !isSfwRating(full.rating)) return null;
    const preview = toPreview(full, ctx.type, ctx.preferences);
    if (preview) return preferredPreview(state, preview, ctx.preferences);
  }
  // No usable record (404, upstream error or deadline): keep the card by its
  // usable mal id, except under SFW where the rating could not be verified.
  return ctx.sfw ? null : preferredPreview(state, card.fallback, ctx.preferences);
}

/**
 * Map `work` over `items` with at most `workers` calls in flight, preserving
 * order. No new call starts once `deadline` (epoch ms) has passed.
 */
async function mapBounded(items, workers, deadline, work) {
  const results = new Array(items.length).fill(null);
  let next = 0;
  const run = async () => {
    while (next < items.length && Date.now() < deadline) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, run));
  return results;
}

async function handleAccountCatalog(res, catalog, ctx, extras, preferences) {
  // Capability URL: the opaque handle in the token authorizes read-only list
  // access. Every answer - empty, partial or failed - is private to the user.
  const sendPrivate = (body) => sendJson(res, 200, body, 'private, no-store');
  const parsed = parseAccountCatalog(catalog.id);
  const status = parsed ? parsed.status : null;
  const handle = parsed ? accountHandleFor(preferences, parsed.provider) : null;
  // Local exits first: no handle, an unknown status or a revoked account never
  // reaches a provider.
  const account = handle && status && linkedAccount(handle);
  if (!account) return sendPrivate({ metas: [] });
  const { provider } = account;
  const stillLinked = () => {
    const current = linkedAccount(handle);
    return current && current.provider === provider;
  };
  if (parsed.provider && parsed.provider !== provider) return sendPrivate({ metas: [] });
  const isView = ['resume', 'airing', 'picks'].includes(status);
  if (isView && !smart.smartViews(provider).some(([id]) => id === status)) return sendPrivate({ metas: [] });

  // One budget covers the provider list call and the enrichment below.
  const deadline = Date.now() + ACCOUNT_CATALOG_DEADLINE_MS;
  let items;
  try {
    const requested = isView ? 'watching' : status;
    const allWatched = provider === 'trakt' && ['watching', 'completed'].includes(requested);
    items = await readAccountList(handle, requested, deadline, allWatched);
    if (allWatched && Array.isArray(items)) items = items.filter(item => item.status === requested);
  } catch (err) {
    res.set('X-Yomi-List', err.code === 'rate_limited' ? 'rate-limited' : 'unavailable');
    return sendPrivate({ metas: [] });
  }
  if (!Array.isArray(items)) {
    res.set('X-Yomi-List', 'timeout');
    return sendPrivate({ metas: [] });
  }
  // The account may have been revoked while the provider call was in flight.
  if (!stillLinked()) return sendPrivate({ metas: [] });

  try {
    if (status === 'resume') items = smart.resume(items);
    if (status === 'airing') items = smart.airing(items);
    if (status === 'picks') {
      items = await smart.picks(items, async (id) => {
        const json = await boundedByDeadline((signal) => getJson('/anime/' + id + '/recommendations', { signal }), deadline);
        return json?.data;
      });
      if (!stillLinked()) return sendPrivate({ metas: [] });
    }
    const cards = [];
    const seen = new Set();
    for (const item of items) {
      const card = accountCard(item, ctx);
      if (!card || seen.has(card.key)) continue;
      seen.add(card.key);
      cards.push(card);
    }
    const start = ctx.skip || 0;
    const limit = ctx.windowSize || CATALOG_PAGE_SIZE;
    // A deep skip slices directly: only the requested window is enriched.
    const window = cards.slice(start, start + limit);
    const previews = await mapBounded(window, ACCOUNT_RESOLVE_WORKERS, deadline, (card) =>
      accountPreview(card, ctx, deadline)
    );
    const metas = [];
    previews.forEach((preview, index) => {
      const card = window[index];
      const result = preview || (!ctx.sfw && preferredPreview(state, card.fallback, ctx.preferences));
      if (!result) return;
      metas.push(card.note ? { ...result, description: [card.note, result.description].filter(Boolean).join('\n') } : result);
    });
    // Revocation can also happen during enrichment: never answer after it.
    if (!stillLinked()) return sendPrivate({ metas: [] });
    return sendPrivate({ metas });
  } catch {
    return sendPrivate({ metas: [] });
  }
}

const { fetchCustomListItems } = require('./customLists');
const CUSTOM_LIST_TTL_MS = 30 * 60 * 1000;
const customListCache = createTtlCache({ maxSize: 50, defaultTtlMs: CUSTOM_LIST_TTL_MS });

async function handleCustomListCatalog(res, catalog, ctx) {
  const lists = Array.isArray(state.customLists) ? state.customLists : [];
  const list = lists.find((entry) => `yomi-list-${entry.slug}` === catalog.id);
  if (!list) return sendJson(res, 404, { metas: [] });
  // External feed previews have no reliable age rating, even on cache hits.
  if (ctx.sfw) return sendJson(res, 200, { metas: [] });

  const cacheKey = `${list.slug}:${list.url}`;
  const items = await customListCache.getOrLoad(cacheKey, async () => {
    let traktClientId = process.env.TRAKT_CLIENT_ID || null;
    if (list.source === 'trakt') {
      try {
        const settings = require('../settings');
        traktClientId = settings.resolve('trakt:clientId', traktClientId || '').value || null;
      } catch {
        // Keep the environment fallback when the settings store is unavailable.
      }
    }
    try {
      return await fetchCustomListItems(list, { traktClientId });
    } catch {
      return [];
    }
  }, { ttlMs: (rows) => rows.length ? CUSTOM_LIST_TTL_MS : 30_000 });
  // Transient provider failures can look like empty lists. Allow a quick retry.
  if (!items.length) return sendJson(res, 200, { metas: [] });
  const start = ctx.skip || 0;
  const limit = ctx.windowSize || CATALOG_PAGE_SIZE;
  const slice = items.slice(start, start + limit).map((item) => ({
    ...item,
    type: ctx.type || item.type,
  }));
  return sendJson(res, 200, { metas: slice }, CATALOG_CACHE);
}

/**
 * @param {object} [preferences] User preferences: { catalogs, sfw, pageSize,
 *   language, idPreference }. catalogs is the manifest whitelist, sfw wins
 *   over the request extra, pageSize caps the returned window to 10/20/25,
 *   and language/idPreference reach the preview mappers.
 */
async function handleCatalog(res, requestedType, id, extraSegment, query, preferences) {
  const prefs = preferences && typeof preferences === 'object' ? preferences : {};
  let catalog = CATALOGS.find((c) => c.id === id);
  const isCustomList = typeof id === 'string' && id.startsWith('yomi-list-');
  if (!catalog && parseAccountCatalog(id)) {
    catalog = { id, type: requestedType === 'movie' ? 'movie' : 'series' };
  }
  if (!catalog && isCustomList) {
    catalog = { id, type: requestedType === 'movie' ? 'movie' : 'series', customList: true };
  }
  if (!catalog || !catalogSelected(catalog, prefs)) return sendJson(res, 404, { metas: [] });
  // AIOStreams forwards type overrides for a known catalog id; echo the
  // requested type on every preview instead of the manifest one.
  const type = CATALOG_TYPES.has(requestedType) ? requestedType : catalog.type;
  const extras = { ...extrasFromQuery(query), ...parseExtras(extraSegment) };
  const sfw = isTruthy(prefs.sfw !== undefined ? prefs.sfw : extras.sfw);
  const ctx = {
    type,
    sfw,
    skip: skipOf(extras),
    windowSize: outputPageSize(prefs),
    preferences: prefs,
  };

  try {
    if (catalog.customList) {
      return await handleCustomListCatalog(res, catalog, ctx);
    }
    if (parseAccountCatalog(catalog.id)) {
      return await handleAccountCatalog(res, catalog, ctx, extras, prefs);
    }
    if (catalog.discovery) {
      return await handleDiscoveryCatalog(res, catalog, ctx, extras, sfw);
    }
    if (catalog.lastVideos) {
      return await handleLastVideos(res, extras.lastVideosIds || '', ctx);
    }
    if (catalog.search) {
      return await handleSearchCatalog(res, catalog, ctx, extras, sfw);
    }
    const decadeKey = typeof extras.decade === 'string' ? extras.decade.trim().toLowerCase() : '';
    const decadeRange = decadeKey && Object.prototype.hasOwnProperty.call(DECADE_RANGES, decadeKey)
      ? DECADE_RANGES[decadeKey]
      : null;
    if ((extras.genre || decadeRange || catalog.viaSearch) && catalog.genreQuery) {
      let genreId = null;
      if (extras.genre) {
        genreId = await resolveGenreId(extras.genre);
        if (!genreId) return sendJson(res, 200, { metas: [] });
      }
      return await sendYomiCatalog(res, ctx, (page) => identitySearchPath(catalog, page, sfw, genreId, decadeRange));
    }
    if (catalog.anilistSort) {
      return await sendAnilistCatalog(res, catalog, ctx, sfw);
    }
    if (catalog.kitsuKind) {
      return await handleKitsuCatalog(res, catalog, ctx, sfw);
    }
    if (sfw && catalog.sfwViaSearch) {
      // /top/anime has no sfw view: use the equivalent /anime query.
      return await sendYomiCatalog(res, ctx, (page) => identitySearchPath(catalog, page, true));
    }
    return await sendYomiCatalog(res, ctx, (page) => catalog.path(page, sfw));
  } catch (err) {
    // A bad upstream query (e.g. a too-short search term) is an empty
    // catalog, not a 502 - the player renders "no results" either way.
    if (err && err.status === 400) return sendJson(res, 200, { metas: [] });
    throw err;
  }
}

function intEnv(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name], 10);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

// Last Videos resolves library ids one at a time, and each id can fan out to
// Kitsu + Yuna + this process's own /v4 API. One request gets an overall
// budget and a bounded scan, so a cold upstream or a huge library cannot hold
// the player for minutes; ids resolved before the budget is spent are
// returned as partial rows. Both are env-tunable (read at load time).
const LAST_VIDEOS_DEADLINE_MS = intEnv('LAST_VIDEOS_DEADLINE_MS', 4000, 50, 15000);
const LAST_VIDEOS_MAX_SCAN = intEnv('LAST_VIDEOS_MAX_SCAN', 30, 1, 100);

/** Numeric Kitsu id of a canonical kitsu: title id, else null. */
function kitsuIdOf(titleId) {
  if (typeof titleId !== 'string' || !titleId.startsWith('kitsu:')) return null;
  const id = Number.parseInt(titleId.slice('kitsu:'.length), 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Resolve one title id under the process-wide live Kitsu cap shared with
 * resolveKitsuEntries. A local crosswalk answer (unique or ambiguous) never
 * takes a slot; when every slot is busy the id is left unresolved instead of
 * queuing more upstream work. A slot stays held until the resolution settles,
 * not until its caller stops waiting.
 */
async function resolveWithKitsuSlots(titleId) {
  const kitsuId = kitsuIdOf(titleId);
  if (kitsuId === null || localKitsuHit(kitsuId)) return resolveTitleId(state, titleId);
  if (liveKitsuResolutions >= KITSU_RESOLVE_WORKERS) return null;
  liveKitsuResolutions += 1;
  try {
    return await resolveTitleId(state, titleId);
  } finally {
    liveKitsuResolutions -= 1;
  }
}

/**
 * Wait for `work(signal)` at most until `deadline` (epoch ms). On timeout this
 * resolves to null - never the abort Event - and aborts `signal` so in-flight
 * upstream work can be cancelled; the timer is cleared as soon as the race
 * settles, so a fast item leaves nothing behind. The underlying work is not
 * otherwise stopped: its own upstream timeouts bound it.
 */
function boundedByDeadline(work, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(null);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, remaining);
    // A pending race must never keep the process alive.
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

/** One Last Videos row: resolve the id, load the MAL record, map a preview. */
async function resolveLastVideo(titleId, ctx, deadline, signal) {
  try {
    const resolved = await resolveWithKitsuSlots(titleId);
    const malId = !resolved?.malId
      ? franchise(state, titleId, ctx.preferences)?.malId
      : resolved?.malId;
    if (!malId) return null;
    // Never start the self-call once the request budget is spent.
    if (Date.now() >= deadline) return null;
    // The deadline's signal cancels this self-call when the request stops
    // waiting, instead of letting it run to its own upstream timeout.
    const { data: full } = await getJson(`/anime/${malId}/full`, { signal });
    // SFW must not surface explicit or unverified titles from the user's library.
    if (ctx.sfw && !isSfwRating(full && full.rating)) return null;
    const preview = toPreview(full, ctx.type, ctx.preferences);
    if (!preview) return null;
    preview.id = titleId;
    return preview;
  } catch {
    // One stale library id must not break the whole resume row.
    return null;
  }
}

async function handleLastVideos(res, lastVideosIds, ctx) {
  const titleIds = [...new Set(String(lastVideosIds).split(',').map(titleIdOf).filter(Boolean))];
  const deadline = Date.now() + LAST_VIDEOS_DEADLINE_MS;
  // skip counts resolved previews, so a stale library id does not shift the
  // following pages; the scan is bounded so a huge library cannot fan out,
  // and past the deadline the partial rows are returned instead of failing.
  const metas = await collectResolved(
    titleIds,
    (titleId) => boundedByDeadline((signal) => resolveLastVideo(titleId, ctx, deadline, signal), deadline),
    { skip: ctx.skip, pageSize: ctx.windowSize, maxScan: LAST_VIDEOS_MAX_SCAN, deadline }
  );
  // The response reflects the user's private library: never cache it.
  return sendJson(res, 200, { metas }, 'private, no-store');
}

const pendingMeta = new Map();

function verifiedAccountPrefs(preferences) {
  if (!preferences || typeof preferences !== 'object') return { prefs: preferences, personal: false };
  const isLinked = (handle) => {
    if (typeof handle !== 'string' || !handle) return false;
    try {
      return accounts.get(handle)?.status === 'linked';
    } catch {
      return false;
    }
  };
  const hasSingle = isLinked(preferences.account);
  const linkedList = Array.isArray(preferences.accounts) ? preferences.accounts.filter(isLinked) : [];
  if (hasSingle || linkedList.length) {
    if (!hasSingle && Array.isArray(preferences.accounts) && linkedList.length !== preferences.accounts.length) {
      return { prefs: { ...preferences, accounts: linkedList }, personal: true };
    }
    return { prefs: preferences, personal: true };
  }
  if (preferences.account || (Array.isArray(preferences.accounts) && preferences.accounts.length)) {
    const cleaned = { ...preferences };
    delete cleaned.account;
    delete cleaned.accounts;
    return { prefs: cleaned, personal: false };
  }
  return { prefs: preferences, personal: false };
}

async function handleMeta(res, type, id, preferences) {
  const { prefs, personal } = verifiedAccountPrefs(preferences);
  // Stremio and aggregators may request the same title concurrently.
  // Share only identical in-flight work. Never retain a private response.
  const key = JSON.stringify([type, id, prefs]);
  let task = pendingMeta.get(key);
  if (!task) {
    task = loadMeta(state, type, id, prefs || null, getJson);
    if (pendingMeta.size < 128) {
      task = task.finally(() => pendingMeta.delete(key));
      pendingMeta.set(key, task);
    }
  }
  const meta = await task;
  if (!meta) return sendJson(res, 404, { meta: {} });
  return sendJson(res, 200, { meta }, personal ? 'private, no-store' : 'public, max-age=3600, stale-while-revalidate=86400');
}

function sendUpstreamError(res, err) {
  const status = err && err.status === 404 ? 404 : 502;
  // Never log err.message: upstream errors embed the requested path (search
  // terms, ids). The numeric status plus a fixed label is all operators need.
  const upstreamStatus = err && Number.isInteger(err.status) ? err.status : 0;
  console.error('[anime-meta] upstream failure', upstreamStatus);
  return sendJson(res, status, { error: 'upstream failure' });
}

/**
 * Request handler for /catalog/* and /meta/*. routes.js mounts it on both
 * the plain addon and the configured /:token addon, so req.preferences is
 * already decoded when a token was used.
 */
async function addonHandler(req, res, next) {
  try {
    const pathname = req.path;
    const segments = pathname.split('/').filter(Boolean);

    // /catalog/:type/:id.json and /catalog/:type/:id/:extra.json
    if (segments[0] === 'catalog' && segments.length >= 3) {
      const type = decodeURIComponent(segments[1]);
      const idSegment = decodeURIComponent(segments[2]).replace(/\.json$/, '');
      // Extras stay raw here: parseExtras lets URLSearchParams do the single
      // decode, so %2B/%26/%3D in a value survive instead of being re-split.
      const extraSegment = segments.slice(3).join('/').replace(/\.json$/, '') || null;
      return await handleCatalog(res, type, idSegment, extraSegment, req.query, req.preferences);
    }
    // /meta/:type/:id.json
    if (segments[0] === 'meta' && segments.length >= 3) {
      const idSegment = segments.slice(2).map((s) => decodeURIComponent(s)).join('/').replace(/\.json$/, '');
      return await handleMeta(res, decodeURIComponent(segments[1]), idSegment, req.preferences);
    }
    return next();
  } catch (err) {
    // Malformed percent-encoding in the path is the client's error: a
    // URIError carries no upstream status, so forwarding it would log a
    // fake status-0 upstream failure and answer 502.
    if (err instanceof URIError) return sendJson(res, 400, { error: 'invalid request path' });
    return sendUpstreamError(res, err);
  }
}

function createAddonRouter() {
  return addonRoutes({ manifest: MANIFEST, state, handler: addonHandler });
}

module.exports = { createAddonRouter, getAddonState, startAddonRefresh, handleCatalog, addonHandler, MANIFEST, CATALOGS };
