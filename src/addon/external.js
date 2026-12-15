// Best-effort ID resolution + episode enrichment from public APIs.
//
// Yomi speaks MAL IDs only. To serve kitsu:/anilist: meta requests (which
// anime-kitsu handles today) we resolve those IDs to MAL IDs, and to serve
// rich episode videos (titles, air dates, thumbnails) we pull episode data
// from Kitsu when a Kitsu entry can be identified. Every helper degrades
// to null/[] on any failure — enrichment must never break the meta itself.

const KITSU_BASE_URL = (process.env.KITSU_BASE_URL || 'https://kitsu.app/api/edge').replace(/\/+$/, '');
const ANILIST_URL = process.env.ANILIST_URL || 'https://graphql.anilist.co';
const YUNA_BASE_URL = (process.env.YUNA_BASE_URL || 'https://relations.yuna.moe/api/v2').replace(/\/+$/, '');
const LUMIERE_API_BASE = (process.env.LUMIERE_API_BASE || '').replace(/\/+$/, '');
const LUMIERE_TIMEOUT_MS = 1500;
const FANART_API_KEY = process.env.FANART_APIKEY || '';
const FANART_API_BASE = 'https://webservice.fanart.tv/v3';
const TIMEOUT_MS = 8000;
// Kitsu rejects page[limit] above 20 with a 400; page through instead.
const EPISODE_PAGE_SIZE = 20;
const MAX_EPISODE_PAGES = 100;

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { accept: 'application/json', ...(options.headers || {}) },
  });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

function intOrNull(value) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Kitsu anime id -> { malId, anilistId, anidbId } from its mappings. */
async function getMappings(kitsuId) {
  try {
    const json = await fetchJson(`${KITSU_BASE_URL}/anime/${kitsuId}/mappings`, {
      headers: { accept: 'application/vnd.api+json' },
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
  } catch (err) {
    console.warn('[anime-meta] kitsu mappings failed:', err.message);
    return null;
  }
}

/** AniList anime id -> MAL id via GraphQL (no auth needed). */
async function getAnilistMalId(anilistId) {
  try {
    const json = await fetchJson(ANILIST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }',
        variables: { id: anilistId },
      }),
    });
    return intOrNull(json && json.data && json.data.Media && json.data.Media.idMal);
  } catch (err) {
    console.warn('[anime-meta] anilist lookup failed:', err.message);
    return null;
  }
}

/**
 * Cross-source ID relations via the Yuna relations API — the same service
 * the upstream anime-kitsu addon uses for ID conversion
 * (lib/id_convert.js @1420ccb). Source names: myanimelist, kitsu,
 * anilist, anidb. Returns the raw relations object ({kitsu, myanimelist,
 * anilist, anidb} subset) or null.
 */
async function getRelations(source, id, include) {
  try {
    const relations = await fetchJson(
      `${YUNA_BASE_URL}/ids?source=${source}&id=${id}&include=${include}`
    );
    return relations && typeof relations === 'object' ? relations : null;
  } catch (err) {
    console.warn('[anime-meta] yuna relations failed:', err.message);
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
  const relations = await getRelations('myanimelist', malId, 'kitsu');
  const viaYuna = relations && intOrNull(relations.kitsu);
  if (viaYuna) return viaYuna;
  if (!titleHint) return null;
  try {
    const json = await fetchJson(
      `${KITSU_BASE_URL}/anime?filter[text]=${encodeURIComponent(titleHint)}&page[limit]=10`,
      { headers: { accept: 'application/vnd.api+json' } }
    );
    for (const candidate of json.data || []) {
      const kitsuId = intOrNull(candidate.id);
      if (!kitsuId) continue;
      const mappings = await getMappings(kitsuId);
      if (mappings && mappings.malId === malId) return kitsuId;
    }
    return null;
  } catch (err) {
    console.warn('[anime-meta] kitsu reverse lookup failed:', err.message);
    return null;
  }
}

/** All raw Kitsu episode resources for a kitsu anime id (paginated, capped). */
async function getEpisodes(kitsuId) {
  const episodes = [];
  let offset = 0;
  try {
    for (let page = 0; page < MAX_EPISODE_PAGES; page++) {
      const json = await fetchJson(
        `${KITSU_BASE_URL}/anime/${kitsuId}/episodes?page[limit]=${EPISODE_PAGE_SIZE}&page[offset]=${offset}`,
        { headers: { accept: 'application/vnd.api+json' } }
      );
      const data = Array.isArray(json.data) ? json.data : [];
      episodes.push(...data);
      if (data.length < EPISODE_PAGE_SIZE) break;
      offset += data.length;
    }
  } catch (err) {
    console.warn('[anime-meta] kitsu episodes failed:', err.message);
    return [];
  }
  return episodes;
}

/**
 * One AniList catalog page (TRENDING_DESC / POPULARITY_DESC).
 * Returns raw Media entries or [] on failure.
 */
async function getAnilistCatalog(sort, page) {
  try {
    const json = await fetchJson(ANILIST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query:
          'query ($page: Int, $sort: [MediaSort]) { Page(page: $page, perPage: 25) { media(sort: $sort, type: ANIME) { idMal title { english romaji } coverImage { extraLarge large } averageScore seasonYear genres description } } }',
        variables: { page, sort: [sort] },
      }),
    });
    const media = json && json.data && json.data.Page && json.data.Page.media;
    return Array.isArray(media) ? media : [];
  } catch (err) {
    console.warn('[anime-meta] anilist catalog failed:', err.message);
    return [];
  }
}

