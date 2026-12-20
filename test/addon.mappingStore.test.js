const assert = require('node:assert');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const mappingStore = require('../src/addon/mappingStore');

// Each test owns a fresh in-memory handle: no DATA_DIR writes, no DB_PATH env.
function newDb() {
  const db = new DatabaseSync(':memory:');
  mappingStore.ensureSchema(db);
  return db;
}

// Deliberately non-canonical input, mirroring what refresh.js may persist:
// ranges out of order, owner arrays unsorted, and ownership that has no
// episode row (tvdb 700 / tmdb 3000 -> MAL 400).
const episodeIndexFixture = {
  '100': {
    tmdbId: 1000,
    tvdbId: 500,
    ranges: [
      { s: 2, a: 13, b: 24, o: 12 },
      { s: 1, a: 1, b: 12, o: 0 },
    ],
  },
  '200': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 6, o: 0 }] },
  '300': { tmdbId: 2000, tvdbId: 600, ranges: [{ s: 1, a: 5, b: 10, o: -4 }] },
};
const idIndexFixture = {
  byTvdbId: { '500': [100], '600': [400, 300], '650': [300], '700': [400] },
  byTmdbId: { '1000': [200, 100], '2000': [300], '3000': [400] },
};

const canonicalEpisodeIndex = {
  '100': {
    tmdbId: 1000,
    tvdbId: 500,
    ranges: [
      { s: 1, a: 1, b: 12, o: 0 },
      { s: 2, a: 13, b: 24, o: 12 },
    ],
  },
  '200': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 6, o: 0 }] },
  '300': { tmdbId: 2000, tvdbId: 600, ranges: [{ s: 1, a: 5, b: 10, o: -4 }] },
};
const canonicalIdIndex = {
  byTvdbId: { '500': [100], '600': [300, 400], '650': [300], '700': [400] },
  byTmdbId: { '1000': [100, 200], '2000': [300], '3000': [400] },
};

test('ensureSchema is idempotent and starts with empty views', () => {
  const db = newDb();
  mappingStore.ensureSchema(db); // second call must not throw
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const name of ['map_episodes', 'map_ids', 'map_sources']) assert.ok(tables.includes(name), name);
  assert.deepStrictEqual(mappingStore.status(db), { sources: 0, ids: 0, episodes: 0 });
  assert.deepStrictEqual(mappingStore.toEpisodeIndexView(db), {});
  assert.deepStrictEqual(mappingStore.toIdIndexView(db), { byTvdbId: {}, byTmdbId: {} });
  db.close();
});

test('importLegacy is idempotent and records the source row', () => {
  const db = newDb();
  const options = { revision: 'legacy-1', now: 1234 };
  const first = mappingStore.importLegacy(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    options
  );
  assert.deepStrictEqual(first, { edges: 9, episodes: 4 });
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 9, episodes: 4 });
  const viewsAfterFirst = {
    episodeIndex: mappingStore.toEpisodeIndexView(db),
    idIndex: mappingStore.toIdIndexView(db),
  };

  // Same payload again: no duplicate rows, same views, one source row.
  const second = mappingStore.importLegacy(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    options
  );
  assert.deepStrictEqual(second, first);
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 9, episodes: 4 });
  assert.deepStrictEqual(mappingStore.toEpisodeIndexView(db), viewsAfterFirst.episodeIndex);
  assert.deepStrictEqual(mappingStore.toIdIndexView(db), viewsAfterFirst.idIndex);

  const sourceRow = db.prepare('SELECT source, revision, fetched_at, ok, error_code FROM map_sources').get();
  assert.deepStrictEqual(
    { ...sourceRow },
    { source: 'legacy-import', revision: 'legacy-1', fetched_at: 1234, ok: 1, error_code: null }
  );
  db.close();
});

