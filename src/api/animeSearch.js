const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseAnimeSearch } = require('../parsers/animeSearch');
const { ApiError } = require('../errors');
const { intParam, boolParam, enumParam, floatParam } = require('../lib/query');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAL_PAGE_SIZE = 50;
// Bound upstream work, not the depth reachable through cached search pages.
const MAX_FILTER_FETCHES = 20;
const MAX_FILTER_PROBES = 2;

const TYPE_MAP = { tv: 1, ova: 2, movie: 3, special: 4, ona: 5, music: 6, cm: 7, pv: 8, tv_special: 9 };
const STATUS_MAP = { airing: 1, complete: 2, completed: 2, upcoming: 3 };
const RATING_MAP = { g: 1, pg: 2, pg13: 3, r17: 4, r: 5, rx: 6 };
// MAL anime.php order values (o). Jikan's order_by enum is wider; the
// values MAL cannot sort by are rejected below instead of ignored.
const ORDER_MAP = { title: 1, start_date: 2, score: 3, episodes: 4, end_date: 5, type: 6, members: 7, rated: 8, rating: 8 };
const ORDER_VALUES = [
  'mal_id', 'title', 'start_date', 'end_date', 'episodes', 'score', 'scored_by',
  'rank', 'popularity', 'members', 'favorites', 'type', 'rated', 'rating',
];
const ORDER_UNSUPPORTED = ['mal_id', 'scored_by', 'rank', 'popularity', 'favorites'];
const SORT_VALUES = ['asc', 'desc'];
module.exports = function register(v4) {
  v4.get('/anime', async (req, res, next) => {
    try {
      const result = await searchAnime(req.query);
      res.set('X-Cache', result.cacheState);
      res.json({ pagination: result.pagination, data: result.data });
    } catch (err) {
      res.set('Cache-Control', 'no-store');
      next(err);
    }
  });
};

module.exports.searchAnime = searchAnime;

/**
 * The complete /anime search pipeline for a Jikan query object. Shared with
 * list routes (top/anime) so they never call this service over HTTP.
 * @param {Record<string, any>} query
 * @returns {Promise<{pagination: object, data: object[], cacheState: string}>}
 */
