const assert = require('node:assert');
const { after, test } = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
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

// refresh.js derives its data dir at require time; point it at a scratch dir
// before loading so the resilience tests never touch the repo data folder.
const dataDir = makeOwnedTempDir('yomi-refresh-ids-');
process.env.ANIME_META_DATA_DIR = dataDir;

const {
  buildAnibridgeIdIndex,
  buildIdIndexFromEpisodeIndex,
  resolveBroaderId,
  enrichTuplesWithBroaderIds,
  mergeTuples,
  fetchJson,
  writeJsonAtomic,
  refreshAll,
} = require('../src/addon/refresh');

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function emptyOtakuDbBuffer() {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(os.tmpdir(), `otaku-empty-${process.pid}-${Date.now()}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE anime (mal_id INTEGER, anilist_id INTEGER, kitsu_id INTEGER, anidb_id INTEGER, imdb_id TEXT)');
  } finally {
    db.close();
  }
  const buffer = fs.readFileSync(dbPath);
  fs.unlinkSync(dbPath);
  return buffer;
}

test('buildAnibridgeIdIndex records tvdb/tmdb reverse maps with ambiguity', () => {
  const index = buildAnibridgeIdIndex({
    'mal:1': { 'tvdb_show:10:s1': { '1-12': '1-12' }, 'tmdb_show:20:s1': { '1-12': '1-12' } },
    'mal:2': { 'tvdb_show:10:s2': { '13-24': '1-12' }, 'tmdb_show:21:s1': { '1-12': '1-12' } },
    'mal:3': { 'tmdb_show:20:s1': { '1-6': '1-6' } },
  });
  assert.deepStrictEqual(index.byTvdbId['10'], [1, 2]);
  assert.deepStrictEqual(index.byTmdbId['20'], [1, 3]);
  assert.deepStrictEqual(index.byTmdbId['21'], [2]);

  const ambiguous = resolveBroaderId(index, 'tvdb', 10);
  assert.strictEqual(ambiguous.malId, null);
  assert.deepStrictEqual(ambiguous.candidates, [1, 2]);
  assert.strictEqual(ambiguous.ambiguous, true);
  assert.strictEqual(ambiguous.provenance, 'anibridge');

  const unique = resolveBroaderId(index, 'tmdb', 21);
  assert.strictEqual(unique.malId, 2);
  assert.strictEqual(unique.ambiguous, false);

  const missing = resolveBroaderId(index, 'tvdb', 'not-a-number');
  assert.deepStrictEqual(missing, { malId: null, candidates: [], ambiguous: false, provenance: 'anibridge' });
  assert.strictEqual(resolveBroaderId(index, 'tvdb', 999).malId, null);
  assert.strictEqual(resolveBroaderId(index, 'imdb', 1).malId, null);
});

test('buildIdIndexFromEpisodeIndex rebuilds reverse maps from persisted data', () => {
  const index = buildIdIndexFromEpisodeIndex({
    '1': { tmdbId: 20, tvdbId: 10, ranges: [] },
    '2': { tmdbId: 20, tvdbId: null, ranges: [] },
  });
  assert.deepStrictEqual(index.byTmdbId['20'], [1, 2]);
  assert.deepStrictEqual(index.byTvdbId['10'], [1]);
  assert.deepStrictEqual(buildIdIndexFromEpisodeIndex(null), { byTvdbId: {}, byTmdbId: {} });
});

test('enrichTuplesWithBroaderIds fills imdb/tvdb/tmdb from Fribb without overwriting', () => {
  const fribb = [
    { mal_id: 1, imdb_id: ['tt100'], tvdb_id: 10, themoviedb_id: { tv: 20 }, type: 'TV' },
    { mal_id: 1, imdb_id: ['tt999'], tvdb_id: 99, themoviedb_id: { tv: 99 }, type: 'TV' },
    { mal_id: 2, imdb_id: ['tt200'], tvdb_id: 30, themoviedb_id: { movie: [40] }, type: 'MOVIE' },
    { mal_id: 3, tvdb_id: 'movie/50', themoviedb_id: { tv: 60 }, type: 'TV' },
    { mal_id: 4, tvdb_id: 70, themoviedb_id: { tv: 80 }, type: 'TV' },
    { mal_id: 6, imdb_id: ['tt600'], type: 'TV' },
    { mal_id: 6, tvdb_id: 61, themoviedb_id: { tv: 62 }, type: 'TV' },
    { mal_id: 7, tvdb_id: 71, themoviedb_id: { tv: 72 }, type: 'MOVIE' },
    { mal_id: 7, tvdb_id: 73, themoviedb_id: { tv: 74 }, type: 'TV' },
  ];
  const rows = [
    [1, 0, 0, 0, 'tt999'],
    [2, 0, 0, 0, null],
    [3, 0, 0, 0],
    [4, 0, 0, 0, null],
    [5, 0, 0, 0, null],
    [6, 0, 0, 0, null],
    [7, 0, 0, 0, null],
  ];
  assert.deepStrictEqual(enrichTuplesWithBroaderIds(rows, fribb), [
    [1, 0, 0, 0, 'tt999', 10, 20],
    [2, 0, 0, 0, 'tt200'],
    [3, 0, 0, 0, null, null, 60],
    [4, 0, 0, 0, null, 70, 80],
    [5, 0, 0, 0, null],
    [6, 0, 0, 0, 'tt600', 61, 62],
    [7, 0, 0, 0, null, 73, 74],
  ]);
  assert.deepStrictEqual(enrichTuplesWithBroaderIds(null, fribb), []);
});

test('fetchJson retries transient failures and stops on client errors', async () => {
  const original = global.fetch;
  let calls = 0;
  const outcomes = [
    () => jsonResponse({}, 503),
    () => {
      throw new Error('network down');
    },
    () => jsonResponse({ ok: true }),
  ];
  global.fetch = async () => outcomes[Math.min(calls++, outcomes.length - 1)]();
  try {
    assert.deepStrictEqual(await fetchJson('http://test.local/x', 1000, { retryDelayMs: 0 }), { ok: true });
    assert.strictEqual(calls, 3);
    calls = 0;
    global.fetch = async () => {
      calls++;
      return jsonResponse({}, 404);
    };
    await assert.rejects(fetchJson('http://test.local/x', 1000, { retryDelayMs: 0 }), /HTTP 404/);
    assert.strictEqual(calls, 1);
  } finally {
    global.fetch = original;
  }
});

test('writeJsonAtomic keeps the previous file when the payload cannot be serialized', () => {
  const dir = makeOwnedTempDir('yomi-atomic-');
  const target = path.join(dir, 'data.json');
  fs.writeFileSync(target, JSON.stringify({ keep: true }));
  const circular = {};
  circular.self = circular;
  assert.throws(() => writeJsonAtomic(target, circular));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { keep: true });
  assert.deepStrictEqual(fs.readdirSync(dir), ['data.json']);
});

test('refreshAll keeps the last good datasets when every upstream call fails', async () => {
  const crosswalkPath = path.join(dataDir, 'crosswalk.json');
  const indexPath = path.join(dataDir, 'anibridge-index.json');
  const previousCrosswalk = [[1, 0, 0, 0, 'tt100']];
  const previousIndex = { '1': { tmdbId: 20, tvdbId: 10, ranges: [{ s: 1, a: 1, b: 12, o: 0 }] } };
  fs.writeFileSync(crosswalkPath, JSON.stringify(previousCrosswalk));
  fs.writeFileSync(indexPath, JSON.stringify(previousIndex));
  const original = global.fetch;
  global.fetch = async () => {
    throw new Error('offline');
  };
  const seen = [];
  try {
    await refreshAll({
      onCrosswalk: () => seen.push('crosswalk'),
      onEpisodeIndex: () => seen.push('episode'),
    });
  } finally {
    global.fetch = original;
  }
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(crosswalkPath, 'utf8')), previousCrosswalk);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(indexPath, 'utf8')), previousIndex);
  const failed = getRefreshStatus();
  assert.ok(failed.lastError, 'a failed step records lastError');
  assert.deepStrictEqual(Object.keys(failed.steps).sort(), ['anibridge', 'crosswalk']);
});

test('refreshAll persists broader-ID and alias indexes on a good run', async () => {
  const original = global.fetch;
  const otakuBuffer = emptyOtakuDbBuffer();
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) {
      return jsonResponse([
        { mal_id: 1, anilist_id: 1, kitsu_id: 5, anidb_id: 23, imdb_id: ['tt100'], tvdb_id: 10, themoviedb_id: { tv: 20 }, type: 'TV' },
      ]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: ANIBRIDGE_SOURCE }] });
    }
    if (u.includes('mappings.min.json')) {
      return jsonResponse({ 'mal:1': { 'tvdb_show:10:s1': { '1-12': '1-12' }, 'tmdb_show:20:s1': { '1-12': '1-12' } } });
    }
    if (u.includes('kitsu')) {
      return jsonResponse({ data: [{ id: '5', attributes: { canonicalTitle: 'Cowboy Bebop' } }], included: [] });
    }
    return jsonResponse({}, 404);
  };
  const seen = [];
  try {
    await refreshAll({
      onCrosswalk: (idx) => seen.push(['crosswalk', idx.byImdbId('tt100') && idx.byImdbId('tt100').malId]),
      onEpisodeIndex: (idx) => seen.push(['episode', Object.keys(idx).length]),
      onEpisodeIdIndex: (idx) => seen.push(['episodeIds', idx.byTvdbId['10']]),
      onSnapshots: (s) => seen.push(['snapshots', Object.keys(s).length]),
      onAliasIndex: (idx) => seen.push(['aliases', idx.search('cowboy bebop').map((r) => r.malId)]),
    });
  } finally {
    global.fetch = original;
  }
  assert.deepStrictEqual(seen, [
    ['crosswalk', 1],
    ['episode', 1],
    ['episodeIds', [1]],
    ['snapshots', 4],
    ['aliases', [1]],
  ]);
  const persistedCrosswalk = JSON.parse(fs.readFileSync(path.join(dataDir, 'crosswalk.json'), 'utf8'));
  assert.deepStrictEqual(persistedCrosswalk[0], [1, 1, 5, 23, 'tt100', 10, 20]);
  const persistedIds = JSON.parse(fs.readFileSync(path.join(dataDir, 'anibridge-ids.json'), 'utf8'));
  assert.deepStrictEqual(persistedIds.byTvdbId['10'], [1]);
  const persistedAliases = JSON.parse(fs.readFileSync(path.join(dataDir, 'alias-index.json'), 'utf8'));
  assert.deepStrictEqual(persistedAliases.entries.map((e) => e.malId), [1]);
  const okStatus = getRefreshStatus();
  assert.strictEqual(okStatus.lastError, null);
  assert.deepStrictEqual(Object.keys(okStatus.steps).sort(), ['aliases', 'anibridge', 'crosswalk', 'snapshots']);
});

const { readIdIndex, getRefreshStatus } = require('../src/addon/refresh');

test('readIdIndex prefers the persisted file and falls back to the episode index', () => {
  const withFile = makeOwnedTempDir('yomi-idx-');
  fs.writeFileSync(
    path.join(withFile, 'anibridge-ids.json'),
    JSON.stringify({ byTvdbId: { '10': [1] }, byTmdbId: {} })
  );
  assert.deepStrictEqual(readIdIndex(withFile, {}), { byTvdbId: { '10': [1] }, byTmdbId: {} });
  const withoutFile = makeOwnedTempDir('yomi-idx-');
  assert.deepStrictEqual(readIdIndex(withoutFile, { '2': { tvdbId: 20 } }), {
    byTvdbId: { '20': [2] },
    byTmdbId: {},
  });
});

test('refresh status reports the last run outcome per step', () => {
  const status = getRefreshStatus();
  assert.strictEqual(status.running, false);
  assert.strictEqual(status.steps.crosswalk.ok, true);
  assert.strictEqual(status.steps.anibridge.ok, true);
  assert.strictEqual(status.steps.aliases.ok, true);
});

test('mergeTuples only trusts a well-formed Otaku IMDb id so Fribb can fill it', () => {
  const merged = mergeTuples([[5, 0, 0, 0]], [{ malId: 5, imdbId: 'not-an-id' }], {});
  assert.strictEqual(merged[0][4], null);
  const enriched = enrichTuplesWithBroaderIds(merged, [{ mal_id: 5, imdb_id: ['tt500'] }]);
  assert.strictEqual(enriched[0][4], 'tt500');
  const canonical = mergeTuples([[6, 0, 0, 0]], [{ malId: 6, imdbId: 'TT123' }], {});
  assert.strictEqual(canonical[0][4], 'tt123');
});

test('readIdIndex rebuilds an empty persisted index from the episode index', () => {
  const dir = makeOwnedTempDir('yomi-idx-');
  fs.writeFileSync(path.join(dir, 'anibridge-ids.json'), JSON.stringify({ byTvdbId: {}, byTmdbId: {} }));
  assert.deepStrictEqual(readIdIndex(dir, { '3': { tvdbId: 30, tmdbId: 31 } }), {
    byTvdbId: { '30': [3] },
    byTmdbId: { '31': [3] },
  });
});

test('fetchJson does not retry a successful response with invalid JSON', async () => {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    };
  };
  try {
    await assert.rejects(fetchJson('http://test.local/x', 1000, { retryDelayMs: 0 }), /invalid JSON/);
    assert.strictEqual(calls, 1);
  } finally {
    global.fetch = original;
  }
});

test('refreshAll keeps the last good crosswalk when Otaku-Mappings fails', async () => {
  const crosswalkPath = path.join(dataDir, 'crosswalk.json');
  const previous = [[9, 0, 0, 0, 'tt900']];
  fs.writeFileSync(crosswalkPath, JSON.stringify(previous));
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) return jsonResponse([{ mal_id: 9, anilist_id: 9, type: 'TV' }]);
    if (u.includes('Otaku-Mappings')) return jsonResponse({}, 500);
    throw new Error('offline');
  };
  const seen = [];
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await refreshAll({ onCrosswalk: (idx) => seen.push(idx) });
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
  }
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(crosswalkPath, 'utf8')), previous);
});

test('fetchJson honors Retry-After seconds within the 30s budget', async () => {
  const original = global.fetch;
  let calls = 0;
  const delays = [];
  global.fetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '2' : null) },
        json: async () => ({}),
      };
    }
    return jsonResponse({ ok: true });
  };
  try {
    const result = await fetchJson('http://test.local/x', 1000, {
      retryDelayMs: 0,
      sleep: async (ms) => delays.push(ms),
    });
    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(calls, 2);
    assert.ok(delays[0] >= 2000, `delay ${delays[0]} must cover Retry-After`);
  } finally {
    global.fetch = original;
  }
});

test('fetchJson parses an HTTP-date Retry-After', async () => {
  const original = global.fetch;
  let calls = 0;
  const delays = [];
  global.fetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: {
          get: (name) =>
            String(name).toLowerCase() === 'retry-after' ? new Date(Date.now() + 5000).toUTCString() : null,
        },
        json: async () => ({}),
      };
    }
    return jsonResponse({ ok: true });
  };
  try {
    await fetchJson('http://test.local/x', 1000, { retryDelayMs: 0, sleep: async (ms) => delays.push(ms) });
    assert.strictEqual(calls, 2);
    assert.ok(delays[0] >= 4000, `delay ${delays[0]} must cover the HTTP-date`);
    assert.ok(delays[0] <= 6000, `delay ${delays[0]} must stay bounded`);
  } finally {
    global.fetch = original;
  }
});

test('fetchJson gives up when Retry-After exceeds 30s', async () => {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return {
      ok: false,
      status: 429,
      headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '31' : null) },
      json: async () => ({}),
    };
  };
  try {
    await assert.rejects(
      fetchJson('http://test.local/x', 1000, { retryDelayMs: 0, sleep: async () => {} }),
      /HTTP 429/
    );
    assert.strictEqual(calls, 1);
  } finally {
    global.fetch = original;
  }
});

test('refresh warnings never echo upstream URLs or raw error messages', async () => {
  const original = global.fetch;
  global.fetch = async () => {
    throw new Error('boom https://secret.example/path');
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await refreshAll();
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
  }
  assert.ok(warnings.length > 0);
  for (const line of warnings) {
    assert.ok(!line.includes('secret.example'), line);
    assert.ok(!line.includes('http'), line);
    assert.ok(!line.includes('boom'), line);
  }
});

test('kitsu snapshots skip ambiguous kitsu mappings instead of guessing', async () => {
  const original = global.fetch;
  require('../src/addon/external').__test.resetCaches();
  const otakuBuffer = emptyOtakuDbBuffer();
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) {
      return jsonResponse([
        { mal_id: 1, kitsu_id: 5, type: 'TV' },
        { mal_id: 2, kitsu_id: 5, type: 'TV' },
        { mal_id: 3, kitsu_id: 6, type: 'TV' },
      ]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: ANIBRIDGE_SOURCE }] });
    }
    if (u.includes('mappings.min.json')) {
      return jsonResponse({ 'mal:3': { 'tmdb_show:30:s1': { '1-12': '1-12' } } });
    }
    if (u.includes('kitsu')) {
      return jsonResponse({
        data: [
          { id: '5', attributes: { canonicalTitle: 'Ambiguous Show' } },
          { id: '6', attributes: { canonicalTitle: 'Unique Show' } },
        ],
        included: [],
      });
    }
    return jsonResponse({}, 404);
  };
  let snapshots = null;
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    await refreshAll({ onSnapshots: (s) => { snapshots = s; } });
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
    console.log = originalLog;
    require('../src/addon/external').__test.resetCaches();
  }
  assert.ok(snapshots);
  for (const kind of ['trending', 'upcoming', 'ova', 'special']) {
    // kitsu:5 maps to both mal:1 and mal:2: skipped. kitsu:6 is unique.
    assert.deepStrictEqual(snapshots[kind].map((m) => m.id), ['mal:3'], kind);
  }
});

test('kitsu snapshots do not reuse stale mappings when every live entry is ambiguous', async () => {
  const snapshotPath = path.join(dataDir, 'kitsu-catalogs.json');
  fs.writeFileSync(
    snapshotPath,
    JSON.stringify({
      trending: [{ id: 'mal:999', type: 'anime', name: 'Stale Show', posterShape: 'poster' }],
    })
  );
  const original = global.fetch;
  require('../src/addon/external').__test.resetCaches();
  const otakuBuffer = emptyOtakuDbBuffer();
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) {
      return jsonResponse([
        { mal_id: 1, kitsu_id: 5, type: 'TV' },
        { mal_id: 2, kitsu_id: 5, type: 'TV' },
      ]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: ANIBRIDGE_SOURCE }] });
    }
    if (u.includes('mappings.min.json')) {
      return jsonResponse({ 'mal:1': { 'tmdb_show:10:s1': { '1-12': '1-12' } } });
    }
    if (u.includes('kitsu')) {
      return jsonResponse({ data: [{ id: '5', attributes: { canonicalTitle: 'Ambiguous Show' } }], included: [] });
    }
    return jsonResponse({}, 404);
  };
  let snapshots = null;
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    await refreshAll({ onSnapshots: (s) => { snapshots = s; } });
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
    console.log = originalLog;
    require('../src/addon/external').__test.resetCaches();
  }
  assert.ok(snapshots);
  // kitsu:5 is shared by mal:1 and mal:2: no preview, and the stale mal:999
  // mapping from the previous disk state must not be recycled.
  assert.deepStrictEqual(snapshots.trending, []);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(snapshotPath, 'utf8')).trending, []);
});

test('interleaved writeJsonAtomic calls keep one complete payload and no temp leftovers', () => {
  const dir = makeOwnedTempDir('yomi-atomic-race-');
  const target = path.join(dir, 'race.json');
  const payloadA = { run: 'a', items: [1, 2, 3] };
  const payloadB = { run: 'b', items: [4, 5, 6] };
  const originalRename = fs.renameSync;
  let interleaved = false;
  // Reentrancy simulates a second writer landing between this writer's
  // temp-file write and its rename: with a shared `${target}.tmp` name the
  // outer rename would then move (or miss) the other writer's payload.
  fs.renameSync = function patchedRename(from, to) {
    if (!interleaved) {
      interleaved = true;
      writeJsonAtomic(target, payloadB);
    }
    return originalRename(from, to);
  };
  try {
    writeJsonAtomic(target, payloadA);
  } finally {
    fs.renameSync = originalRename;
  }
  const serialized = JSON.stringify(JSON.parse(fs.readFileSync(target, 'utf8')));
  assert.ok(
    serialized === JSON.stringify(payloadA) || serialized === JSON.stringify(payloadB),
    `unexpected payload: ${serialized}`
  );
  assert.deepStrictEqual(fs.readdirSync(dir), ['race.json']);
});

test('concurrent refreshAll calls coalesce into one upstream run', async () => {
  const original = global.fetch;
  let fribbCalls = 0;
  const otakuBuffer = emptyOtakuDbBuffer();
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) {
      fribbCalls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return jsonResponse([{ mal_id: 1, anilist_id: 1, kitsu_id: 5, anidb_id: 23, type: 'TV' }]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: ANIBRIDGE_SOURCE }] });
    }
    if (u.includes('mappings.min.json')) {
      return jsonResponse({ 'mal:1': { 'tmdb_show:20:s1': { '1-12': '1-12' } } });
    }
    if (u.includes('kitsu')) return jsonResponse({ data: [], included: [] });
    return jsonResponse({}, 404);
  };
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    const first = refreshAll();
    const second = refreshAll();
    await Promise.all([first, second]);
    assert.strictEqual(first, second, 'concurrent callers share the in-flight run');
    assert.strictEqual(fribbCalls, 1, 'upstream fetch must not double');
    await refreshAll();
    assert.strictEqual(fribbCalls, 2, 'a later call starts a fresh run');
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
    console.log = originalLog;
    require('../src/addon/external').__test.resetCaches();
  }
});

test('refreshAll keeps the last good crosswalk when Fribb returns an empty list', async () => {
  const crosswalkPath = path.join(dataDir, 'crosswalk.json');
  const previous = [[42, 0, 0, 0, 'tt4200']];
  fs.writeFileSync(crosswalkPath, JSON.stringify(previous));
  // Otaku-Mappings succeeds with a row: merged stays non-empty, so only a
  // Fribb payload check can stop the crosswalk being rewritten without it.
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(os.tmpdir(), `otaku-row-${process.pid}-${Date.now()}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE anime (mal_id INTEGER, anilist_id INTEGER, kitsu_id INTEGER, anidb_id INTEGER, imdb_id TEXT)');
    db.exec('INSERT INTO anime VALUES (99, 99, 99, 99, NULL)');
  } finally {
    db.close();
  }
  const otakuBuffer = fs.readFileSync(dbPath);
  fs.unlinkSync(dbPath);
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('Fribb/anime-lists')) return jsonResponse([]);
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    throw new Error('offline');
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await refreshAll();
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(crosswalkPath, 'utf8')), previous);
  assert.strictEqual(getRefreshStatus().steps.crosswalk.ok, false);
});

