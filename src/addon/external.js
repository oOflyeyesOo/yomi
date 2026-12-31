// Best-effort ID resolution + episode enrichment from public APIs.
//
// Yomi speaks MAL IDs only. To serve kitsu:/anilist: meta requests (which
// anime-kitsu handles today) we resolve those IDs to MAL IDs, and to serve
// rich episode videos (titles, air dates, thumbnails) we pull episode data
// from Kitsu when a Kitsu entry can be identified. Every helper degrades
// to null/[] on any failure - enrichment must never break the meta itself.
//
// Every upstream answer is cached with a TTL + LRU bound and single-flight
// loading (src/lib/ttlCache.js): IDs and art are cached for a day or more,
// negative answers for minutes so a transient outage heals without a
// restart, and concurrent meta requests for one title share one fetch.

const { createTtlCache } = require('../lib/ttlCache');

const KITSU_BASE_URL = (process.env.KITSU_BASE_URL || 'https://kitsu.app/api/edge').replace(/\/+$/, '');
const ANILIST_URL = process.env.ANILIST_URL || 'https://graphql.anilist.co';
const YUNA_BASE_URL = (process.env.YUNA_BASE_URL || 'https://relations.yuna.moe/api/v2').replace(/\/+$/, '');
const LUMIERE_TIMEOUT_MS = 1500;
// Artwork is optional: never let it cost more than one second of a meta.
const ANILIST_BANNER_TIMEOUT_MS = intEnv('ANILIST_BANNER_TIMEOUT_MS', 1000, 50, 1000);
const FANART_API_BASE = (process.env.FANART_API_BASE || 'https://webservice.fanart.tv/v3').replace(/\/+$/, '');
const TIMEOUT_MS = 8000;

