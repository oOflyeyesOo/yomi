// Manifest and discovery-catalog helpers for the Yomi addon.
//
// buildManifest() is a pure transformation of a base manifest: it never
// mutates its inputs and everything it derives comes from its arguments,
// including the public URL the route resolved from the settings store or the
// environment. discoveryPath() is likewise a pure path builder so catalog
// handlers can share one contract for extra-dependent queries.

// A curated, offline list of standard MAL genre/theme/demographic names.
// Explicit buckets (Hentai, Erotica, Ecchi) are deliberately absent so a
// client picker cannot request them by accident.
const GENRE_OPTIONS = Object.freeze([
  'Action',
  'Adventure',
  'Avant Garde',
  'Award Winning',
  'Boys Love',
  'Comedy',
  'Drama',
  'Fantasy',
  'Girls Love',
  'Gourmet',
  'Historical',
  'Horror',
  'Josei',
  'Kids',
  'Mecha',
  'Military',
  'Music',
  'Mystery',
  'Psychological',
  'Romance',
  'Sci-Fi',
  'School',
  'Seinen',
  'Shoujo',
  'Shounen',
  'Slice of Life',
  'Sports',
  'Supernatural',
  'Suspense',
]);

const SEASONS = ['winter', 'spring', 'summer', 'fall'];
const SEASON_OPTIONS = ['Winter', 'Spring', 'Summer', 'Fall'];
const MIN_SEASON_YEAR = 1917;
const MAX_SEASON_YEAR = 2100;
// /top/anime and /seasons reject (or silently clamp) limits above 25, so one
// shared page size keeps skip -> page arithmetic identical across catalogs.
const MAX_DISCOVERY_PAGE_SIZE = 25;
// Random catalog: the first Top Anime page is seeded by the UTC day, then
// pages advance by a stride coprime to the span.
const RANDOM_TOP_PAGES = 500;
const RANDOM_STRIDE = 137;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_MS = 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** "Yomi Top Airing" -> "Top Airing"; a catalog literally named "Yomi" stays. */
function shortCatalogName(name) {
  if (typeof name !== 'string') return name;
  const shortened = name.replace(/^yomi(?:\s*[-:|]\s*|\s+)/i, '').trim();
  return shortened || name;
}

function normalizeExtra(extra) {
  if (!isPlainObject(extra)) return extra;
  if (extra.name !== 'genre') return { ...extra };
  return { ...extra, options: [...GENRE_OPTIONS] };
}

function normalizeCatalog(catalog) {
  if (!isPlainObject(catalog)) return null;
  const next = { ...catalog, name: shortCatalogName(catalog.name) };
  if (Array.isArray(catalog.extra)) next.extra = catalog.extra.map(normalizeExtra);
  return next;
}

/**
 * preferences.catalogs may be:
 *   - an array of catalog ids, or of { id, enabled? } entries;
 *   - an object map id -> boolean (or { enabled });
 *   - a comma-separated string.
 * null/undefined, an empty object, or an empty string mean "no filter".
 * An empty array means "no catalogs".
 */
function enabledCatalogIds(preferences) {
  const raw = isPlainObject(preferences) ? preferences.catalogs : undefined;
  if (raw === undefined || raw === null) return null;

  if (typeof raw === 'string') {
    const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
    return parts.length ? new Set(parts) : null;
  }

  if (Array.isArray(raw)) {
    const ids = new Set();
    for (const entry of raw) {
      if (typeof entry === 'string' && entry) ids.add(entry);
      else if (isPlainObject(entry) && typeof entry.id === 'string' && entry.enabled !== false) ids.add(entry.id);
    }
    return ids;
  }

  if (isPlainObject(raw)) {
    const entries = Object.entries(raw);
    if (entries.length === 0) return null;
    const ids = new Set();
    for (const [id, value] of entries) {
      if (value === false || value === null) continue;
      if (isPlainObject(value) && value.enabled === false) continue;
      if (value) ids.add(id);
    }
    return ids;
  }

  return null;
}

/**
 * Normalize a caller-resolved public URL (the stored yomi:publicUrl setting or
 * YOMI_PUBLIC_URL). Only a valid http(s) URL is accepted: credentials, a query
 * or a fragment are rejected; a path is kept so reverse-proxy prefixes work.
 */