test('views round-trip the legacy JSON shapes canonically', () => {
  const db = newDb();
  mappingStore.importLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture });
  const episodeView = mappingStore.toEpisodeIndexView(db);
  const idView = mappingStore.toIdIndexView(db);
  assert.deepStrictEqual(episodeView, canonicalEpisodeIndex);
  assert.deepStrictEqual(idView, canonicalIdIndex);
  db.close();
});

test('tvdb/tmdb-only ownership stays in the id view and out of the episode view', () => {
  const db = newDb();
  mappingStore.importLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture });
  const episodeView = mappingStore.toEpisodeIndexView(db);
  const idView = mappingStore.toIdIndexView(db);
  // MAL 400 has ownership edges but no episode row.
  assert.strictEqual(episodeView['400'], undefined);
  assert.deepStrictEqual(idView.byTvdbId['700'], [400]);
  assert.deepStrictEqual(idView.byTmdbId['3000'], [400]);
  db.close();
});

test('reverse ambiguity is preserved in the id view', () => {
  const db = newDb();
  mappingStore.importLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture });
  const idView = mappingStore.toIdIndexView(db);
  // Two MAL entries own TMDB 1000, and TVDB 600 is shared too: never pick one.
  assert.deepStrictEqual(idView.byTmdbId['1000'], [100, 200]);
  assert.deepStrictEqual(idView.byTvdbId['600'], [300, 400]);
  db.close();
});

test('overlapping ranges are stored as separate rows', () => {
  const db = newDb();
  mappingStore.importLegacy(db, { episodeIndex: episodeIndexFixture });
  const rows = db
    .prepare('SELECT mal_id, tmdb_show, tmdb_season, src_from, src_to, "offset" FROM map_episodes WHERE tmdb_show = 1000 ORDER BY mal_id, src_from')
    .all()
    .map((row) => ({ ...row }));
  assert.deepStrictEqual(rows, [
    { mal_id: 100, tmdb_show: 1000, tmdb_season: 1, src_from: 1, src_to: 12, offset: 0 },
    { mal_id: 100, tmdb_show: 1000, tmdb_season: 2, src_from: 13, src_to: 24, offset: 12 },
    { mal_id: 200, tmdb_show: 1000, tmdb_season: 1, src_from: 1, src_to: 6, offset: 0 },
  ]);
  db.close();
});

test('a malformed entry mid-fixture throws and leaves the store unchanged', () => {
  const db = newDb();
  const malformed = {
    episodeIndex: {
      '10': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] },
      '20': {
        tmdbId: 1000,
        tvdbId: null,
        ranges: [
          { s: 1, a: 1, b: 2, o: 0 },
          { s: 1, a: 3, b: 'not-a-number', o: 0 },
        ],
      },
    },
  };
  assert.throws(() => mappingStore.importLegacy(db, malformed), /mapping import: invalid episode range end/);
  assert.deepStrictEqual(mappingStore.status(db), { sources: 0, ids: 0, episodes: 0 });
  assert.deepStrictEqual(mappingStore.toEpisodeIndexView(db), {});
  db.close();
});

test('a SQL failure inside the transaction rolls back every row', () => {
  const db = newDb();
  db.exec(
    "CREATE TRIGGER fail_episode BEFORE INSERT ON map_episodes WHEN NEW.mal_id = 999 BEGIN SELECT RAISE(ABORT, 'boom'); END"
  );
  const payload = {
    episodeIndex: {
      '10': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] },
      '999': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] },
    },
  };
  assert.throws(() => mappingStore.importLegacy(db, payload), /boom/);
  // The MAL 10 edge and episode were inserted before the trigger fired.
  assert.deepStrictEqual(mappingStore.status(db), { sources: 0, ids: 0, episodes: 0 });
  db.exec('DROP TRIGGER fail_episode');
  mappingStore.importLegacy(db, {
    episodeIndex: { '10': { tmdbId: 1000, tvdbId: null, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] } },
  });
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 1, episodes: 1 });
  db.close();
});

