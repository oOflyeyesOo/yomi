'use strict';

// Title-ID resolution for the addon, extracted from router.js so the
// resolution rules can be unit-tested without an HTTP surface.
//
// Supported id spaces and where each resolves:
//   mal          input id is authoritative; crosswalk fills kitsu
//   kitsu        crosswalk -> Kitsu mappings -> Yuna relations
//   anilist      crosswalk -> AniList GraphQL -> Yuna relations
//   anidb        crosswalk -> Yuna relations
//   imdb (tt)    crosswalk only (unique owner)
//   tvdb         crosswalk -> AniBridge id index -> episode index
//   tmdb         crosswalk -> AniBridge id index -> episode index
//   simkl        local mappings -> id index
//   animeplanet  local mappings -> id index
//
// Every hit is indexed and ambiguity-aware: a broader id shared by several
// MAL entries never picks a winner. Results carry provenance:
//   { malId, kitsuId, provenance, ambiguous, candidates }
// provenance is one of 'crosswalk', 'local-mappings', 'anibridge',
// 'episode-index', 'kitsu', 'anilist', 'yuna' or 'input'; candidates lists
// the distinct MAL ids seen.
//
// titleIdOf (./ids) owns validation and canonicalization. This module only
// reads the base "<prefix>:<value>" (or bare tt) pair from its output, so it
// works whether titleIdOf returns the base id or a validated ":video" suffix.

const { franchise, addonImdbId } = require('./franchise');
const { titleIdOf, isAnimePlanetSlug } = require('./ids');
const {
  getMappings,
  getAnilistMalId,
  getRelations,
  getByAnidbId,
} = require('./external');

const SUPPORTED_ID_KINDS = Object.freeze([
  'mal',
  'kitsu',
  'anilist',
  'anidb',
  'imdb',
  'tvdb',
  'tmdb',
  'simkl',
  'animeplanet',
]);

// Prefix aliases -> canonical kind. These mirror ids.js's accepted spaces.
const PREFIX_KINDS = Object.freeze({
  mal: 'mal',
  myanimelist: 'mal',
  kitsu: 'kitsu',
  anilist: 'anilist',
  anidb: 'anidb',
  imdb: 'imdb',
  tvdb: 'tvdb',
  thetvdb: 'tvdb',
  tmdb: 'tmdb',
  themoviedb: 'tmdb',
  simkl: 'simkl',
  animeplanet: 'animeplanet',
  'anime-planet': 'animeplanet',
});

// Optional reverse-index key per broader kind. AniBridge's anibridge-ids.json
// supplies byTvdbId/byTmdbId; the rest are extension points for future data.
const ID_INDEX_KEYS = Object.freeze({
  imdb: 'byImdbId',
  tvdb: 'byTvdbId',
  tmdb: 'byTmdbId',
  simkl: 'bySimklId',
  animeplanet: 'byAnimeplanetId',
});

const NUMERIC_KINDS = new Set(['mal', 'kitsu', 'anilist', 'anidb', 'tvdb', 'tmdb', 'simkl']);

// Legacy getter per kind, for crosswalk objects that predate resolve().
const LEGACY_GETTERS = Object.freeze({
  mal: 'byMalId',
  anilist: 'byAnilistId',
  kitsu: 'byKitsuId',
  anidb: 'byAnidbId',
  imdb: 'byImdbId',
  tvdb: 'byTvdbId',
  tmdb: 'byTmdbId',
});

const EMPTY_CROSSWALK = Object.freeze({
  byMalId: () => null,
  byAnilistId: () => null,
  byKitsuId: () => null,
  byAnidbId: () => null,
  byImdbId: () => null,
  byTvdbId: () => null,
  byTmdbId: () => null,
  candidates: () => [],
  resolve: () => ({ record: null, candidates: [], ambiguous: false, provenance: 'crosswalk' }),
});

function positiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

// Read the base title id from titleIdOf's canonical output. titleIdOf already
// validated the video suffix, so it is ignored here: this is a no-op when
// titleIdOf stripped it and only drops an already-validated suffix otherwise.
function baseIdOf(canonical) {
  if (typeof canonical !== 'string') return null;
  const parts = canonical.split(':');
  if (/^tt\d+$/.test(parts[0])) return { kind: 'imdb', value: parts[0] };
  if (parts.length < 2) return null;
  const kind = PREFIX_KINDS[parts[0]];
  if (!kind) return null;
  const raw = parts[1];
  if (kind === 'imdb') return /^tt\d+$/.test(raw) ? { kind, value: raw } : null;
  if (kind === 'animeplanet') return isAnimePlanetSlug(raw) ? { kind, value: raw } : null;
  if (!NUMERIC_KINDS.has(kind)) return null;
  const value = positiveInt(raw);
  return value === null ? null : { kind, value };
}

