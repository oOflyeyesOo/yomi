// In-memory addon dataset state shared by the router and /health.
//
// Extracted from router.js: the datasets every addon request resolves
// from, the nightly refresh callbacks that swap them, and the cheap
// health snapshot. refresh.js owns fetching and persistence; this module
// only owns what the process keeps in memory between refreshes.

const fs = require('node:fs');
const path = require('node:path');
const { loadCrosswalk } = require('./crosswalk');
const refreshModule = require('./refresh');
const { startNightlyRefresh, readIdIndex, getRefreshStatus } = refreshModule;
const { createAliasIndex } = require('./aliasIndex');
const { loadLocalMappings } = require('./localMappings');
const { readCustomLists } = require('./customLists');
const { ANIME_META_DATA_DIR: DATA_DIR } = require('../config');

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// alias-index.json is written by refresh.js as createAliasIndex().toJSON();
// a missing, corrupt or legacy payload starts an empty index instead.
function loadAliasIndex(dataDir) {
  const payload = readJsonIfExists(path.join(dataDir, 'alias-index.json'));
  return createAliasIndex(payload && Array.isArray(payload.entries) ? payload : {});
}

const dataCrosswalkPath = path.join(DATA_DIR, 'crosswalk.json');
const episodeIndex = readJsonIfExists(path.join(DATA_DIR, 'anibridge-index.json')) || {};
const idIndex = readIdIndex(DATA_DIR, episodeIndex);

// Mapping store (Phase 1): a healthy SQLite DB can serve the AniBridge
// indexes instead of the JSON files. refresh.js still writes the JSON files,
// so syncLegacy fingerprints them on every boot and replaces the imported rows
// when they changed (Phase 2 wires refresh writes into the store). Any failure
// keeps the JSON views silently (same philosophy as readJsonIfExists: a broken
// optional dataset must not stop the addon).
function loadMappingStoreViews(legacyEpisodeIndex, legacyIdIndex) {
  try {
    const db = require('../db');
    const dbState = typeof db.dbStatus === 'function' ? db.dbStatus() : null;
    if (!dbState || dbState.mode !== 'sqlite' || dbState.fallback) return null;
    const mappingStore = require('./mappingStore');
    const synced = mappingStore.syncLegacy(db, { episodeIndex: legacyEpisodeIndex, idIndex: legacyIdIndex });
    return synced.views;
  } catch {
    return null;
  }
}
const mappingStoreViews = loadMappingStoreViews(episodeIndex, idIndex);

const state = {
  crosswalk: fs.existsSync(dataCrosswalkPath) ? loadCrosswalk(dataCrosswalkPath) : loadCrosswalk(),
  episodeIndex: mappingStoreViews ? mappingStoreViews.episodeIndex : episodeIndex,
  kitsuSnapshots: readJsonIfExists(path.join(DATA_DIR, 'kitsu-catalogs.json')) || null,
  datasetUpdatedAt: null,
  // Reverse AniBridge show index (tvdb/tmdb id -> MAL ids) and the local
  // title/alias index; refresh.js rebuilds both and hands them back through
  // the callbacks below.
  idIndex: mappingStoreViews ? mappingStoreViews.idIndex : idIndex,
  aliasIndex: loadAliasIndex(DATA_DIR),
  // Local id mappings (bySimklId / byAnimePlanetSlug) for the manifest
  // idPrefixes; startup only, refresh never replaces them. The operator JSON
  // dataset is optional, so an empty result is a valid "not configured".
  localMappings: loadLocalMappings(DATA_DIR),
  // Operator-configured custom external lists (MDBList / public Trakt lists).
  customLists: readCustomLists(DATA_DIR),
};
try {
  state.datasetUpdatedAt = fs.statSync(dataCrosswalkPath).mtime.toISOString();
} catch {
  state.datasetUpdatedAt = null;
}

// Local mapping indexes are Maps from localMappings.js (operator keys stay
// ordinary keys) or plain objects from hand-built state and tests.
function indexSize(index) {
  if (!index) return 0;
  if (typeof index.size === 'number') return index.size;
  if (Array.isArray(index)) return index.length;
  if (typeof index === 'object') return Object.keys(index).length;
  return 0;
}