async function searchAnime(query) {
  const req = { query };
  if (Array.isArray(req.query.q)) {
    throw new ApiError(400, 'BadRequestException', 'Invalid q: repeated parameter');
  }
  const q = req.query.q ? String(req.query.q) : '';
  if (q && q.length < 3) {
    throw new ApiError(400, 'BadRequestException', 'Search queries require at least 3 characters');
  }
  if (q.length > 255) {
    throw new ApiError(400, 'BadRequestException', 'Search queries are limited to 255 characters');
  }

  const letter = req.query.letter === undefined ? undefined : String(req.query.letter);
  if (letter !== undefined) {
    if (q) {
      throw new ApiError(400, 'BadRequestException', 'q and letter cannot be combined');
    }
    if (!/^[A-Za-z]$/.test(letter)) {
      throw new ApiError(400, 'BadRequestException', `Invalid letter: ${letter}`);
    }
  }

  // Validate every client parameter before touching MAL or the cache.
  const page = intParam(req, 'page', { fallback: 1, min: 1 });
  const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 50 });

  const type = enumParam(req, 'type', Object.keys(TYPE_MAP));
  const status = enumParam(req, 'status', Object.keys(STATUS_MAP));
  const rating = enumParam(req, 'rating', Object.keys(RATING_MAP));
  const orderBy = enumParam(req, 'order_by', ORDER_VALUES);
  if (orderBy && ORDER_UNSUPPORTED.includes(orderBy)) {
    throw new ApiError(400, 'BadRequestException', `order_by=${orderBy} is not supported by this server`);
  }
  const sort = enumParam(req, 'sort', SORT_VALUES);

  const score = floatParam(req, 'score', { min: 1, max: 9.99 });
  const minScore = floatParam(req, 'min_score', { min: 0, max: 10 });
  const maxScore = floatParam(req, 'max_score', { min: 1, max: 10 });
  if (score !== undefined && (minScore !== undefined || maxScore !== undefined)) {
    throw new ApiError(400, 'BadRequestException', 'score cannot be combined with min_score or max_score');
  }
  if (minScore !== undefined && maxScore !== undefined && minScore > maxScore) {
    throw new ApiError(400, 'BadRequestException', 'min_score cannot be greater than max_score');
  }

  const startDate = dateParam(req, 'start_date');
  const endDate = dateParam(req, 'end_date');
  if (startDate && endDate && compareDates(startDate, endDate) > 0) {
    throw new ApiError(400, 'BadRequestException', 'start_date cannot be after end_date');
  }

  const sfw = boolParam(req, 'sfw', { fallback: false });
  const unapproved = boolParam(req, 'unapproved', { fallback: false });
  if (unapproved) {
    throw new ApiError(400, 'BadRequestException', 'unapproved is not supported by this server');
  }

  const genreFilter = parseGenreFilter(req.query);
  const producerId = parseProducer(req.query);

  // MAL narrows by integer score only, so exact decimal bounds and the
  // max bound are applied to the result list below. Applying a filter
  // means positions are offsets in the filtered list, not the raw list.
  const minFilter = minScore !== undefined && !Number.isInteger(minScore)
    ? minScore
    : score !== undefined && !Number.isInteger(score)
      ? score
      : undefined;
  const hasLocalFilter = sfw || maxScore !== undefined || minFilter !== undefined;
  const keep = (entry) => {
    if (sfw && isRx(entry.rating)) return false;
    const value = entry.score;
    if (maxScore !== undefined && (value === null || value === undefined || value > maxScore)) return false;
    if (minFilter !== undefined && (value === null || value === undefined || value < minFilter)) return false;
    return true;
  };

  // MAL serves search results in fixed 50-row chunks addressed by ?show=<offset>.
  // A Jikan page is a slice of that ordered list. With a local filter the
  // page slices the *filtered* list instead, so offsets count kept rows only.
  const offset = (page - 1) * limit;

  const entries = [];
  const cacheStates = [];
  const chunks = new Map();
  let malLastPage = 1;
  let knownMinTotal = 0;
  let exactTotal = null;
  let filterFetches = 0;

  const fetchChunk = async (chunkOffset) => {
    // One fetch per chunk per request: the final-chunk probe below must
    // reuse a chunk the page already pulled instead of asking MAL again.
    const seen = chunks.get(chunkOffset);
    if (seen) return seen;
    const malQuery = buildMalQuery(
      { q, letter, type, status, rating, score, minScore, producerId, orderBy, sort, startDate, endDate },
      chunkOffset,
      genreFilter
    );
    const { data, cache } = await cached(
      `search/anime?${malQuery}`,
      async () => {
        if (hasLocalFilter && ++filterFetches > MAX_FILTER_FETCHES) {
          throw new ApiError(503, 'ServiceUnavailableException', 'Search still loading. Retry this page.');
        }
        return parseAnimeSearch(await fetchPage(`/anime.php?${malQuery}`));
      },
      DAY_MS, // search results change more often - TTL 1 day
      { skipEmpty: true }
    );
    cacheStates.push(cache);
    chunks.set(chunkOffset, data);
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

  if (hasLocalFilter) {
    // Positions must be offsets in the filtered list or pages would repeat
    // or skip rows around the entries the filter removes. Scan from the
    // first chunk and stop as soon as the requested page is filled.
    pageItems = [];
    let keptCount = 0;
    const need = page * limit;
    let probes = 0;
    const seenPages = new Set();

    for (let start = 0; ; start += MAL_PAGE_SIZE) {
      const required = keptCount < need;
      if (!required) {
        // Finish nearby tails and look past a missing pagination header.
        const remaining = malLastPage - start / MAL_PAGE_SIZE;
        if (probes >= MAX_FILTER_PROBES || (keptCount > need && remaining > MAX_FILTER_PROBES)) break;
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
        if (!keep(entry)) continue;
        if (keptCount >= offset && keptCount < need) pageItems.push(entry);
        keptCount++;
      }
      if (chunk.results.length < MAL_PAGE_SIZE) {
        exactTotal = keptCount;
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

  return {
    pagination: {
      last_visible_page: lastVisiblePage,
      has_next_page: page < lastVisiblePage,
      current_page: page,
      items: { count: pageItems.length, total: null, per_page: limit },
    },
    data: pageItems,
    cacheState,
  };
}

function parseGenreIds(value, name) {
  if (value === undefined || value === null) return [];
  const tokens = String(value)
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length > 50) {
    throw new ApiError(400, 'BadRequestException', `Too many ${name} values (max 50)`);
  }
  return tokens.map((token) => {
    const id = Number(token);
    if (!/^\d+$/.test(token) || !Number.isSafeInteger(id) || id <= 0) {
      throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${value}`);
    }
    return id;
  });
}

function parseGenreFilter(query) {
  const include = parseGenreIds(query.genres, 'genres');
  const exclude = parseGenreIds(query.genres_exclude, 'genres_exclude');
  if (include.length && exclude.length) {
    throw new ApiError(400, 'BadRequestException', 'genres and genres_exclude cannot be combined');
  }
  if (include.length) return { ids: include, exclude: false };
  if (exclude.length) return { ids: exclude, exclude: true };
  return { ids: [], exclude: false };
}

/**
 * producer (integer) and producers (comma-separated) are mutually exclusive,
 * and MAL's p parameter takes a single id: trailing ids are a 400, never
 * silently dropped.
 */
function parseProducer(query) {
  if (query.producer !== undefined && query.producers !== undefined) {
    throw new ApiError(400, 'BadRequestException', 'producer and producers cannot be combined');
  }
  const raw = query.producer ?? query.producers;
  if (raw === undefined || raw === '') return undefined;
  const ids = parseGenreIds(raw, query.producer !== undefined ? 'producer' : 'producers');
  if (ids.length > 1) {
    throw new ApiError(400, 'BadRequestException', "producers accepts a single id");
  }
  return ids[0];
}

function buildMalQuery(query, chunkOffset, genreFilter) {
  const params = new URLSearchParams();
  params.set('q', query.q || '');
  if (chunkOffset > 0) params.set('show', String(chunkOffset));
  if (query.letter) params.set('letter', query.letter);

  if (query.type) params.set('type', String(TYPE_MAP[query.type]));
  if (query.status) params.set('status', String(STATUS_MAP[query.status]));
  if (query.rating) params.set('r', String(RATING_MAP[query.rating]));

  const score = query.score ?? query.minScore;
  if (score !== undefined && score > 0) params.set('score', String(Math.floor(score)));

  if (query.producerId) params.set('p', String(query.producerId));

  setDate(params, query.startDate, 'sy', 'sm', 'sd');
  setDate(params, query.endDate, 'ey', 'em', 'ed');

  if (query.orderBy) {
    params.set('o', String(ORDER_MAP[query.orderBy]));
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

const DATE_PATTERN = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/;

/** YYYY[-MM[-DD]] (Jikan documents Y-m-d; year/month forms are kept for older clients). */
function dateParam(req, name) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return null;
  const m = String(raw).match(DATE_PATTERN);
  if (!m) throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  const year = Number.parseInt(m[1], 10);
  const month = m[2] ? Number.parseInt(m[2], 10) : null;
  const day = m[3] ? Number.parseInt(m[3], 10) : null;
  if (month !== null && (month < 1 || month > 12)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  if (day !== null && (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate())) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return { year, month, day };
}

function compareDates(a, b) {
  const key = (d) => d.year * 10000 + (d.month || 1) * 100 + (d.day || 1);
  return key(a) - key(b);
}

function setDate(params, parts, yKey, mKey, dKey) {
  if (!parts) return;
  params.set(yKey, String(parts.year));
  if (parts.month) params.set(mKey, String(parts.month));
  if (parts.day) params.set(dKey, String(parts.day));
}


// sfw removes the explicit Rx rating. MAL spells it "Rx"; accept any casing
// so a parsed value like "rx" cannot slip through.
function isRx(rating) {
  return typeof rating === 'string' && rating.trim().toLowerCase() === 'rx';
}