function publicOriginFromValue(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;

  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

// Host headers are attacker-influenced: accept only a hostname/IPv4 label or a
// bracketed IPv6 literal with an optional port. No userinfo, path, query,
// fragment, whitespace or percent escapes can pass this shape.
const HOST_PATTERN = /^(?:\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)(?::\d{1,5})?$/;

/** Origin from req.protocol + the Host header only (never forwarded headers). */
function requestOrigin(req) {
  if (!req || typeof req !== 'object') return null;

  let protocol;
  try {
    protocol = req.protocol;
  } catch {
    return null;
  }
  if (protocol !== 'http' && protocol !== 'https') return null;

  let host;
  try {
    host = typeof req.get === 'function' ? req.get('host') : undefined;
  } catch {
    return null;
  }
  if (typeof host !== 'string') return null;
  if (!host || host.length > 255 || !HOST_PATTERN.test(host)) return null;

  let url;
  try {
    url = new URL(`${protocol}://${host}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}

/** The injected public URL wins; otherwise req.protocol + the Host header. */
function publicOrigin(publicUrl, req) {
  return publicOriginFromValue(publicUrl) || requestOrigin(req);
}

const { smartViews } = require('./smartLists');

const PROVIDER_DISPLAY = Object.freeze({
  anilist: 'AniList',
  trakt: 'Trakt',
  simkl: 'Simkl',
  mal: 'MAL',
  kitsu: 'Kitsu',
});

const ACCOUNT_STATUSES = Object.freeze([
  ['watching', 'Watching'],
  ['plan', 'Plan to Watch'],
  ['completed', 'Completed'],
  ['hold', 'On Hold'],
  ['dropped', 'Dropped'],
]);

function accountCatalogs(providers = null, singleProvider = null) {
  if (!Array.isArray(providers) || providers.length === 0) {
    const statuses = singleProvider ? [...ACCOUNT_STATUSES, ...smartViews(singleProvider)] : ACCOUNT_STATUSES;
    return statuses.filter(([status]) => singleProvider !== 'trakt' || !['hold', 'dropped'].includes(status)).map(([status, label]) => ({
      id: `yomi-acct-${status}`,
      name: label,
      type: 'anime',
      extra: [{ name: 'skip' }],
    }));
  }
  const out = [];
  const seen = new Set();
  for (const raw of providers) {
    const id = typeof raw === 'string' ? raw : raw && raw.provider;
    if (!id || !Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY, id) || seen.has(id)) continue;
    seen.add(id);
    const prefix = PROVIDER_DISPLAY[id];
    for (const [status, label] of [...ACCOUNT_STATUSES, ...smartViews(id)]) {
      if (id === 'trakt' && ['hold', 'dropped'].includes(status)) continue;
      out.push({
        id: `yomi-acct-${id}-${status}`,
        name: `${prefix} · ${label}`,
        type: 'anime',
        extra: [{ name: 'skip' }],
      });
    }
  }
  return out;
}

/**
 * Build a manifest from a base manifest.
 *
 * @param {object} base manifest to preserve
 * @param {object|null} req Express-like request ({ protocol, get(name) })
 * @param {{catalogs?: any}|null} preferences optional catalog selection
 * @param {string|null} [publicUrl] caller-resolved public origin (setting/env)
 * @param {{accountCatalogs?: object[]}|null} [options]
 * @returns {object|null} a new manifest, or null when base is not an object
 */
function buildManifest(base, req, preferences = null, publicUrl = null, options = null) {
  if (!isPlainObject(base)) return null;

  const allowed = enabledCatalogIds(preferences);
  const extra = options && Array.isArray(options.accountCatalogs) ? options.accountCatalogs : [];
  const baseCatalogs = Array.isArray(base.catalogs) ? base.catalogs : [];
  const catalogs = [...baseCatalogs, ...extra]
    .map(normalizeCatalog)
    .filter((catalog) => catalog && (allowed === null || allowed.has(catalog.id)));

  // Configured links carry the user's row order, including personal lists.
  if (allowed && Array.isArray(preferences.catalogs)) {
    const rank = new Map([...allowed].map((id, index) => [id, index]));
    catalogs.sort((a, b) => rank.get(a.id) - rank.get(b.id));
  }

  const behaviorHints = {
    ...(isPlainObject(base.behaviorHints) ? base.behaviorHints : {}),
    configurable: true,
  };

  const manifest = { ...base, catalogs, behaviorHints };
  const origin = publicOrigin(publicUrl, req);
  if (origin) {
    manifest.logo = `${origin}/yomi-logo.svg`;
    manifest.background = `${origin}/yomi-banner.svg`;
  }
  return manifest;
}

function normalizePageSize(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(text)) return MAX_DISCOVERY_PAGE_SIZE;
  const size = Number.parseInt(text, 10);
  return size >= 1 ? Math.min(size, MAX_DISCOVERY_PAGE_SIZE) : MAX_DISCOVERY_PAGE_SIZE;
}

function positiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function seasonYear(value) {
  const year = positiveInt(value);
  return year !== null && year >= MIN_SEASON_YEAR && year <= MAX_SEASON_YEAR ? year : null;
}

function seasonName(value) {
  if (typeof value !== 'string') return null;
  const season = value.trim().toLowerCase();
  return SEASONS.includes(season) ? season : null;
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

/** Coerce an injected clock to a valid Date; invalid values are rejected. */
function utcDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function utcWeekday(date) {
  return WEEKDAYS[date.getUTCDay()];
}

function utcDayNumber(date) {
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / DAY_MS);
}

/** First page varies per UTC day; later pages keep one stride within that day. */
function randomTopPage(page, date) {
  const firstPage = ((Math.imul(utcDayNumber(date), 2654435761) >>> 0) % RANDOM_TOP_PAGES) + 1;
  return ((firstPage - 1 + (page - 1) * RANDOM_STRIDE) % RANDOM_TOP_PAGES) + 1;
}

/**
 * Resolve a discovery catalog request to a /v4 path.
 *
 * @param {object} catalog a definition from discoveryCatalogs()
 * @param {object|null|undefined} extras decoded extra params
 * @param {number|string} page 1-based page
 * @param {Date|string|number} [now] clock for date-dependent rows
 * @returns {string|null} path relative to the /v4 base, or null when invalid
 */
function discoveryPath(catalog, extras, page, now = new Date()) {
  if (!isPlainObject(catalog) || typeof catalog.id !== 'string') return null;

  const currentPage = positiveInt(page);
  if (currentPage === null) return null;

  let query = extras;
  if (query === undefined || query === null) query = {};
  if (!isPlainObject(query)) return null;

  const limit = normalizePageSize(catalog.pageSize);
  const pageQuery = `page=${currentPage}&limit=${limit}`;

  switch (catalog.id) {
    case 'yomi-seasonal': {
      const yearGiven = hasValue(query.year);
      const seasonGiven = hasValue(query.season);
      if (!yearGiven && !seasonGiven) return `/seasons/now?${pageQuery}&continuing=true`;
      if (!yearGiven || !seasonGiven) return null;
      const year = seasonYear(query.year);
      const season = seasonName(query.season);
      if (year === null || season === null) return null;
      return `/seasons/${year}/${season}?${pageQuery}&continuing=true`;
    }
    case 'yomi-airing-today': {
      const date = utcDate(now);
      if (!date) return null;
      return `/schedules?filter=${utcWeekday(date)}&${pageQuery}`;
    }
    case 'yomi-studio': {
      const studioId = positiveInt(query.studio);
      if (studioId === null) return null;
      return `/producers/${studioId}/anime?${pageQuery}&order_by=members&sort=desc`;
    }
    case 'yomi-hidden-gems':
      return `/anime?order_by=members&sort=asc&min_score=8&${pageQuery}`;
    case 'yomi-random': {
      // No list-shaped random endpoint exists. The first page is seeded by
      // the UTC day; later pages follow one stride so a skip sequence is
      // stable within that day. The stride is coprime to the span, so page
      // 501 would repeat page 1: stop after every Top Anime page is used.
      if (currentPage > RANDOM_TOP_PAGES) return null;
      const date = utcDate(now);
      if (!date) return null;
      return `/top/anime?page=${randomTopPage(currentPage, date)}&limit=${limit}`;
    }
    default:
      return null;
  }
}

/**
 * Additional CATALOGS-compatible rows. Each definition carries:
 *   discovery: true  - router should resolve extras through discoveryPath()
 *   pageSize         - page size used by skip -> page arithmetic
 *   path(page, extras, now) - convenience wrapper around discoveryPath()
 */
function discoveryCatalogs(pageSize = 25) {
  const size = normalizePageSize(pageSize);
  const definitions = [
    {
      id: 'yomi-seasonal',
      name: 'Seasonal',
      type: 'anime',
      extra: [{ name: 'year' }, { name: 'season', options: [...SEASON_OPTIONS] }, { name: 'skip' }],
    },
    { id: 'yomi-airing-today', name: 'Airing Today', type: 'anime', extra: [{ name: 'skip' }] },
    {
      id: 'yomi-studio',
      name: 'Studio',
      type: 'anime',
      extra: [{ name: 'studio', isRequired: true }, { name: 'skip' }],
    },
    { id: 'yomi-hidden-gems', name: 'Hidden Gems', type: 'anime', extra: [{ name: 'skip' }] },
    { id: 'yomi-random', name: 'Random', type: 'anime', extra: [{ name: 'skip' }] },
  ];

  return definitions.map((definition) => {
    const catalog = { ...definition, pageSize: size, discovery: true };
    catalog.path = (page, extras, now) => discoveryPath(catalog, extras, page, now);
    return catalog;
  });
}

module.exports = { buildManifest, discoveryCatalogs, discoveryPath, accountCatalogs };
