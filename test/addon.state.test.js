const assert = require('node:assert');
const { after, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Scratch dirs are owned by this file: track every mkdtemp so both a passing
// run (after hook) and a failed or aborted run (exit hook) remove exactly what
// this file created and never an unrelated leftover with a similar name.
const ownedTempDirs = [];
function makeOwnedTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ownedTempDirs.push({ dir, prefix });
  return dir;
}
function removeOwnedTempDirs() {
  for (const { dir, prefix } of ownedTempDirs.splice(0)) {
    // Ownership check: the mkdtemp basename must still carry our prefix.
    if (!path.basename(dir).startsWith(prefix)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A locked leftover must never mask the test or exit result.
    }
  }
}
after(removeOwnedTempDirs);
process.on('exit', removeOwnedTempDirs);

// state.js derives its data dir at require time; point it at a scratch dir
// before loading so the tests never touch the repo data folder.
const dataDir = makeOwnedTempDir('yomi-addon-state-');
process.env.ANIME_META_DATA_DIR = dataDir;

const crosswalkRows = [
  [1, 1, 5, 23, 'tt100', 10, 20],
  [2, 2, 6, 0],
];
const episodeIndexFixture = {
  '1': { tmdbId: 20, tvdbId: 10, ranges: [{ s: 1, a: 1, b: 12, o: 0 }] },
};
const kitsuSnapshotsFixture = { trending: [{ id: 'mal:1', type: 'anime', name: 'Cowboy Bebop' }] };
// Operator dataset: localMappings.js reads a JSON array of rows.
const localMappingsFixture = [
  { malId: 1, simklId: 123 },
  { malId: 1, animePlanetSlug: 'cowboy-bebop' },
];

fs.writeFileSync(path.join(dataDir, 'crosswalk.json'), JSON.stringify(crosswalkRows));
fs.writeFileSync(path.join(dataDir, 'anibridge-index.json'), JSON.stringify(episodeIndexFixture));
fs.writeFileSync(path.join(dataDir, 'kitsu-catalogs.json'), JSON.stringify(kitsuSnapshotsFixture));
fs.writeFileSync(
  path.join(dataDir, 'alias-index.json'),
  JSON.stringify({ version: 1, entries: [{ malId: 1, titles: ['Cowboy Bebop'] }] })
);
fs.writeFileSync(path.join(dataDir, 'local-mappings.json'), JSON.stringify(localMappingsFixture));

// Capture the refresh callbacks without running a real nightly refresh: only
// startNightlyRefresh is replaced; readIdIndex/getRefreshStatus stay the real
// refresh.js implementations.
const refreshPath = require.resolve('../src/addon/refresh');
const realRefresh = require(refreshPath);
let refreshCallbacks = null;
require.cache[refreshPath].exports = {
  ...realRefresh,
  startNightlyRefresh: (callbacks) => {
    refreshCallbacks = callbacks;
    return { fakeTimer: true };
  },
};

const { createAliasIndex } = require('../src/addon/aliasIndex');
const { state, startAddonRefresh, refreshAddon, getAddonState } = require('../src/addon/state');

// localMappings.js returns Maps today; plain objects are the hand-built form.
function ownersOf(index, key) {
  const value = index instanceof Map ? index.get(key) : index[key];
  return (Array.isArray(value) ? value : [value]).filter((v) => v != null).map(Number);
}

test('initial state loads the datasets from the data dir', () => {
  assert.strictEqual(state.crosswalk.entries, 2);
  assert.deepStrictEqual(state.episodeIndex, episodeIndexFixture);
  assert.deepStrictEqual(state.kitsuSnapshots, kitsuSnapshotsFixture);
  assert.strictEqual(typeof state.datasetUpdatedAt, 'string');
  assert.strictEqual(new Date(state.datasetUpdatedAt).toISOString(), state.datasetUpdatedAt);
  // anibridge-ids.json is absent here: readIdIndex derives the reverse index
  // from the episode index instead.
  assert.deepStrictEqual(state.idIndex, { byTvdbId: { '10': [1] }, byTmdbId: { '20': [1] } });
  assert.deepStrictEqual(state.aliasIndex.search('cowboy').map((r) => r.malId), [1]);
});

