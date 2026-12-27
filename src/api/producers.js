const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseProducersList, parseProducerFull } = require('../parsers/producers');
const { ApiError } = require('../errors');
const { intParam, boolParam } = require('../lib/query');
const { getProducerSnapshot } = require('../lib/producerSnapshot');
const { buildSummary, baseTitles, genreVector, cosine } = require('../lib/producerStats');
const { listTitles } = require('../lib/producerTitles');
const {
  ORDER_KEYS, queryCatalog, catalogItemsByIds, similarCandidates, indexedCount, hasProducer,
} = require('../lib/producerIndex');
const { recordHit } = require('../lib/producerHits');
const { createTtlCache } = require('../lib/ttlCache');

const CATALOG_PARAMS = ['order_by', 'sort', 'founded_from', 'founded_to', 'adult', 'sfw', 'role'];

// Same strict path-id rules as validId() in lib/animeResource: plain base-10
// digits only (parseInt would accept '12abc' as 12 and '1e3' as 1), positive,
// and within Number.MAX_SAFE_INTEGER.
const DIGITS = /^\d+$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function parseId(value) {
  if (typeof value !== 'string' || !DIGITS.test(value)) {
    throw new ApiError(400, 'BadRequestException', 'Invalid producer id');
  }
  const significant = value.replace(/^0+/, '');
  if (!significant || BigInt(significant) > MAX_SAFE) {
    throw new ApiError(400, 'BadRequestException', 'Invalid producer id');
  }
  return Number.parseInt(significant, 10);
}

function isTruthy(v) {
  return v === '' || v === 'true' || v === '1' || v === true;
}

function badRequest(message) {
  return new ApiError(400, 'BadRequestException', message);
}

// The studio summary is rebuilt from up to 1000 titles on every /full and
// /similar request, while it only changes with the snapshot or the date. A
// small bounded TTL/LRU absorbs the repeats; the snapshot's fetched_at is part
// of the key, so a refreshed page is never answered from an old summary.
const summaryCache = createTtlCache({ maxSize: 200, defaultTtlMs: 5 * 60 * 1000 });

function summaryFor(snap, sfw) {
  const key = `${snap.mal_id}:${sfw ? 1 : 0}:${snap.fetched_at || ''}`;
  return summaryCache.getOrLoad(key, () => buildSummary(snap.titles, { sfw, navTotal: snap.nav_total }));
}

/** Catalog parameters from the index, with value validation. */
function parseCatalogQuery(query) {
  const oneOf = (value, allowed, name) => {
    if (value === undefined || value === '') return undefined;
    const v = String(value).toLowerCase();
    if (!allowed.includes(v)) throw badRequest(`Invalid ${name}: expected one of ${allowed.join(', ')}`);
    return v;
  };
  const year = (value, name) => {
    if (value === undefined || value === '') return undefined;
    const n = typeof value === 'string' && /^[0-9]{4}$/.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(n) || n < 1800 || n > 2100) throw badRequest(`Invalid ${name}`);
    return n;
  };

  const from = year(query.founded_from, 'founded_from');
  const to = year(query.founded_to, 'founded_to');
  if (from !== undefined && to !== undefined && from > to) {
    throw badRequest('founded_from must be less than or equal to founded_to');
  }

  return {
    q: query.q ? String(query.q) : undefined,
    order_by: oneOf(query.order_by, ORDER_KEYS, 'order_by'),
    sort: oneOf(query.sort, ['asc', 'desc'], 'sort'),
    founded_from: from,
    founded_to: to,
    adult: oneOf(query.adult, ['only', 'exclude'], 'adult'),
    role: oneOf(query.role, ['studio', 'all'], 'role'),
    sfw: boolParam({ query }, 'sfw', { fallback: false }),
  };
}

/**
 * Endpoints /v4/producers*
 * @param {import('express').Router} v4
 */