function malIdsOf(records) {
  const out = [];
  for (const record of Array.isArray(records) ? records : []) {
    const malId = positiveInt(record && record.malId);
    if (malId && !out.includes(malId)) out.push(malId);
  }
  return out;
}

// A related id is only usable when every record that carries one agrees.
function agreedId(records, field) {
  let agreed = null;
  for (const record of Array.isArray(records) ? records : []) {
    const value = positiveInt(record && record[field]);
    if (value === null) continue;
    if (agreed === null) agreed = value;
    else if (agreed !== value) return null;
  }
  return agreed;
}

function resolvedResult(malId, kitsuId, provenance, candidates) {
  const id = positiveInt(malId);
  if (!id) return null;
  const list = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const value = positiveInt(candidate);
    if (value && !list.includes(value)) list.push(value);
  }
  if (!list.includes(id)) list.unshift(id);
  return {
    malId: id,
    kitsuId: positiveInt(kitsuId),
    provenance,
    ambiguous: false,
    candidates: list,
  };
}

function ambiguousResult(provenance, candidates) {
  const list = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const value = positiveInt(candidate);
    if (value && !list.includes(value)) list.push(value);
  }
  if (list.length < 2) return null;
  return { malId: null, kitsuId: null, provenance, ambiguous: true, candidates: list };
}

function crosswalkOf(state) {
  const crosswalk = state && state.crosswalk;
  return crosswalk && typeof crosswalk === 'object' ? crosswalk : EMPTY_CROSSWALK;
}

function crosswalkResolve(crosswalk, kind, value) {
  if (typeof crosswalk.resolve === 'function') {
    return crosswalk.resolve(kind, value) || { record: null, candidates: [], ambiguous: false };
  }
  const getter = LEGACY_GETTERS[kind];
  const record = getter && typeof crosswalk[getter] === 'function' ? crosswalk[getter](value) : null;
  return { record, candidates: record ? [record] : [], ambiguous: false };
}

function resolveFromCrosswalk(state, kind, value) {
  const result = crosswalkResolve(crosswalkOf(state), kind, value);
  const records = Array.isArray(result && result.candidates) ? result.candidates : [];
  const candidates = malIdsOf(records);
  if (candidates.length > 1) return ambiguousResult('crosswalk', candidates);
  if (candidates.length === 1) {
    return resolvedResult(candidates[0], agreedId(records, 'kitsuId'), 'crosswalk', candidates);
  }
  return null;
}

// Map and plain-object indexes are both accepted: loadLocalMappings returns
// Maps, while state.idIndex (anibridge-ids.json) and hand-built test state
// use plain objects.
function indexLookup(index, key) {
  if (!index || typeof index !== 'object') return undefined;
  if (typeof index.get === 'function') return index.get(key);
  return Object.prototype.hasOwnProperty.call(index, key) ? index[key] : undefined;
}

function resolveFromLocalMappings(state, kind, value) {
  const mappings = state && state.localMappings;
  if (!mappings || typeof mappings !== 'object') return null;
  const index =
    kind === 'simkl'
      ? mappings.bySimklId
      : kind === 'animeplanet'
        ? mappings.byAnimePlanetSlug
        : null;
  const raw = indexLookup(index, String(value));
  if (raw === undefined) return null;
  const candidates = malIdsFromIndexValue(raw);
  if (candidates.length > 1) return ambiguousResult('local-mappings', candidates);
  return candidates.length === 1
    ? resolvedResult(candidates[0], null, 'local-mappings', candidates)
    : null;
}

const DEFAULT_LOOKUPS = Object.freeze({ getMappings, getAnilistMalId, getRelations, getByAnidbId });

// state.lookups is an optional override (tests, future providers); every key
// not supplied keeps the external.js implementation.
function lookupsOf(state) {
  const overrides = state && state.lookups;
  if (!overrides || typeof overrides !== 'object') return DEFAULT_LOOKUPS;
  return { ...DEFAULT_LOOKUPS, ...overrides };
}

async function resolveMal(state, id) {
  return resolveFromCrosswalk(state, 'mal', id) || resolvedResult(id, null, 'input', [id]);
}