test('startup loads local mappings from the operator JSON dataset', () => {
  assert.deepStrictEqual(ownersOf(state.localMappings.bySimklId, '123'), [1]);
  assert.deepStrictEqual(ownersOf(state.localMappings.byAnimePlanetSlug, 'cowboy-bebop'), [1]);
  // Health counts the actual entries, so a populated dataset reports loaded.
  assert.strictEqual(getAddonState().localMappingsLoaded, true);
});

test('getAddonState keeps the existing health fields and adds index/refresh state', () => {
  const snapshot = getAddonState();
  assert.strictEqual(snapshot.crosswalkEntries, 2);
  assert.strictEqual(snapshot.anibridgeLoaded, true);
  assert.strictEqual(snapshot.datasetUpdatedAt, state.datasetUpdatedAt);
  assert.deepStrictEqual(snapshot.kitsuSnapshots, ['trending']);
  assert.strictEqual(snapshot.aliasIndexEntries, 1);
  assert.deepStrictEqual(snapshot.anibridgeIdIndex, { tvdbIds: 1, tmdbIds: 1 });
  assert.strictEqual(snapshot.localMappingsLoaded, true);
  assert.strictEqual(snapshot.refresh.running, false);
  assert.strictEqual(typeof snapshot.refresh.steps, 'object');
  assert.doesNotThrow(() => JSON.stringify(snapshot));
  // Every returned aggregate is a copy: mutating it cannot corrupt the module.
  snapshot.refresh.steps.injected = { ok: true };
  snapshot.kitsuSnapshots.push('mutated');
  snapshot.anibridgeIdIndex.tvdbIds = 99;
  const next = getAddonState();
  assert.strictEqual(next.refresh.steps.injected, undefined);
  assert.deepStrictEqual(next.kitsuSnapshots, ['trending']);
  assert.strictEqual(next.anibridgeIdIndex.tvdbIds, 1);
});

test('startAddonRefresh forwards every refresh callback into the shared state', () => {
  assert.deepStrictEqual(startAddonRefresh(), { fakeTimer: true });
  assert.ok(refreshCallbacks, 'startNightlyRefresh was called');
  for (const name of ['onCrosswalk', 'onEpisodeIndex', 'onEpisodeIdIndex', 'onSnapshots', 'onAliasIndex']) {
    assert.strictEqual(typeof refreshCallbacks[name], 'function', `${name} is wired`);
  }

  const before = state.datasetUpdatedAt;
  refreshCallbacks.onCrosswalk({ entries: 3 });
  assert.strictEqual(state.crosswalk.entries, 3);
  assert.notStrictEqual(state.datasetUpdatedAt, before);

  refreshCallbacks.onEpisodeIndex({ '2': { tmdbId: 21 } });
  assert.deepStrictEqual(state.episodeIndex, { '2': { tmdbId: 21 } });

  refreshCallbacks.onSnapshots({ ova: [] });
  assert.deepStrictEqual(state.kitsuSnapshots, { ova: [] });

  const idIndex = { byTvdbId: { '99': [2] }, byTmdbId: {} };
  refreshCallbacks.onEpisodeIdIndex(idIndex);
  assert.strictEqual(state.idIndex, idIndex);
  assert.deepStrictEqual(getAddonState().anibridgeIdIndex, { tvdbIds: 1, tmdbIds: 0 });

  const aliasIndex = createAliasIndex();
  aliasIndex.add({ malId: 2, titles: ['Bebop Two'] });
  refreshCallbacks.onAliasIndex(aliasIndex);
  assert.strictEqual(state.aliasIndex, aliasIndex);
  assert.strictEqual(getAddonState().aliasIndexEntries, 1);
});

