const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeFull } = require('../parsers/anime');
const { ApiError } = require('../errors');

// Strict path-id validation for the /v4/anime/:id, /v4/anime/:id/episodes/:episode
// and /v4/characters/:id params. parseInt accepts junk like '5114abc'
// (it parses as 5114) and '1.2' (it parses as 1), and unsafe integers exceed
// Number.MAX_SAFE_INTEGER, so the raw param must be plain digits that fit.
const DIGITS = /^\d+$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function validId(raw) {
  if (typeof raw !== 'string' || !DIGITS.test(raw)) {
    throw new ApiError(400, 'BadRequestException', 'Invalid id');
  }
  const significant = raw.replace(/^0+/, '');
  if (!significant || BigInt(significant) > MAX_SAFE) {
    throw new ApiError(400, 'BadRequestException', 'Invalid id');
  }
  return Number.parseInt(significant, 10);
}

// Jikan v4 serves /anime/{id} and /anime/{id}/full from the same MAL page: the
// short form is the full object minus the detail-only sections. Both routes
// therefore share one cache key and one upstream request.
async function loadAnimeFull(id) {
  return cached(`anime/${id}/full`, async () => {
    const html = await fetchPage(`/anime/${id}`);
    const data = parseAnimeFull(html);
    if (!data.title || data.mal_id !== id) {
      throw new ApiError(502, 'BadResponseException', 'MyAnimeList returned an unexpected anime page');
    }
    return data;
  });
}

function projectShort(data) {
  const { relations, theme, external, streaming, ...rest } = data;
  return rest;
}

module.exports = { validId, loadAnimeFull, projectShort };
