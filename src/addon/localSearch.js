'use strict';

// Local alias-index search fallback for the addon's search catalog.
//
// The alias index (aliasIndex.js) is a cheap, offline title index: titles
// and the original spelling (displayTitle), optional posters, but no ratings or
// adult flags. So this
// module is deliberately a *fallback*, meant to be tried by the router only
// when the upstream search cannot answer:
//   - the first upstream page was empty or failed, or
//   - the term is shorter than 3 characters (MAL rejects very short queries).
// It must never replace a working upstream page, and it must never run when
// `sfw` is on: without ratings there is no way to keep adult titles out.
//
// Previews are minimal Stremio meta previews built from index.get(malId).

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
// Upper bound on how many ranked index hits one call may look at, so a deep
// or crafted skip cannot turn into unbounded work.
const MAX_SCAN_HITS = 100;
const MAX_TERM_LENGTH = 128;

const ALLOWED_TYPES = new Set(['anime', 'movie', 'series']);
const CONCRETE_TYPES = new Set(['movie', 'series']);

function normalizeType(value) {
  const type = String(value == null ? '' : value)
    .trim()
    .toLowerCase();
  return ALLOWED_TYPES.has(type) ? type : null;
}

// A missing/anime type is the umbrella type and matches anything; only a
// movie-vs-series contradiction is a real mismatch (the alias index knows the
// manifest type each title was indexed under, not its true media kind).
function typeCompatible(requested, entryType) {
  const want = String(requested == null ? '' : requested).trim().toLowerCase();
  const have = String(entryType == null ? '' : entryType).trim().toLowerCase();
  if (!CONCRETE_TYPES.has(want) || !CONCRETE_TYPES.has(have)) return true;
  return want === have;
}

function positiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : 0;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  return 0;
}

// Router-style boolean extras: true, 'true', '1' and a bare '' flag are on.
function isTruthy(value) {
  return value === true || value === 'true' || value === '1' || value === '';
}

// The original spelling lives on the index entry when available
// (entry.displayTitle); the matched title from search is the normalized
// fallback.
function displayTitleOf(entry, hit) {
  if (entry && typeof entry.displayTitle === 'string' && entry.displayTitle.trim()) {
    return entry.displayTitle.trim();
  }
  if (hit && typeof hit.title === 'string' && hit.title) return hit.title;
  const first = entry && Array.isArray(entry.titles) ? entry.titles[0] : null;
  return typeof first === 'string' && first ? first : undefined;
}

function compatiblePreviews(index, hits, type, requestedType, project) {
  const previews = [];
  const seen = new Set();
  const ids = new Set();
  for (const hit of hits) {
    if (!hit || !Number.isSafeInteger(hit.malId) || seen.has(hit.malId)) continue;
    const entry = index.get(hit.malId);
    if (!entry || !typeCompatible(type, entry.type)) continue;
    seen.add(hit.malId);
    const preview = project(previewOf(entry, hit, requestedType));
    if (!preview?.id || ids.has(preview.id)) continue;
    ids.add(preview.id);
    previews.push(preview);
  }
  return previews;
}

function previewOf(entry, hit, requestedType) {
  const preview = {
    id: `mal:${entry.malId}`,
    type: requestedType || normalizeType(entry.type) || 'anime',
    name: displayTitleOf(entry, hit),
    posterShape: 'poster',
  };
  if (Number.isInteger(entry.year) && entry.year > 0) preview.releaseInfo = String(entry.year);
  if (entry.poster) preview.poster = entry.poster;
  return preview;
}

/**
 * Search the local alias index and map hits to Stremio previews.
 *
 * @param {object} index An alias index: { search(term, {limit}), get(malId) }.
 * @param {object} [options]
 * @param {string} [options.term] Search term.
 * @param {string} [options.type] Requested Stremio type (echoed on previews).
 * @param {number|string} [options.skip] Item offset into the local results.
 * @param {number|string} [options.limit] Page size (default 25, capped at 50).
 * @param {Function} [options.project] Map IDs before counting unique results.
 * @param {boolean|string} [options.sfw] When on, no fallback happens: the
 *   index carries no ratings, so a safe-only result cannot be guaranteed.
 * @returns {object[]} Stremio meta previews (possibly empty).
 */
function localSearch(index, options = {}) {
  const { term, type, skip, limit, sfw, project = (preview) => preview } = options || {};
  if (isTruthy(sfw)) return [];
  if (!index || typeof index.search !== 'function' || typeof index.get !== 'function') return [];

  const query = typeof term === 'string' ? term.trim() : '';
  if (!query || query.length > MAX_TERM_LENGTH) return [];

  const offset = positiveInt(skip);
  if (offset >= MAX_SCAN_HITS) return [];
  const pageSize = Math.min(positiveInt(limit) || DEFAULT_LIMIT, MAX_LIMIT);
  const wanted = offset + pageSize;
  const target = Math.min(wanted, MAX_SCAN_HITS);
  const requestedType = normalizeType(type);

  // Incompatible hits (movie vs series) do not count toward the page, so
  // keep widening the scan up to MAX_SCAN_HITS until enough compatible
  // entries are found. The alias index honors the limit exactly, so each
  // step sees strictly more ranked hits.
  let scan = target;
  let hits = index.search(query, { limit: scan });
  if (!hits.length && typeof index.suggest === 'function') {
    const suggestions = index.suggest(query, { limit: MAX_SCAN_HITS });
    return compatiblePreviews(index, suggestions, type, requestedType, project).slice(offset, wanted);
  }
  let previews = compatiblePreviews(index, hits, type, requestedType, project);
  while (previews.length < target && scan < MAX_SCAN_HITS) {
    scan = Math.min(scan * 2, MAX_SCAN_HITS);
    hits = index.search(query, { limit: scan });
    previews = compatiblePreviews(index, hits, type, requestedType, project);
  }
  return previews.slice(offset, wanted);
}

module.exports = { localSearch };
