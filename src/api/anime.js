const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeFull } = require('../parsers/anime');
const { parseAnimeCharacters } = require('../parsers/animeCharacters');
const { parseAnimePictures } = require('../parsers/animePictures');
const { ApiError } = require('../errors');

function validId(raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(400, 'BadRequestException', 'Invalid id');
  }
  return id;
}

// Jikan v4 serves /anime/{id} and /anime/{id}/full from the same MAL page: the
// short form is the full object minus the detail-only sections. Both routes
// therefore share one cache key and one upstream request.
async function loadAnimeFull(id) {
  return cached(`anime/${id}/full`, async () => {
    const html = await fetchPage(`/anime/${id}`);
    const data = parseAnimeFull(html);
    if (!data.title || data.mal_id !== id) {
      throw new ApiError(
        502,
        'BadResponseException',
        'MyAnimeList returned an unexpected anime page'
      );
    }
    return data;
  });
}

function projectShort(data) {
  const { relations, theme, external, streaming, ...rest } = data;
  return rest;
}

/**
 * Endpoints /v4/anime/*
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  // Short form: same payload as /full minus relations/theme/external/streaming,
  // matching what Jikan v4 returns for /anime/{id} (verified against v4.2.4).
  v4.get('/anime/:id', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadAnimeFull(id);
      res.set('X-Cache', cache);
      res.json({ data: projectShort(data) });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/full', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadAnimeFull(id);
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/pictures', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await cached(`anime/${id}/pictures`, async () => {
        const html = await fetchPage(`/anime/${id}/_/pics`);
        return parseAnimePictures(html);
      });
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/characters', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await cached(`anime/${id}/characters`, async () => {
        const html = await fetchPage(`/anime/${id}/_/characters`);
        return parseAnimeCharacters(html);
      });
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });
};
