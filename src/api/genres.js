const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseGenres } = require('../parsers/genres');
const { ApiError } = require('../errors');

const DAY_MS = 24 * 60 * 60 * 1000;
const FILTERS = new Set(['genres', 'themes', 'demographics', 'explicit_genres']);

/**
 * GET /v4/genres/anime
 * Query: filter=genres|themes|demographics|explicit_genres (optional).
 *
 * The genre index barely changes, so it is cached for a week.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/genres/anime', async (req, res, next) => {
    try {
      let filter = req.query.filter ? String(req.query.filter).toLowerCase() : null;
      if (filter === 'explicit') filter = 'explicit_genres';
      if (filter && !FILTERS.has(filter)) {
        throw new ApiError(400, 'BadRequestException', `Invalid filter: ${req.query.filter}`);
      }

      const { data, cache } = await cached(
        'genres/anime',
        async () => parseGenres(await fetchPage('/anime.php')),
        7 * DAY_MS,
        { skipEmpty: true }
      );

      const selected = filter ? data.filter((genre) => genre.bucket === filter) : data;
      const items = selected.map(({ bucket, ...rest }) => rest);

      res.set('X-Cache', cache);
      res.json({
        pagination: {
          last_visible_page: 1,
          has_next_page: false,
          current_page: 1,
          items: { count: items.length, total: items.length, per_page: items.length },
        },
        data: items,
      });
    } catch (err) {
      next(err);
    }
  });
};