test('fetchJson rejects a redirect instead of following it to another origin', async () => {
  const targetHits = [];
  const redirectorHits = [];
  const target = http.createServer((req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const redirector = http.createServer((req, res) => {
    redirectorHits.push(req.url);
    res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/landed` });
    res.end();
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(
      fetchJson(`http://127.0.0.1:${redirector.address().port}/redirect`, 1000, { retryDelayMs: 0 }),
      (err) => {
        assert.ok(!String(err && err.message).includes('127.0.0.1'), String(err && err.message));
        return true;
      }
    );
    assert.deepStrictEqual(targetHits, []);
    // A redirect is deterministic: one attempt, no retry backoff.
    assert.strictEqual(redirectorHits.length, 1);
  } finally {
    await new Promise((resolve) => redirector.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  }
});

test('fetchJson still retries a network TypeError', async () => {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    const err = new TypeError('fetch failed');
    err.cause = new Error('connect ECONNREFUSED 127.0.0.1:1');
    throw err;
  };
  try {
    await assert.rejects(fetchJson('http://test.local/x', 1000, { retryDelayMs: 0 }));
    assert.strictEqual(calls, 3);
  } finally {
    global.fetch = original;
  }
});

test('every refresh dataset fetch pins its redirect policy', async () => {
  const original = global.fetch;
  const calls = [];
  const otakuBuffer = emptyOtakuDbBuffer();
  require('../src/addon/external').__test.resetCaches();
  global.fetch = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, redirect: options.redirect });
    if (u.includes('Fribb/anime-lists')) {
      return jsonResponse([{ mal_id: 1, anilist_id: 1, kitsu_id: 5, anidb_id: 23, type: 'TV' }]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: ANIBRIDGE_SOURCE }] });
    }
    if (u.includes('mappings.min.json')) {
      return jsonResponse({ 'mal:1': { 'tmdb_show:20:s1': { '1-12': '1-12' } } });
    }
    if (u.includes('kitsu')) return jsonResponse({ data: [], included: [] });
    return jsonResponse({}, 404);
  };
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    await refreshAll();
  } finally {
    global.fetch = original;
    console.warn = originalWarn;
    console.log = originalLog;
    require('../src/addon/external').__test.resetCaches();
  }
  for (const needle of ['Fribb/anime-lists', 'Otaku-Mappings', 'api.github.com', 'mappings.min.json', 'kitsu']) {
    assert.ok(calls.some((call) => call.url.includes(needle)), `no fetch for ${needle}`);
  }
  for (const call of calls) {
    assert.strictEqual(call.redirect, call.url === ANIBRIDGE_SOURCE ? 'manual' : 'error', call.url);
  }
});

