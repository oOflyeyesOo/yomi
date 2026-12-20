const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseProducerPage } = require('../parsers/producerPage');
const { upsertFromSnapshot } = require('./producerIndex');
const { ApiError } = require('../errors');

const DAY_MS = 24 * 60 * 60 * 1000;

// A studio page that lists no titles is an empty page for this route, even
// though its header makes the snapshot a non-empty record for the generic
// predicate: keep it out of the cache so an empty page is refetched instead
// of being pinned for a day.
const noTitles = (snapshot) => Array.isArray(snapshot.titles) && snapshot.titles.length === 0;

/**
 * Parsed studio page (header + all titles) from cache or MAL.
 * Aggregates are not stored in the snapshot - they are computed per request, so sfw needs no new MAL trip.
 * Every fresh load updates the studio record in the index.
 * force — force - ignore the TTL and download again (on MAL error the old copy is served with cache: 'STALE').
 * @returns {Promise<{data: object, cache: string}>}
 */
function getProducerSnapshot(id, { force = false } = {}) {
  return cached(`producers/${id}/page`, async () => {
    const snapshot = parseProducerPage(await fetchPage(`/anime/producer/${id}`));
    if (!snapshot.mal_id) {
      throw new ApiError(404, 'BadResponseException', 'Resource does not exist');
    }
    snapshot.fetched_at = new Date().toISOString();
    try {
      upsertFromSnapshot(snapshot);
    } catch (err) {
      console.error(`[index] producer ${id}: ${err.message}`);
    }
    return snapshot;
  }, { ttlMs: force ? 0 : DAY_MS, skipEmpty: noTitles });
}

module.exports = { getProducerSnapshot };
