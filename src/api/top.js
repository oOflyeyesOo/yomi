const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseTopAnime } = require('../parsers/topAnime');
const { ApiError } = require('../errors');

const HOUR_MS = 60 * 60 * 1000;

// Jikan v4 /top/anime filters mapped onto MAL's topanime.php parameters.
const TYPE_MAP = {
  tv: 'tv',
  movie: 'movie',
  ova: 'ova',
  ona: 'ona',
  special: 'special',
  tv_special: 'special',
};
const FILTER_MAP = {
  bypopularity: 'bypopularity',
  favorite: 'favorite',
  airing: 'airing',
};

/**
 * GET /v4/top/anime
 * Query: page, limit (max 25), type, filter.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/top/anime', async (req, res, next) => {
    try {
      const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 25);

      const type = optional(req, 'type', TYPE_MAP);
      const filter = optional(req, 'filter', FILTER_MAP);

      const params = new URLSearchParams();
      if (type) params.set('type', type);
      if (filter) params.set('filter', filter);
      if (page > 1) params.set('p', String(page));

      const qs = params.toString();
      const pagePath = qs ? `/topanime.php?${qs}` : '/topanime.php';

      const { data, cache } = await cached(
        `top/anime?${qs}`,
        async () => parseTopAnime(await fetchPage(pagePath)),
        6 * HOUR_MS
      );

      const items = data.entries.slice(0, limit);

      res.set('X-Cache', cache);
      res.json({
        pagination: {
          last_visible_page: data.lastPage,
          has_next_page: page < data.lastPage,
          current_page: page,
          items: { count: items.length, total: null, per_page: limit },
        },
        data: items,
      });
    } catch (err) {
      next(err);
    }
  });
};

function optional(req, name, map) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return undefined;
  const value = map[String(raw).toLowerCase()];
  if (!value) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return value;
}
