const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeCharacters } = require('../parsers/animeCharacters');
const { parseAnimePictures } = require('../parsers/animePictures');
const { parseAnimeEpisodes, parseAnimeEpisode } = require('../parsers/animeEpisodes');
const { parseAnimeVideos } = require('../parsers/animeVideos');
const { parseAnimeNews } = require('../parsers/animeNews');
const { parseAnimeStatistics } = require('../parsers/animeStatistics');
const { parseAnimeMoreInfo } = require('../parsers/animeMoreInfo');
const { parseAnimeRecommendations } = require('../parsers/animeRecommendations');
const { MalPageError } = require('../parsers/detailCommon');
const { ApiError } = require('../errors');
const { intParam } = require('../lib/query');
const { validId, loadAnimeFull, projectShort } = require('../lib/animeResource');

const DAY_MS = 24 * 60 * 60 * 1000;
const EPISODES_PER_PAGE = 100;

// A parser-trusted page failure (challenge page, wrong entry, missing episode)
// becomes the Jikan-style HTTP error; anything else keeps bubbling as a 500.
function asApiError(err) {
  if (err instanceof MalPageError) {
    return new ApiError(err.status, 'BadResponseException', err.message);
  }
  return err;
}

async function loadDetailPage(key, pagePath, parse, options = {}) {
  return cached(
    key,
    async () => {
      const html = await fetchPage(pagePath);
      try {
        return parse(html);
      } catch (err) {
        throw asApiError(err);
      }
    },
    options
  );
}

/**
 * Endpoints /v4/anime/*
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  // Subresource routes answer from the same cached full parse as /anime/{id}:
  // Jikan fetches the MAL page for each of them, Yomi fetches it once.
  const project = (field) => async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadAnimeFull(id);
      res.set('X-Cache', cache);
      res.json({ data: data[field] });
    } catch (err) {
      next(err);
    }
  };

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

  v4.get('/anime/:id/relations', project('relations'));
  v4.get('/anime/:id/themes', project('theme'));
  v4.get('/anime/:id/external', project('external'));
  v4.get('/anime/:id/streaming', project('streaming'));

  v4.get('/anime/:id/episodes', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const offset = (page - 1) * EPISODES_PER_PAGE;
      const { data, cache } = await loadDetailPage(
        `anime/${id}/episodes?page=${page}`,
        `/anime/${id}/_/episode?offset=${offset}`,
        (html) => parseAnimeEpisodes(html, { id, page }),
        { skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json({
        pagination: { last_visible_page: data.lastPage, has_next_page: data.hasNextPage },
        data: data.results,
      });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/episodes/:episode', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const episode = validId(req.params.episode);
      const { data, cache } = await loadDetailPage(
        `anime/${id}/episodes/${episode}`,
        `/anime/${id}/_/episode/${episode}`,
        (html) => parseAnimeEpisode(html, { id, episode })
      );
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/videos', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadDetailPage(
        `anime/${id}/videos?page=1`,
        `/anime/${id}/_/video`,
        (html) => parseAnimeVideos(html, { id, page: 1 }),
        { ttlMs: DAY_MS, skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json({
        data: {
          promo: data.promo,
          episodes: data.episodes,
          music_videos: data.musicVideos,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/videos/episodes', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const { data, cache } = await loadDetailPage(
        `anime/${id}/videos?page=${page}`,
        page > 1 ? `/anime/${id}/_/video?p=${page}` : `/anime/${id}/_/video`,
        (html) => parseAnimeVideos(html, { id, page }),
        { ttlMs: DAY_MS, skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json({
        pagination: { last_visible_page: data.lastPage, has_next_page: data.hasNextPage },
        data: data.episodes,
      });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/news', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const { data, cache } = await loadDetailPage(
        `anime/${id}/news?page=${page}`,
        `/anime/${id}/_/news?p=${page}`,
        (html) => parseAnimeNews(html, { id }),
        { ttlMs: DAY_MS, skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json({
        pagination: { last_visible_page: data.lastPage, has_next_page: data.hasNextPage },
        data: data.results,
      });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/statistics', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadDetailPage(
        `anime/${id}/statistics`,
        `/anime/${id}/jikan/stats`,
        (html) => parseAnimeStatistics(html, { id })
      );
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/moreinfo', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadDetailPage(
        `anime/${id}/moreinfo`,
        `/anime/${id}/_/moreinfo`,
        (html) => parseAnimeMoreInfo(html, { id })
      );
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/anime/:id/recommendations', async (req, res, next) => {
    try {
      const id = validId(req.params.id);
      const { data, cache } = await loadDetailPage(
        `anime/${id}/recommendations`,
        `/anime/${id}/jikan/userrecs`,
        (html) => parseAnimeRecommendations(html, { id })
      );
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
