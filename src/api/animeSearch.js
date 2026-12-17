const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeSearch } = require('../parsers/animeSearch');
const { ApiError } = require('../errors');
const { intParam } = require('../lib/query');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAL_PAGE_SIZE = 50;
// Bound upstream work, not the depth reachable through cached search pages.
const MAX_SFW_FETCHES = 20;
const MAX_SFW_PROBES = 2;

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
      // A Jikan page is a slice of that ordered list. sfw=true pages slice the
      // *filtered* list instead, so their offsets count safe rows only.
      const offset = (page - 1) * limit;
      const sfw = isTruthy(req.query.sfw);

      const entries = [];
      const cacheStates = [];
      const chunks = new Map();
      let malLastPage = 1;
      let knownMinTotal = 0;
      let exactTotal = null;
      let sfwFetches = 0;

      const fetchChunk = async (chunkOffset) => {
        // One fetch per chunk per request: the final-chunk probe below must
        // reuse a chunk the page already pulled instead of asking MAL again.
        const seen = chunks.get(chunkOffset);
        if (seen) return seen;
        const malQuery = buildMalQuery(req.query, chunkOffset, genreFilter);
        const { data, cache } = await cached(
          `search/anime?${malQuery}`,
          async () => {
            if (sfw && ++sfwFetches > MAX_SFW_FETCHES) {
              throw new ApiError(503, 'ServiceUnavailableException', 'Search still loading. Retry this page.');
            }
            return parseAnimeSearch(await fetchPage(`/anime.php?${malQuery}`));
          },
          DAY_MS // search results change more often - TTL 1 day
        );
        cacheStates.push(cache);
        if (!sfw) chunks.set(chunkOffset, data);
        // A missing/malformed header on one chunk defaults to lastPage 1; never
        // let that downgrade a page bound learned from another chunk.
        malLastPage = Math.max(malLastPage, data.lastPage || 1);
        if (data.results.length > 0) {
          knownMinTotal = Math.max(knownMinTotal, chunkOffset + data.results.length);
        }
        return data;
      };

      // Probes only sharpen pagination. A failure here must not turn an already
      // assembled page into an error; required chunks still propagate below.
      const probeChunk = async (chunkOffset) => {
        try {
          return await fetchChunk(chunkOffset);
        } catch {
          return null;
        }
      };

      let pageItems;
      let total;

      if (sfw) {
        // Positions must be offsets in the filtered list, not the raw list, or
        // pages would repeat or skip rows around the entries sfw removes. Scan
        // from the first chunk and stop as soon as the requested page is filled.
        pageItems = [];
        let safeCount = 0;
        const need = page * limit;
        let probes = 0;
        const seenPages = new Set();

        for (let start = 0; ; start += MAL_PAGE_SIZE) {
          const required = safeCount < need;
          if (!required) {
            // Finish nearby tails and look past a missing pagination header.
            const remaining = malLastPage - start / MAL_PAGE_SIZE;
            if (probes >= MAX_SFW_PROBES || (safeCount > need && remaining > MAX_SFW_PROBES)) break;
            probes++;
          }
          const chunk = await (required ? fetchChunk(start) : probeChunk(start));
          if (!chunk) break;
          const ids = chunk.results.map((entry) => entry.mal_id).join(',');
          if (seenPages.has(ids)) {
            if (!required) break;
            throw new ApiError(502, 'BadResponseException', 'Upstream repeated a search page.');
          }
          seenPages.add(ids);
          for (const entry of chunk.results) {
            if (isRx(entry.rating)) continue;
            if (safeCount >= offset && safeCount < need) pageItems.push(entry);
            safeCount++;
          }
          if (chunk.results.length < MAL_PAGE_SIZE) {
            exactTotal = safeCount;
            break;
          }
        }

        total = exactTotal ?? Math.max(malLastPage * MAL_PAGE_SIZE, knownMinTotal, need + 1);
      } else {
        // Fetch the 50-row chunk(s) covering [(page-1)*limit, page*limit) and
        // slice locally.
        const firstChunkOffset = Math.floor(offset / MAL_PAGE_SIZE) * MAL_PAGE_SIZE;
        const within = offset - firstChunkOffset;
        const wanted = within + limit;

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

        // Exact last_visible_page needs the size of MAL's final (partial) chunk.
        // Probe the last page learned from any chunk header, even when it lies
        // before the requested offset (a page past the end still gets a bound).
        if (exactTotal === null && malLastPage > 1) {
          const lastOffset = (malLastPage - 1) * MAL_PAGE_SIZE;
          const lastChunk = await probeChunk(lastOffset);
          if (lastChunk && lastChunk.results.length > 0 && lastChunk.results.length < MAL_PAGE_SIZE) {
            exactTotal = lastOffset + lastChunk.results.length;
          }
        }

        pageItems = entries.slice(within, within + limit);
        total = exactTotal ?? Math.max(malLastPage * MAL_PAGE_SIZE, knownMinTotal);
      }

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
      res.set('Cache-Control', 'no-store');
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

// sfw removes the explicit Rx rating. MAL spells it "Rx"; accept any casing
// so a parsed value like "rx" cannot slip through.
function isRx(rating) {
  return typeof rating === 'string' && rating.trim().toLowerCase() === 'rx';
}