// Local IMDb index (LumiereDB, already running in the stack): fills
// imdb_id gaps the crosswalk lacks. Exact normalized-title match only —
// a near miss is worse than no IMDb ID — with the year as tie-breaker.
const imdbTitleCache = new Map();

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function findImdbIdByTitle(title, year) {
  if (!LUMIERE_API_BASE || !title) return null;
  const wanted = normalizeTitle(title);
  if (!wanted) return null;
  const yearKey = Number.isInteger(year) ? year : null;
  const cacheKey = `${wanted}|${yearKey === null ? '' : yearKey}`;
  if (imdbTitleCache.has(cacheKey)) return imdbTitleCache.get(cacheKey);

  let result = null;
  try {
    const res = await fetch(`${LUMIERE_API_BASE}/search?query=${encodeURIComponent(title)}`, {
      // fetchJson forces the 8s upstream timeout; Lumiere is local, fail fast.
      signal: AbortSignal.timeout(LUMIERE_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    if (res.ok) {
      const json = await res.json();
      const items = json && Array.isArray(json.items) ? json.items : [];
      const exact = items.filter(
        (item) => item && typeof item.tconst === 'string' && /^tt\d+$/.test(item.tconst)
          && normalizeTitle(item.primaryTitle) === wanted
      );
      let pick = null;
      if (exact.length === 1) pick = exact[0];
      else if (exact.length > 1 && yearKey !== null) {
        const byYear = exact.filter((item) => item.startYear === yearKey);
        if (byYear.length === 1) pick = byYear[0];
      }
      if (pick) result = pick.tconst;
    }
  } catch (err) {
    result = null;
  }
  if (imdbTitleCache.size >= 10000) imdbTitleCache.clear();
  imdbTitleCache.set(cacheKey, result);
  return result;
}

const KITSU_CATALOG_PAGE_SIZE = 20;

function kitsuCatalogPath(kind, page) {
  const offset = (Math.max(page, 1) - 1) * KITSU_CATALOG_PAGE_SIZE;
  const paging = `page[limit]=${KITSU_CATALOG_PAGE_SIZE}&page[offset]=${offset}`;
  switch (kind) {
    case 'trending':
      return `/trending/anime?${paging}`;
    case 'upcoming':
      return `/anime?filter[status]=upcoming&sort=startDate&include=genres&${paging}`;
    case 'ova':
      return `/anime?filter[subtype]=OVA&sort=-averageRating&include=genres&${paging}`;
    case 'special':
      return `/anime?filter[subtype]=special&sort=-averageRating&include=genres&${paging}`;
    default:
      return null;
  }
}

async function getKitsuCatalog(kind, page) {
  const path = kitsuCatalogPath(kind, page);
  if (!path) return [];
  try {
    const json = await fetchJson(`${KITSU_BASE_URL}${path}`, {
      headers: { accept: 'application/vnd.api+json' },
    });
    const included = Array.isArray(json && json.included) ? json.included : [];
    const genreNameById = new Map();
    for (const inc of included) {
      if (inc && inc.type === 'genres' && inc.attributes && inc.attributes.name) {
        genreNameById.set(String(inc.id), inc.attributes.name);
      }
    }
    const entries = Array.isArray(json && json.data) ? json.data : [];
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
      results.push({
        kitsuId,
        name: attrs.canonicalTitle || (attrs.titles && (attrs.titles.en_us || attrs.titles.en_jp)) || null,
        poster: (attrs.posterImage && (attrs.posterImage.large || attrs.posterImage.original)) || null,
        year: attrs.startDate ? Number.parseInt(String(attrs.startDate).slice(0, 4), 10) || null : null,
        rating: Number.isFinite(avg) && avg > 0 ? (avg / 20).toFixed(1) : null,
        genres,
      });
    }
    return results.filter((e) => e.name);
  } catch (err) {
    console.warn('[anime-meta] kitsu catalog failed:', err.message);
    return [];
  }
}

const logoCache = new Map();

async function findLogoByTvdbId(tvdbId) {
  if (!FANART_API_KEY || !Number.isInteger(tvdbId) || tvdbId <= 0) return null;
  if (logoCache.has(tvdbId)) return logoCache.get(tvdbId);
  let result = null;
  try {
    const res = await fetch(`${FANART_API_BASE}/tv/${tvdbId}?api_key=${FANART_API_KEY}`, {
      signal: AbortSignal.timeout(3000),
      headers: { accept: 'application/json' },
    });
    if (res.ok) {
      const json = await res.json();
      const logos = json && Array.isArray(json.clearlogo) ? json.clearlogo : [];
      const pick = logos.find((l) => l && l.lang === 'en' && l.url) || logos.find((l) => l && l.url) || null;
      if (pick) result = pick.url;
    }
  } catch (err) {
    result = null;
  }
  if (logoCache.size >= 10000) logoCache.clear();
  logoCache.set(tvdbId, result);
  return result;
}

module.exports = {
  getMappings,
  getAnilistMalId,
  findKitsuIdByMalId,
  getEpisodes,
  getRelations,
  getByAnidbId,
  getAnilistCatalog,
  findImdbIdByTitle,
  getKitsuCatalog,
  findLogoByTvdbId,
};
