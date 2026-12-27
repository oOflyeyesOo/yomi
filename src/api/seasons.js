const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseSeasonPage, parseSeasonArchive } = require('../parsers/seasons');
const { ApiError } = require('../errors');
const { getSeasonNow } = require('../lib/seasonNow');
const { intParam, boolParam, enumParam } = require('../lib/query');

const SEASONS = ['winter', 'spring', 'summer', 'fall'];
const DAY_MS = 24 * 60 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const TYPE_FILTERS = {
  tv: 'TV',
  movie: 'Movie',
  ova: 'OVA',
  ona: 'ONA',
  special: 'Special',
  music: 'Music',
  cm: 'CM',
  pv: 'PV',
  tv_special: 'TV Special',
};

/**
 * Endpoints /v4/seasons*
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  // List of all seasons (archive)
  v4.get('/seasons', async (req, res, next) => {
    try {
      const { data, cache } = await cached(
        'seasons/archive',
        async () => {
          const html = await fetchPage('/anime/season/archive');
          return parseSeasonArchive(html);
        },
        { skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  // Current season - TTL 6 hours
  v4.get('/seasons/now', async (req, res, next) => {
    try {
      const options = seasonQuery(req);
      const { data, cache } = await getSeasonNow();
      res.set('X-Cache', cache);
      res.json(buildResponse(data, options));
    } catch (err) {
      next(err);
    }
  });

  // Upcoming anime (MAL "Later" page) - registered before /seasons/:year/:season
  v4.get('/seasons/upcoming', async (req, res, next) => {
    try {
      const options = seasonQuery(req);
      const { data, cache } = await cached(
        'seasons/upcoming',
        async () => parseSeasonPage(await fetchPage('/anime/season/later')),
        SIX_HOURS_MS,
        { skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json(buildResponse(data, options));
    } catch (err) {
      next(err);
    }
  });

  // A specific season
  v4.get('/seasons/:year/:season', async (req, res, next) => {
    try {
      const options = seasonQuery(req);
      const year = /^[0-9]{4}$/.test(req.params.year) ? Number(req.params.year) : NaN;
      const season = String(req.params.season).toLowerCase();
      if (!Number.isInteger(year) || year < 1917 || year > 2100 || !SEASONS.includes(season)) {
        throw new ApiError(400, 'BadRequestException', 'Invalid year or season');
      }

      const { data, cache } = await cached(
        `seasons/${year}/${season}`,
        async () => parseSeasonPage(await fetchPage(`/anime/season/${year}/${season}`)),
        7 * DAY_MS,
        { skipEmpty: true }
      );
      res.set('X-Cache', cache);
      res.json(buildResponse(data, options));
    } catch (err) {
      next(err);
    }
  });
};

/**
 * Jikan's season query set, validated before any upstream work:
 * filter, sfw, continuing, unapproved, page, limit.
 */
function seasonQuery(req) {
  const page = intParam(req, 'page', { fallback: 1, min: 1 });
  const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 25 });
  const filter = enumParam(req, 'filter', Object.keys(TYPE_FILTERS));
  const sfw = boolParam(req, 'sfw', { fallback: false });
  const continuing = boolParam(req, 'continuing', { fallback: false });
  const unapproved = boolParam(req, 'unapproved', { fallback: false });
  if (unapproved) {
    throw new ApiError(400, 'BadRequestException', 'unapproved is not supported by this server');
  }
  return { page, limit, filter, sfw, continuing };
}

/** Filters and pagination as in Jikan: filter, sfw, continuing, page, limit. */
function buildResponse(parsed, { page, limit, filter, sfw, continuing }) {
  let list = parsed.entries;

  // By default continuing titles are excluded (as in Jikan v4)
  if (!continuing) {
    list = list.filter((e) => !e.continuing);
  }
  if (sfw) {
    list = list.filter((e) => !e.r18);
  }
  if (filter) {
    const type = TYPE_FILTERS[filter];
    list = list.filter((e) => (e.type || '').toLowerCase() === type.toLowerCase());
  }

  const total = list.length;
  const start = (page - 1) * limit;
  const pageItems = list.slice(start, start + limit);
  const lastPage = Math.max(Math.ceil(total / limit), 1);

  // Internal fields are not exposed
  const data = pageItems.map(({ continuing, r18, kids, ...rest }) => rest);

  return {
    pagination: {
      last_visible_page: lastPage,
      has_next_page: page < lastPage,
      current_page: page,
      items: { count: pageItems.length, total, per_page: limit },
    },
    data,
  };
}