async function resolveKitsu(state, id, lookups) {
  const hit = resolveFromCrosswalk(state, 'kitsu', id);
  if (hit) return hit;
  const mappings = await lookups.getMappings(id);
  const fromMappings = positiveInt(mappings && mappings.malId);
  if (fromMappings) return resolvedResult(fromMappings, id, 'kitsu', [fromMappings]);
  const relations = await lookups.getRelations('kitsu', id, 'myanimelist');
  const viaYuna = positiveInt(relations && relations.myanimelist);
  return viaYuna ? resolvedResult(viaYuna, id, 'yuna', [viaYuna]) : null;
}

async function resolveAnilist(state, id, lookups) {
  const hit = resolveFromCrosswalk(state, 'anilist', id);
  if (hit) return hit;
  const fromAnilist = positiveInt(await lookups.getAnilistMalId(id));
  if (fromAnilist) return resolvedResult(fromAnilist, null, 'anilist', [fromAnilist]);
  const relations = await lookups.getRelations('anilist', id, 'myanimelist,kitsu');
  const viaYuna = positiveInt(relations && relations.myanimelist);
  return viaYuna ? resolvedResult(viaYuna, relations.kitsu, 'yuna', [viaYuna]) : null;
}

async function resolveAnidb(state, id, lookups) {
  const hit = resolveFromCrosswalk(state, 'anidb', id);
  if (hit) return hit;
  const viaYuna = await lookups.getByAnidbId(id);
  return viaYuna && positiveInt(viaYuna.malId)
    ? resolvedResult(viaYuna.malId, viaYuna.kitsuId, 'yuna', [viaYuna.malId])
    : null;
}

function malIdsFromIndexValue(value) {
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    const malId = positiveInt(item);
    if (malId && !out.includes(malId)) out.push(malId);
  }
  return out;
}

function resolveFromIdIndex(state, kind, value) {
  const index = state && state.idIndex;
  if (!index || typeof index !== 'object') return null;
  const key = ID_INDEX_KEYS[kind];
  const raw = indexLookup(key ? index[key] : null, String(value));
  if (raw === undefined) return null;
  const candidates = malIdsFromIndexValue(raw);
  if (candidates.length > 1) return ambiguousResult('anibridge', candidates);
  return candidates.length === 1 ? resolvedResult(candidates[0], null, 'anibridge', candidates) : null;
}

// Reverse tvdb/tmdb ownership derived lazily from the persisted episode
// index. Keyed by object identity: refresh replaces the object, never edits it.
const episodeReverseCache = new WeakMap();

function reverseFromEpisodeIndex(episodeIndex) {
  if (!episodeIndex || typeof episodeIndex !== 'object') return null;
  const cached = episodeReverseCache.get(episodeIndex);
  if (cached) return cached;
  const byTvdbId = new Map();
  const byTmdbId = new Map();
  const add = (map, id, malId) => {
    const key = positiveInt(id);
    if (!key) return;
    const existing = map.get(key);
    if (existing === undefined) map.set(key, malId);
    else if (Array.isArray(existing)) {
      if (!existing.includes(malId)) existing.push(malId);
    } else if (existing !== malId) {
      map.set(key, [existing, malId]);
    }
  };
  for (const [malKey, entry] of Object.entries(episodeIndex)) {
    const malId = positiveInt(malKey);
    if (!malId || !entry || typeof entry !== 'object') continue;
    add(byTvdbId, entry.tvdbId, malId);
    add(byTmdbId, entry.tmdbId, malId);
  }
  const reverse = { byTvdbId, byTmdbId };
  episodeReverseCache.set(episodeIndex, reverse);
  return reverse;
}

function resolveFromEpisodeIndex(state, kind, value) {
  const reverse = reverseFromEpisodeIndex(state && state.episodeIndex);
  const map = reverse && (kind === 'tvdb' ? reverse.byTvdbId : kind === 'tmdb' ? reverse.byTmdbId : null);
  if (!map) return null;
  const raw = map.get(positiveInt(value));
  if (raw === undefined) return null;
  const candidates = malIdsFromIndexValue(raw);
  if (candidates.length > 1) return ambiguousResult('episode-index', candidates);
  return candidates.length === 1 ? resolvedResult(candidates[0], null, 'episode-index', candidates) : null;
}