// Absolute http(s) base without embedded credentials or a query/fragment:
// the value is user input, and anything secret it carries must not be
// forwarded to the search URL.
function normalizeApiBase(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

// Read at call time: the stored setting (the value /health reports) wins
// over the environment, and an invalid stored value falls back to it.
function lumiereApiBase() {
  return (
    normalizeApiBase(configuredValue('lumiere:apiBase', '')) ||
    normalizeApiBase(process.env.LUMIERE_API_BASE)
  );
}

/** True when a validated Lumiere base is configured (stored or env). */
function isLumiereConfigured() {
  return Boolean(lumiereApiBase());
}

// A stored value (encrypted SQLite settings) wins over the environment. An
// unavailable store - locked database, missing master key - falls back to
// the env value: provider credentials must never break meta.
function configuredValue(name, envValue) {
  const fallback = typeof envValue === 'string' ? envValue : '';
  try {
    const settings = require('../settings');
    const value = settings.resolve(name, fallback).value;
    return typeof value === 'string' ? value : '';
  } catch {
    return fallback;
  }
}

function fanartApiKey() {
  return configuredValue('fanart:apiKey', process.env.FANART_APIKEY);
}

function tmdbToken() {
  return configuredValue('tmdb:token', process.env.TMDB_TOKEN);
}

function tvdbApiKey() {
  return configuredValue('tvdb:apiKey', process.env.TVDB_APIKEY);
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const TMDB_API_BASE = (process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, '');
const TVDB_API_BASE = (process.env.TVDB_API_BASE || 'https://api4.thetvdb.com/v4').replace(/\/+$/, '');
// TheTVDB bearer tokens last months; refresh well before they expire.
const TVDB_TOKEN_TTL_MS = 25 * DAY_MS;
// Artwork only ever comes from the providers' own image hosts: TMDB has one
// fixed host, TheTVDB artwork lives on its CDN allowlist.
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w1280';
const TMDB_BACKDROP_PATH = /^\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/;
const TVDB_ARTWORK_HOSTS = new Set(['artworks.thetvdb.com']);

function intEnv(name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const value = Number.parseInt(process.env[name], 10);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

// Kitsu rejects page[limit] above 20 with a 400; page through instead.
const EPISODE_PAGE_SIZE = 20;
// Overall budget for one episode list: long shows page 20 episodes at a time,
// so a deadline (and a safety cap) keeps one cold meta from fetching forever.
const EPISODE_DEADLINE_MS = intEnv('KITSU_EPISODE_DEADLINE_MS', 5000, 50);
const EPISODE_CONCURRENCY = intEnv('KITSU_EPISODE_CONCURRENCY', 4, 1, 8);
const EPISODE_MAX_PAGES = intEnv('KITSU_EPISODE_MAX_PAGES', 250, 1);

const caches = {
  mappings: createTtlCache({ maxSize: 2000, defaultTtlMs: DAY_MS, negativeTtlMs: 5 * MINUTE_MS }),
  relations: createTtlCache({ maxSize: 2000, defaultTtlMs: DAY_MS, negativeTtlMs: 5 * MINUTE_MS }),
  anilistMalId: createTtlCache({ maxSize: 2000, defaultTtlMs: DAY_MS, negativeTtlMs: 5 * MINUTE_MS }),
  kitsuLookup: createTtlCache({ maxSize: 1000, defaultTtlMs: DAY_MS, negativeTtlMs: 5 * MINUTE_MS }),
  airings: createTtlCache({ maxSize: 64, defaultTtlMs: 6 * HOUR_MS, negativeTtlMs: MINUTE_MS }),
  seriesVideos: createTtlCache({ maxSize: 64, defaultTtlMs: 6 * HOUR_MS, negativeTtlMs: MINUTE_MS }),
  episodes: createTtlCache({ maxSize: 500, defaultTtlMs: 6 * HOUR_MS, negativeTtlMs: 5 * MINUTE_MS }),
  anilistCatalog: createTtlCache({ maxSize: 200, defaultTtlMs: 15 * MINUTE_MS, negativeTtlMs: 2 * MINUTE_MS }),
  anilistBanner: createTtlCache({ maxSize: 5000, defaultTtlMs: 7 * DAY_MS, negativeTtlMs: HOUR_MS }),
  kitsuCatalog: createTtlCache({ maxSize: 200, defaultTtlMs: 30 * MINUTE_MS, negativeTtlMs: 2 * MINUTE_MS }),
  lumiere: createTtlCache({ maxSize: 10000, defaultTtlMs: DAY_MS, negativeTtlMs: 30 * MINUTE_MS }),
  logo: createTtlCache({ maxSize: 10000, defaultTtlMs: 7 * DAY_MS, negativeTtlMs: HOUR_MS }),
  tmdbFind: createTtlCache({ maxSize: 1000, defaultTtlMs: DAY_MS, negativeTtlMs: 30 * MINUTE_MS }),
  tvdbPoster: createTtlCache({ maxSize: 1000, defaultTtlMs: 7 * DAY_MS, negativeTtlMs: HOUR_MS }),
};

const KITSU_JSON_HEADERS = { accept: 'application/vnd.api+json' };

async function fetchJson(url, options = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const res = await fetch(url, {
    ...options,
    // Provider redirects could carry a request to another origin: reject them.
    redirect: 'error',
    signal,
    headers: { accept: 'application/json', ...(options.headers || {}) },
  });
  if (!res.ok) {
    const err = new Error(`${url} -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// One public request per show, independent of the number of MAL entries.
// Only accept the exact show and episode IDs. Cache public metadata only.
async function getSeriesRecord(imdbId) {
  if (!/^tt\d+$/.test(imdbId) || process.env.CINEMETA_EPISODES === 'false') return null;
  return caches.seriesVideos.getOrLoad(imdbId, async () => {
    try {
      const { meta } = await fetchJson('https://v3-cinemeta.strem.io/meta/series/' + imdbId + '.json', {
        signal: AbortSignal.timeout(intEnv('CINEMETA_TIMEOUT_MS', 2000, 100, 5000)),
      });
      if (meta?.id !== imdbId || meta.type !== 'series' || !Array.isArray(meta.videos)) return null;
      const videos = new Map();
      const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
      const safeUrl = (value) => (typeof value === 'string' && value.trim().length <= 2048 ? safeHttpsUrl(value.trim()) : null);
      for (const row of meta.videos.slice(0, 4096)) {
        const season = row?.season;
        const episode = row?.episode ?? row?.number;
        // Specials have no consistent numbering across providers.
        if (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1) continue;
        const id = imdbId + ':' + season + ':' + episode;
        if (row.id !== id || (row.number != null && row.number !== episode)) continue;
        if (videos.has(id)) {
          videos.set(id, null);
          continue;
        }
        videos.set(id, {
          title: text(row.name, 500) || text(row.title, 500),
          overview: text(row.overview, 4000) || text(row.description, 4000),
          released: text(row.released, 64) || text(row.firstAired, 64),
          thumbnail: safeUrl(row.thumbnail),
        });
      }
      if (!videos.size) return null;
      return {
        id: imdbId, videos,
        name: text(meta.name, 400),
        description: text(meta.description, 5000),
        poster: safeUrl(meta.poster),
        background: safeUrl(meta.background),
      };
    } catch (err) {
      warnProvider('cinemeta episodes', err);
      return null;
    }
  });
}

async function getSeriesVideos(imdbId) {
  const record = await getSeriesRecord(imdbId);
  return record?.videos || null;
}

// Reserve pairs of requests under TVmaze's public rate limit. Inspect the
// lookup redirect before following it, then verify the returned IMDb ID.
let lookups = [];
const inFlightAirings = new Set();
async function getAirings(imdbId) {
  if (!/^tt\d+$/.test(imdbId) || process.env.TVMAZE_EPISODES === 'false' ||
      process.env.CINEMETA_EPISODES === 'false') return null;
  const cached = caches.airings.get(imdbId);
  if (cached !== undefined) return cached;
  if (!inFlightAirings.has(imdbId)) {
    const now = Date.now();
    lookups = lookups.filter((at) => now - at < 12000);
    if (lookups.length >= 8) return null;
    lookups.push(now);
    inFlightAirings.add(imdbId);
  }
  return caches.airings.getOrLoad(imdbId, async () => {
    try {
      const signal = AbortSignal.timeout(2500);
      const headers = { 'user-agent': 'Yomi (https://github.com/oOflyeyesOo/yomi)' };
      const res = await fetch('https://api.tvmaze.com/lookup/shows?imdb=' + imdbId,
        { redirect: 'manual', signal, headers });
      await res.body?.cancel();
      const location = res.headers.get('location');
      if (![301, 302, 307, 308].includes(res.status) ||
          !/^https:\/\/api\.tvmaze\.com\/shows\/\d+$/.test(location)) return null;
      const show = await fetchJson(location + '?embed=episodeswithspecials', { signal, headers });
      const rows = show?._embedded?.episodeswithspecials;
      if (show?.externals?.imdb !== imdbId || !Array.isArray(rows)) return null;
      const dates = new Map();
      const coordinates = new Map();
      for (const row of rows.slice(0, 4096)) {
        const time = Date.parse(row?.airstamp);
        if (!Number.isFinite(time)) continue;
        const day = new Date(time).toISOString().slice(0, 10);
        const url = safeHttpsUrl(row.image?.medium);
        const airing = {
          day,
          regular: row.type === 'regular',
          thumbnail: url?.startsWith('https://static.tvmaze.com/uploads/images/') ? url : null,
          runtime: Number.isSafeInteger(row.runtime) && row.runtime > 0 ? row.runtime + ' min' : null,
        };
        dates.set(day, dates.has(day) ? null : airing);
        if (row.type === 'regular' && Number.isSafeInteger(row.season) && Number.isSafeInteger(row.number)) {
          const key = row.season + ':' + row.number;
          coordinates.set(key, coordinates.has(key) ? null : airing);
        }
      }
      return { dates, coordinates, url: location.replace('api.tvmaze.com', 'www.tvmaze.com') };
    } catch (err) {
      warnProvider('tvmaze episodes', err);
      return null;
    } finally {
      inFlightAirings.delete(imdbId);
    }
  });
}

function intOrNull(value) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Provider warnings carry a fixed label and, at most, the numeric HTTP
 * status: raw error messages embed upstream URLs and the ids they contain.
 */
function warnProvider(label, err) {
  const status = err && Number.isInteger(err.status) ? ` (status ${err.status})` : '';
  console.warn(`[anime-meta] ${label} failed${status}`);
}

/** Only absolute https URLs without credentials are safe artwork sources. */
function safeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Artwork URL that is https and never carries a provider key. */
function safeArtworkUrl(value, secret) {
  const url = safeHttpsUrl(value);
  if (!url) return null;
  if (secret && url.includes(secret)) return null;
  return url;
}

const isNegativeRelations = (value) => !value || Object.keys(value).length === 0;
const isNegativeMappings = (value) => !value || !(value.malId || value.anilistId || value.anidbId);

/** Kitsu anime id -> { malId, anilistId, anidbId } from its mappings. */
async function getMappings(kitsuId) {
  const id = intOrNull(kitsuId);
  if (!id) return null;
  try {
    return await caches.mappings.getOrLoad(String(id), async () => {
      const json = await fetchJson(`${KITSU_BASE_URL}/anime/${id}/mappings`, {
        headers: KITSU_JSON_HEADERS,
      });
      const out = { malId: null, anilistId: null, anidbId: null };
      for (const item of json.data || []) {
        const attrs = item.attributes || {};
        const site = String(attrs.externalSite || '').toLowerCase();
        const externalId = intOrNull(attrs.externalId);
        if (!externalId) continue;
        if (site.startsWith('myanimelist')) out.malId = externalId;
        else if (site.startsWith('anilist')) out.anilistId = externalId;
        else if (site === 'anidb') out.anidbId = externalId;
      }
      return out;
    }, { ttlMs: (value) => (isNegativeMappings(value) ? 5 * MINUTE_MS : undefined) });
  } catch (err) {
    warnProvider('kitsu mappings', err);
    return null;
  }
}

/** AniList anime id -> MAL id via GraphQL (no auth needed). */
async function getAnilistMalId(anilistId) {
  const id = intOrNull(anilistId);
  if (!id) return null;
  try {
    return await caches.anilistMalId.getOrLoad(String(id), async () => {
      const json = await fetchJson(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }',
          variables: { id },
        }),
      });
      return intOrNull(json && json.data && json.data.Media && json.data.Media.idMal);
    });
  } catch (err) {
    warnProvider('anilist lookup', err);
    return null;
  }
}

/**
 * Cross-source ID relations via the Yuna relations API - the same service
 * the upstream anime-kitsu addon uses for ID conversion
 * (lib/id_convert.js @1420ccb). Source names: myanimelist, kitsu,
 * anilist, anidb. Returns the raw relations object ({kitsu, myanimelist,
 * anilist, anidb} subset) or null.
 */
async function getRelations(source, id, include) {
  try {
    return await caches.relations.getOrLoad(`${source}:${id}:${include}`, async () => {
      const relations = await fetchJson(
        `${YUNA_BASE_URL}/ids?source=${source}&id=${id}&include=${include}`
      );
      return relations && typeof relations === 'object' ? relations : null;
    }, { ttlMs: (value) => (isNegativeRelations(value) ? 5 * MINUTE_MS : undefined) });
  } catch (err) {
    warnProvider('yuna relations', err);
    return null;
  }
}

/** AniDB id -> { malId, kitsuId } via Yuna (AniList/Kitsu expose no AniDB lookup). */
async function getByAnidbId(anidbId) {
  const relations = await getRelations('anidb', anidbId, 'myanimelist,kitsu,anilist');
  if (!relations) return null;
  const malId = intOrNull(relations.myanimelist);
  if (!malId) return null;
  return { malId, kitsuId: intOrNull(relations.kitsu) };
}

/**
 * Find the Kitsu entry for a MAL id. Primary: Yuna relations. Fallback:
 * title search verified through each candidate's mappings (Kitsu has no
 * reverse mal_id filter). Best-effort: returns the kitsu id or null.
 */
async function findKitsuIdByMalId(malId, titleHint) {
  const id = intOrNull(malId);
  if (!id) return null;
  const hint = String(titleHint || '');
  try {
    return await caches.kitsuLookup.getOrLoad(`${id}|${normalizeTitle(hint)}`, async () => {
      const relations = await getRelations('myanimelist', id, 'kitsu');
      const viaYuna = relations && intOrNull(relations.kitsu);
      if (viaYuna) return viaYuna;
      if (!hint) return null;
      const json = await fetchJson(
        `${KITSU_BASE_URL}/anime?filter[text]=${encodeURIComponent(hint)}&page[limit]=10`,
        { headers: KITSU_JSON_HEADERS }
      );
      for (const candidate of json.data || []) {
        const kitsuId = intOrNull(candidate.id);
        if (!kitsuId) continue;
        const mappings = await getMappings(kitsuId);
        if (mappings && mappings.malId === id) return kitsuId;
      }
      return null;
    });
  } catch (err) {
    warnProvider('kitsu reverse lookup', err);
    return null;
  }
}

function kitsuEpisodeUrl(kitsuId, offset) {
  return `${KITSU_BASE_URL}/anime/${kitsuId}/episodes?page[limit]=${EPISODE_PAGE_SIZE}&page[offset]=${offset}`;
}

/**
 * Every episode page for a Kitsu anime. Throws when the list is incomplete
 * (deadline, upstream failure, safety cap) so callers fall back to Yomi's
 * episode count instead of silently truncating a long show with a partial
 * list. `meta.count` from the first page drives the remaining page fetches,
 * which run with bounded concurrency.
 */
async function fetchEpisodesComplete(kitsuId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EPISODE_DEADLINE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const options = { signal: controller.signal, headers: KITSU_JSON_HEADERS };
    const first = await fetchJson(kitsuEpisodeUrl(kitsuId, 0), options);
    const pages = [Array.isArray(first.data) ? first.data : []];
    let total = Number.isInteger(first.meta && first.meta.count) ? first.meta.count : null;
    if (total !== null && total > EPISODE_MAX_PAGES * EPISODE_PAGE_SIZE) {
      throw new Error(`episode count ${total} exceeds the ${EPISODE_MAX_PAGES}-page safety cap`);
    }
    let fetched = pages[0].length;
    while (total === null ? pages[pages.length - 1].length === EPISODE_PAGE_SIZE : fetched < total) {
      const remaining = EPISODE_MAX_PAGES - pages.length;
      if (remaining <= 0) throw new Error(`more than ${EPISODE_MAX_PAGES} episode pages`);
      // Never schedule past the page cap, and never exceed the concurrency
      // bound: a known count must not turn a long show into dozens of
      // parallel requests that invite 429s.
      const wanted =
        total === null ? EPISODE_CONCURRENCY : Math.ceil((total - fetched) / EPISODE_PAGE_SIZE);
      const batch = Math.min(remaining, EPISODE_CONCURRENCY, wanted);
      const offsets = [];
      for (let i = 0; i < batch; i++) offsets.push((pages.length + i) * EPISODE_PAGE_SIZE);
      const results = await Promise.all(
        offsets.map((offset) => fetchJson(kitsuEpisodeUrl(kitsuId, offset), options))
      );
      let progressed = 0;
      for (const json of results) {
        const data = Array.isArray(json.data) ? json.data : [];
        pages.push(data);
        fetched += data.length;
        progressed += data.length;
        if (Number.isInteger(json.meta && json.meta.count)) total = json.meta.count;
      }
      if (progressed === 0) throw new Error('episode pagination stopped making progress');
    }
    // Pagination can shift under us; dedupe by Kitsu episode id before
    // deciding the list is complete.
    const byId = new Map();
    const withoutId = [];
    for (const episode of pages.flat()) {
      if (!episode) continue;
      if (episode.id != null) byId.set(String(episode.id), episode);
      else withoutId.push(episode);
    }
    const episodes = [...byId.values(), ...withoutId];
    if (total !== null && episodes.length < total) {
      throw new Error(`episode list incomplete: ${episodes.length}/${total}`);
    }
    return episodes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * All raw Kitsu episode resources for a kitsu anime id, or [] when the list
 * cannot be fetched completely (callers then synthesize from Yomi's count).
 * Complete lists are cached; failures are not, so they retry immediately.
 */
async function getEpisodes(kitsuId) {
  const id = intOrNull(kitsuId);
  if (!id) return [];
  try {
    return await caches.episodes.getOrLoad(String(id), () => fetchEpisodesComplete(id));
  } catch (err) {
    warnProvider('kitsu episodes', err);
    return [];
  }
}

/**
 * Per-episode metadata extracted from Kitsu (P3): the fields Stremio videos
 * display, in a stable shape. Deduped by Kitsu episode id, ordered by
 * season/episode. Callers that only need the summary can use this instead of
 * digging through the JSON:API attributes themselves.
 */
function extractEpisodeData(episodes) {
  if (!Array.isArray(episodes)) return [];
  const seen = new Set();
  const out = [];
  for (const episode of episodes) {
    if (!episode) continue;
    const attrs = episode.attributes || episode;
    const number = Number.parseInt(attrs.number, 10);
    if (!Number.isInteger(number) || number < 0) continue;
    const season = Number.isInteger(attrs.seasonNumber) && attrs.seasonNumber > 0 ? attrs.seasonNumber : 1;
    const titles = attrs.titles || {};
    const title = attrs.canonicalTitle || titles.en_us || titles.en_jp || titles.en || null;
    const key = episode.id != null
      ? `id:${episode.id}`
      : `${season}:${number}:${normalizeTitle(title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const thumbnail = attrs.thumbnail && attrs.thumbnail.original;
    out.push({
      id: episode.id != null ? String(episode.id) : null,
      number,
      season,
      title,
      airdate: typeof attrs.airdate === 'string' && attrs.airdate ? attrs.airdate : null,
      thumbnail: thumbnail || null,
      overview: attrs.synopsis || attrs.description || null,
      runtime: Number.isInteger(attrs.length) && attrs.length > 0 ? attrs.length : null,
    });
  }
  return out.sort((a, b) => a.season - b.season || a.number - b.number);
}

/** Normalized per-episode metadata for a Kitsu anime id (see extractEpisodeData). */
async function getEpisodeData(kitsuId) {
  return extractEpisodeData(await getEpisodes(kitsuId));
}

/**
 * One AniList catalog page (TRENDING_DESC / POPULARITY_DESC).
 * Returns raw Media entries or [] on failure.
 */
async function getAnilistCatalog(sort, page, sfw = false) {
  const safeSfw = Boolean(sfw);
  try {
    return await caches.anilistCatalog.getOrLoad(`${sort}:${page}:${safeSfw ? 'sfw' : 'all'}`, async () => {
      const select = 'idMal isAdult title { english romaji } coverImage { extraLarge large } averageScore seasonYear genres description';
      const query = safeSfw
        ? `query ($page: Int, $sort: [MediaSort]) { Page(page: $page, perPage: 25) { media(sort: $sort, type: ANIME, isAdult: false) { ${select} } } }`
        : `query ($page: Int, $sort: [MediaSort]) { Page(page: $page, perPage: 25) { media(sort: $sort, type: ANIME) { ${select} } } }`;
      const json = await fetchJson(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables: { page, sort: [sort] } }),
      });
      const media = json && json.data && json.data.Page && json.data.Page.media;
      const entries = Array.isArray(media) ? media : [];
      // Validate the attributes too: the provider filter must not be the
      // only guard keeping adult titles out of an SFW catalog.
      return safeSfw ? entries.filter((entry) => !(entry && entry.isAdult === true)) : entries;
    });
  } catch (err) {
    warnProvider('anilist catalog', err);
    return [];
  }
}

// Local IMDb index (LumiereDB, already running in the stack): fills
// imdb_id gaps the crosswalk lacks. Exact normalized-title match only -
// a near miss is worse than no IMDb ID - with the year and the expected
// title type as guards against same-named live-action remakes.
const LUMIERE_MAX_ALTERNATE_TITLES = 2;
const LUMIERE_MOVIE_TYPES = new Set(['movie', 'tvmovie', 'short', 'tvshort']);
const LUMIERE_SERIES_TYPES = new Set(['tvseries', 'tvminiseries', 'tvspecial']);

function normalizeTitleType(value) {
  const t = String(value || '').toLowerCase();
  if (!t) return null;
  if (t === 'movie' || t === 'film') return 'movie';
  if (t === 'series' || t === 'tv' || t.startsWith('tv')) return 'series';
  return null;
}

function matchesTitleType(itemType, wanted) {
  if (!wanted) return true;
  const t = String(itemType || '').toLowerCase();
  if (!t) return false;
  return wanted === 'movie' ? LUMIERE_MOVIE_TYPES.has(t) : LUMIERE_SERIES_TYPES.has(t);
}

function candidateTitles(item) {
  return [item.primaryTitle, item.originalTitle].map(normalizeTitle).filter(Boolean);
}

/**
 * Pick one IMDb candidate: title type must agree when the caller knows it,
 * the year must match exactly or within a year (anime often lists a season
 * year one off), and ambiguity means no ID rather than a guess.
 */
function pickImdbCandidate(candidates, year, titleType) {
  let pool = candidates;
  if (titleType) {
    pool = pool.filter((item) => matchesTitleType(item.titleType, titleType));
    if (!pool.length) return null;
  }
  const unique = new Map();
  for (const item of pool) unique.set(item.tconst, item);
  if (year !== null) {
    const dated = [...unique.values()].filter((item) => Number.isInteger(item.startYear));
    const exact = dated.filter((item) => item.startYear === year);
    if (exact.length === 1) return exact[0].tconst;
    if (exact.length > 1) return null;
    const near = dated.filter((item) => Math.abs(item.startYear - year) <= 1);
    return near.length === 1 ? near[0].tconst : null;
  }
  return unique.size === 1 ? [...unique.values()][0].tconst : null;
}

async function searchLumiere(base, query) {
  const res = await fetch(`${base}/search?query=${encodeURIComponent(query)}`, {
    // Lumiere is local: fail fast instead of the 8s upstream timeout.
    redirect: 'error',
    signal: AbortSignal.timeout(LUMIERE_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    const err = new Error(`lumiere search -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  return json && Array.isArray(json.items) ? json.items : [];
}

/**
 * Title -> IMDb id via LumiereDB. `title` is the primary title; optional
 * `options.alternateTitles` (synonyms, romaji) are tried when the primary
 * yields no usable match, and `options.titleType` ('movie' | 'series')
 * rejects candidates of the wrong kind. Exact normalized title only.
 */
async function findImdbIdByTitle(title, year, options = {}) {
  const base = lumiereApiBase();
  if (!base || !title) return null;
  const wanted = normalizeTitle(title);
  if (!wanted) return null;
  const yearKey = Number.isInteger(year) ? year : null;
  const titleType = normalizeTitleType(options.titleType);
  // Keep the caller's spelling for the search query; normalize only for
  // matching and the cache key.
  const alternates = [];
  for (const alt of Array.isArray(options.alternateTitles) ? options.alternateTitles : []) {
    const query = String(alt || '').trim();
    const normalized = normalizeTitle(query);
    if (!normalized || normalized === wanted || alternates.some((a) => a.normalized === normalized)) continue;
    alternates.push({ query, normalized });
    if (alternates.length >= LUMIERE_MAX_ALTERNATE_TITLES) break;
  }
  const accepted = new Set([wanted, ...alternates.map((a) => a.normalized)]);
  // The base is part of the key: a changed setting must take effect at once
  // instead of serving a negative cached against the previous endpoint.
  const cacheKey = `${base}|${wanted}|${yearKey === null ? '' : yearKey}|${titleType || ''}|${alternates.map((a) => a.normalized).join('|')}`;
  try {
    return await caches.lumiere.getOrLoad(cacheKey, async () => {
      const candidates = new Map();
      for (const query of [title, ...alternates.map((a) => a.query)]) {
        for (const item of await searchLumiere(base, query)) {
          const tconst = item && typeof item.tconst === 'string' ? item.tconst.trim().toLowerCase() : '';
          if (!/^tt\d+$/.test(tconst)) continue;
          if (!candidateTitles(item).some((name) => accepted.has(name))) continue;
          candidates.set(tconst, { ...item, tconst });
        }
        // Only short-circuit early on an exact-year match (or unique undated
        // match); let alternate titles run before accepting a ±1 year match.
        const pool = [...candidates.values()].filter((item) => !titleType || matchesTitleType(item.titleType, titleType));
        if (yearKey !== null) {
          const exact = pool.filter((item) => item.startYear === yearKey);
          if (exact.length === 1) return exact[0].tconst;
          if (exact.length > 1) return null;
        } else if (pool.length === 1) {
          return pool[0].tconst;
        }
      }
      return pickImdbCandidate([...candidates.values()], yearKey, titleType);
    }, { ttlMs: (value) => (value ? DAY_MS : 30 * MINUTE_MS) });
  } catch (err) {
    return null;
  }
}

const KITSU_CATALOG_PAGE_SIZE = 20;

function kitsuCatalogPath(kind, page, sfw) {
  const offset = (Math.max(page, 1) - 1) * KITSU_CATALOG_PAGE_SIZE;
  const paging = `page[limit]=${KITSU_CATALOG_PAGE_SIZE}&page[offset]=${offset}`;
  // Kitsu collection filters accept filter[nsfw]=false; the trending
  // endpoint may ignore it, so getKitsuCatalog validates the attributes too.
  const nsfw = sfw ? '&filter[nsfw]=false' : '';
  switch (kind) {
    case 'trending':
      return `/trending/anime?${paging}${nsfw}`;
    case 'upcoming':
      return `/anime?filter[status]=upcoming&sort=startDate&include=genres&${paging}${nsfw}`;
    case 'ova':
      return `/anime?filter[subtype]=OVA&sort=-averageRating&include=genres&${paging}${nsfw}`;
    case 'special':
      return `/anime?filter[subtype]=special&sort=-averageRating&include=genres&${paging}${nsfw}`;
    default:
      return null;
  }
}

function isAdultKitsuEntry(entry) {
  const attrs = (entry && entry.attributes) || {};
  if (attrs.nsfw === true) return true;
  return String(attrs.ageRating || '').toUpperCase() === 'R18';
}

function kitsuTitlesOf(attrs) {
  const titles = {};
  for (const [lang, value] of Object.entries((attrs && attrs.titles) || {})) {
    if (typeof value === 'string' && value) titles[lang] = value;
  }
  return titles;
}

async function getKitsuCatalog(kind, page, sfw = false) {
  const safeSfw = Boolean(sfw);
  const path = kitsuCatalogPath(kind, page, safeSfw);
  if (!path) return [];
  try {
    return await caches.kitsuCatalog.getOrLoad(`${kind}:${page}:${safeSfw ? 'sfw' : 'all'}`, async () => {
      const json = await fetchJson(`${KITSU_BASE_URL}${path}`, { headers: KITSU_JSON_HEADERS });
      const included = Array.isArray(json && json.included) ? json.included : [];
      const genreNameById = new Map();
      for (const inc of included) {
        if (inc && inc.type === 'genres' && inc.attributes && inc.attributes.name) {
          genreNameById.set(String(inc.id), inc.attributes.name);
        }
      }
      // The provider filter is best-effort (trending may ignore it), so drop
      // adult entries by their attributes as well.
      const entries = (Array.isArray(json && json.data) ? json.data : [])
        .filter((entry) => !safeSfw || !isAdultKitsuEntry(entry));
      const results = [];
      for (const entry of entries) {
        const kitsuId = intOrNull(entry && entry.id);
        if (!kitsuId) continue;
        const attrs = entry.attributes || {};
        const genreIds = entry.relationships && entry.relationships.genres && Array.isArray(entry.relationships.genres.data)
          ? entry.relationships.genres.data
          : [];
        const genres = genreIds.map((g) => genreNameById.get(String(g && g.id))).filter(Boolean);
        const avg = Number(attrs.averageRating);
        const titles = kitsuTitlesOf(attrs);
        const abbreviatedTitles = Array.isArray(attrs.abbreviatedTitles)
          ? attrs.abbreviatedTitles.filter((title) => typeof title === 'string' && title)
          : [];
        const result = {
          kitsuId,
          name: attrs.canonicalTitle || titles.en_us || titles.en_jp || titles.en || null,
          poster: (attrs.posterImage && (attrs.posterImage.large || attrs.posterImage.original)) || null,
          year: attrs.startDate ? Number.parseInt(String(attrs.startDate).slice(0, 4), 10) || null : null,
          rating: Number.isFinite(avg) && avg > 0 ? (avg / 20).toFixed(1) : null,
          genres,
        };
        // Alternate titles so catalog consumers can pick a language.
        if (Object.keys(titles).length) result.titles = titles;
        if (abbreviatedTitles.length) result.abbreviatedTitles = abbreviatedTitles;
        results.push(result);
      }
      return results.filter((e) => e.name);
    });
  } catch (err) {
    warnProvider('kitsu catalog', err);
    return [];
  }
}

async function findFanartArtworkByTvdbId(tvdbId) {
  const apiKey = fanartApiKey();
  if (!apiKey || !Number.isInteger(tvdbId) || tvdbId <= 0) return { logo: null, poster: null };
  try {
    const cached = await caches.logo.getOrLoad(String(tvdbId), async () => {
      // The key travels in a header, never in the URL, so it cannot leak
      // through request logs or error messages that embed the URL.
      const res = await fetch(`${FANART_API_BASE}/tv/${tvdbId}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
        headers: { accept: 'application/json', 'api-key': apiKey },
      });
      if (res.status === 404) return null; // definitive miss: cache it negative
      if (!res.ok) {
        const err = new Error(`fanart -> ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const json = await res.json();
      const logos = json && Array.isArray(json.clearlogo) ? json.clearlogo : [];
      const pickLogo = logos.find((l) => l && l.lang === 'en' && l.url) || logos.find((l) => l && l.url) || null;
      const posters = json && Array.isArray(json.tvposter) ? json.tvposter : [];
      const pickPoster = posters.find((p) => p && p.lang === 'en' && p.url) || posters.find((p) => p && p.url) || null;
      return {
        logo: pickLogo ? safeArtworkUrl(pickLogo.url, apiKey) : null,
        poster: pickPoster ? safeArtworkUrl(pickPoster.url, apiKey) : null,
      };
    });
    if (!cached) return { logo: null, poster: null };
    if (typeof cached === 'string') return { logo: cached, poster: null };
    return { logo: cached.logo || null, poster: cached.poster || null };
  } catch (err) {
    warnProvider('fanart logo', err);
    return { logo: null, poster: null };
  }
}

async function findLogoByTvdbId(tvdbId) {
  const artwork = await findFanartArtworkByTvdbId(tvdbId);
  return artwork.logo;
}

async function findFanartPosterByTvdbId(tvdbId) {
  const artwork = await findFanartArtworkByTvdbId(tvdbId);
  return artwork.poster;
}

// --- Optional TMDB / TheTVDB credentials -----------------------------------
// Both providers are user-keyed: with no key every helper returns null before
// any fetch, and a key only ever travels in a header or a POST body.

/** Fixed TMDB image URL from a validated relative backdrop path, or null. */
function tmdbBackdropUrl(value) {
  const path = typeof value === 'string' ? value.trim() : '';
  if (!TMDB_BACKDROP_PATH.test(path)) return null;
  return `${TMDB_IMAGE_BASE}${path}`;
}

function parseTmdbFind(json, titleType) {
  const movies = Array.isArray(json && json.movie_results) ? json.movie_results : [];
  const shows = Array.isArray(json && json.tv_results) ? json.tv_results : [];
  const movie = movies.find((entry) => entry && intOrNull(entry.id));
  const show = shows.find((entry) => entry && intOrNull(entry.id));
  // Anime is usually a series, so a TV match wins by default; a caller that
  // knows the kind only accepts that kind, so a movie can never supply a
  // series backdrop (or the reverse).
  const pick = titleType === 'movie' ? movie : titleType === 'series' ? show : show || movie;
  if (!pick) return null;
  const isShow = pick === show;
  const date = isShow ? pick.first_air_date : pick.release_date;
  return {
    tmdbId: intOrNull(pick.id),
    mediaType: isShow ? 'tv' : 'movie',
    title: (isShow ? pick.name || pick.original_name : pick.title || pick.original_title) || null,
    year: date ? Number.parseInt(String(date).slice(0, 4), 10) || null : null,
    // Only the validated relative path, rebased on the fixed image host.
    backdrop: tmdbBackdropUrl(pick.backdrop_path),
  };
}

/**
 * IMDb id -> { tmdbId, mediaType, title, year, backdrop } via TMDB find, or
 * null. `options.titleType` ('movie' | 'series') restricts the match to that
 * kind. Answers are cached with a TTL and single-flight.
 */
async function tmdbFindByImdb(imdbId, options = {}) {
  const id = String(imdbId || '').trim();
  if (!/^tt\d+$/.test(id)) return null;
  if (!tmdbToken()) return null;
  const titleType =
    options.titleType === 'movie' || options.titleType === 'series' ? options.titleType : null;
  try {
    const json = await caches.tmdbFind.getOrLoad(id, () =>
      fetchJson(`${TMDB_API_BASE}/find/${id}?external_source=imdb_id`, {
        // The token travels in a header, never in the URL.
        headers: { authorization: `Bearer ${tmdbToken()}` },
      })
    );
    return parseTmdbFind(json, titleType);
  } catch (err) {
    warnProvider('tmdb find', err);
    return null;
  }
}

// In-memory TheTVDB session: one bearer token per API key, shared by all
// callers. Tokens are never logged and never placed in a URL.
let tvdbAuth = null; // { apiKey, token, expiresAt }
let tvdbLoginPromise = null; // { apiKey, promise }

async function requestTvdbLogin(apiKey) {
  try {
    const res = await fetch(`${TVDB_API_BASE}/login`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      // The key is a POST body field: never a URL, never a log line.
      body: JSON.stringify({ apikey: apiKey }),
    });
    if (!res.ok) {
      const err = new Error('tvdb login failed');
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    const token = json && json.data && typeof json.data.token === 'string' ? json.data.token : '';
    if (!token) return null;
    tvdbAuth = { apiKey, token, expiresAt: Date.now() + TVDB_TOKEN_TTL_MS };
    return token;
  } catch (err) {
    warnProvider('tvdb login', err);
    return null;
  }
}

/**
 * Cached TheTVDB bearer token, or null without a configured key. `staleToken`
 * is a token a caller just got a 401 for: it is dropped only while it is
 * still the cached one, so concurrent 401s share a single refetch.
 */
async function tvdbLogin(staleToken) {
  const apiKey = tvdbApiKey();
  if (!apiKey) return null;
  if (staleToken !== undefined && tvdbAuth && tvdbAuth.token === staleToken) tvdbAuth = null;
  if (tvdbAuth && tvdbAuth.apiKey === apiKey && Date.now() < tvdbAuth.expiresAt) return tvdbAuth.token;
  if (!tvdbLoginPromise || tvdbLoginPromise.apiKey !== apiKey) {
    const promise = requestTvdbLogin(apiKey);
    tvdbLoginPromise = { apiKey, promise };
    promise.finally(() => {
      if (tvdbLoginPromise && tvdbLoginPromise.promise === promise) tvdbLoginPromise = null;
    });
  }
  return tvdbLoginPromise.promise;
}

/** Only relative v4 API paths: an absolute URL would send the token elsewhere. */
function tvdbRelativePath(value) {
  const target = String(value || '').trim().replace(/^\/+/, '');
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  if (target.split(/[/?#]/).some((segment) => segment === '..' || segment === '.')) return null;
  return target;
}

function tvdbRequest(target, token) {
  return fetch(`${TVDB_API_BASE}/${target}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // The token travels in a header, never in the URL.
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
  });
}

/** GET a TheTVDB v4 path (e.g. 'series/123'), retrying once after a 401. */
async function tvdbFetch(path) {
  const target = tvdbRelativePath(path);
  if (!target) return null;
  try {
    let token = await tvdbLogin();
    if (!token) return null;
    let res = await tvdbRequest(target, token);
    if (res.status === 401) {
      token = await tvdbLogin(token);
      if (!token) return null;
      res = await tvdbRequest(target, token);
    }
    if (!res.ok) {
      const err = new Error('tvdb request failed');
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (err) {
    warnProvider('tvdb fetch', err);
    return null;
  }
}

/** https artwork URL on an allowlisted TheTVDB host, or null. */
function safeTvdbArtworkUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (!TVDB_ARTWORK_HOSTS.has(url.hostname.toLowerCase())) return null;
    // Drop any query/fragment a provider payload might carry.
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Series poster from TheTVDB when Yomi has none. Only with a configured key
 * and a verified tvdb id; cached with a TTL and single-flight, and only an
 * https artwork URL on an allowlisted host is returned.
 */
async function findTvdbPoster(tvdbId) {
  const id = intOrNull(tvdbId);
  if (!id || !tvdbApiKey()) return null;
  try {
    return await caches.tvdbPoster.getOrLoad(String(id), async () => {
      const json = await tvdbFetch(`series/${id}`);
      const image = json && json.data && json.data.image;
      return safeTvdbArtworkUrl(image);
    });
  } catch (err) {
    warnProvider('tvdb poster', err);
    return null;
  }
}

/**
 * AniList banner (landscape artwork) for a verified MAL id. Keyed and
 * queried by MAL id, cached in the bounded TTL/LRU cache, and only an
 * absolute https URL is ever returned. Optional: any failure is null
 * within ANILIST_BANNER_TIMEOUT_MS and never blocks the meta.
 */
async function getAnilistBanner(malId) {
  const id = intOrNull(malId);
  if (!id) return null;
  try {
    return await caches.anilistBanner.getOrLoad(String(id), async () => {
      const json = await fetchJson(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(ANILIST_BANNER_TIMEOUT_MS),
        body: JSON.stringify({
          query: 'query ($idMal: Int) { Media(idMal: $idMal, type: ANIME) { idMal bannerImage } }',
          variables: { idMal: id },
        }),
      });
      const media = json && json.data && json.data.Media;
      // Trust a banner only from the entry AniList maps to this MAL id.
      if (!media || media.idMal !== id) return null;
      return safeHttpsUrl(media.bannerImage);
    });
  } catch (err) {
    warnProvider('anilist banner', err);
    return null;
  }
}

// Test hook: the cache instances (to clear between tests) - not used in production.
const __test = {
  caches,
  resetCaches() {
    lookups = [];
    inFlightAirings.clear();
    for (const cache of Object.values(caches)) cache.clear();
  },
  resetProviderAuth() {
    tvdbAuth = null;
    tvdbLoginPromise = null;
  },
};

module.exports = {
  getMappings,
  getAnilistMalId,
  findKitsuIdByMalId,
  getEpisodes,
  getSeriesVideos,
  getSeriesRecord,
  getAirings,
  getRelations,
  getByAnidbId,
  getAnilistCatalog,
  findImdbIdByTitle,
  getKitsuCatalog,
  findLogoByTvdbId,
  findFanartPosterByTvdbId,
  findFanartArtworkByTvdbId,
  tmdbFindByImdb,
  tvdbLogin,
  tvdbFetch,
  findTvdbPoster,
  isLumiereConfigured,
  extractEpisodeData,
  getEpisodeData,
  getAnilistBanner,
  __test,
};
