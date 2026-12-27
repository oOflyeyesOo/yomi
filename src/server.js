const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const express = require('express');
const {
  PORT,
  ALLOWED_ORIGINS,
  STRICT_ORIGIN,
  ADMIN_TOKEN,
  RATE_LIMIT_PER_MIN,
  RATE_LIMIT_BURST,
  RATE_LIMIT_ENFORCE,
  RATE_LIMIT_MAX_BUCKETS,
  TRUST_PROXY,
  TRUST_PROXY_HOPS,
  INTERNAL_TOKEN,
  CACHE_PRUNE_INTERVAL_MS,
  METRICS_ENABLED,
  REQUEST_LOG,
} = require('./config');
const { ApiError } = require('./errors');
const { clearCache, pruneCache, cacheStats, cacheStatsLight, getLastUpstreamError } = require('./cache');
const db = require('./db');
const settings = require('./settings');
const accounts = require('./accounts');
const { createFlow } = require('./linking/flow');
const secrets = require('./lib/secrets');
const refreshModule = require('./addon/refresh');
const { startIndexer } = require('./lib/producerIndexer');
const { startFlushing, flush: flushHits } = require('./lib/producerHits');
const { createAddonRouter, getAddonState, startAddonRefresh } = require('./addon/router');
const { refreshAddon } = require('./addon/state');
const external = require('./addon/external');
const pkg = require('../package.json');

const STARTED_AT = Date.now();

const app = express();
app.disable('x-powered-by');
// Scalar query parsing only: no nested objects, so the qs parser (and its
// attacker-controlled buffer advisories) is out of the request path entirely.
app.set('query parser', 'simple');
// Optional structured access log. Only the route template Express registered
// is logged - never path values, params or the query string.
function safeLogPath(req) {
  const route = req && req.route;
  let template = route && route.path;
  if (Array.isArray(template)) template = template.join('|');
  if (typeof template !== 'string' || !template) return 'unmatched';
  // The /v4 mount marks its requests; re-add the constant prefix because
  // Express unwinds baseUrl before the error handler runs. baseUrl and params
  // are never logged (baseUrl can hold a private config token).
  if (req.v4Route) return template === '/' ? '/v4' : `/v4${template}`;
  return template;
}

if (REQUEST_LOG) {
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'info',
          msg: 'request',
          method: req.method,
          path: safeLogPath(req),
          status: res.statusCode,
          duration_ms: Math.round(durationMs * 10) / 10,
        })
      );
    });
    next();
  });
}

// Malformed percent-escapes would otherwise throw inside Express's param
// decoding (URIError carries the raw value in its message) and surface as a
// 500/502. Reject them up front without echoing the path.
app.use((req, res, next) => {
  try {
    decodeURI(req.path);
  } catch {
    return res.status(400).json({
      status: 400,
      type: 'BadRequestException',
      message: 'Invalid request path',
      error: null,
    });
  }
  next();
});

// ---- Landing page ---------------------------------------------------------
// Registered before the Origin gate so the page opens in strict mode too.
const indexPage = path.join(__dirname, '..', 'public', 'index.html');

app.get('/', (req, res) => {
  res.sendFile(indexPage);
});

// Admin/support console shell. Like /configure it is only HTML: every action
// it offers goes through the token-guarded /api/* endpoints. Registered before
// the Origin gate so a plain browser navigation works in strict mode. The
// /yomi/admin alias only works behind a prefix-STRIPPING proxy: the page keeps
// the prefix it sees in location.pathname for its API calls, and those routes
// are registered at the root only (see README "Reverse proxy").
const adminPage = path.join(__dirname, '..', 'public', 'admin.html');

app.get(['/admin', '/yomi/admin'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.sendFile(adminPage);
});

// ---- Health ---------------------------------------------------------------
// Also before the Origin gate: Docker/Kubernetes probes send no Origin.
function datasetAgeSeconds(updatedAt) {
  const parsed = Date.parse(updatedAt || '');
  return Number.isFinite(parsed) ? Math.max(0, Math.round((Date.now() - parsed) / 1000)) : null;
}

// Whitelisted, length-capped view of the addon refresh status: /health is
// public, so raw error text and dataset internals never pass through.
function safeRefreshStatus(refresh) {
  if (!refresh || typeof refresh !== 'object') return null;
  const iso = (value) => (typeof value === 'string' && value.length <= 40 ? value : null);
  const error = (value) => (typeof value === 'string' ? value.slice(0, 200) : null);
  const steps = {};
  if (refresh.steps && typeof refresh.steps === 'object') {
    for (const [name, step] of Object.entries(refresh.steps).slice(0, 20)) {
      if (!step || typeof step !== 'object') continue;
      steps[name] = { ok: !!step.ok, at: iso(step.at), error: error(step.error) };
    }
  }
  return {
    running: !!refresh.running,
    lastStartedAt: iso(refresh.lastStartedAt),
    lastFinishedAt: iso(refresh.lastFinishedAt),
    lastError: error(refresh.lastError),
    steps,
  };
}

// Settings/provider posture for /health: booleans and fixed labels only.
// Values, paths and key material never pass through. keyStatus runs with
// create:false so a public probe never provisions a key file on disk.
function dbHealth() {
  try {
    return typeof db.dbStatus === 'function' ? db.dbStatus() : { mode: 'sqlite', fallback: false };
  } catch {
    return { mode: 'memory', fallback: true };
  }
}

function settingsHealth() {
  try {
    const storage = dbHealth();
    const keys = secrets.keyStatus({ create: false });
    return {
      persistent: storage.mode === 'sqlite' && !storage.fallback,
      key: keys.configured ? keys.source : 'unavailable',
    };
  } catch {
    return { persistent: false, key: 'unavailable' };
  }
}

