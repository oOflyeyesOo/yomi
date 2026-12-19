// In-memory addon dataset state shared by the router and /health.
//
// Extracted from router.js: the datasets every addon request resolves
// from, the nightly refresh callbacks that swap them, and the cheap
// health snapshot. refresh.js owns fetching and persistence; this module
// only owns what the process keeps in memory between refreshes.

const fs = require('node:fs');
const path = require('node:path');
const { loadCrosswalk } = require('./crosswalk');
const { startNightlyRefresh, readIdIndex, getRefreshStatus } = require('./refresh');
const { createAliasIndex } = require('./aliasIndex');
const { loadLocalMappings } = require('./localMappings');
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

const state = {
  crosswalk: fs.existsSync(dataCrosswalkPath) ? loadCrosswalk(dataCrosswalkPath) : loadCrosswalk(),
  episodeIndex,
  kitsuSnapshots: readJsonIfExists(path.join(DATA_DIR, 'kitsu-catalogs.json')) || null,
  datasetUpdatedAt: null,
  // Reverse AniBridge show index (tvdb/tmdb id -> MAL ids) and the local
  // title/alias index; refresh.js rebuilds both and hands them back through
  // the callbacks below.
  idIndex: readIdIndex(DATA_DIR, episodeIndex),
  aliasIndex: loadAliasIndex(DATA_DIR),
  // Local id mappings (bySimklId / byAnimePlanetSlug) for the manifest
  // idPrefixes; startup only, refresh never replaces them. The operator JSON
  // dataset is optional, so an empty result is a valid "not configured".
  localMappings: loadLocalMappings(DATA_DIR),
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

// Nightly refresh wiring: refresh.js fetches and persists first, then these
// callbacks swap the in-memory datasets so requests never see a partial one.
function startAddonRefresh() {
  return startNightlyRefresh({
    onCrosswalk: (idx) => {
      state.crosswalk = idx;
      state.datasetUpdatedAt = new Date().toISOString();
    },
    onEpisodeIndex: (idx) => {
      state.episodeIndex = idx;
      recomputeSummary();
    },
    onEpisodeIdIndex: (idx) => {
      if (!idx) return;
      state.idIndex = idx;
      recomputeSummary();
    },
    onSnapshots: (snapshots) => {
      state.kitsuSnapshots = snapshots;
      recomputeSummary();
    },
    onAliasIndex: (aliasIndex) => {
      if (aliasIndex) state.aliasIndex = aliasIndex;
    },
  });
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

module.exports = { state, startAddonRefresh, getAddonState };
