const { MAL_BASE_URL, USER_AGENT, REQUEST_TIMEOUT_MS } = require('../config');
const { ApiError } = require('../errors');

const MAL_ORIGIN = new URL(MAL_BASE_URL).origin;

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
 * @param {string} pagePath e.g. "/character/118737"
 * @returns {Promise<string>} HTML
 */
async function fetchPage(pagePath) {
  const url = resolvePageUrl(pagePath);

  let res;
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApiError(
      503,
      'BadResponseException',
      `Failed to connect to MyAnimeList: ${err.message}`
    );
  }

  // A redirect could still land off-origin; do not follow it silently.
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

  return res.text();
}

module.exports = { fetchPage, resolvePageUrl };