function providerHealth() {
  const enabled = (name, fallback) => {
    try {
      return !!settings.resolve(name, fallback).value;
    } catch {
      return false;
    }
  };
  // Lumiere is a service base, not a key: report it only when the same
  // validation the request path uses accepts it, so a malformed value is
  // never advertised as available. The boolean reveals no value.
  let lumiere = false;
  try {
    lumiere = external.isLumiereConfigured() === true;
  } catch {
    lumiere = false;
  }
  return {
    fanart: enabled('fanart:apiKey', process.env.FANART_APIKEY),
    lumiere,
    tmdb: enabled('tmdb:token', process.env.TMDB_TOKEN),
    tvdb: enabled('tvdb:apiKey', process.env.TVDB_APIKEY),
  };
}

app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const stats = cacheStatsLight();
    const addon = getAddonState();
    res.json({
      status: 'ok',
      name: 'Yomi',
      version: pkg.version,
      uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
      cache: { entries: stats.entries, pending: stats.pending },
      // Anime-meta (merged add-on) dataset state - additive fields only;
      // the Yomi shape above is unchanged for existing /health consumers.
      crosswalkEntries: addon.crosswalkEntries,
      anibridgeLoaded: addon.anibridgeLoaded,
      datasetUpdatedAt: addon.datasetUpdatedAt,
      datasetAgeSeconds: datasetAgeSeconds(addon.datasetUpdatedAt),
      refresh: safeRefreshStatus(addon.refresh),
      lastUpstreamError: getLastUpstreamError(),
      animeMeta: { kitsuSnapshots: addon.kitsuSnapshots },
      db: dbHealth(),
      providers: providerHealth(),
      settings: settingsHealth(),
    });
  } catch (err) {
    console.error('[health] probe failed:', err.message);
    let addon = { crosswalkEntries: 0, anibridgeLoaded: false, datasetUpdatedAt: null, kitsuSnapshots: null };
    try { addon = getAddonState(); } catch { /* keep defaults */ }
    res.status(503).json({
      status: 'degraded',
      name: 'Yomi',
      version: pkg.version,
      crosswalkEntries: addon.crosswalkEntries,
      anibridgeLoaded: addon.anibridgeLoaded,
      datasetUpdatedAt: addon.datasetUpdatedAt,
      datasetAgeSeconds: datasetAgeSeconds(addon.datasetUpdatedAt),
      refresh: safeRefreshStatus(addon.refresh),
      lastUpstreamError: getLastUpstreamError(),
      animeMeta: { kitsuSnapshots: addon.kitsuSnapshots },
      db: dbHealth(),
      providers: providerHealth(),
      settings: settingsHealth(),
    });
  }
});

// Optional Prometheus-style metrics. Registered before the Origin gate so a
// probe without Origin works in strict mode. Values are low-cardinality
// counters only: no client addresses, paths or query strings.
if (METRICS_ENABLED) {
  app.get('/metrics', (req, res) => {
    // Never public: an operator token (or the in-process internal token) is
    // required even when ADMIN_TOKEN is unset.
    if (!isInternalRequest(req) && !adminTokenMatches(req)) {
      return res.status(401).type('text/plain').send('Unauthorized\n');
    }
    const stats = cacheStatsLight();
    const lines = [
      '# HELP yomi_cache_entries Rows in the SQLite cache.',
      '# TYPE yomi_cache_entries gauge',
      `yomi_cache_entries ${stats.entries}`,
      '# HELP yomi_cache_pending In-flight upstream fetches.',
      '# TYPE yomi_cache_pending gauge',
      `yomi_cache_pending ${stats.pending}`,
      '# HELP yomi_cache_events_total Cache events since process start.',
      '# TYPE yomi_cache_events_total counter',
      ...Object.entries(stats.counters).map(([event, value]) => `yomi_cache_events_total{event="${event}"} ${value}`),
      '# HELP yomi_rate_limit_buckets In-memory per-IP rate-limit buckets.',
      '# TYPE yomi_rate_limit_buckets gauge',
      `yomi_rate_limit_buckets ${rateBuckets.size}`,
      '# HELP yomi_process_uptime_seconds Process uptime in seconds.',
      '# TYPE yomi_process_uptime_seconds gauge',
      `yomi_process_uptime_seconds ${Math.round((Date.now() - STARTED_AT) / 1000)}`,
      '# HELP yomi_process_resident_memory_bytes Resident memory in bytes.',
      '# TYPE yomi_process_resident_memory_bytes gauge',
      `yomi_process_resident_memory_bytes ${process.memoryUsage().rss}`,
    ];
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(lines.join('\n') + '\n');
  });
}

// Addon surfaces are public, read-only routes served at the app root. A
// configured install prefixes them with an opaque /y1-<base64url> token.
const CONFIG_TOKEN = 'y1-[A-Za-z0-9_-]+';
// manifest.json is terminal (plus Express's tolerated trailing slash);
// catalog/ and meta/ stay prefix matches for their sub-paths.
const ADDON_API_PATH = new RegExp(`^/(?:${CONFIG_TOKEN}/)?(?:manifest\\.json/?$|catalog/|meta/)`);
// Exactly the configure page and the catalog list it fetches; any other
// subpath stays behind the Origin gate.
const ADDON_CONFIGURE_PATH = new RegExp(`^/(?:${CONFIG_TOKEN}/)?configure(?:/catalogs\\.json/?)?$`);
const ADDON_ASSET_PATH = /^\/yomi-(?:logo|banner)\.svg$/;

function isAddonApiPath(pathname) {
  return ADDON_API_PATH.test(pathname);
}

// Strict-origin exemptions stay scoped to exactly what the addon serves.
function isOriginExemptPath(pathname) {
  return isAddonApiPath(pathname) || ADDON_CONFIGURE_PATH.test(pathname) || ADDON_ASSET_PATH.test(pathname);
}