// --- AniBridge release-asset hop -------------------------------------------
// GitHub serves the AniBridge mappings release asset with one 302 to its
// asset CDN. Refresh may follow exactly that hop, only for the official
// asset URL. These tests pin the accepted pair and every rejected shape:
// loopback, credentials, foreign hosts, non-default ports, and a second hop.

const ANIBRIDGE_SOURCE =
  'https://github.com/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json';
const ANIBRIDGE_CDN =
  'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?X-Amz-Signature=signed-secret';

function redirectResponse(location, status = 302) {
  return {
    ok: false,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'location' ? location : null) },
  };
}

function anibridgeFetchStub({ assetUrl = ANIBRIDGE_SOURCE, sourceResponse, cdnResponse } = {}) {
  const calls = [];
  const otakuBuffer = emptyOtakuDbBuffer();
  const mappings = { 'mal:1': { 'tmdb_show:20:s1': { '1-12': '1-12' } } };
  const handler = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, redirect: options.redirect, signal: options.signal });
    if (u.includes('Fribb/anime-lists')) {
      return jsonResponse([{ mal_id: 1, anilist_id: 1, kitsu_id: 5, anidb_id: 23, type: 'TV' }]);
    }
    if (u.includes('Otaku-Mappings')) return { ok: true, status: 200, arrayBuffer: async () => otakuBuffer };
    if (u.includes('api.github.com')) {
      return jsonResponse({ assets: [{ name: 'mappings.min.json', browser_download_url: assetUrl }] });
    }
    if (u === assetUrl) {
      return typeof sourceResponse === 'function' ? sourceResponse(u) : sourceResponse || jsonResponse(mappings);
    }
    if (u.startsWith('https://release-assets.githubusercontent.com/')) {
      return typeof cdnResponse === 'function' ? cdnResponse(u) : cdnResponse || jsonResponse(mappings);
    }
    if (u.includes('kitsu')) return jsonResponse({ data: [], included: [] });
    return jsonResponse({}, 404);
  };
  return { handler, calls };
}

