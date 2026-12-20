// SQLite-backed AniBridge/Jikan mapping store.
//
// Phase 1 keeps the existing JSON pipeline as the writer: refresh.js still
// persists anibridge-index.json / anibridge-ids.json and state.js still swaps
// those whole objects through its refresh callbacks. This module owns the DB
// schema, the legacy JSON import (fingerprint-synced on every boot), and
// read-only views that reproduce those files exactly, so Phase 2 can move the
// writers here without changing what resolution.js consumes.
//
// Crosswalk import is deliberately out of scope for Phase 1: state.crosswalk
// is the loader object from crosswalk.js (Maps inside a closure), not the raw
// crosswalk.json tuples, and re-reading the file here would duplicate the
// loader's own read. The AniBridge episode/id indexes are the scope.
//
// Every function accepts an explicit node:sqlite handle so tests can inject
// DatabaseSync(":memory:"); omitting it uses the process-wide src/db handle.
// Nothing here logs ids, paths or upstream values.

const crypto = require('node:crypto');

const ANIBRIDGE_SOURCE = 'anibridge';
const LEGACY_IMPORT_SOURCE = 'legacy-import';

function handleOf(dbHandle) {
  return dbHandle || require('../db');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS map_ids (
  kind        TEXT NOT NULL,
  external_id TEXT NOT NULL,
  mal_id      INTEGER NOT NULL,
  source      TEXT NOT NULL,
  PRIMARY KEY (kind, external_id, mal_id, source)
);
CREATE INDEX IF NOT EXISTS map_ids_lookup ON map_ids (kind, external_id);
CREATE INDEX IF NOT EXISTS map_ids_mal ON map_ids (mal_id, kind);
CREATE TABLE IF NOT EXISTS map_episodes (
  mal_id      INTEGER NOT NULL,
  tmdb_show   INTEGER NOT NULL,
  tmdb_season INTEGER NOT NULL,
  src_from    INTEGER NOT NULL,
  src_to      INTEGER NOT NULL,
  "offset"    INTEGER NOT NULL,
  source      TEXT NOT NULL,
  PRIMARY KEY (mal_id, tmdb_show, tmdb_season, src_from)
);
CREATE TABLE IF NOT EXISTS map_sources (
  source     TEXT PRIMARY KEY,
  revision   TEXT,
  fetched_at INTEGER,
  ok         INTEGER,
  error_code TEXT
);
`;

// Creates the mapping tables on an existing handle; safe to call repeatedly.
function ensureSchema(dbHandle) {
  handleOf(dbHandle).exec(SCHEMA);
}

function invalid(what) {
  return new Error(`mapping import: invalid ${what}`);
}

function toPositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function toInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

// Normalizes the legacy payload into row arrays and validates every entry
// before any SQL runs. Throws on malformed input with a fixed label: no ids,
// paths or raw values are echoed into the error.
function collectLegacyRows(payload) {
  const input = payload && typeof payload === 'object' ? payload : {};
  const episodes = [];
  const edgeMap = new Map();
  const addEdge = (kind, externalId, malId) => {
    const key = `${kind}:${externalId}:${malId}`;
    if (!edgeMap.has(key)) edgeMap.set(key, { kind, externalId: String(externalId), malId });
  };

  const episodeIndex = input.episodeIndex;
  if (episodeIndex !== undefined && episodeIndex !== null) {
    if (typeof episodeIndex !== 'object' || Array.isArray(episodeIndex)) throw invalid('episode index');
    for (const [malKey, entry] of Object.entries(episodeIndex)) {
      const malId = toPositiveInt(malKey);
      if (!malId) throw invalid('episode mal id');
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid('episode entry');
      const tmdbId = entry.tmdbId == null ? null : toPositiveInt(entry.tmdbId);
      if (entry.tmdbId != null && !tmdbId) throw invalid('episode tmdb id');
      const tvdbId = entry.tvdbId == null ? null : toPositiveInt(entry.tvdbId);
      if (entry.tvdbId != null && !tvdbId) throw invalid('episode tvdb id');
      if (tmdbId) addEdge('tmdb', tmdbId, malId);
      if (tvdbId) addEdge('tvdb', tvdbId, malId);
      if (entry.ranges === undefined || entry.ranges === null) continue;
      if (!Array.isArray(entry.ranges)) throw invalid('episode ranges');
      for (const range of entry.ranges) {
        if (!range || typeof range !== 'object' || Array.isArray(range)) throw invalid('episode range');
        const season = toInt(range.s);
        const srcFrom = toPositiveInt(range.a);
        const srcTo = toPositiveInt(range.b);
        const offset = toInt(range.o);
        if (season === null || season < 0) throw invalid('episode range season');
        if (!srcFrom) throw invalid('episode range start');
        if (!srcTo || srcTo < srcFrom) throw invalid('episode range end');
        if (offset === null) throw invalid('episode range offset');
        // A range without a TMDB show has no scope in map_episodes; the
        // ownership edges above are still imported (tvdb-only entries).
        if (!tmdbId) continue;
        episodes.push({ malId, tmdbShow: tmdbId, tmdbSeason: season, srcFrom, srcTo, offset });
      }
    }
  }

  const idIndex = input.idIndex;
  if (idIndex !== undefined && idIndex !== null) {
    if (typeof idIndex !== 'object' || Array.isArray(idIndex)) throw invalid('id index');
    for (const [key, kind] of [['byTvdbId', 'tvdb'], ['byTmdbId', 'tmdb']]) {
      const owners = idIndex[key];
      if (owners === undefined || owners === null) continue;
      if (typeof owners !== 'object' || Array.isArray(owners)) throw invalid('id index owners');
      for (const [externalKey, value] of Object.entries(owners)) {
        const externalId = toPositiveInt(externalKey);
        if (!externalId) throw invalid('id index external id');
        const list = Array.isArray(value) ? value : [value];
        for (const owner of list) {
          const malId = toPositiveInt(owner);
          if (!malId) throw invalid('id index mal id');
          addEdge(kind, externalId, malId);
        }
      }
    }
  }

  return { episodes, edges: [...edgeMap.values()] };
}

// Deterministic JSON: object keys are sorted at every depth. Arrays keep
// their order (episode ranges are already sorted by refresh.js); the idIndex
// owner lists are sorted before this runs because they are sets.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// sha256 of the canonical legacy payload, stored as map_sources revision so an
// unchanged file set costs one hash and no transaction. Numeric owner lists
// (tvdb/tmdb -> mal ids) are sorted ascending first; episode ranges keep the
// order refresh.js emitted them in.
function legacyFingerprint(episodeIndex, idIndex) {
  const episodes =
    episodeIndex && typeof episodeIndex === 'object' && !Array.isArray(episodeIndex) ? episodeIndex : {};
  const ids = { byTvdbId: {}, byTmdbId: {} };
  for (const mapKey of ['byTvdbId', 'byTmdbId']) {
    const owners = idIndex && typeof idIndex === 'object' ? idIndex[mapKey] : null;
    if (!owners || typeof owners !== 'object' || Array.isArray(owners)) continue;
    for (const [externalId, value] of Object.entries(owners)) {
      const list = Array.isArray(value) ? value.slice() : [value];
      if (list.length > 1 && list.every((item) => toPositiveInt(item) !== null)) {
        list.sort((a, b) => toPositiveInt(a) - toPositiveInt(b));
      }
      ids[mapKey][externalId] = list;
    }
  }
  const canonical = stableStringify({ episodeIndex: episodes, idIndex: ids });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Shared prepared statements for importLegacy and syncLegacy.
function prepareLegacyStatements(db) {
  return {
    insertEdge: db.prepare(
      'INSERT OR IGNORE INTO map_ids (kind, external_id, mal_id, source) VALUES (?, ?, ?, ?)'
    ),
    insertEpisode: db.prepare(
      'INSERT OR IGNORE INTO map_episodes (mal_id, tmdb_show, tmdb_season, src_from, src_to, "offset", source) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
    markSource: db.prepare(
      `INSERT INTO map_sources (source, revision, fetched_at, ok, error_code) VALUES (?, ?, ?, 1, NULL)
       ON CONFLICT(source) DO UPDATE SET revision = excluded.revision, fetched_at = excluded.fetched_at, ok = 1, error_code = NULL`
    ),
  };
}

// Primary keys make both imports idempotent.
function insertLegacyRows(stmts, { edges, episodes }) {
  for (const edge of edges) stmts.insertEdge.run(edge.kind, edge.externalId, edge.malId, ANIBRIDGE_SOURCE);
  for (const row of episodes) {
    stmts.insertEpisode.run(row.malId, row.tmdbShow, row.tmdbSeason, row.srcFrom, row.srcTo, row.offset, ANIBRIDGE_SOURCE);
  }
}

/**
 * Imports anibridge-index.json / anibridge-ids.json content into the store.
 * Idempotent (INSERT OR IGNORE on the primary keys) and atomic: the payload is
 * fully validated before BEGIN, and any SQL error rolls the transaction back.
 * crosswalkTuples is intentionally ignored in Phase 1 (see the file header).
 *
 * @param {object} [dbHandle] node:sqlite handle; defaults to the src/db handle.
 * @param {{episodeIndex?: object, idIndex?: object}} payload legacy JSON shapes.
 * @param {{revision?: string|number|null, now?: (() => number)|number}} [opts]
 * @returns {{edges: number, episodes: number}} normalized row counts.
 */
function importLegacy(dbHandle, payload, opts = {}) {
  const db = handleOf(dbHandle);
  const options = opts && typeof opts === 'object' ? opts : {};
  const now =
    typeof options.now === 'function' ? options.now : typeof options.now === 'number' ? () => options.now : () => Date.now();
  const revision = options.revision == null ? null : String(options.revision);
  ensureSchema(db);
  const { episodes, edges } = collectLegacyRows(payload);
  const { insertEdge, insertEpisode, markSource } = prepareLegacyStatements(db);

  db.exec('BEGIN IMMEDIATE');
  try {
    insertLegacyRows({ insertEdge, insertEpisode }, { edges, episodes });
    markSource.run(LEGACY_IMPORT_SOURCE, revision, now());
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the one worth surfacing.
    }
    throw err;
  }
  return { edges: edges.length, episodes: episodes.length };
}

/**
 * Boot-time policy on top of importLegacy while refresh.js is still the JSON
 * writer:
 *
 * - an empty payload never wipes the store (a partial write reads as empty);
 * - a stored legacy-import revision equal to the payload fingerprint is a
 *   no-op, so unchanged files cost one hash and no transaction;
 * - a changed payload atomically replaces every AniBridge row (other sources
 *   are untouched) and records the new fingerprint as the revision.
 *
 * @param {object} [dbHandle] node:sqlite handle; defaults to the src/db handle.
 * @param {{episodeIndex?: object, idIndex?: object}} payload legacy JSON shapes.
 * @param {{now?: (() => number)|number}} [opts]
 * @returns {{views: {episodeIndex: object, idIndex: object}|null, imported: boolean}}
 *   views is null only when the payload is empty and the store has nothing.
 */
function syncLegacy(dbHandle, payload, opts = {}) {
  const db = handleOf(dbHandle);
  const options = opts && typeof opts === 'object' ? opts : {};
  const now =
    typeof options.now === 'function' ? options.now : typeof options.now === 'number' ? () => options.now : () => Date.now();
  ensureSchema(db);
  // Validate before any DELETE/BEGIN: malformed input leaves the store intact.
  const { episodes, edges } = collectLegacyRows(payload);
  const viewsOf = () =>
    hasStoreData(db) ? { episodeIndex: toEpisodeIndexView(db), idIndex: toIdIndexView(db) } : null;

  if (episodes.length === 0 && edges.length === 0) return { views: viewsOf(), imported: false };

  const input = payload && typeof payload === 'object' ? payload : {};
  const fingerprint = legacyFingerprint(input.episodeIndex, input.idIndex);
  const stored = db.prepare('SELECT revision FROM map_sources WHERE source = ?').get(LEGACY_IMPORT_SOURCE);
  if (stored && stored.revision === fingerprint) return { views: viewsOf(), imported: false };

  const { insertEdge, insertEpisode, markSource } = prepareLegacyStatements(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("DELETE FROM map_episodes WHERE source = 'anibridge'").run();
    db.prepare("DELETE FROM map_ids WHERE source = 'anibridge'").run();
    insertLegacyRows({ insertEdge, insertEpisode }, { edges, episodes });
    markSource.run(LEGACY_IMPORT_SOURCE, fingerprint, now());
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the one worth surfacing.
    }
    throw err;
  }
  return { views: viewsOf(), imported: true };
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function countRows(db, table) {
  if (!tableExists(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
  return row ? Number(row.count) : 0;
}

/**
 * Rebuilds the anibridge-index.json shape from the store. Only MAL entries
 * with episode rows appear; tmdbId is the smallest tmdb_show among the
 * entry's rows and tvdbId comes from the map_ids edge (smallest external id
 * when a MAL owns several), because the legacy file holds a single value.
 * Ranges are sorted by source start, then season.
 */
function toEpisodeIndexView(dbHandle) {
  const db = handleOf(dbHandle);
  const view = {};
  if (!tableExists(db, 'map_episodes')) return view;
  const episodeRows = db
    .prepare(
      'SELECT mal_id, tmdb_show, tmdb_season, src_from, src_to, "offset" FROM map_episodes ORDER BY mal_id, src_from, tmdb_season, tmdb_show'
    )
    .all();
  if (episodeRows.length === 0) return view;

  const tvdbByMal = new Map();
  if (tableExists(db, 'map_ids')) {
    const tvdbRows = db
      .prepare("SELECT mal_id, external_id FROM map_ids WHERE kind = 'tvdb' ORDER BY mal_id, CAST(external_id AS INTEGER), external_id")
      .all();
    for (const row of tvdbRows) {
      const id = toPositiveInt(row.external_id);
      if (!id) continue;
      const current = tvdbByMal.get(row.mal_id);
      if (current === undefined || id < current) tvdbByMal.set(row.mal_id, id);
    }
  }

  const tmdbByMal = new Map();
  for (const row of episodeRows) {
    const malId = row.mal_id;
    let entry = view[malId];
    if (!entry) {
      entry = view[malId] = {
        tmdbId: row.tmdb_show,
        tvdbId: tvdbByMal.has(malId) ? tvdbByMal.get(malId) : null,
        ranges: [],
      };
    }
    const current = tmdbByMal.get(malId);
    if (current === undefined || row.tmdb_show < current) {
      tmdbByMal.set(malId, row.tmdb_show);
      entry.tmdbId = row.tmdb_show;
    }
    entry.ranges.push({ s: row.tmdb_season, a: row.src_from, b: row.src_to, o: row.offset });
  }
  return view;
}

/**
 * Rebuilds the anibridge-ids.json shape from the store: every tvdb/tmdb edge,
 * with owner arrays sorted ascending so shared ids stay visible as candidates.
 */
function toIdIndexView(dbHandle) {
  const db = handleOf(dbHandle);
  const view = { byTvdbId: {}, byTmdbId: {} };
  if (!tableExists(db, 'map_ids')) return view;
  const rows = db
    .prepare(
      "SELECT kind, external_id, mal_id FROM map_ids WHERE kind IN ('tvdb', 'tmdb') ORDER BY kind, CAST(external_id AS INTEGER), external_id, mal_id"
    )
    .all();
  for (const row of rows) {
    const target = row.kind === 'tvdb' ? view.byTvdbId : row.kind === 'tmdb' ? view.byTmdbId : null;
    if (!target) continue;
    const key = String(row.external_id);
    if (!Object.prototype.hasOwnProperty.call(target, key)) target[key] = [];
    if (!target[key].includes(row.mal_id)) target[key].push(row.mal_id);
  }
  for (const owners of [view.byTvdbId, view.byTmdbId]) {
    for (const key of Object.keys(owners)) owners[key].sort((a, b) => a - b);
  }
  return view;
}

/** Row counts only: safe for /health (no paths, no ids). */
function status(dbHandle) {
  const db = handleOf(dbHandle);
  return {
    sources: countRows(db, 'map_sources'),
    ids: countRows(db, 'map_ids'),
    episodes: countRows(db, 'map_episodes'),
  };
}

/**
 * Look up distinct positive MAL owner ids for an external (kind, externalId)
 * edge in the mapping store, sorted ascending.
 */
function lookupIds(dbHandle, kind, externalId) {
  const db = handleOf(dbHandle);
  if (!tableExists(db, 'map_ids')) return [];
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  const ext = externalId == null ? '' : String(externalId).trim();
  if (!k || !ext) return [];
  const rows = db
    .prepare('SELECT DISTINCT mal_id FROM map_ids WHERE kind = ? AND external_id = ? ORDER BY mal_id')
    .all(k, ext);
  const out = [];
  for (const row of rows) {
    const id = toPositiveInt(row && row.mal_id);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Look up one MAL entry's episode mapping in the exact anibridge-index.json
 * shape ({ tmdbId, tvdbId, ranges: [{ s, a, b, o }] }), or null if absent.
 */
function lookupEpisodes(dbHandle, malId) {
  const db = handleOf(dbHandle);
  const id = toPositiveInt(malId);
  if (!id || !tableExists(db, 'map_episodes')) return null;
  const rows = db
    .prepare(
      'SELECT tmdb_show, tmdb_season, src_from, src_to, "offset" FROM map_episodes WHERE mal_id = ? ORDER BY src_from, tmdb_season, tmdb_show'
    )
    .all(id);
  if (rows.length === 0) return null;

  let tvdbId = null;
  if (tableExists(db, 'map_ids')) {
    const tvdbRow = db
      .prepare("SELECT external_id FROM map_ids WHERE mal_id = ? AND kind = 'tvdb' ORDER BY CAST(external_id AS INTEGER), external_id LIMIT 1")
      .get(id);
    if (tvdbRow) tvdbId = toPositiveInt(tvdbRow.external_id);
  }

  let tmdbId = rows[0].tmdb_show;
  const ranges = [];
  for (const row of rows) {
    if (row.tmdb_show < tmdbId) tmdbId = row.tmdb_show;
    ranges.push({ s: row.tmdb_season, a: row.src_from, b: row.src_to, o: row.offset });
  }
  return { tmdbId, tvdbId, ranges };
}

/** Stored revision string for a source, or null when missing. */
function getSourceRevision(dbHandle, source) {
  const db = handleOf(dbHandle);
  if (!tableExists(db, 'map_sources')) return null;
  const row = db.prepare('SELECT revision FROM map_sources WHERE source = ?').get(String(source));
  return row && row.revision != null ? String(row.revision) : null;
}

/**
 * Atomically replaces AniBridge rows written by refresh.js, recording both the
 * upstream asset revision (for skipping unchanged downloads) and the legacy
 * JSON fingerprint (so the next boot's syncLegacy is a no-op).
 * Empty payloads are rejected without touching existing rows.
 */
function replaceAnibridge(dbHandle, payload, opts = {}) {
  const db = handleOf(dbHandle);
  const options = opts && typeof opts === 'object' ? opts : {};
  const now =
    typeof options.now === 'function' ? options.now : typeof options.now === 'number' ? () => options.now : () => Date.now();
  const revision = options.revision == null ? null : String(options.revision);
  ensureSchema(db);
  const { episodes, edges } = collectLegacyRows(payload);
  if (episodes.length === 0 && edges.length === 0) return { replaced: false, edges: 0, episodes: 0 };

  const input = payload && typeof payload === 'object' ? payload : {};
  const fingerprint = legacyFingerprint(input.episodeIndex, input.idIndex);
  const { insertEdge, insertEpisode, markSource } = prepareLegacyStatements(db);
  const ts = now();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("DELETE FROM map_episodes WHERE source = 'anibridge'").run();
    db.prepare("DELETE FROM map_ids WHERE source = 'anibridge'").run();
    insertLegacyRows({ insertEdge, insertEpisode }, { edges, episodes });
    markSource.run(ANIBRIDGE_SOURCE, revision, ts);
    markSource.run(LEGACY_IMPORT_SOURCE, fingerprint, ts);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the one worth surfacing.
    }
    throw err;
  }
  return { replaced: true, edges: edges.length, episodes: episodes.length };
}

function hasLegacyImport(dbHandle) {
  const db = handleOf(dbHandle);
  if (!tableExists(db, 'map_sources')) return false;
  return Boolean(db.prepare('SELECT 1 AS present FROM map_sources WHERE source = ?').get(LEGACY_IMPORT_SOURCE));
}

function hasStoreData(dbHandle) {
  const db = handleOf(dbHandle);
  return countRows(db, 'map_sources') > 0 || countRows(db, 'map_ids') > 0 || countRows(db, 'map_episodes') > 0;
}

module.exports = {
  ensureSchema,
  legacyFingerprint,
  importLegacy,
  syncLegacy,
  replaceAnibridge,
  getSourceRevision,
  lookupIds,
  lookupEpisodes,
  toEpisodeIndexView,
  toIdIndexView,
  status,
  hasLegacyImport,
  hasStoreData,
};