// The built-in addon authenticates to its own /v4 with a per-process secret.
// Only that header is trusted: there is no loopback or forwarded-IP shortcut,
// so a remote client cannot impersonate an internal caller.
function isInternalRequest(req) {
  const given = req.headers['x-yomi-internal'];
  if (typeof given !== 'string' || !given || given.length > 128) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(INTERNAL_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

// Loopback is decided from the accepted socket only - never from
// X-Forwarded-For, which the client controls.
function isLoopbackAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  if (address === '::1') return true;
  const ipv4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return net.isIPv4(ipv4) && ipv4.startsWith('127.');
}

// The built-in addon calls this process over loopback with the per-process
// token (src/addon/apiClient.js sends it only when YOMI_BASE_URL is unset).
// That self-call is exempt from the public rate-limit budget, but only when
// every condition holds: the /v4 API path, a valid token, and a loopback
// socket. A remote, proxied or forged request can never claim the exemption.
function isInternalLoopbackRequest(req) {
  const pathname = req.path;
  if (pathname !== '/v4' && !pathname.startsWith('/v4/')) return false;
  if (!isInternalRequest(req)) return false;
  return isLoopbackAddress(req.socket && req.socket.remoteAddress);
}

// ---- Access limited to allowed sites (CORS + Origin check) ----------------
app.use((req, res, next) => {
  if (isAddonApiPath(req.path)) {
    // Public addon API: any origin may read it. No credentials are involved,
    // so the wildcard is safe and no Vary: Origin bookkeeping is needed.
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  }
  if (isOriginExemptPath(req.path)) return next(); // configure page / brand assets

  const origin = req.headers.origin;
  const isLocal = origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const allowed = origin && (ALLOWED_ORIGINS.includes(origin) || isLocal);

  if (origin) {
    if (!allowed) {
      return res.status(403).json({
        status: 403,
        type: 'ForbiddenException',
        message: 'Origin not allowed',
        error: null,
      });
    }
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');
    res.set(
      'Access-Control-Expose-Headers',
      'X-Cache, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-Fingerprint'
    );
    res.set('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  } else if (STRICT_ORIGIN && !isInternalRequest(req)) {
    // Requests without Origin (curl etc.) are blocked only in strict mode.
    return res.status(403).json({
      status: 403,
      type: 'ForbiddenException',
      message: 'Origin required',
      error: null,
    });
  }

  next();
});

// ---- Per-request headers: fingerprint, rate-limit budget, Cache-Control ----
const RATE_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map();

/**
 * Returns the caller's bucket, creating it or resetting it after expiry.
 * Re-inserting a used bucket keeps the Map ordered by recency, which
 * eviction relies on.
 */
function touchRateBucket(ip, now = Date.now()) {
  let bucket = rateBuckets.get(ip);
  if (bucket && bucket.reset <= now) {
    // Start the new window in place: the startup burst allowance is granted
    // to a client's first window only, so it is dropped on reset.
    bucket.reset = now + RATE_WINDOW_MS;
    bucket.count = 0;
    bucket.burst = 0;
  }
  if (bucket) {
    rateBuckets.delete(ip); // move to the most-recently-used end
    bucket.count++;
  } else {
    bucket = { reset: now + RATE_WINDOW_MS, count: 1, burst: RATE_LIMIT_BURST };
  }
  rateBuckets.set(ip, bucket);
  return bucket;
}

/**
 * Keeps the bucket map bounded. Expiry is checked for every bucket first, so
 * an expired bucket behind an active one is still removed; only then are the
 * least recently used buckets dropped.
 */
function evictRateBuckets(
  now = Date.now(),
  max = RATE_LIMIT_MAX_BUCKETS,
  lowWater = Math.max(1, Math.floor(max * 0.9))
) {
  for (const [key, value] of rateBuckets) {
    if (value.reset <= now) rateBuckets.delete(key);
  }
  if (rateBuckets.size > max) {
    while (rateBuckets.size > lowWater) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
  }
  return rateBuckets;
}

// X-Forwarded-For is client-supplied: only read it when TRUST_PROXY says a
// reverse proxy in front of us sets it. Each proxy appends the address it
// received the request from, so only the rightmost entries are trustworthy;
// entries further left can be spoofed to mint a fresh rate-limit bucket.
// Values must be IP literals and stay short, so a header cannot create
// megabytes of map keys.
function forwardedClientIp(req, hops = TRUST_PROXY_HOPS) {
  if (!Number.isInteger(hops) || hops < 1) return null;
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded !== 'string' || !forwarded) return null;
  const entries = forwarded.split(',');
  if (entries.length < hops) return null; // chain shorter than the trusted hops
  const candidate = entries[entries.length - hops].trim();
  if (!candidate || candidate.length > 45) return null;
  return net.isIP(candidate) ? candidate : null;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = forwardedClientIp(req);
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

function fingerprint(req) {
  const query = Object.keys(req.query)
    .sort()
    .map((key) => `${key}=${req.query[key]}`)
    .join('&');
  return crypto
    .createHash('sha256')
    .update(`${req.method} ${req.path}?${query}`)
    .digest('hex')
    .slice(0, 16);
}

// Route classes follow Jikan's volatility, capped to hours/days (never the
// extreme shared-cache values some hosted mirrors advertise).
const CACHE_CLASSES = [
  [/^\/v4\/anime\/\d+\/full\/?$/, 'public, max-age=21600, stale-while-revalidate=86400'],
  [/^\/v4\/(anime|manga|characters|people)\/\d+\/?$/, 'public, max-age=21600, stale-while-revalidate=86400'],
  [/^\/v4\/seasons\/now\/?$/, 'public, max-age=1800, stale-while-revalidate=7200'],
  [/^\/v4\/seasons(\/|$)/, 'public, max-age=86400, stale-while-revalidate=604800'],
  [/^\/v4\/top\//, 'public, max-age=3600, stale-while-revalidate=86400'],
  [/^\/v4\/genres/, 'public, max-age=604800, stale-while-revalidate=2592000'],
  [/^\/v4\/anime\/?$/, 'public, max-age=1800, stale-while-revalidate=7200'],
  [/^\/v4\/?$/, 'public, max-age=3600, stale-while-revalidate=86400'],
];

function cacheControlFor(pathname) {
  for (const [pattern, value] of CACHE_CLASSES) {
    if (pattern.test(pathname)) return value;
  }
  return 'public, max-age=3600, stale-while-revalidate=86400';
}

app.use((req, res, next) => {
  res.set('X-Request-Fingerprint', fingerprint(req));

  // Authenticated addon self-calls are not public traffic: skipping the
  // bucket keeps them from spending a real client's budget. Everything else -
  // including loopback without the token and forged forwarded headers - is
  // counted exactly as before.
  if (RATE_LIMIT_PER_MIN > 0 && !isInternalLoopbackRequest(req)) {
    const now = Date.now();
    const bucket = touchRateBucket(clientIp(req), now);

    // Prune before any early return: a flood of rejected requests must not
    // keep the bucket map growing.
    if (rateBuckets.size > RATE_LIMIT_MAX_BUCKETS) evictRateBuckets(now);

    // The startup burst allowance widens the first window only (the bucket
    // drops it on reset), and is advertised so clients can use it.
    const burst = Number.isInteger(bucket.burst) && bucket.burst > 0 ? bucket.burst : 0;
    const limit = RATE_LIMIT_PER_MIN + burst;
    const remaining = Math.max(limit - bucket.count, 0);
    res.set('X-RateLimit-Limit', String(limit));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(bucket.reset / 1000)));

    // The budget is N requests per window: request N+1 is the first rejected
    // one, so a caller can use the full advertised limit.
    if (RATE_LIMIT_ENFORCE && bucket.count > limit) {
      res.set('Retry-After', String(Math.ceil((bucket.reset - now) / 1000)));
      res.set('Cache-Control', 'no-store');
      return res.status(429).json({
        status: 429,
        type: 'RateLimitException',
        message: 'Rate limit exceeded',
        error: null,
      });
    }
  }

  if (req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store');
  } else if (req.path.startsWith('/v4')) {
    res.set('Cache-Control', cacheControlFor(req.path));
  }

  next();
});

// ---- Background cache pruning --------------------------------------------
let pruneTimer = null;

/**
 * Prunes rows past the stale window on an interval (see pruneCache). Unref'd
 * so it never keeps the process alive. Returns the timer, or null when the
 * interval is disabled or already running.
 */
function startCachePruner() {
  if (pruneTimer || !CACHE_PRUNE_INTERVAL_MS) return pruneTimer;
  pruneTimer = setInterval(() => {
    try {
      const result = pruneCache();
      if (result.pruned > 0) {
        console.log(`[cache] pruned ${result.pruned} entries older than ${result.older_than_ms} ms`);
      }
    } catch (err) {
      console.warn('[cache] periodic prune failed:', err.message);
    }
  }, CACHE_PRUNE_INTERVAL_MS);
  pruneTimer.unref();
  return pruneTimer;
}

// ---- Admin endpoints (token guarded) --------------------------------------
function adminTokenMatches(req) {
  if (!ADMIN_TOKEN) return false;

  const header = req.get('authorization') || '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const token = bearer || req.get('x-admin-token') || '';
  if (!token) return false;

  // Hash both sides so timingSafeEqual always gets equal-length buffers.
  const given = crypto.createHash('sha256').update(token).digest();
  const expected = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(given, expected);
}

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(403).json({
      status: 403,
      type: 'ForbiddenException',
      message: 'ADMIN_TOKEN is not configured',
      error: null,
    });
  }
  if (!adminTokenMatches(req)) {
    return res.status(401).json({
      status: 401,
      type: 'UnauthorizedException',
      message: 'Invalid admin token',
      error: null,
    });
  }
  next();
}