test('tvdbId and tmdbId picks are deterministic when a MAL has several edges', () => {
  const db = newDb();
  mappingStore.importLegacy(db, {
    episodeIndex: { '50': { tmdbId: 2000, tvdbId: 900, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] } },
  });
  mappingStore.importLegacy(db, {
    episodeIndex: { '50': { tmdbId: 1000, tvdbId: 800, ranges: [{ s: 1, a: 5, b: 6, o: 0 }] } },
  });
  const entry = mappingStore.toEpisodeIndexView(db)['50'];
  assert.strictEqual(entry.tmdbId, 1000); // smallest tmdb_show
  assert.strictEqual(entry.tvdbId, 800); // smallest tvdb external id
  assert.deepStrictEqual(entry.ranges, [
    { s: 1, a: 1, b: 2, o: 0 },
    { s: 1, a: 5, b: 6, o: 0 },
  ]);
  db.close();
});

test('hasLegacyImport and hasStoreData distinguish store contents', () => {
  const db = newDb();
  assert.strictEqual(mappingStore.hasLegacyImport(db), false);
  assert.strictEqual(mappingStore.hasStoreData(db), false);
  db.prepare('INSERT INTO map_ids (kind, external_id, mal_id, source) VALUES (?, ?, ?, ?)').run(
    'tmdb',
    '42',
    7,
    'anibridge'
  );
  assert.strictEqual(mappingStore.hasStoreData(db), true);
  assert.strictEqual(mappingStore.hasLegacyImport(db), false);
  mappingStore.importLegacy(db, { idIndex: { byTvdbId: { '5': [7] } } });
  assert.strictEqual(mappingStore.hasLegacyImport(db), true);
  db.close();
});

test('legacyFingerprint ignores key order and owner-array order but keeps range order', () => {
  const ranges = [
    { s: 2, a: 13, b: 24, o: 12 },
    { s: 1, a: 1, b: 12, o: 0 },
  ];
  const a = mappingStore.legacyFingerprint(
    { '1': { tmdbId: 20, tvdbId: 10, ranges } },
    { byTvdbId: { '10': [1] }, byTmdbId: { '20': [1] } }
  );
  const reordered = mappingStore.legacyFingerprint(
    { '1': { ranges, tvdbId: 10, tmdbId: 20 } },
    { byTmdbId: { '20': [1] }, byTvdbId: { '10': [1] } }
  );
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.strictEqual(a, reordered);

  // Owner lists are sets: [200, 100] and [100, 200] describe the same index.
  assert.strictEqual(
    mappingStore.legacyFingerprint({}, { byTmdbId: { '1000': [200, 100] } }),
    mappingStore.legacyFingerprint({}, { byTmdbId: { '1000': [100, 200] } })
  );

  // Episode ranges keep their given order (refresh.js emits them sorted).
  const reversed = mappingStore.legacyFingerprint(
    { '1': { tmdbId: 20, tvdbId: 10, ranges: [...ranges].reverse() } },
    { byTvdbId: { '10': [1] }, byTmdbId: { '20': [1] } }
  );
  assert.notStrictEqual(a, reversed);
});

test('syncLegacy imports once and no-ops for the same fingerprint', () => {
  const db = newDb();
  const payload = { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture };
  const first = mappingStore.syncLegacy(db, payload, { now: 111 });
  assert.strictEqual(first.imported, true);
  assert.deepStrictEqual(first.views.episodeIndex, canonicalEpisodeIndex);
  assert.deepStrictEqual(first.views.idIndex, canonicalIdIndex);

  const sourceAfterFirst = {
    ...db.prepare('SELECT revision, fetched_at FROM map_sources WHERE source = ?').get('legacy-import'),
  };
  assert.strictEqual(sourceAfterFirst.revision, mappingStore.legacyFingerprint(episodeIndexFixture, idIndexFixture));
  assert.strictEqual(sourceAfterFirst.fetched_at, 111);

  // Same payload: no transaction and now() is never consulted.
  const second = mappingStore.syncLegacy(db, payload, { now: 222 });
  assert.strictEqual(second.imported, false);
  assert.deepStrictEqual(second.views.episodeIndex, first.views.episodeIndex);
  assert.deepStrictEqual(second.views.idIndex, first.views.idIndex);
  const sourceAfterSecond = {
    ...db.prepare('SELECT revision, fetched_at FROM map_sources WHERE source = ?').get('legacy-import'),
  };
  assert.deepStrictEqual(sourceAfterSecond, sourceAfterFirst);
  db.close();
});

