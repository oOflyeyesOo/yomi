// Local multi-source ID crosswalk (Fribb anime-lists, build-time extracted
// to compact [mal, anilist, kitsu, anidb, imdb, tvdb, tmdb] tuples — see
// scripts/extract-crosswalk.js). Loaded once at startup; a missing or
// corrupt file simply yields an empty crosswalk and callers fall back to
// the Yuna/AniList/Kitsu runtime lookups.
//
// Reverse indexes: every axis is indexed both ways. The legacy byXId
// getters keep their historical last-wins behavior; resolve()/candidates()
// are ambiguity-aware and never turn a shared IMDb/TVDB/TMDB id into a
// false single match. Records carry a provenance tag so callers can tell
// authoritative crosswalk hits apart from best-effort title lookups.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATH = path.join(__dirname, 'data', 'crosswalk.json');
const CROSSWALK_KINDS = ['mal', 'anilist', 'kitsu', 'anidb', 'imdb', 'tvdb', 'tmdb'];
const RECORD_PROVENANCE = Object.freeze({ source: 'crosswalk', authoritative: true });
const KIND_ALIASES = {
  mal: 'mal',
  anilist: 'anilist',
  kitsu: 'kitsu',
  anidb: 'anidb',
  imdb: 'imdb',
  tt: 'imdb',
  tvdb: 'tvdb',
  tmdb: 'tmdb',
};

function positiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

// Trustworthy IMDb ids only: tt followed by digits. Season/episode suffixes,
// bare numbers and arbitrary strings are rejected instead of guessed at.
function normalizeImdbId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^tt\d+$/.test(trimmed) ? trimmed : null;
}

function normalizeCrosswalkId(kind, value) {
  const canonical = Object.prototype.hasOwnProperty.call(KIND_ALIASES, kind) ? KIND_ALIASES[kind] : null;
  if (!canonical) return null;
  let raw = value;
  let prefixed = null;
  if (typeof raw === 'string') {
    const match = /^\s*([a-z]+)[:/](.+)$/i.exec(raw);
    if (match && Object.prototype.hasOwnProperty.call(KIND_ALIASES, match[1].toLowerCase())) {
      const prefixKind = KIND_ALIASES[match[1].toLowerCase()];
      // Only strip a prefix that names the axis being resolved: 'mal:1'
      // for mal, 'tt:1' / 'imdb:tt1' for imdb. 'kitsu:1' stays invalid as
      // a mal id instead of being silently re-read as MAL 1.
      if (prefixKind === canonical) {
        prefixed = prefixKind;
        raw = match[2].trim();
      }
    }
  }
  if (canonical === 'imdb') {
    const direct = normalizeImdbId(raw);
    if (direct) return direct;
    // 'tt:123' / 'imdb:123' is unambiguously an IMDb id in numeric form.
    return prefixed === 'imdb' && /^\d+$/.test(String(raw)) ? normalizeImdbId(`tt${raw}`) : null;
  }
  return positiveInt(raw);
}

/** Map an id or prefix ('tt123', 'imdb', 'mal:', 'TVDB') to a crosswalk kind. */
function idKindOf(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw) return null;
  if (/^tt\d+$/.test(raw)) return 'imdb';
  const prefix = raw.split(/[:/]/)[0];
  return Object.prototype.hasOwnProperty.call(KIND_ALIASES, prefix) ? KIND_ALIASES[prefix] : null;
}

// One map per axis. A key keeps its record until a second distinct record
// claims it, then the value becomes an array: legacy getters read the last
// element (the old last-wins behavior), resolve()/candidates() see all.
function addIndexed(map, key, record) {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, record);
    return;
  }
  const list = Array.isArray(existing) ? existing : [existing];
  if (!list.includes(record)) list.push(record);
  map.set(key, list.length === 1 ? list[0] : list);
}

function lastRecord(value) {
  if (Array.isArray(value)) return value[value.length - 1] || null;
  return value || null;
}

function candidateRecords(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.slice() : [value];
}

// One MAL entry can appear in several tuples; that is one title, not an
// ambiguity. Collapse by malId (last row wins, matching the legacy getters)
// while keeping mal-less records distinct.
function distinctCandidates(value) {
  const records = candidateRecords(value);
  if (records.length < 2) return records;
  const byMal = new Map();
  const malLess = [];
  for (const record of records) {
    if (record.malId) byMal.set(record.malId, record);
    else malLess.push(record);
  }
  return [...byMal.values(), ...malLess];
}