function sendStats(req, res) {
  res.json({
    ...cacheStats(),
    uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
  });
}

app.get('/api/stats', requireAdmin, sendStats);
app.post('/api/stats', requireAdmin, sendStats);

app.post('/api/cache/clear', requireAdmin, (req, res) => {
  res.json(clearCache());
});

app.post('/api/cache/prune', requireAdmin, (req, res) => {
  const days = Number.parseFloat(req.query.older_than_days);
  const maxAgeMs = Number.isFinite(days) && days > 0 ? days * 86400000 : 30 * 86400000;
  res.json(pruneCache(maxAgeMs));
});

// ---- Admin console API (settings store) -----------------------------------
// Header-only token check like the routes above (never a cookie, no CORS
// wildcard), but it fails closed with 401 whether ADMIN_TOKEN is unset or
// wrong: a "not configured" reply would confirm the server has no admin
// token yet.
function requireAdminApi(req, res, next) {
  if (!ADMIN_TOKEN || !adminTokenMatches(req)) {
    return res.status(401).json({
      status: 401,
      type: 'UnauthorizedException',
      message: 'Unauthorized',
      error: null,
    });
  }
  next();
}

// JSON bodies only for the settings write routes; parser errors are fixed 400s.
const parseJsonBody = express.json({ limit: '16kb' });
function jsonBody(req, res, next) {
  parseJsonBody(req, res, (err) => {
    if (!err) return next();
    const status = err && err.status === 413 ? 413 : 400;
    return res.status(status).json({
      status,
      type: status === 413 ? 'PayloadTooLargeException' : 'BadRequestException',
      message: status === 413 ? 'Request body too large' : 'Invalid request body',
      error: null,
    });
  });
}

// Store-state failures are not client mistakes: they answer a fixed 503 that
// never carries a value, path or key material. Invalid input stays a 400.
const SETTINGS_UNAVAILABLE = {
  SETTINGS_NOT_PERSISTENT: 'settings storage is not persistent',
  SETTINGS_LOCKED: 'stored settings cannot be decrypted; restore the master key or delete them',
};