// Derived /health counts: recomputed at load and after refresh callbacks,
// never per request (Object.keys over the indexes is not free).
const summary = {
  anibridgeLoaded: false,
  kitsuSnapshotKinds: null,
  idIndexCounts: { tvdbIds: 0, tmdbIds: 0 },
  localMappingEntries: 0,
};

function recomputeSummary() {
  summary.anibridgeLoaded = indexSize(state.episodeIndex) > 0;
  summary.kitsuSnapshotKinds = state.kitsuSnapshots ? Object.keys(state.kitsuSnapshots) : null;
  const idIndex = state.idIndex || {};
  summary.idIndexCounts = {
    tvdbIds: indexSize(idIndex.byTvdbId),
    tmdbIds: indexSize(idIndex.byTmdbId),
  };
  const localMappings = state.localMappings || {};
  summary.localMappingEntries = indexSize(localMappings.bySimklId) + indexSize(localMappings.byAnimePlanetSlug);
}
recomputeSummary();

// Refresh in-memory AniBridge views from the SQLite mapping store when healthy.
function loadStoreViewsFromDb() {
  try {
    const db = require('../db');
    const dbState = typeof db.dbStatus === 'function' ? db.dbStatus() : null;
    if (!dbState || dbState.mode !== 'sqlite' || dbState.fallback) return null;
    const mappingStore = require('./mappingStore');
    if (!mappingStore.hasStoreData(db)) return null;
    return {
      episodeIndex: mappingStore.toEpisodeIndexView(db),
      idIndex: mappingStore.toIdIndexView(db),
    };
  } catch {
    return null;
  }
}

// refresh.js fetches and persists first, then these callbacks swap the
// in-memory datasets so requests never see a partial one. The nightly schedule
// and the manual admin refresh share them, so a manual run updates the router
// immediately instead of leaving it on stale indexes until the next restart.
function refreshCallbacks() {
  return {
    onCrosswalk: (idx) => {
      state.crosswalk = idx;
      state.datasetUpdatedAt = new Date().toISOString();
    },
    onEpisodeIndex: (idx) => {
      if (idx !== undefined) {
        state.episodeIndex = idx;
      } else {
        const views = loadStoreViewsFromDb();
        if (views) state.episodeIndex = views.episodeIndex;
      }
      recomputeSummary();
    },
    onEpisodeIdIndex: (idx) => {
      if (idx !== undefined) {
        if (!idx) return;
        state.idIndex = idx;
      } else {
        const views = loadStoreViewsFromDb();
        if (views) state.idIndex = views.idIndex;
      }
      recomputeSummary();
    },
    onSnapshots: (snapshots) => {
      state.kitsuSnapshots = snapshots;
      recomputeSummary();
    },
    currentAliases: () => state.aliasIndex,
    onAliasIndex: (aliasIndex) => {
      if (aliasIndex) state.aliasIndex = aliasIndex;
    },
  };
}

// Nightly refresh wiring.
function startAddonRefresh() {
  return startNightlyRefresh(refreshCallbacks());
}

// Manual refresh from the admin API: same callbacks as the schedule.
// refresh.js is single-flight, so this joins a run already in progress.
function refreshAddon() {
  return refreshModule.refreshAll(refreshCallbacks());
}

/**
 * Cheap /health snapshot: cached in-memory counts (no file or network reads,
 * no index walks) plus a safe copy of the last refresh status.
 */
function getAddonState() {
  return {
    crosswalkEntries: state.crosswalk ? state.crosswalk.entries : 0,
    anibridgeLoaded: summary.anibridgeLoaded,
    datasetUpdatedAt: state.datasetUpdatedAt,
    kitsuSnapshots: summary.kitsuSnapshotKinds ? summary.kitsuSnapshotKinds.slice() : null,
    aliasIndexEntries: state.aliasIndex ? state.aliasIndex.size : 0,
    anibridgeIdIndex: { ...summary.idIndexCounts },
    localMappingsLoaded: summary.localMappingEntries > 0,
    refresh: getRefreshStatus(),
  };
}

module.exports = { state, startAddonRefresh, refreshAddon, getAddonState };