test('syncLegacy replaces stale rows when the payload changes', () => {
  const db = newDb();
  mappingStore.syncLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture }, { now: 1 });
  const replacementEpisodeIndex = {
    '100': { tmdbId: 1000, tvdbId: 500, ranges: [{ s: 1, a: 1, b: 6, o: 0 }] },
  };
  const replacementIdIndex = { byTvdbId: { '500': [100] }, byTmdbId: { '1000': [100] } };
  const result = mappingStore.syncLegacy(
    db,
    { episodeIndex: replacementEpisodeIndex, idIndex: replacementIdIndex },
    { now: 2 }
  );
  assert.strictEqual(result.imported, true);
  assert.deepStrictEqual(result.views.episodeIndex, replacementEpisodeIndex);
  assert.deepStrictEqual(result.views.idIndex, replacementIdIndex);
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 2, episodes: 1 });
  // Rows only the old payload owned are gone.
  assert.strictEqual(result.views.idIndex.byTmdbId['3000'], undefined);
  assert.strictEqual(result.views.idIndex.byTvdbId['700'], undefined);
  assert.strictEqual(mappingStore.toEpisodeIndexView(db)['300'], undefined);
  const sourceRow = {
    ...db.prepare('SELECT revision, fetched_at FROM map_sources WHERE source = ?').get('legacy-import'),
  };
  assert.strictEqual(sourceRow.revision, mappingStore.legacyFingerprint(replacementEpisodeIndex, replacementIdIndex));
  assert.strictEqual(sourceRow.fetched_at, 2);
  db.close();
});

test('syncLegacy never wipes the store on an empty payload', () => {
  const db = newDb();
  mappingStore.syncLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture }, { now: 1 });
  const kept = mappingStore.syncLegacy(db, {}, { now: 2 });
  assert.strictEqual(kept.imported, false);
  assert.deepStrictEqual(kept.views.episodeIndex, canonicalEpisodeIndex);
  assert.deepStrictEqual(kept.views.idIndex, canonicalIdIndex);
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 9, episodes: 4 });

  const emptyDb = newDb();
  assert.deepStrictEqual(mappingStore.syncLegacy(emptyDb, {}), { views: null, imported: false });
  emptyDb.close();
  db.close();
});

test('syncLegacy keeps the prior store on a malformed payload', () => {
  const db = newDb();
  mappingStore.syncLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture }, { now: 1 });
  assert.throws(
    () =>
      mappingStore.syncLegacy(db, {
        episodeIndex: { '1': { tmdbId: 1, ranges: [{ s: 1, a: 1, b: 'x', o: 0 }] } },
      }),
    /mapping import: invalid episode range end/
  );
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 9, episodes: 4 });
  assert.deepStrictEqual(mappingStore.toEpisodeIndexView(db), canonicalEpisodeIndex);
  db.close();
});

test('syncLegacy rolls the replace back on a SQL failure', () => {
  const db = newDb();
  mappingStore.syncLegacy(db, { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture }, { now: 1 });
  db.exec(
    "CREATE TRIGGER fail_sync BEFORE INSERT ON map_episodes WHEN NEW.mal_id = 999 BEGIN SELECT RAISE(ABORT, 'sync-boom'); END"
  );
  assert.throws(
    () =>
      mappingStore.syncLegacy(
        db,
        { episodeIndex: { '999': { tmdbId: 1000, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] } } },
        { now: 2 }
      ),
    /sync-boom/
  );
  // The DELETEs were rolled back together with the failed inserts.
  assert.deepStrictEqual(mappingStore.status(db), { sources: 1, ids: 9, episodes: 4 });
  assert.deepStrictEqual(mappingStore.toEpisodeIndexView(db), canonicalEpisodeIndex);
  db.close();
});