function sendSettingsError(res, err, next) {
  if (err && err.name === 'SecretError') {
    return res.status(503).json({
      status: 503,
      type: 'ServiceUnavailableException',
      message: 'settings encryption is unavailable',
      error: null,
    });
  }
  if (err && err.name === 'SettingsError') {
    const message = SETTINGS_UNAVAILABLE[err.code];
    if (message) {
      return res.status(503).json({
        status: 503,
        type: 'ServiceUnavailableException',
        message,
        error: null,
      });
    }
    return res.status(400).json({
      status: 400,
      type: 'BadRequestException',
      message: err.message,
      error: null,
    });
  }
  return next(err);
}

// Settings reads: authenticated, no-store, names and sources only. GET serves
// scripts; the browser console uses POST /api/settings/list because a
// same-origin GET fetch sends no Origin header (rejected by the strict-origin
// gate), while a POST carries one.
function sendSettingsList(req, res) {
  res.set('Cache-Control', 'no-store');
  // list() reports names, whether a value is stored and where it comes from -
  // never the values themselves.
  res.json({ data: settings.list() });
}

app.get('/api/settings', requireAdminApi, sendSettingsList);
// Browser-friendly read: same handler, auth and no-store as the GET.
app.post('/api/settings/list', requireAdminApi, sendSettingsList);

app.put('/api/settings/:name', requireAdminApi, jsonBody, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const value = req.body && typeof req.body === 'object' ? req.body.value : undefined;
  try {
    settings.set(req.params.name, value);
  } catch (err) {
    return sendSettingsError(res, err, next);
  }
  res.json({ data: { name: req.params.name, set: true } });
});

app.delete('/api/settings/:name', requireAdminApi, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    settings.remove(req.params.name);
  } catch (err) {
    return sendSettingsError(res, err, next);
  }
  res.json({ data: { name: req.params.name, set: false } });
});

// Manual dataset refresh: coalesces with any run already in flight (the
// refresh module itself is single-flight) and never awaits the whole job.
// It reuses the nightly refresh callbacks, so the in-memory indexes and
// snapshots are swapped in as soon as each dataset is persisted.
let adminRefresh = null;

app.post('/api/refresh', requireAdminApi, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (adminRefresh || refreshModule.getRefreshStatus().running) {
    return res.status(202).json({ data: { started: false } });
  }
  adminRefresh = Promise.resolve(refreshAddon())
    .catch(() => {})
    .finally(() => {
      adminRefresh = null;
    });
  res.status(202).json({ data: { started: true } });
});

// ---- Admin console API (linked tracking accounts) -------------------------
// Responses are safe records or fixed error envelopes: tokens, provider
// payloads and raw error text never leave these handlers.
const accountFlow = createFlow({ accounts, settings, fetchImpl: fetch });

const ACCOUNT_LINK_ERRORS = {
  unsupported_provider: { status: 400, type: 'BadRequestException', message: 'unsupported account provider' },
  missing_credentials: { status: 400, type: 'BadRequestException', message: 'account linking is not configured for this provider' },
  invalid_code: { status: 400, type: 'BadRequestException', message: 'invalid authorization code' },
  unknown_handle: { status: 404, type: 'NotFoundException', message: 'link handle not found or expired' },
  expired: { status: 410, type: 'GoneException', message: 'link request expired' },
  provider_error: { status: 503, type: 'ServiceUnavailableException', message: 'account provider is unavailable' },
};

const ACCOUNT_STORE_ERRORS = {
  INVALID_HANDLE: { status: 400, type: 'BadRequestException', message: 'invalid account handle' },
  INVALID_PROVIDER: { status: 400, type: 'BadRequestException', message: 'invalid account provider' },
  INVALID_ACCOUNT_FIELD: { status: 400, type: 'BadRequestException', message: 'invalid account field' },
  INVALID_ERROR_CODE: { status: 400, type: 'BadRequestException', message: 'invalid account error code' },
  ACCOUNT_NOT_FOUND: { status: 404, type: 'NotFoundException', message: 'linked account not found' },
  PROVIDER_MISMATCH: { status: 409, type: 'ConflictException', message: 'provider does not match the pending account' },
  ACCOUNT_NOT_PENDING: { status: 409, type: 'ConflictException', message: 'account is not pending' },
  ACCOUNT_NOT_LINKED: { status: 409, type: 'ConflictException', message: 'account is not linked' },
  ACCOUNTS_NOT_PERSISTENT: { status: 503, type: 'ServiceUnavailableException', message: 'linked accounts require persistent storage' },
};

function sendJsonError(res, status, type, message) {
  return res.status(status).json({ status, type, message, error: null });
}

function sendAccountsError(res, err, next) {
  if (err && err.name === 'SecretError') {
    return sendJsonError(res, 503, 'ServiceUnavailableException', 'account encryption is unavailable');
  }
  const mapped =
    err && err.name === 'LinkError'
      ? ACCOUNT_LINK_ERRORS[err.code]
      : err && err.name === 'AccountsError'
        ? ACCOUNT_STORE_ERRORS[err.code]
        : null;
  if (!mapped) return next(err);
  return sendJsonError(res, mapped.status, mapped.type, mapped.message);
}

function accountProvider(value) {
  return typeof value === 'string' && accounts.PROVIDERS.includes(value) ? value : null;
}

function accountHandle(body) {
  return body && typeof body === 'object' && typeof body.handle === 'string' && body.handle
    ? body.handle
    : null;
}