async function runRefreshWithFetch(handler, callbacks = {}) {
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  const originalLog = console.log;
  const warnings = [];
  const logs = [];
  global.fetch = handler;
  console.warn = (...args) => warnings.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await refreshAll(callbacks);
  } finally {
    global.fetch = originalFetch;
    console.warn = originalWarn;
    console.log = originalLog;
    require('../src/addon/external').__test.resetCaches();
  }
  return { warnings, logs };
}

test('AniBridge mappings follow exactly one validated HTTPS release hop', async () => {
  const { handler, calls } = anibridgeFetchStub({ sourceResponse: redirectResponse(ANIBRIDGE_CDN) });
  const seen = [];
  const { warnings, logs } = await runRefreshWithFetch(handler, {
    onEpisodeIndex: (index) => seen.push(Object.keys(index)),
  });
  assert.deepStrictEqual(seen, [['1']]);
  assert.strictEqual(getRefreshStatus().steps.anibridge.ok, true);
  const sourceCall = calls.find((call) => call.url === ANIBRIDGE_SOURCE);
  const cdnCalls = calls.filter((call) => call.url === ANIBRIDGE_CDN);
  assert.strictEqual(sourceCall.redirect, 'manual');
  assert.strictEqual(cdnCalls.length, 1);
  assert.strictEqual(cdnCalls[0].redirect, 'error');
  assert.strictEqual(cdnCalls[0].signal, sourceCall.signal, 'both legs share one timeout budget');
  for (const line of [...warnings, ...logs]) {
    assert.ok(!line.includes('X-Amz-Signature') && !line.includes('signed-secret'), line);
  }
});