test('replaceAnibridge atomically replaces rows, tracks revision, and syncs legacy fingerprint', () => {
  const db = newDb();
  assert.strictEqual(mappingStore.getSourceRevision(db, 'anibridge'), null);

  const first = mappingStore.replaceAnibridge(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    { revision: 12345, now: 100 }
  );
  assert.deepStrictEqual(first, { replaced: true, edges: 9, episodes: 4 });
  assert.strictEqual(mappingStore.getSourceRevision(db, 'anibridge'), '12345');

  // Next boot's syncLegacy sees the same fingerprint and skips re-importing.
  const synced = mappingStore.syncLegacy(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    { now: 200 }
  );
  assert.strictEqual(synced.imported, false);
  assert.deepStrictEqual(synced.views.episodeIndex, canonicalEpisodeIndex);
  assert.deepStrictEqual(synced.views.idIndex, canonicalIdIndex);

  // Empty payload never wipes existing rows.
  const empty = mappingStore.replaceAnibridge(db, {}, { revision: 99999, now: 300 });
  assert.deepStrictEqual(empty, { replaced: false, edges: 0, episodes: 0 });
  assert.strictEqual(mappingStore.getSourceRevision(db, 'anibridge'), '12345');
  assert.deepStrictEqual(mappingStore.status(db), { sources: 2, ids: 9, episodes: 4 });
  db.close();
});

test('replaceAnibridge preserves non-anibridge sources and rolls back on SQL failure', () => {
  const db = newDb();
  db.prepare("INSERT INTO map_ids (kind, external_id, mal_id, source) VALUES ('tvdb', '888', 888, 'manual')").run();
  mappingStore.replaceAnibridge(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    { revision: 'rev-1', now: 1 }
  );
  db.exec(
    "CREATE TRIGGER fail_replace BEFORE INSERT ON map_episodes WHEN NEW.mal_id = 777 BEGIN SELECT RAISE(ABORT, 'replace-boom'); END"
  );
  assert.throws(
    () =>
      mappingStore.replaceAnibridge(
        db,
        { episodeIndex: { '777': { tmdbId: 1000, ranges: [{ s: 1, a: 1, b: 2, o: 0 }] } } },
        { revision: 'rev-2', now: 2 }
      ),
    /replace-boom/
  );
  assert.strictEqual(mappingStore.getSourceRevision(db, 'anibridge'), 'rev-1');
  const manual = db
    .prepare("SELECT mal_id FROM map_ids WHERE kind = 'tvdb' AND external_id = '888' AND source = 'manual'")
    .get();
  assert.deepStrictEqual({ ...manual }, { mal_id: 888 });
  db.close();
});

test('lookupIds and lookupEpisodes return canonical store-backed results', () => {
  const db = newDb();
  mappingStore.replaceAnibridge(
    db,
    { episodeIndex: episodeIndexFixture, idIndex: idIndexFixture },
    { revision: 'rev-lookup', now: 1 }
  );
  assert.deepStrictEqual(mappingStore.lookupIds(db, 'tvdb', 600), [300, 400]);
  assert.deepStrictEqual(mappingStore.lookupIds(db, 'tvdb', '700'), [400]);
  assert.deepStrictEqual(mappingStore.lookupIds(db, 'tmdb', 99999), []);
  assert.deepStrictEqual(mappingStore.lookupEpisodes(db, 100), canonicalEpisodeIndex['100']);
  assert.strictEqual(mappingStore.lookupEpisodes(db, 400), null);
  assert.strictEqual(mappingStore.lookupEpisodes(db, 'not-a-number'), null);
  db.close();
});
