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
  TRUST_PROXY,
} = require('./config');
const { ApiError } = require('./errors');
const { clearCache, pruneCache, cacheStats } = require('./cache');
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

// ---- Landing page ---------------------------------------------------------
// Registered before the Origin gate so the page opens in strict mode too.
const indexPage = path.join(__dirname, '..', 'public', 'index.html');

app.get('/', (req, res) => {
  res.sendFile(indexPage);
});

// ---- Health ---------------------------------------------------------------
// Also before the Origin gate: Docker/Kubernetes probes send no Origin.
app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const stats = cacheStats();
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
      animeMeta: { kitsuSnapshots: addon.kitsuSnapshots },
    });
  }
});

// Anime-meta addon paths (mounted at the app root below) are called by
// server-side addon clients: no-Origin requests and AIOMetadata's origin
// must pass here. The bypass is scoped to those paths only - the /v4
// Origin gating below is unchanged.
const ADDON_PATH = /^\/(manifest\.json|catalog\/|meta\/)/;

// ---- Access limited to allowed sites (CORS + Origin check) ----------------
app.use((req, res, next) => {
  if (ADDON_PATH.test(req.path)) return next();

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
  } else if (STRICT_ORIGIN) {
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
    const ip = clientIp(req);
    let bucket = rateBuckets.get(ip);
    if (!bucket || bucket.reset <= now) {
      bucket = { reset: now + RATE_WINDOW_MS, count: 0 };
      rateBuckets.set(ip, bucket);
    }
    bucket.count++;

    const remaining = Math.max(RATE_LIMIT_PER_MIN - bucket.count, 0);
    res.set('X-RateLimit-Limit', String(RATE_LIMIT_PER_MIN));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(bucket.reset / 1000)));

    if (RATE_LIMIT_ENFORCE && remaining === 0) {
      res.set('Retry-After', String(Math.ceil((bucket.reset - now) / 1000)));
      return res.status(429).json({
        status: 429,
        type: 'TooManyRequestsException',
        message: 'Rate limit exceeded',
        error: null,
      });
    }

    // Keep the map bounded. Eviction must not depend on expiry: a flood of
    // distinct keys is exactly the case where nothing has expired yet.
    if (rateBuckets.size > 5000) {
      for (const [key, value] of rateBuckets) {
        if (value.reset > now) break; // oldest-first insertion order
        rateBuckets.delete(key);
      }
      while (rateBuckets.size > 4500) {
        rateBuckets.delete(rateBuckets.keys().next().value);
      }
    }
  }

  if (req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store');
  } else if (req.path.startsWith('/v4')) {
    res.set('Cache-Control', cacheControlFor(req.path));
  }

  next();
});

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
app.use(createAddonRouter());

app.use('/v4', v4);

// ---- 404 + Jikan-style error handler --------------------------------------
app.use((req, res) => {
  res.status(404).json({
    status: 404,
    type: 'HttpException',
    message: 'Not Found',
    error: null,
  });
});

app.use((err, req, res, _next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON());
  }
  console.error(err);
  // Internal messages can carry paths, SQL fragments or upstream text; log
  // them and keep the wire format generic.
  return res.status(500).json({
    status: 500,
    type: 'InternalException',
    message: 'Internal Server Error',
    error: null,
  });
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`Yomi API listening on http://localhost:${PORT}`);
    startFlushing();
    startIndexer();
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