// The linking flow dispatches on the stored record's provider, not on the
// :provider path segment, so a mismatched URL would silently operate on a
// different provider. Rejecting it keeps the route honest. The lookup is the
// read-only accounts.get; a malformed handle has no record and keeps the
// flow's existing unknown-handle 404 contract.
function providerMatchesAccount(req, res, next, handle) {
  let record = null;
  try {
    record = accounts.get(handle);
  } catch (err) {
    if (!err || err.code !== 'INVALID_HANDLE') {
      sendAccountsError(res, err, next);
      return false;
    }
  }
  if (record && record.provider !== req.params.provider) {
    sendJsonError(res, 400, 'BadRequestException', 'provider does not match account');
    return false;
  }
  return true;
}

// Like /api/settings above: GET serves scripts, while the browser console uses
// POST because a same-origin GET fetch sends no Origin header, which the
// strict-origin gate rejects.
function sendAccountsList(req, res, next) {
  res.set('Cache-Control', 'no-store');
  try {
    const publicBase = configuredPublicBase();
    res.json({ data: accounts.list(), ...(publicBase ? { publicBase } : {}) });
  } catch (err) {
    return sendAccountsError(res, err, next);
  }
}

app.get('/api/accounts', requireAdminApi, sendAccountsList);
app.post('/api/accounts/list', requireAdminApi, sendAccountsList);

app.post('/api/accounts/:provider/start', requireAdminApi, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  accountFlow
    .start(req.params.provider)
    .then((started) => res.json({ data: started }))
    .catch((err) => sendAccountsError(res, err, next));
});

app.post('/api/accounts/:provider/poll', requireAdminApi, jsonBody, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!accountProvider(req.params.provider)) {
    return sendJsonError(res, 400, 'BadRequestException', 'unsupported account provider');
  }
  const handle = accountHandle(req.body);
  if (!handle) return sendJsonError(res, 400, 'BadRequestException', 'invalid handle');
  if (!providerMatchesAccount(req, res, next, handle)) return;
  accountFlow
    .poll(handle)
    .then((result) => res.json({ data: result }))
    .catch((err) => sendAccountsError(res, err, next));
});

app.post('/api/accounts/:provider/complete', requireAdminApi, jsonBody, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const provider = accountProvider(req.params.provider);
  if (!provider) {
    return sendJsonError(res, 400, 'BadRequestException', 'unsupported account provider');
  }
  const handle = accountHandle(req.body);
  if (!handle) return sendJsonError(res, 400, 'BadRequestException', 'invalid handle');
  const raw = req.body && typeof req.body === 'object'
    ? (provider === 'kitsu' && req.body.username !== undefined ? req.body.username : req.body.code)
    : undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    return sendJsonError(res, 400, 'BadRequestException', provider === 'kitsu' ? 'invalid username' : 'invalid code');
  }
  if (!providerMatchesAccount(req, res, next, handle)) return;
  const complete = provider === 'mal'
    ? accountFlow.completeMalCode(handle, raw)
    : provider === 'kitsu'
      ? accountFlow.completeKitsuUsername(handle, raw)
      : accountFlow.completeAnilistCode(handle, raw);
  complete
    .then((linked) => res.json({ data: linked }))
    .catch((err) => sendAccountsError(res, err, next));
});

app.delete('/api/accounts/:handle', requireAdminApi, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const handle = req.params.handle;
    // Drop the in-memory link flow first: its pending details are process
    // state, so removing only the row would leave a flow that keeps polling
    // and then fails against a missing account.
    accountFlow.cancel(handle);
    res.json({ data: { handle, removed: accounts.remove(handle) } });
  } catch (err) {
    return sendAccountsError(res, err, next);
  }
});

// OAuth redirect callback page (used by MyAnimeList PKCE apps registered with
// http(s)://<host>/callback). Never echoes raw query errors and never caches.
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackPage({ title, heading, message, code = '', tone = 'ok' }) {
  const accent = tone === 'error' ? '#f2a6a6' : tone === 'warn' ? '#f2c97d' : '#8fe0ae';
  const codeBlock = code
    ? `<div class="code-wrap"><input id="oauth-code" type="text" readonly value="${escapeHtml(code)}" aria-label="Authorization code"><button type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('oauth-code').value).then(()=>{this.textContent='Copied'}).catch(()=>{})">Copy code</button></div>`
    : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><link rel="icon" href="/yomi-logo.svg" type="image/svg+xml"><style>*{box-sizing:border-box}body{margin:0;min-height:100dvh;padding:24px;display:grid;place-items:center;background:radial-gradient(80% 60% at 50% 20%,rgba(95,190,243,.08),transparent 70%),#0c0f15;color:#e8eaed;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}.card{width:min(520px,100%);padding:28px;border:1px solid rgba(217,225,238,.12);border-radius:16px;background:#111622}h1{margin:0 0 8px;font-size:1.45rem;color:${accent}}p{margin:0 0 18px;color:#b7c0cd;font-size:.95rem}.code-wrap{display:flex;gap:8px;margin-bottom:18px}input{flex:1;min-width:0;height:40px;padding:0 12px;border:1px solid rgba(217,225,238,.2);border-radius:10px;background:#0a0d13;color:#e8eaed;font:13px ui-monospace,monospace}button{flex:none;height:40px;padding:0 14px;border:0;border-radius:10px;background:#5fbef3;color:#06131c;font:600 .875rem system-ui,sans-serif;cursor:pointer}a{color:#5fbef3;font-size:.9rem;text-underline-offset:3px}</style></head><body><main class="card"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(message)}</p>${codeBlock}<a href="/admin">Return to Yomi admin console</a></main></body></html>`;
}

app.get('/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Content-Type', 'text/html; charset=utf-8');
  const query = req.query && typeof req.query === 'object' ? req.query : {};
  const error = typeof query.error === 'string' ? query.error : '';
  const code = typeof query.code === 'string' ? query.code.trim() : '';
  const state = typeof query.state === 'string' ? query.state.trim() : '';

  if (error) {
    return res.status(400).send(
      renderCallbackPage({
        title: 'Authorization cancelled',
        heading: 'Authorization not completed',
        message: 'The provider declined or cancelled the authorization request. Start a new link in the admin console to try again.',
        tone: 'error',
      })
    );
  }
  if (!code) {
    return res.status(400).send(
      renderCallbackPage({
        title: 'Missing authorization code',
        heading: 'No authorization code received',
        message: 'This callback URL expects a code from an OAuth provider. Start linking from the Yomi admin console.',
        tone: 'warn',
      })
    );
  }
  if (state) {
    let lastNonUnknown = null;
    for (const [label, fn] of [
      ['MyAnimeList', () => accountFlow.completeMalByState(state, code)],
      ['AniList', () => accountFlow.completeAnilistByState(state, code)],
    ]) {
      try {
        const linked = await fn();
        const who = linked && linked.account && linked.account.label ? ` (${linked.account.label})` : '';
        return res.status(200).send(
          renderCallbackPage({
            title: `${label} connected`,
            heading: `${label} connected`,
            message: `Your account${who} is now linked and encrypted in Yomi. You can close this tab and refresh the admin console.`,
            tone: 'ok',
          })
        );
      } catch (err) {
        if (err && err.code !== 'unknown_handle') lastNonUnknown = err;
      }
    }
    if (lastNonUnknown) {
      return res.status(400).send(
        renderCallbackPage({
          title: 'Link failed',
          heading: 'Could not finish linking',
          message: 'The provider rejected the authorization code or it expired. Return to the admin console and start a fresh link.',
          tone: 'error',
        })
      );
    }
  }
  return res.status(200).send(
    renderCallbackPage({
      title: 'Authorization code received',
      heading: 'Paste this code into Yomi',
      message: 'No matching in-progress link was found (for example, if the server restarted). Copy the code below and paste it into the admin console.',
      code,
      tone: 'warn',
    })
  );
});