function resolveFromStore(state, kind, value) {
  if (kind !== 'tvdb' && kind !== 'tmdb') return null;
  const store = state && state.mappingStore;
  if (!store || typeof store.lookupIds !== 'function') return null;
  try {
    const candidates = malIdsFromIndexValue(store.lookupIds(kind, value));
    if (candidates.length > 1) return ambiguousResult('anibridge', candidates);
    return candidates.length === 1 ? resolvedResult(candidates[0], null, 'anibridge', candidates) : null;
  } catch {
    return null;
  }
}

// Precedence: authoritative crosswalk, then explicit operator mappings, then
// the automated AniBridge indexes (in-memory view, optional store, episode index).
function resolveBroader(state, kind, value) {
  return (
    resolveFromCrosswalk(state, kind, value) ||
    resolveFromLocalMappings(state, kind, value) ||
    resolveFromIdIndex(state, kind, value) ||
    resolveFromStore(state, kind, value) ||
    (kind === 'tvdb' || kind === 'tmdb' ? resolveFromEpisodeIndex(state, kind, value) : null)
  );
}

/**
 * Resolve one Stremio title id to Yomi's id spaces.
 * @param {{crosswalk?: object, localMappings?: object, idIndex?: object, episodeIndex?: object, lookups?: object}} state
 * @param {string} input  title or video id (any form titleIdOf accepts)
 * @returns {Promise<{malId: number|null, kitsuId: number|null, provenance: string, ambiguous: boolean, candidates: number[]} | null>}
 */
async function resolveTitleId(state, input) {
  const parsed = baseIdOf(titleIdOf(input));
  if (!parsed) return null;
  const { kind, value } = parsed;
  if (kind === 'mal') return resolveMal(state, value);
  const lookups = lookupsOf(state);
  if (kind === 'kitsu') return resolveKitsu(state, value, lookups);
  if (kind === 'anilist') return resolveAnilist(state, value, lookups);
  if (kind === 'anidb') return resolveAnidb(state, value, lookups);
  return resolveBroader(state, kind, value);
}

/**
 * Return a preview in the caller's preferred id space. Only mal: previews are
 * remapped (to kitsu:/anilist:) and only when the crosswalk has a unique,
 * agreeing target AND that target resolves back to this same MAL entry -
 * otherwise the remapped id would not be playable. The input is never mutated;
 * the original preview is returned when no safe remap exists.
 * @param {object} state
 * @param {object} preview
 * @param {{idPreference?: string}} preferences
 * @returns {object}
 */
function preferredPreview(state, preview, preferences) {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return preview;
  const match = /^mal:(\d+)$/.exec(typeof preview.id === 'string' ? preview.id : '');
  if (!match) return preview;
  const malId = Number.parseInt(match[1], 10);
  const crosswalk = crosswalkOf(state);

  // When grouped season mode is enabled, prefer a show-level IMDb tt id when
  // the crosswalk supplies one so sibling seasons collapse onto one entry.
  if (preferences && preferences.seasonGrouping === 'grouped') {
    const forward = crosswalkResolve(crosswalk, 'mal', malId);
    const records = Array.isArray(forward && forward.candidates) ? forward.candidates : [];
    const imdbIds = new Set();
    for (const rec of records) {
      const tt = rec && typeof rec.imdbId === 'string' ? rec.imdbId.trim().toLowerCase() : '';
      if (/^tt\d+$/.test(tt)) imdbIds.add(tt);
    }
    if (imdbIds.size === 1) {
      const tt = addonImdbId(malId, [...imdbIds][0]);
      const owners = malIdsOf(crosswalkResolve(crosswalk, 'imdb', tt).candidates);
      if ((owners.length === 1 && owners[0] === malId) ||
          franchise(state, tt, preferences)?.members.has(malId)) {
        return { ...preview, id: tt };
      }
    }
  }

  const preference = preferences && preferences.idPreference;
  if (preference !== 'kitsu' && preference !== 'anilist') return preview;
  const forward = crosswalkResolve(crosswalk, 'mal', malId);
  const records = Array.isArray(forward && forward.candidates) ? forward.candidates : [];
  const target = agreedId(records, preference === 'kitsu' ? 'kitsuId' : 'anilistId');
  if (!target) return preview;
  const owners = malIdsOf(crosswalkResolve(crosswalk, preference, target).candidates);
  if (owners.length !== 1 || owners[0] !== malId) return preview;
  return { ...preview, id: `${preference}:${target}` };
}

module.exports = { resolveTitleId, preferredPreview, SUPPORTED_ID_KINDS };
