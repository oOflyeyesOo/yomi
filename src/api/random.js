const { getSeasonNow } = require('../lib/seasonNow');
const { boolParam } = require('../lib/query');
const { ApiError } = require('../errors');
const { loadAnimeFull, projectShort } = require('../lib/animeResource');

/**
 * GET /v4/random/anime
 *
 * Jikan draws a random anime from its database. This scraper has no such
 * database, so it draws uniformly from the current season list (the one
 * complete anime list MAL serves cheaply) and returns that anime's resource.
 * sfw removes adult entries before drawing; unapproved is not knowable from
 * MAL pages and is rejected.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/random/anime', async (req, res, next) => {
    try {
      // A random answer must never be stored by a client or proxy.
      res.set('Cache-Control', 'no-store');

      const sfw = boolParam(req, 'sfw', { fallback: false });
      const unapproved = boolParam(req, 'unapproved', { fallback: false });
      if (unapproved) {
        throw new ApiError(400, 'BadRequestException', 'unapproved is not supported by this server');
      }

      const { data: season } = await getSeasonNow();
      const pool = (season.entries || []).filter(
        (entry) => Number.isInteger(entry.mal_id) && (!sfw || !entry.r18)
      );
      if (pool.length === 0) {
        throw new ApiError(502, 'BadResponseException', 'MyAnimeList returned an unexpected season page');
      }

      const pick = pool[Math.floor(Math.random() * pool.length)];
      const { data, cache } = await loadAnimeFull(pick.mal_id);
      res.set('X-Cache', cache);
      res.json({ data: projectShort(data) });
    } catch (err) {
      next(err);
    }
  });
};