// Public base for capability URLs. Only an explicitly configured public URL
// (the yomi:publicUrl setting or YOMI_PUBLIC_URL) is trusted: Host and
// X-Forwarded-Proto are client-supplied, so a request can never choose the
// origin written into a manifest URL. Without configuration the base is the
// loopback listener this process owns.
function configuredPublicBase() {
  const envBase = process.env.YOMI_PUBLIC_URL || '';
  let configured = '';
  try {
    configured = settings.resolve('yomi:publicUrl', envBase).value || '';
  } catch {
    configured = envBase;
  }
  if (configured) {
    try {
      const url = new URL(configured);
      if (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        !url.username && !url.password && !url.search && !url.hash
      ) {
        return url.origin + url.pathname.replace(/\/+$/, '');
      }
    } catch {
      // fall through
    }
  }
  return '';
}

function capabilityBase(req) {
  const configured = configuredPublicBase();
  if (configured) return configured;
  const port = req.socket && typeof req.socket.localPort === 'number' ? req.socket.localPort : PORT;
  return `http://127.0.0.1:${port}`;
}

// Capability manifest URL for a linked account. The token is a secret URL by
// design, so the response is admin-only, no-store and never logged. Only a
// linked account gets one: a pending, errored or expired row has nothing to
// serve yet. GET serves scripts; the console uses POST for the strict-origin
// reason documented on /api/accounts/list.
function sendAccountManifestUrl(req, res, next) {
  res.set('Cache-Control', 'no-store');
  try {
    const account = accounts.get(req.params.handle);
    if (!account) {
      return sendJsonError(res, 404, 'NotFoundException', ACCOUNT_STORE_ERRORS.ACCOUNT_NOT_FOUND.message);
    }
    if (account.status !== 'linked') {
      return sendJsonError(res, 409, 'ConflictException', ACCOUNT_STORE_ERRORS.ACCOUNT_NOT_LINKED.message);
    }
    const { encodePreferences } = require('./addon/preferences');
    const { accountCatalogs } = require('./addon/manifest');
    const token = encodePreferences({
      catalogs: [
        'yomi-popular', 'yomi-rating', 'yomi-top-airing', 'yomi-upcoming', 'yomi-top-movie',
        ...accountCatalogs(null, account.provider).map((catalog) => catalog.id),
      ],
      sfw: false,
      language: 'english',
      pageSize: 25,
      idPreference: 'mal',
      account: account.handle,
    });
    res.json({ data: { handle: account.handle, url: `${capabilityBase(req)}/${token}/manifest.json` } });
  } catch (err) {
    return sendAccountsError(res, err, next);
  }
}

app.post('/api/accounts/combined-manifest-url', requireAdminApi, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const linked = accounts.list().filter((entry) => entry && entry.status === 'linked');
    if (!linked.length) {
      return sendJsonError(res, 409, 'ConflictException', 'No linked accounts available');
    }
    const { encodePreferences } = require('./addon/preferences');
    const { accountCatalogs } = require('./addon/manifest');
    // One handle per provider (most recently updated wins, matching list() sort order).
    const chosen = [];
    const seenProviders = new Set();
    for (const entry of linked) {
      if (seenProviders.has(entry.provider) || chosen.length >= 5) continue;
      seenProviders.add(entry.provider);
      chosen.push(entry);
    }
    const providers = chosen.map((entry) => entry.provider);
    const token = encodePreferences({
      catalogs: [
        'yomi-popular', 'yomi-rating', 'yomi-top-airing', 'yomi-upcoming', 'yomi-top-movie',
        ...accountCatalogs(providers).map((catalog) => catalog.id),
      ],
      sfw: false,
      language: 'english',
      pageSize: 25,
      idPreference: 'mal',
      accounts: chosen.map((entry) => entry.handle),
    });
    res.json({
      data: {
        url: `${capabilityBase(req)}/${token}/manifest.json`,
        count: chosen.length,
        providers,
      },
    });
  } catch (err) {
    return sendAccountsError(res, err, next);
  }
});

app.get('/api/accounts/:handle/manifest-url', requireAdminApi, sendAccountManifestUrl);
app.post('/api/accounts/:handle/manifest-url', requireAdminApi, sendAccountManifestUrl);

