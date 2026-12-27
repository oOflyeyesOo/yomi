const { MAL_BASE_URL, USER_AGENT, REQUEST_TIMEOUT_MS } = require('../config');
const { ApiError } = require('../errors');

const MAL_ORIGIN = new URL(MAL_BASE_URL).origin;

// Redirect statuses followed manually in fetchPage (see below).
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

/**
 * Resolves a MAL page path against MAL_BASE_URL and refuses anything that
 * escapes that origin (absolute URL, protocol-relative URL, traversal).
 *
 * @param {string} pagePath e.g. "/character/118737"
 * @returns {string} absolute URL
 */
function resolvePageUrl(pagePath) {
  if (typeof pagePath !== 'string' || pagePath.length === 0) {
    throw new ApiError(400, 'BadRequestException', 'Invalid MyAnimeList page path');
  }

  let url;
  try {
    url = new URL(pagePath, MAL_BASE_URL);
  } catch {
    throw new ApiError(400, 'BadRequestException', 'Invalid MyAnimeList page path');
  }

  if (url.origin !== MAL_ORIGIN) {
    throw new ApiError(
      400,
      'BadRequestException',
      'Refusing to fetch outside the configured MAL_BASE_URL origin'
    );
  }

  return url.toString();
}

/**
 * Loads an HTML page from MyAnimeList.
 *
 * Redirects are followed manually (`redirect: 'manual'`) so that no hop is
 * ever requested before its origin has been validated: with automatic
 * following the HTTP client would already contact an off-origin host
 * (internal hosts, metadata endpoints, ...) before any check could run.
 * Each hop must stay on MAL_ORIGIN, at most MAX_REDIRECT_HOPS hops are
 * followed, and one overall timeout covers the whole chain.
 *
 * @param {string} pagePath e.g. "/character/118737"
 * @returns {Promise<string>} HTML
 */
async function fetchPage(pagePath) {
  let currentUrl = resolvePageUrl(pagePath);

  // One overall deadline for the whole redirect chain; the same signal is
  // passed to every fetch in the loop.
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  let res;
  let redirectCount = 0;

  for (;;) {
    try {
      res = await fetch(currentUrl, {
        headers,
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      throw new ApiError(
        503,
        'BadResponseException',
        `Failed to connect to MyAnimeList: ${err.message}`
      );
    }

    if (!REDIRECT_STATUSES.has(res.status)) break;

    redirectCount++;
    if (redirectCount > MAX_REDIRECT_HOPS) {
      throw new ApiError(
        502,
        'BadResponseException',
        'MyAnimeList redirect chain exceeded the maximum of 5 hops'
      );
    }

    const location = res.headers.get('location');
    if (typeof location !== 'string' || location.length === 0) {
      throw new ApiError(
        502,
        'BadResponseException',
        'MyAnimeList redirect was missing a Location header'
      );
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new ApiError(
        502,
        'BadResponseException',
        'MyAnimeList redirect had an invalid Location header'
      );
    }

    // Same origin validation as resolvePageUrl, applied before the next hop
    // is requested; a hop leaving the origin is a bad upstream response.
    if (nextUrl.origin !== MAL_ORIGIN) {
      throw new ApiError(
        502,
        'BadResponseException',
        'MyAnimeList redirected outside the configured origin'
      );
    }

    // Discard the redirect body so the connection can be reused/closed.
    if (res.body) {
      try {
        await res.body.cancel();
      } catch {
        // Best effort only; the next hop does not depend on this.
      }
    }

    currentUrl = nextUrl.toString();
  }

  // Belt and braces: we never follow redirects automatically, but keep the
  // post-fetch origin assertion as a final check.
  if (res.url) {
    try {
      if (new URL(res.url).origin !== MAL_ORIGIN) {
        throw new ApiError(
          502,
          'BadResponseException',
          'MyAnimeList redirected outside the configured origin'
        );
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
    }
  }

  if (res.status === 404) {
    throw new ApiError(404, 'BadResponseException', 'Resource does not exist');
  }

  if (!res.ok) {
    throw new ApiError(
      503,
      'BadResponseException',
      `MyAnimeList returned HTTP ${res.status}. MyAnimeList may be down/unavailable or refuses to connect`
    );
  }

  const html = await readBoundedText(res, MAX_RESPONSE_BYTES);
  assertBoundedHtmlDepth(html, MAX_HTML_DEPTH);
  return html;
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_HTML_DEPTH = 256;
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

// Mitigates domutils <= 4.0.2 deeply-nested-DOM DoS advisories until cheerio
// supports css-select@7 / domutils@4. Runs linearly without building a DOM.
function assertBoundedHtmlDepth(html, maxDepth) {
  const { Parser } = require('htmlparser2');
  let depth = 0;
  let exceeded = false;
  const parser = new Parser({
    onopentag(name) {
      if (exceeded || VOID_TAGS.has(name)) return;
      depth += 1;
      if (depth > maxDepth) {
        exceeded = true;
        parser.pause();
      }
    },
    onclosetag(name) {
      if (exceeded || VOID_TAGS.has(name)) return;
      if (depth > 0) depth -= 1;
    },
  }, { lowerCaseTags: true });
  parser.end(html);
  if (exceeded) {
    throw new ApiError(502, 'BadResponseException', 'MyAnimeList response exceeded nesting limit');
  }
}

async function readBoundedText(res, maxBytes) {
  const declared = Number.parseInt(res.headers && res.headers.get && res.headers.get('content-length'), 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new ApiError(502, 'BadResponseException', 'MyAnimeList response exceeded size limit');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ApiError(502, 'BadResponseException', 'MyAnimeList response exceeded size limit');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError(502, 'BadResponseException', 'MyAnimeList response exceeded size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

module.exports = { fetchPage, resolvePageUrl, assertBoundedHtmlDepth };
