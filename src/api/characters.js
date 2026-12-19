const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseCharacterFull } = require('../parsers/character');
const { parseCharacterPictures } = require('../parsers/characterPictures');
const { validId } = require('../lib/animeResource');

// Same MAL page behind both routes; the short form drops anime/manga/voices.
async function loadCharacterFull(id) {
  return cached(`characters/${id}/full`, async () => {
    const html = await fetchPage(`/character/${id}`);
    return parseCharacterFull(html);
  });
}

function projectShort(data) {
  const { anime, manga, voices, ...rest } = data;
  return rest;
}

/**
 * Endpoints /v4/characters/*
 * @param {import('express').Router} v4 v4 router, mounted on /v4
 */
module.exports = function register(v4) {
  // Subresource routes answer from the same cached full parse as /characters/{id}.
  const project = (field) => async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadCharacterFull(id);
      res.set('X-Cache', cache);
      res.json({ data: data[field] });
    } catch (err) {
      next(err);
    }
  };

  // Short form: same payload as /full minus anime/manga/voices, matching Jikan
  // v4 (verified against v4.2.4).
  v4.get('/characters/:id', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadCharacterFull(id);
      res.set('X-Cache', cache);
      res.json({ data: projectShort(data) });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/characters/:id/full', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadCharacterFull(id);
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/characters/:id/anime', project('anime'));
  v4.get('/characters/:id/manga', project('manga'));
  v4.get('/characters/:id/voices', project('voices'));

  v4.get('/characters/:id/pictures', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await cached(`characters/${id}/pictures`, async () => {
        const html = await fetchPage(`/character/${id}/_/pictures`);
        return parseCharacterPictures(html);
      });
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });
};
