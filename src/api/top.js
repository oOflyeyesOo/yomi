const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseTopAnime } = require('../parsers/topAnime');
const { ApiError } = require('../errors');
const { intParam } = require('../lib/query');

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
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 25 });

      const type = optional(req, 'type', TYPE_MAP);
      const filter = optional(req, 'filter', FILTER_MAP);

      // MAL paginates topanime.php in fixed 50-entry chunks addressed by a
      // ?limit=<offset> parameter (there is no "p" page parameter). A Jikan
      // page is a slice of that ranked list, so fetch the 50-entry chunk(s)
      // covering [(page-1)*limit, page*limit) and slice locally. Each MAL
      // chunk is cached under its own offset key.
      const MAL_PAGE_SIZE = 50;
      const offset = (page - 1) * limit;
      const firstChunkOffset = Math.floor(offset / MAL_PAGE_SIZE) * MAL_PAGE_SIZE;
      const within = offset - firstChunkOffset;
      const wanted = within + limit;

      const entries = [];
      const cacheStates = [];
      let malLastPage = 1;
      let exactTotal = null;

      const fetchChunk = async (chunkOffset) => {
        const params = new URLSearchParams();
        if (type) params.set('type', type);
        if (filter) params.set('filter', filter);
        if (chunkOffset > 0) params.set('limit', String(chunkOffset));
        const qs = params.toString();
        const pagePath = qs ? `/topanime.php?${qs}` : '/topanime.php';

        const { data, cache } = await cached(
          `top/anime?${qs}`,
          async () => parseTopAnime(await fetchPage(pagePath)),
          6 * HOUR_MS
        );
        cacheStates.push(cache);
        malLastPage = data.lastPage;
        return data.entries;
      };

      for (let chunkOffset = firstChunkOffset; entries.length < wanted; chunkOffset += MAL_PAGE_SIZE) {
        const chunkEntries = await fetchChunk(chunkOffset);
        if (chunkEntries.length === 0) break;
        entries.push(...chunkEntries);
        if (chunkEntries.length < MAL_PAGE_SIZE) {
          exactTotal = chunkOffset + chunkEntries.length;
          break;
        }
      }

      // Exact last_visible_page needs the size of MAL's final (partial)
      // chunk; fetch it through the same cache when the requested page did
      // not reach it. Falls back to the chunk-count estimate if MAL's
      // pagination block did not name a last page beyond the first chunk.
      if (exactTotal === null && malLastPage > 1) {
        const lastOffset = (malLastPage - 1) * MAL_PAGE_SIZE;
        if (lastOffset >= firstChunkOffset) {
          const lastEntries = await fetchChunk(lastOffset);
          if (lastEntries.length < MAL_PAGE_SIZE) {
            exactTotal = lastOffset + lastEntries.length;
          }
        }
      }

      const items = entries.slice(within, within + limit);
      const total = exactTotal ?? malLastPage * MAL_PAGE_SIZE;
      const lastVisiblePage = Math.max(1, Math.ceil(total / limit));

      const cacheState = cacheStates.includes('MISS')
        ? 'MISS'
        : cacheStates.includes('UPDATED')
          ? 'UPDATED'
          : cacheStates.includes('STALE')
            ? 'STALE'
            : 'HIT';

      res.set('X-Cache', cacheState);
      res.json({
        pagination: {
          last_visible_page: lastVisiblePage,
          has_next_page: page < lastVisiblePage,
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
