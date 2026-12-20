const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseRecentRecommendations } = require('../parsers/recommendations');
const { intParam } = require('../lib/query');

const HOUR_MS = 60 * 60 * 1000;

/**
 * GET /v4/recommendations/anime — recent user recommendations.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/recommendations/anime', async (req, res, next) => {
    try {
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const show = page > 1 ? `&show=${100 * (page - 1)}` : '';

      const { data: parsed, cache } = await cached(
        `recommendations/anime?page=${page}`,
        async () => {
          const html = await fetchPage(`/recommendations.php?s=recentrecs&t=anime${show}`);
          return parseRecentRecommendations(html);
        },
        6 * HOUR_MS, // recommendations change often
        { skipEmpty: true }
      );

      res.set('X-Cache', cache);
      res.json({
        pagination: {
          last_visible_page: parsed.lastPage,
          has_next_page: parsed.hasNextPage,
          current_page: page,
          // MAL serves 100 recommendation pairs per page; there is no
          // limit parameter on this endpoint (Jikan v4 parity).
          items: { count: parsed.results.length, total: null, per_page: 100 },
        },
        data: parsed.results,
      });
    } catch (err) {
      next(err);
    }
  });
};
