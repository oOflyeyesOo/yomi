const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeSearch } = require('../parsers/animeSearch');
const { ApiError } = require('../errors');
const { intParam } = require('../lib/query');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAL_PAGE_SIZE = 50;

const TYPE_MAP = { tv: 1, ova: 2, movie: 3, special: 4, ona: 5, music: 6, cm: 7, pv: 8, tv_special: 9 };
const STATUS_MAP = { airing: 1, complete: 2, completed: 2, upcoming: 3 };
const RATING_MAP = { g: 1, pg: 2, pg13: 3, r17: 4, r: 5, rx: 6 };
const ORDER_MAP = { title: 1, start_date: 2, score: 3, episodes: 4, end_date: 5, type: 6, members: 7, rated: 8, rating: 8 };

/**
 * GET /v4/anime — search (Jikan v4 parameters mapped to MAL anime.php).
 * Supported: q, page, limit, letter, type, status, rating, score/min_score,
 * genres, genres_exclude, producers, start_date, end_date, order_by, sort, sfw.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/anime', async (req, res, next) => {
    try {
      const q = req.query.q ? String(req.query.q) : '';
      if (q && q.length < 3) {
        throw new ApiError(400, 'BadRequestException', 'Search queries require at least 3 characters');
      }

      // Validate every client parameter before touching MAL or the cache.
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 50 });
      const genreFilter = parseGenreFilter(req.query);

      // MAL serves search results in fixed 50-row chunks addressed by ?show=<offset>.
      // A Jikan page is a slice of that ordered list, so fetch the 50-row chunk(s)
      // covering [(page-1)*limit, page*limit) and slice locally.
      const offset = (page - 1) * limit;
      const firstChunkOffset = Math.floor(offset / MAL_PAGE_SIZE) * MAL_PAGE_SIZE;
      const within = offset - firstChunkOffset;
      const wanted = within + limit;

      const entries = [];
      const cacheStates = [];
      let malLastPage = 1;
      let knownMinTotal = 0;
      let exactTotal = null;

      const fetchChunk = async (chunkOffset) => {
        const malQuery = buildMalQuery(req.query, chunkOffset, genreFilter);
        const { data, cache } = await cached(
          `search/anime?${malQuery}`,
          async () => parseAnimeSearch(await fetchPage(`/anime.php?${malQuery}`)),
          DAY_MS // search results change more often - TTL 1 day
        );
        cacheStates.push(cache);
        // A missing/malformed header on one chunk defaults to lastPage 1; never
        // let that downgrade a page bound learned from another chunk.
        malLastPage = Math.max(malLastPage, data.lastPage || 1);
        if (data.results.length > 0) {
          knownMinTotal = Math.max(knownMinTotal, chunkOffset + data.results.length);
        }
        return data;
      };

      for (let chunkOffset = firstChunkOffset; entries.length < wanted; chunkOffset += MAL_PAGE_SIZE) {
        const chunk = await fetchChunk(chunkOffset);
        if (chunk.results.length === 0) {
          if (chunkOffset === 0 || entries.length > 0) exactTotal = chunkOffset;
          break;
        }
        entries.push(...chunk.results);
        if (chunk.results.length < MAL_PAGE_SIZE) {
          exactTotal = chunkOffset + chunk.results.length;
          break;
        }
      }

      // Exact last_visible_page needs the size of MAL's final (partial) chunk;
      // fetch it through the same cache when the requested page did not reach it.
      if (exactTotal === null && malLastPage > 1) {
        const lastOffset = (malLastPage - 1) * MAL_PAGE_SIZE;
        if (lastOffset >= firstChunkOffset) {
          const lastChunk = await fetchChunk(lastOffset);
          if (lastChunk.results.length < MAL_PAGE_SIZE) {
            exactTotal = lastOffset + lastChunk.results.length;
          }
        }
      }

      let pageItems = entries.slice(within, within + limit);
      if (isTruthy(req.query.sfw)) pageItems = pageItems.filter((e) => e.rating !== 'Rx');

      const total = exactTotal ?? Math.max(malLastPage * MAL_PAGE_SIZE, knownMinTotal);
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
          items: { count: pageItems.length, total: null, per_page: limit },
        },
        data: pageItems,
      });
    } catch (err) {
      next(err);
    }
  });
};

function parseGenreIds(value) {
  if (value === undefined || value === null) return [];
  return String(value)
    .split(',')
    .map((g) => Number.parseInt(g, 10))
    .filter((g) => Number.isInteger(g) && g > 0);
}

function parseGenreFilter(query) {
  const include = parseGenreIds(query.genres);
  const exclude = parseGenreIds(query.genres_exclude);
  if (include.length && exclude.length) {
    throw new ApiError(400, 'BadRequestException', 'genres and genres_exclude cannot be combined');
  }
  if (include.length) return { ids: include, exclude: false };
  if (exclude.length) return { ids: exclude, exclude: true };
  return { ids: [], exclude: false };
}

function buildMalQuery(query, chunkOffset, genreFilter) {
  const params = new URLSearchParams();
  params.set('q', query.q ? String(query.q) : '');
  if (chunkOffset > 0) params.set('show', String(chunkOffset));
  if (query.letter) params.set('letter', String(query.letter).slice(0, 1));

  const type = TYPE_MAP[String(query.type || '').toLowerCase()];
  if (type) params.set('type', String(type));

  const status = STATUS_MAP[String(query.status || '').toLowerCase()];
  if (status) params.set('status', String(status));

  const rating = RATING_MAP[String(query.rating || '').toLowerCase()];
  if (rating) params.set('r', String(rating));

  const score = Number.parseFloat(query.min_score ?? query.score);
  if (Number.isFinite(score) && score > 0) params.set('score', String(Math.floor(score)));

  if (query.producers) {
    const producer = Number.parseInt(String(query.producers).split(',')[0], 10);
    if (producer) params.set('p', String(producer));
  }

  setDate(params, query.start_date, 'sy', 'sm', 'sd');
  setDate(params, query.end_date, 'ey', 'em', 'ed');

  const order = ORDER_MAP[String(query.order_by || '').toLowerCase()];
  if (order) {
    params.set('o', String(order));
    params.set('w', String(query.sort === 'asc' ? 2 : 1));
  }

  let qs = params.toString();

  // Genres: genre[]=1&genre[]=2 (+gx=1 to exclude)
  if (genreFilter.exclude) qs += '&gx=1';
  for (const g of genreFilter.ids) qs += `&genre[]=${g}`;

  // Result columns (as in Jikan)
  qs += '&c[]=a&c[]=b&c[]=c&c[]=f&c[]=d&c[]=e&c[]=g';
  return qs;
}

function setDate(params, value, yKey, mKey, dKey) {
  if (!value) return;
  const m = String(value).match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/);
  if (!m) return;
  params.set(yKey, m[1]);
  if (m[2]) params.set(mKey, String(Number.parseInt(m[2], 10)));
  if (m[3]) params.set(dKey, String(Number.parseInt(m[3], 10)));
}

function isTruthy(v) {
  return v === '' || v === 'true' || v === '1' || v === true;
}