test('AniBridge hop never lands on a loopback origin', async () => {
  let hits = 0;
  const target = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const loopback = `http://127.0.0.1:${target.address().port}/landed`;
  try {
    const originalFetch = global.fetch;
    const { handler, calls } = anibridgeFetchStub({ sourceResponse: redirectResponse(loopback) });
    // Loopback goes to the real server: a hit counter of zero then proves the
    // rejected hop was never requested, not merely that the stub skipped it.
    const delegating = (url, options) =>
      String(url) === loopback ? originalFetch(url, options) : handler(url, options);
    const { warnings } = await runRefreshWithFetch(delegating);
    assert.strictEqual(hits, 0);
    assert.ok(calls.every((call) => !call.url.includes('127.0.0.1')));
    assert.strictEqual(getRefreshStatus().steps.anibridge.ok, false);
    assert.strictEqual(getRefreshStatus().steps.anibridge.error, 'request failed');
    for (const line of warnings) {
      assert.ok(!line.includes('127.0.0.1'), line);
      assert.ok(!line.includes('http'), line);
    }
  } finally {
    await new Promise((resolve) => target.close(resolve));
  }
});

test('AniBridge hop refuses a second redirect', async () => {
  const second =
    'https://release-assets.githubusercontent.com/github-production-release-asset/3/4?X-Amz-Signature=second-secret';
  const { handler, calls } = anibridgeFetchStub({
    sourceResponse: redirectResponse(ANIBRIDGE_CDN),
    cdnResponse: redirectResponse(second),
  });
  const { warnings, logs } = await runRefreshWithFetch(handler);
  assert.strictEqual(calls.filter((call) => call.url === ANIBRIDGE_CDN).length, 1);
  assert.ok(calls.every((call) => call.url !== second));
  assert.strictEqual(getRefreshStatus().steps.anibridge.ok, false);
  for (const line of [...warnings, ...logs]) {
    assert.ok(!line.includes('X-Amz-Signature'), line);
    assert.ok(!line.includes('second-secret'), line);
    assert.ok(!line.includes('release-assets.githubusercontent.com'), line);
  }
});