// Operator-managed local-mappings.json editor (Simkl / Anime-Planet overrides).
app.post('/api/local-mappings/list', requireAdminApi, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const { ANIME_META_DATA_DIR } = require('./config');
  const { readLocalMappingsFile } = require('./addon/localMappings');
  res.json({ data: readLocalMappingsFile(ANIME_META_DATA_DIR) });
});

app.put('/api/local-mappings', requireAdminApi, jsonBody, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rows = req.body && typeof req.body === 'object' ? req.body.rows : undefined;
  const { ANIME_META_DATA_DIR } = require('./config');
  const { writeLocalMappingsFile, loadLocalMappings } = require('./addon/localMappings');
  const { state: addonState } = require('./addon/state');
  try {
    const clean = writeLocalMappingsFile(ANIME_META_DATA_DIR, rows);
    addonState.localMappings = loadLocalMappings(ANIME_META_DATA_DIR);
    return res.json({ data: clean });
  } catch (err) {
    if (err && err.code === 'INVALID_LOCAL_MAPPINGS') {
      return sendJsonError(res, 400, 'BadRequestException', err.message);
    }
    return sendJsonError(res, 500, 'Exception', 'Could not save local mappings');
  }
});

// Operator-managed custom external lists (MDBList / public Trakt lists).
app.post('/api/custom-lists/list', requireAdminApi, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const { ANIME_META_DATA_DIR } = require('./config');
  const { readCustomLists } = require('./addon/customLists');
  res.json({ data: readCustomLists(ANIME_META_DATA_DIR) });
});

app.put('/api/custom-lists', requireAdminApi, jsonBody, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rows = req.body && typeof req.body === 'object' ? req.body.rows : undefined;
  const { ANIME_META_DATA_DIR } = require('./config');
  const { writeCustomLists } = require('./addon/customLists');
  const { state: addonState } = require('./addon/state');
  try {
    const clean = writeCustomLists(ANIME_META_DATA_DIR, rows);
    addonState.customLists = clean;
    return res.json({ data: clean });
  } catch (err) {
    if (err && err.code === 'INVALID_CUSTOM_LISTS') {
      return sendJsonError(res, 400, 'BadRequestException', err.message);
    }
    return sendJsonError(res, 500, 'Exception', 'Could not save custom lists');
  }
});

// ---- Auto-load endpoints from src/api -------------------------------------
// To extend the API, drop a new file into src/api exporting
// function(v4Router) { v4Router.get(...) }.
const v4 = express.Router();
const apiDir = path.join(__dirname, 'api');

for (const file of fs.readdirSync(apiDir)) {
  if (!file.endsWith('.js')) continue;
  const register = require(path.join(apiDir, file));
  if (typeof register === 'function') {
    register(v4);
    console.log(`[api] loaded: ${file}`);
  }
}

// ---- Anime-meta Stremio addon (same process, mounted at app root) --------
// Registered before /v4 so /manifest.json, /catalog/* and /meta/* resolve
// at the root exactly as the standalone addon served them. Addon responses
// set their own Cache-Control (see src/addon/router.js); the header pass
// above only overrides /api/ and /v4 paths, so addon semantics survive.
// Configured installs (/y1-<token>/manifest.json, ...) are parsed and
// validated by the addon router itself; this process only scopes CORS and
// strict-origin exemptions to those paths (see the gate above).
app.use(createAddonRouter());

// Mark the mount so the access log can name the constant /v4 prefix.
app.use(
  '/v4',
  (req, _res, next) => {
    req.v4Route = true;
    next();
  },
  v4
);

// ---- 404 + Jikan-style error handler --------------------------------------
app.use((req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(404).json({
    status: 404,
    type: 'HttpException',
    message: 'Not Found',
    error: null,
  });
});

app.use((err, req, res, _next) => {
  // Errors must never inherit the route class public cache headers: a 404 or
  // upstream failure cached by a shared proxy would outlive the problem.
  res.set('Cache-Control', 'no-store');
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON());
  }
  if (err instanceof URIError) {
    return res.status(400).json({
      status: 400,
      type: 'BadRequestException',
      message: 'Invalid request path',
      error: null,
    });
  }
  // Fixed category only: Express embeds the raw request value in URIError
  // messages, and other errors can carry paths, SQL fragments or upstream
  // text. The wire format stays generic too.
  console.error('[server] unhandled error');
  return res.status(500).json({
    status: 500,
    type: 'Exception',
    message: 'Internal Server Error',
    error: null,
  });
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`Yomi listening on http://localhost:${PORT}`);
    startFlushing();
    startIndexer();
    startCachePruner(); // periodic prune, never inside the stale window
    startAddonRefresh(); // nightly anime-meta dataset refresh (soft-fails offline)
  });

  let shuttingDown = false;

  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, draining connections`);

    const force = setTimeout(() => {
      console.warn('[server] drain timed out, forcing exit');
      process.exit(1);
    }, 10000);
    force.unref();

    server.close(() => {
      clearTimeout(force);
      if (pruneTimer) clearInterval(pruneTimer);
      try {
        flushHits(); // producer popularity is buffered in memory
      } catch (err) {
        console.error('[hits] flush on shutdown failed:', err.message);
      }
      try {
        if (typeof db.close === 'function') db.close();
      } catch {
        /* already closed */
      }
      console.log('[server] closed');
      process.exit(0);
    });

    // Keep-alive sockets would otherwise hold the process open.
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
// Test seams for the in-memory rate limiter: no HTTP-only way to mint
// thousands of client IPs exists without trusting a forwarded header.
module.exports.__test = {
  rateBuckets,
  touchRateBucket,
  evictRateBuckets,
  forwardedClientIp,
  isInternalLoopbackRequest,
  isLoopbackAddress,
  safeRefreshStatus,
  safeLogPath,
};