test('refreshAddon gives a manual refresh the same callbacks as the schedule', async () => {
  // refreshAll is stubbed at call time: state.js must look it up on the module
  // object, never capture it, or an in-flight stub could not be observed.
  const refreshExports = require(refreshPath);
  const originalRefreshAll = refreshExports.refreshAll;
  let manualCallbacks = null;
  refreshExports.refreshAll = (callbacks) => {
    manualCallbacks = callbacks;
    return Promise.resolve('refresh-result');
  };
  try {
    assert.strictEqual(await refreshAddon(), 'refresh-result');
    assert.ok(manualCallbacks, 'refreshAll received the shared callbacks');
    for (const name of ['onCrosswalk', 'onEpisodeIndex', 'onEpisodeIdIndex', 'onSnapshots', 'onAliasIndex']) {
      assert.strictEqual(typeof manualCallbacks[name], 'function', `${name} is provided`);
    }

    // Providing the callbacks is not enough: they must update the state the
    // router serves from.
    manualCallbacks.onCrosswalk({ entries: 4 });
    assert.strictEqual(state.crosswalk.entries, 4);
    manualCallbacks.onEpisodeIndex({ '3': { tvdbId: 30 } });
    assert.deepStrictEqual(state.episodeIndex, { '3': { tvdbId: 30 } });
    manualCallbacks.onSnapshots({ movie: [] });
    assert.deepStrictEqual(getAddonState().kitsuSnapshots, ['movie']);
    manualCallbacks.onEpisodeIdIndex({ byTvdbId: { '30': [3] }, byTmdbId: {} });
    assert.deepStrictEqual(getAddonState().anibridgeIdIndex, { tvdbIds: 1, tmdbIds: 0 });
    const aliasIndex = createAliasIndex();
    aliasIndex.add({ malId: 3, titles: ['Third'] });
    manualCallbacks.onAliasIndex(aliasIndex);
    assert.strictEqual(getAddonState().aliasIndexEntries, 1);
  } finally {
    refreshExports.refreshAll = originalRefreshAll;
  }
});

test('health counts are cached at load and refreshed only by callbacks', () => {
  startAddonRefresh(); // (re)capture the callbacks; the stub is idempotent
  const before = getAddonState();

  // Direct state mutation must not re-walk the indexes on a health call.
  state.episodeIndex = {};
  state.kitsuSnapshots = { movie: [] };
  state.idIndex = { byTvdbId: { '1': [1], '2': [2] }, byTmdbId: {} };
  const afterMutation = getAddonState();
  assert.strictEqual(afterMutation.anibridgeLoaded, before.anibridgeLoaded);
  assert.deepStrictEqual(afterMutation.kitsuSnapshots, before.kitsuSnapshots);
  assert.deepStrictEqual(afterMutation.anibridgeIdIndex, before.anibridgeIdIndex);

  // localMappings is startup only: no refresh callback recomputes it.
  const savedLocalMappings = state.localMappings;
  try {
    state.localMappings = { bySimklId: {}, byAnimePlanetSlug: {} };
    assert.strictEqual(getAddonState().localMappingsLoaded, true);
  } finally {
    state.localMappings = savedLocalMappings;
  }

  // The refresh callbacks are what recompute the cache.
  refreshCallbacks.onEpisodeIndex({});
  refreshCallbacks.onSnapshots({ movie: [] });
  refreshCallbacks.onEpisodeIdIndex({ byTvdbId: { '1': [1], '2': [2] }, byTmdbId: {} });
  const refreshed = getAddonState();
  assert.strictEqual(refreshed.anibridgeLoaded, false);
  assert.deepStrictEqual(refreshed.kitsuSnapshots, ['movie']);
  assert.deepStrictEqual(refreshed.anibridgeIdIndex, { tvdbIds: 2, tmdbIds: 0 });
});

test('getAddonState tolerates missing index objects', () => {
  const cachedIdIndex = getAddonState().anibridgeIdIndex;
  const savedId = state.idIndex;
  const savedAlias = state.aliasIndex;
  try {
    state.idIndex = null;
    state.aliasIndex = null;
    assert.doesNotThrow(() => getAddonState());
    assert.deepStrictEqual(getAddonState().anibridgeIdIndex, cachedIdIndex);
    assert.strictEqual(getAddonState().aliasIndexEntries, 0);
  } finally {
    state.idIndex = savedId;
    state.aliasIndex = savedAlias;
  }
});

test('an empty operator dataset reports localMappingsLoaded false', () => {
  const emptyDir = makeOwnedTempDir('yomi-addon-state-empty-');
  fs.writeFileSync(path.join(emptyDir, 'crosswalk.json'), JSON.stringify([[1, 1, 5, 0]]));
  const savedDir = process.env.ANIME_META_DATA_DIR;
  process.env.ANIME_META_DATA_DIR = emptyDir;
  const statePath = require.resolve('../src/addon/state');
  const configPath = require.resolve('../src/config');
  delete require.cache[statePath];
  delete require.cache[configPath];
  try {
    const fresh = require('../src/addon/state');
    assert.strictEqual(fresh.getAddonState().localMappingsLoaded, false);
  } finally {
    process.env.ANIME_META_DATA_DIR = savedDir;
    delete require.cache[statePath];
    delete require.cache[configPath];
  }
});