test('AniBridge hop does not retry a destination redirect rejection', async () => {
  const { handler, calls } = anibridgeFetchStub({
    sourceResponse: redirectResponse(ANIBRIDGE_CDN),
    cdnResponse: () => {
      const err = new TypeError('fetch failed');
      err.cause = new Error('unexpected redirect');
      throw err;
    },
  });
  await runRefreshWithFetch(handler);
  assert.strictEqual(calls.filter((call) => call.url === ANIBRIDGE_CDN).length, 1);
  assert.strictEqual(getRefreshStatus().steps.anibridge.ok, false);
});

test('AniBridge hop only accepts the exact HTTPS asset host', async () => {
  const rejected = [
    'http://release-assets.githubusercontent.com/x',
    'https://release-assets.githubusercontent.com:8443/x',
    'https://user:pass@release-assets.githubusercontent.com/x',
    'https://release-assets.githubusercontent.com.evil.example/x',
    'https://evil.example/release-assets.githubusercontent.com',
    'https://127.0.0.1/x',
  ];
  for (const location of rejected) {
    const { handler, calls } = anibridgeFetchStub({ sourceResponse: redirectResponse(location) });
    await runRefreshWithFetch(handler);
    assert.strictEqual(getRefreshStatus().steps.anibridge.ok, false, location);
    assert.ok(!calls.some((call) => call.url === location), `fetched ${location}`);
  }
});

