const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseTopAnime } = require('../parsers/topAnime');
const { parseTopCharacters, parseTopPeople } = require('../parsers/topRankings');
const { searchAnime } = require('./animeSearch');
const { ApiError } = require('../errors');
const { intParam, boolParam, enumParam } = require('../lib/query');

const HOUR_MS = 60 * 60 * 1000;
const SIX_HOURS_MS = 6 * HOUR_MS;
const MAL_PAGE_SIZE = 50;
// Jikan's global max_results_per_page is 25.
const MAX_LIMIT = 25;

// Jikan v4 /top/anime filters mapped onto MAL's topanime.php parameters.
const TYPE_MAP = {
  tv: 'tv',
  movie: 'movie',
  ova: 'ova',
  ona: 'ona',
  special: 'special',
  tv_special: 'special',
};
const TYPE_VALUES = ['tv', 'movie', 'ova', 'special', 'ona', 'music', 'cm', 'pv', 'tv_special'];
// MAL's top page selects one list at a time through its type parameter; the
// Jikan filter values are the same parameter upstream (see the page nav).
const FILTER_TO_MAL = { airing: 'airing', upcoming: 'upcoming', bypopularity: 'bypopularity', favorite: 'favorite' };
const RATING_VALUES = ['g', 'pg', 'pg13', 'r17', 'r', 'rx'];

// Ranking modes the shared /anime search can reproduce on MAL's search page
// (score is the default top list). favorite has no search equivalent.
const RANKING_MODES = {
  score: { order_by: 'score', sort: 'desc' },
  bypopularity: { order_by: 'members', sort: 'desc' },
  airing: { status: 'airing', order_by: 'score', sort: 'desc' },
  upcoming: { status: 'upcoming', order_by: 'members', sort: 'desc' },
};

/**
 * GET /v4/top/anime, /top/characters, /top/people
 * Top anime query: page, limit (max 25), type, filter, sfw, rating.
 * Top characters/people query: page, limit (max 25).
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/top/anime', async (req, res, next) => {
    try {
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: MAX_LIMIT });

      const type = enumParam(req, 'type', TYPE_VALUES);
      const filter = enumParam(req, 'filter', Object.keys(FILTER_TO_MAL));
      const sfw = boolParam(req, 'sfw', { fallback: false });
      const rating = enumParam(req, 'rating', RATING_VALUES);

      // sfw, rating and type+filter are served by the same in-process search
      // pipeline as /anime, so each parameter is honoured instead of being
      // silently dropped by MAL's single-selector top page.
      if (sfw || rating !== undefined || (type && filter)) {
        if (filter === 'favorite') {
          throw new ApiError(400, 'BadRequestException', 'filter=favorite cannot be combined with sfw, rating or type');
        }
        const mode = RANKING_MODES[filter || 'score'];
        const searchQuery = {
          page: String(page),
          limit: String(limit),
          order_by: mode.order_by,
          sort: mode.sort,
        };
        if (type) searchQuery.type = type;
        if (mode.status) searchQuery.status = mode.status;
        if (sfw) searchQuery.sfw = 'true';
        if (rating) searchQuery.rating = rating;

        const result = await searchAnime(searchQuery);
        res.set('X-Cache', result.cacheState);
        return res.json({ pagination: result.pagination, data: result.data });
      }

      if (type && !TYPE_MAP[type]) {
        throw new ApiError(400, 'BadRequestException', 'type=' + type + ' is not supported for /top/anime');
      }

      // MAL paginates topanime.php in fixed 50-entry chunks addressed by a
      // ?limit=<offset> parameter (there is no "p" page parameter). A Jikan
      // page is a slice of that ranked list, so fetch the 50-entry chunk(s)
      // covering [(page-1)*limit, page*limit) and slice locally. Each MAL
      // chunk is cached under its own offset key.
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
        if (type) params.set('type', TYPE_MAP[type]);
        else if (filter) params.set('type', FILTER_TO_MAL[filter]);
        // MAL has one ranking selector: when both are given type wins upstream.
        if (type && filter) params.set('filter', filter);
        if (chunkOffset > 0) params.set('limit', String(chunkOffset));
        const qs = params.toString();
        const pagePath = qs ? `/topanime.php?${qs}` : '/topanime.php';

        const { data, cache } = await cached(
          `top/anime?${qs}`,
          async () => parseTopAnime(await fetchPage(pagePath)),
          SIX_HOURS_MS,
          { skipEmpty: true }
        );
        cacheStates.push(cache);
        // Never let a chunk without a pager downgrade a bound another chunk named.
        malLastPage = Math.max(malLastPage, data.lastPage || 1);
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

      res.set('X-Cache', aggregateCacheState(cacheStates));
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

  v4.get('/top/characters', async (req, res, next) => {
    try {
      await rankedPage(req, res, {
        malPath: '/character.php',
        cachePrefix: 'top/characters',
        parser: parseTopCharacters,
      });
    } catch (err) {
      next(err);
    }
  });

  v4.get('/top/people', async (req, res, next) => {
    try {
      await rankedPage(req, res, {
        malPath: '/people.php',
        cachePrefix: 'top/people',
        parser: parseTopPeople,
      });
    } catch (err) {
      next(err);
    }
  });
};

/**
 * Serves one Jikan page of an endless 50-row MAL ranking list (character.php,
 * people.php). These pages expose only a "Next 50" link, so the total is
 * unknown until a short chunk is seen; last_visible_page is then a lower
 * bound and has_next_page says whether the requested page was full.
 */
