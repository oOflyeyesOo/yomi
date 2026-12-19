const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const {
  PORT,
  ALLOWED_ORIGINS,
  STRICT_ORIGIN,
  ADMIN_TOKEN,
  RATE_LIMIT_PER_MIN,
  RATE_LIMIT_ENFORCE,
  RATE_LIMIT_MAX_BUCKETS,
  TRUST_PROXY,
  INTERNAL_TOKEN,
  CACHE_PRUNE_INTERVAL_MS,
  METRICS_ENABLED,
  REQUEST_LOG,
} = require('./config');
const { ApiError } = require('./errors');
const { clearCache, pruneCache, cacheStats, cacheStatsLight, getLastUpstreamError } = require('./cache');
const db = require('./db');
const { startIndexer } = require('./lib/producerIndexer');
const { startFlushing, flush: flushHits } = require('./lib/producerHits');
const { createAddonRouter, getAddonState, startAddonRefresh } = require('./addon/router');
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
    });
  }
});

// Optional Prometheus-style metrics. Registered before the Origin gate so a
// probe without Origin works in strict mode. Values are low-cardinality
// counters only: no client addresses, paths or query strings.
if (METRICS_ENABLED) {
  app.get('/metrics', (req, res) => {
    if (ADMIN_TOKEN && !adminTokenMatches(req)) {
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
const ADDON_CONFIGURE_PATH = new RegExp(`^/(?:${CONFIG_TOKEN}/)?configure$`);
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
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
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
    rateBuckets.delete(ip);
    bucket = undefined;
  }
  if (bucket) {
    rateBuckets.delete(ip); // move to the most-recently-used end
    bucket.count++;
  } else {
    bucket = { reset: now + RATE_WINDOW_MS, count: 1 };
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
// reverse proxy in front of us sets it. Either way the value must look like an
// IP literal and stay short, so a header cannot create megabytes of map keys.
const IP_LIKE = /^[0-9a-fA-F:.]{2,45}$/;

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') {
      const first = forwarded.split(',')[0].trim();
      if (IP_LIKE.test(first)) return first;
    }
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

  if (RATE_LIMIT_PER_MIN > 0) {
    const now = Date.now();
    const bucket = touchRateBucket(clientIp(req), now);

    // Prune before any early return: a flood of rejected requests must not
    // keep the bucket map growing.
    if (rateBuckets.size > RATE_LIMIT_MAX_BUCKETS) evictRateBuckets(now);

    const remaining = Math.max(RATE_LIMIT_PER_MIN - bucket.count, 0);
    res.set('X-RateLimit-Limit', String(RATE_LIMIT_PER_MIN));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(bucket.reset / 1000)));

    // The budget is N requests per window: request N+1 is the first rejected
    // one, so a caller can use the full advertised limit.
    if (RATE_LIMIT_ENFORCE && bucket.count > RATE_LIMIT_PER_MIN) {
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

app.get('/api/stats', requireAdmin, (req, res) => {
  res.json({
    ...cacheStats(),
    uptime_seconds: Math.round((Date.now() - STARTED_AT) / 1000),
  });
});

app.post('/api/cache/clear', requireAdmin, (req, res) => {
  res.json(clearCache());
});

app.post('/api/cache/prune', requireAdmin, (req, res) => {
  const days = Number.parseFloat(req.query.older_than_days);
  const maxAgeMs = Number.isFinite(days) && days > 0 ? days * 86400000 : 30 * 86400000;
  res.json(pruneCache(maxAgeMs));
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
  safeRefreshStatus,
  safeLogPath,
};