test('AniBridge refresh refuses any source except the pinned v3 asset before fetching it', async () => {
  const rejected = [
    'https://example.test/mappings.min.json',
    'http://github.com/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json',
    'https://github.com.evil.example/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json',
    'https://github.com/anibridge/anibridge-mappings/releases/download/v4/mappings.min.json',
    'https://github.com/anibridge/anibridge-mappings/releases/download/v9/mappings.min.json',
  ];
  for (const assetUrl of rejected) {
    const { handler, calls } = anibridgeFetchStub({ assetUrl });
    await runRefreshWithFetch(handler);
    assert.strictEqual(getRefreshStatus().steps.anibridge.ok, false, assetUrl);
    assert.ok(!calls.some((call) => call.url === assetUrl), `fetched ${assetUrl}`);
    assert.ok(!calls.some((call) => call.redirect === 'manual'), 'no hop is attempted');
  }
});

test('Otaku mappings use a unique temp database and remove only it', async () => {
  const written = [];
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = function patchedWrite(file, ...rest) {
    const name = String(file);
    if (name.startsWith(dataDir) && name.includes('.otaku-tmp')) written.push(name);
    return originalWrite.call(this, file, ...rest);
  };
  try {
    const { handler } = anibridgeFetchStub();
    await runRefreshWithFetch(handler);
  } finally {
    fs.writeFileSync = originalWrite;
  }
  assert.strictEqual(written.length, 1);
  assert.notStrictEqual(written[0], path.join(dataDir, '.otaku-tmp.db'));
  assert.match(path.basename(written[0]), /^\.otaku-tmp\.\d+\.\d+\.\d+\.db$/);
  assert.ok(!fs.existsSync(written[0]), 'the per-run temp database is removed');
});