module.exports = function register(v4) {
  // List of studios/producers (q, page, limit).
  // With order_by, sort, founded_from, founded_to, adult, sfw or role parameters - catalog from the studio index
  // ((includes companies with at least INDEX_MIN_TITLES titles; studios only by default, role=all - all);
  // without them - the full MAL list, with stats added for companies in the index.
  v4.get('/producers', async (req, res, next) => {
    try {
      const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 100 });
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const start = (page - 1) * limit;
      const pagination = (total, count) => {
        const lastPage = Math.max(Math.ceil(total / limit), 1);
        return {
          last_visible_page: lastPage,
          has_next_page: page < lastPage,
          current_page: page,
          items: { count, total, per_page: limit },
        };
      };

      if (CATALOG_PARAMS.some((k) => req.query[k] !== undefined)) {
        const { total, items } = queryCatalog({ ...parseCatalogQuery(req.query), limit, offset: start });
        return res.json({
          pagination: pagination(total, items.length),
          meta: { indexed: indexedCount() },
          data: items,
        });
      }

      const { data: all, cache } = await cached(
        'producers/list',
        async () => {
          const html = await fetchPage('/anime/producer');
          return parseProducersList(html);
        },
        { skipEmpty: true }
      );

      let list = all;
      if (req.query.q) {
        const q = String(req.query.q).toLowerCase();
        list = list.filter((p) => p.titles.some((t) => t.title.toLowerCase().includes(q)));
      }

      const pageItems = list.slice(start, start + limit);
      const extra = catalogItemsByIds(pageItems.map((p) => p.mal_id));

      res.set('X-Cache', cache);
      res.json({
        pagination: pagination(list.length, pageItems.length),
        data: pageItems.map((p) => {
          const e = extra.get(p.mal_id);
          return e ? { ...p, ...e, count: p.count } : { ...p, indexed: false };
        }),
      });
    } catch (err) {
      next(err);
    }
  });

  // Similar studios by genre: a regular studio only matches regular ones, an 18+ studio only 18+ ones
  v4.get('/producers/:id/similar', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      const limit = intParam(req, 'limit', { fallback: 5, min: 1, max: 20 });
      const { data: snap, cache } = await getProducerSnapshot(id);
      if (hasProducer(id)) recordHit(id);

      const summary = await summaryFor(snap, false);
      const target = genreVector(summary.genres, baseTitles(snap.titles).list.length);

      const data = similarCandidates(summary.adult.is_adult_studio)
        .filter((c) => c.id !== id)
        .map((c) => ({ c, similarity: cosine(target, genreVector(c.genres, c.base_count)) }))
        .filter((x) => x.similarity > 0)
        .sort((a, b) => b.similarity - a.similarity || b.c.members_total - a.c.members_total || a.c.id - b.c.id)
        .slice(0, limit)
        .map(({ c, similarity }) => ({
          mal_id: c.id,
          name: c.name,
          similarity: Number(similarity.toFixed(2)),
          genres: c.genres.slice(0, 3).map((g) => g.id),
          stats: { titles_studio: c.titles_studio, members_total: c.members_total },
        }));

      res.set('X-Cache', cache);
      res.json({ meta: { indexed: indexedCount() }, data });
    } catch (err) {
      next(err);
    }
  });

  // Studio page: header, links, stats, genres, years, top titles, 18+ flag (sfw - without 18+ titles)
  v4.get('/producers/:id/full', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      const { data: snap, cache } = await getProducerSnapshot(id);
      if (hasProducer(id)) recordHit(id);
      const summary = await summaryFor(snap, isTruthy(req.query.sfw));

      res.set('X-Cache', cache);
      res.json({
        data: {
          mal_id: snap.mal_id,
          url: snap.url,
          name: snap.name,
          name_japanese: snap.name_japanese,
          synonyms: snap.synonyms,
          logo: snap.logo,
          established: snap.established,
          established_precision: snap.established_precision,
          favorites: snap.favorites,
          links: snap.links,
          ...summary,
          fetched_at: snap.fetched_at,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // Studio titles (role, type, q, order_by, sort, status, sfw, page, limit)
  v4.get('/producers/:id/anime', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      const limit = intParam(req, 'limit', { fallback: 25, min: 1, max: 100 });
      const page = intParam(req, 'page', { fallback: 1, min: 1 });
      const { data: snap, cache } = await getProducerSnapshot(id);
      if (hasProducer(id)) recordHit(id);
      const { role, items } = listTitles(snap.titles, { ...req.query, sfw: isTruthy(req.query.sfw) });

      const total = items.length;
      const start = (page - 1) * limit;
      const pageItems = items.slice(start, start + limit);
      const lastPage = Math.max(Math.ceil(total / limit), 1);

      res.set('X-Cache', cache);
      res.json({
        pagination: {
          last_visible_page: lastPage,
          has_next_page: page < lastPage,
          current_page: page,
          items: { count: pageItems.length, total, per_page: limit },
        },
        meta: { role },
        data: pageItems,
      });
    } catch (err) {
      next(err);
    }
  });

  // Studio/producer by id
  v4.get('/producers/:id', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);

      const { data, cache } = await cached(
        `producers/${id}`,
        async () => {
          const html = await fetchPage(`/anime/producer/${id}`);
          return parseProducerFull(html);
        },
        { skipEmpty: true }
      );

      res.set('X-Cache', cache);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });
};
