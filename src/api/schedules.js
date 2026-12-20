const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseSchedulePage } = require('../parsers/schedule');
const { ApiError } = require('../errors');
const { intParam, boolParam, enumParam, enumValue } = require('../lib/query');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'other', 'unknown'];

/**
 * GET /v4/schedules and /v4/schedules/:filter
 * Query: filter (day), sfw, kids, unapproved, page, limit (max 25).
 *
 * MAL's weekly schedule page lists every current-season airing entry grouped
 * by broadcast day with no pagination of its own; the flat day-ordered list is
 * paginated here. The page does not expose air times, so broadcast.time stays
 * null rather than guessing.
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  v4.get('/schedules', (req, res, next) => handle(req, res, next));
  v4.get('/schedules/:filter', (req, res, next) => handle(req, res, next));
};

async function handle(req, res, next) {
  try {
    const pathFilter = req.params.filter;
    const queryFilter = req.query.filter;
    let filter;
    if (pathFilter !== undefined) {
      filter = enumValue(pathFilter, 'filter', DAYS);
      if (queryFilter !== undefined && String(queryFilter).toLowerCase() !== filter) {
        throw new ApiError(400, 'BadRequestException', 'filter in the path and query must match');
      }
    } else {
      filter = enumParam(req, 'filter', DAYS);
    }

    const page = intParam(req, 'page', { fallback: 1, min: 1 });
    const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 25 });
    const sfw = boolParam(req, 'sfw', { fallback: false });
    const kids = boolParam(req, 'kids');
    const unapproved = boolParam(req, 'unapproved', { fallback: false });
    if (unapproved) {
      throw new ApiError(400, 'BadRequestException', 'unapproved is not supported by this server');
    }

    const { data, cache } = await cached(
      'schedules/airing',
      async () => parseSchedulePage(await fetchPage('/anime/season/schedule')),
      SIX_HOURS_MS,
      { skipEmpty: true }
    );

    let list = data.entries;
    if (filter) list = list.filter((e) => e.day === filter);
    if (sfw) list = list.filter((e) => !e.r18);
    // kids is tri-state: absent leaves the list alone, true keeps only Kids
    // entries, false removes them (Jikan's schedules parameter description).
    if (kids === true) list = list.filter((e) => e.kids);
    else if (kids === false) list = list.filter((e) => !e.kids);

    const total = list.length;
    const start = (page - 1) * limit;
    const pageItems = list.slice(start, start + limit);
    const lastPage = Math.max(Math.ceil(total / limit), 1);

    const output = pageItems.map(({ day, r18, kids: isKids, ...rest }) => rest);

    res.set('X-Cache', cache);
    res.json({
      pagination: {
        last_visible_page: lastPage,
        has_next_page: page < lastPage,
        current_page: page,
        items: { count: output.length, total, per_page: limit },
      },
      data: output,
    });
  } catch (err) {
    next(err);
  }
}