async function rankedPage(req, res, { malPath, cachePrefix, parser }) {
  const page = intParam(req, 'page', { fallback: 1, min: 1 });
  const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: MAX_LIMIT });
  const offset = (page - 1) * limit;
  const firstChunkOffset = Math.floor(offset / MAL_PAGE_SIZE) * MAL_PAGE_SIZE;
  const within = offset - firstChunkOffset;
  const wanted = within + limit;

  const entries = [];
  const cacheStates = [];
  let exactTotal = null;
  let known = 0;

  const fetchChunk = async (chunkOffset) => {
    const qs = chunkOffset > 0 ? `?limit=${chunkOffset}` : '';
    const { data, cache } = await cached(
      `${cachePrefix}?${chunkOffset}`,
      async () => parser(await fetchPage(`${malPath}${qs}`)),
      SIX_HOURS_MS,
      { skipEmpty: true }
    );
    cacheStates.push(cache);
    return data.entries;
  };

  // A probe only sharpens the page bound; never fail an assembled page on it.
  const probeChunk = async (chunkOffset) => {
    try {
      return await fetchChunk(chunkOffset);
    } catch {
      return null;
    }
  };

  for (let chunkOffset = firstChunkOffset; entries.length < wanted; chunkOffset += MAL_PAGE_SIZE) {
    const chunk = await fetchChunk(chunkOffset);
    if (chunk.length === 0) {
      exactTotal = chunkOffset;
      break;
    }
    entries.push(...chunk);
    known = chunkOffset + chunk.length;
    if (chunk.length < MAL_PAGE_SIZE) {
      exactTotal = known;
      break;
    }
  }

  if (exactTotal === null) {
    const probe = await probeChunk(known);
    if (probe !== null) {
      if (probe.length === 0) exactTotal = known;
      else if (probe.length < MAL_PAGE_SIZE) exactTotal = known + probe.length;
      else known += probe.length;
    }
  }

  const items = entries.slice(within, within + limit);
  const total = exactTotal ?? known;
  const lastVisiblePage = Math.max(1, Math.ceil(total / limit));
  const hasNextPage = exactTotal === null ? items.length === limit : page < lastVisiblePage;

  res.set('X-Cache', aggregateCacheState(cacheStates));
  res.json({
    pagination: {
      last_visible_page: lastVisiblePage,
      has_next_page: hasNextPage,
      current_page: page,
      items: { count: items.length, total: exactTotal, per_page: limit },
    },
    data: items,
  });
}

function aggregateCacheState(states) {
  if (states.includes('MISS')) return 'MISS';
  if (states.includes('UPDATED')) return 'UPDATED';
  if (states.includes('STALE')) return 'STALE';
  return 'HIT';
}