function loadCrosswalk(filePath) {
  const maps = {
    mal: new Map(),
    anilist: new Map(),
    kitsu: new Map(),
    anidb: new Map(),
    imdb: new Map(),
    tvdb: new Map(),
    tmdb: new Map(),
  };
  let entries = 0;
  const resolvedPath = filePath || process.env.ANIME_META_CROSSWALK_PATH || DEFAULT_PATH;
  try {
    const tuples = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    if (!Array.isArray(tuples)) throw new Error('crosswalk is not an array');
    for (const tuple of tuples) {
      if (!Array.isArray(tuple)) continue;
      const [malRaw, anilistRaw, kitsuRaw, anidbRaw, imdbRaw, tvdbRaw, tmdbRaw] = tuple;
      const record = {
        malId: normalizeCrosswalkId('mal', malRaw),
        anilistId: normalizeCrosswalkId('anilist', anilistRaw),
        kitsuId: normalizeCrosswalkId('kitsu', kitsuRaw),
        anidbId: normalizeCrosswalkId('anidb', anidbRaw),
        imdbId: normalizeCrosswalkId('imdb', imdbRaw),
        tvdbId: normalizeCrosswalkId('tvdb', tvdbRaw),
        tmdbId: normalizeCrosswalkId('tmdb', tmdbRaw),
        provenance: RECORD_PROVENANCE,
      };
      if (record.malId) addIndexed(maps.mal, record.malId, record);
      if (record.anilistId) addIndexed(maps.anilist, record.anilistId, record);
      if (record.kitsuId) addIndexed(maps.kitsu, record.kitsuId, record);
      if (record.anidbId) addIndexed(maps.anidb, record.anidbId, record);
      if (record.imdbId) addIndexed(maps.imdb, record.imdbId, record);
      if (record.tvdbId) addIndexed(maps.tvdb, record.tvdbId, record);
      if (record.tmdbId) addIndexed(maps.tmdb, record.tmdbId, record);
      entries++;
    }
  } catch (err) {
    // Paths and raw parser output can leak local layout or dataset content;
    // an error code is enough to diagnose a load failure.
    const label =
      err && typeof err.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(err.code) ? err.code : 'invalid dataset';
    console.warn('[anime-meta] crosswalk unavailable:', label);
  }

  const indexed = {};
  const ambiguous = {};
  for (const kind of CROSSWALK_KINDS) {
    indexed[kind] = maps[kind].size;
    let collisions = 0;
    for (const value of maps[kind].values()) if (Array.isArray(value)) collisions++;
    ambiguous[kind] = collisions;
  }

  const unique = (kind, id) => {
    const key = normalizeCrosswalkId(kind, id);
    const records = key === null ? [] : distinctCandidates(maps[kind].get(key));
    return records.length === 1 ? records[0] : null;
  };

  const index = {
    entries,
    // Legacy single-record getters: unchanged last-wins semantics.
    byMalId: (id) => lastRecord(maps.mal.get(normalizeCrosswalkId('mal', id))),
    byAnilistId: (id) => lastRecord(maps.anilist.get(normalizeCrosswalkId('anilist', id))),
    byKitsuId: (id) => lastRecord(maps.kitsu.get(normalizeCrosswalkId('kitsu', id))),
    byAnidbId: (id) => lastRecord(maps.anidb.get(normalizeCrosswalkId('anidb', id))),
    // Broader axes: only a unique owner is returned.
    byImdbId: (id) => unique('imdb', id),
    byTvdbId: (id) => unique('tvdb', id),
    byTmdbId: (id) => unique('tmdb', id),
    candidates(kind, id) {
      const rawKind = String(kind == null ? '' : kind).trim().toLowerCase();
      const canonical = Object.prototype.hasOwnProperty.call(KIND_ALIASES, rawKind) ? KIND_ALIASES[rawKind] : null;
      if (!canonical || !Object.prototype.hasOwnProperty.call(maps, canonical)) return [];
      const key = normalizeCrosswalkId(canonical, id);
      return key === null ? [] : distinctCandidates(maps[canonical].get(key));
    },
    resolve(kind, id) {
      const candidates = index.candidates(kind, id);
      return {
        record: candidates.length === 1 ? candidates[0] : null,
        candidates,
        ambiguous: candidates.length > 1,
        provenance: 'crosswalk',
      };
    },
    stats: { indexed, ambiguous },
    provenance: { source: 'crosswalk', path: resolvedPath, entries },
  };
  return index;
}

module.exports = {
  loadCrosswalk,
  normalizeImdbId,
  normalizeCrosswalkId,
  idKindOf,
  CROSSWALK_KINDS,
};
