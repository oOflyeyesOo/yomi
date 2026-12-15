const path = require('path');

module.exports = {
  PORT: Number.parseInt(process.env.PORT, 10) || 3000,

  // Cache lives for 7 days; after expiry it is refreshed on the next request
  CACHE_TTL_MS: Number.parseInt(process.env.CACHE_TTL_MS, 10) || 7 * 24 * 60 * 60 * 1000,

  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'cache.db'),

  MAL_BASE_URL: process.env.MAL_BASE_URL || 'https://myanimelist.net',

  USER_AGENT:
    process.env.USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',

  REQUEST_TIMEOUT_MS: Number.parseInt(process.env.REQUEST_TIMEOUT_MS, 10) || 15000,

  // Sites allowed to call the API (comma-separated in the ALLOWED_ORIGINS env var).
  // Requests without an Origin header (curl, address bar) are allowed,
  // unless STRICT_ORIGIN=true is set.
  ALLOWED_ORIGINS: (process.env.ALLOWED_ORIGINS || 'https://an0ncer.github.io')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),

  STRICT_ORIGIN: process.env.STRICT_ORIGIN === 'true',

  // Share of titles with the Hentai genre at which a studio counts as mostly / entirely 18+
  ADULT_SHARE_MOSTLY: Number.parseFloat(process.env.ADULT_SHARE_MOSTLY) || 0.5,
  ADULT_SHARE_EXCLUSIVE: Number.parseFloat(process.env.ADULT_SHARE_EXCLUSIVE) || 0.9,

  // Studio index: background crawl of studio pages, one by one
  INDEXER_ENABLED: process.env.INDEXER_ENABLED !== 'false',
  INDEX_MIN_TITLES: Number.parseInt(process.env.INDEX_MIN_TITLES, 10) || 10, // studios below the threshold do not enter the catalog
  INDEX_DELAY_MS: process.env.INDEX_DELAY_MS === '0' ? 0 : Number.parseInt(process.env.INDEX_DELAY_MS, 10) || 2000, // pause between requests to MAL
  INDEX_CYCLE_MS: Number.parseInt(process.env.INDEX_CYCLE_MS, 10) || 6 * 60 * 60 * 1000, // how often the queue is built
  INDEX_LIST_CHECK_MS: Number.parseInt(process.env.INDEX_LIST_CHECK_MS, 10) || 24 * 60 * 60 * 1000, // reconciling counts against the overall MAL studio list
  INDEX_HOT_COUNT: Number.parseInt(process.env.INDEX_HOT_COUNT, 10) || 50, // how many of the most in-demand studios to refresh more often
  INDEX_HOT_TTL_MS: Number.parseInt(process.env.INDEX_HOT_TTL_MS, 10) || 24 * 60 * 60 * 1000,
  INDEX_SEASON_TTL_MS: Number.parseInt(process.env.INDEX_SEASON_TTL_MS, 10) || 2 * 24 * 60 * 60 * 1000,
  INDEX_COLD_TTL_MS: Number.parseInt(process.env.INDEX_COLD_TTL_MS, 10) || 7 * 24 * 60 * 60 * 1000,
  INDEX_MAX_FAILS: Number.parseInt(process.env.INDEX_MAX_FAILS, 10) || 3, // consecutive errors in a row before the crawl stops
  INDEX_LOG_EVERY: Number.parseInt(process.env.INDEX_LOG_EVERY, 10) || 10, // how often to log crawl progress (in studios)

  // Studio demand: requests decay with this half-life period
  HITS_HALF_LIFE_DAYS: Number.parseFloat(process.env.HITS_HALF_LIFE_DAYS) || 7,

  // ---- Yomi additions -----------------------------------------------------

  // stale-while-revalidate: how long past its TTL a cached entry is still
  // served instantly from disk while a background refresh runs.
  // 0 disables the window (upstream behaviour: the refresh blocks the request).
  CACHE_STALE_GRACE_MS:
    process.env.CACHE_STALE_GRACE_MS === '0'
      ? 0
      : Number.parseInt(process.env.CACHE_STALE_GRACE_MS, 10) || 60 * 60 * 1000,

  // Optional bearer token for POST /api/cache/clear and GET /api/stats.
  // Empty = admin endpoints are disabled and answer 403.
  ADMIN_TOKEN: (process.env.ADMIN_TOKEN || '').trim() || null,

  // Fixed-window request budget per client IP per minute, reported through
  // X-RateLimit-* headers. Default mirrors api.jikan.moe (~3 req/s).
  // 0 disables the headers.
  RATE_LIMIT_PER_MIN:
    process.env.RATE_LIMIT_PER_MIN === '0'
      ? 0
      : Number.parseInt(process.env.RATE_LIMIT_PER_MIN, 10) || 180,

  // Enforcement is opt-in: Stremio/AIOMetadata clients burst on startup and
  // would otherwise be throttled behind a shared Docker NAT address.
  RATE_LIMIT_ENFORCE: process.env.RATE_LIMIT_ENFORCE === 'true',

  // Only honour X-Forwarded-For behind a proxy you control. Off by default:
  // the header is client-supplied, so trusting it lets anyone mint a new
  // rate-limit bucket per request.
  TRUST_PROXY: process.env.TRUST_PROXY === 'true',

  // ---- Anime-meta addon (merged into this process, see src/addon/) ----

  // Dataset dir for the addon crosswalk/episode-index/kitsu snapshots.
  // Defaults to the DB_PATH directory so both share the /app/data volume.
  ANIME_META_DATA_DIR:
    process.env.ANIME_META_DATA_DIR ||
    path.dirname(process.env.DB_PATH && process.env.DB_PATH !== ':memory:'
      ? process.env.DB_PATH
      : path.join(__dirname, '..', 'data', 'cache.db')),

  // Nightly addon dataset refresh opt-out (tests/offline boots).
  ANIME_META_REFRESH_DISABLED: process.env.ANIME_META_REFRESH_DISABLED === 'true',

  // Addon -> own /v4 base URL. Empty = loopback default derived in
  // src/addon/router.js from PORT (http://127.0.0.1:<PORT>/v4).
  YOMI_BASE_URL: (process.env.YOMI_BASE_URL || '').replace(/\/+$/, ''),
};
