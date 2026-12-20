'use strict';

// Account catalogs: capability-URL privacy, SFW enforcement, usable ids,
// stable deep-skip pagination and the bounded list + enrichment budget.
// The session module and the account store are stubbed at their exported
// functions, and the Yomi /v4 upstream is a mocked global fetch, so nothing
// here touches the network or a real database.
process['env'].DB_PATH = ':memory:';
process['env'].ANIME_META_REFRESH_DISABLED = 'true';
process['env'].YOMI_BASE_URL = 'http://yomi.test/v4';
// Read at require time: a short budget keeps the deadline tests fast while
// still exercising the same mechanism as the 4s production default.
process['env'].ACCOUNT_CATALOG_DEADLINE_MS = '800';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Owned unique data dir: state reads it once at require time. Removed even
// when the run fails before an after() hook could run.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-account-bounds-'));
process['env'].ANIME_META_DATA_DIR = dataDir;
process.on('exit', () => {
  if (!path.basename(dataDir).startsWith('yomi-account-bounds-')) return;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const accounts = require('../src/accounts');
const session = require('../src/linking/session');
const { handleCatalog } = require('../src/addon/router');
const { getJson } = require('../src/addon/apiClient');

const HANDLE = `ya_${'A'.repeat(24)}`;
const DEADLINE_MS = 800;
const SLACK_MS = 500;
const CATALOG_ID = 'yomi-acct-watching';

function withAccounts(getImpl, run) {
  const original = accounts.get;
  accounts.get = getImpl;
  return Promise.resolve()
    .then(run)
    .finally(() => { accounts.get = original; });
}

function withSession(fetchImpl, run) {
  const original = session.fetchLinkedList;
  session.fetchLinkedList = fetchImpl;
  return Promise.resolve()
    .then(run)
    .finally(() => { session.fetchLinkedList = original; });
}

function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, at: Date.now(), init });
    return handler(url, init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

async function withFetch(handler, run) {
  const mocked = mockFetch(handler);
  try {
    return await run(mocked);
  } finally {
    mocked.restore();
  }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fullRecord(malId, rating, title) {
  return jsonResponse(200, {
    data: { mal_id: malId, title: title || `Show ${malId}`, type: 'TV', episodes: 1, rating },
  });
}

function createRes() {
  const headers = {};
  return {
    headers,
    statusCode: null,
    body: null,
    set(name, value) { headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function catalog(id, preferences, extraSegment) {
  const res = createRes();
  await handleCatalog(res, 'series', id, extraSegment || null, {}, preferences);
  return res;
}

function assertPrivate(res) {
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.ok(Array.isArray(res.body.metas), JSON.stringify(res.body));
}

test('every account catalog answer is private, no-store - empty and failed too', async () => {
  // No handle: the provider is never called, the answer is still private.
  let listCalls = 0;
  await withSession(async () => { listCalls += 1; return []; }, async () => {
    const res = await catalog(CATALOG_ID, {});
    assertPrivate(res);
    assert.deepEqual(res.body.metas, []);
  });
  assert.equal(listCalls, 0);

  // Unknown or not-yet-linked account.
  for (const record of [null, { status: 'pending' }, { status: 'expired' }]) {
    await withAccounts(() => record, async () => {
      assertPrivate(await catalog(CATALOG_ID, { account: HANDLE }));
    });
  }

  await withAccounts(() => ({ status: 'linked' }), async () => {
    // The provider list call throws.
    await withSession(async () => { throw new Error('provider down'); }, async () => {
      const res = await catalog(CATALOG_ID, { account: HANDLE });
      assertPrivate(res);
      assert.deepEqual(res.body.metas, []);
    });
    // The list call outlives the deadline.
    await withSession(() => new Promise(() => {}), async () => {
      const res = await catalog(CATALOG_ID, { account: HANDLE });
      assertPrivate(res);
      assert.deepEqual(res.body.metas, []);
    });
    // An empty list.
    await withSession(async () => [], async () => {
      const res = await catalog(CATALOG_ID, { account: HANDLE });
      assertPrivate(res);
      assert.deepEqual(res.body.metas, []);
    });
    // A successful row.
    await withFetch(() => fullRecord(1, 'PG-13 - Teens 13 or older'), async () => {
      await withSession(async () => [{ malId: 1 }], async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        assert.deepEqual(res.body.metas.map((meta) => meta.id), ['mal:1']);
      });
    });
  });
});

test('the list call shares the request deadline and is aborted with it', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    let received = null;
    const started = Date.now();
    await withSession(
      (options) => new Promise((resolve, reject) => {
        received = options;
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        assert.deepEqual(res.body.metas, []);
      }
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < DEADLINE_MS + SLACK_MS, `bounded by the deadline, took ${elapsed}ms`);
    assert.equal(received.handle, HANDLE);
    assert.equal(received.status, 'watching');
    assert.ok(received.signal instanceof AbortSignal);
    assert.equal(received.signal.aborted, true, 'the deadline aborted the list call');
  });
});

test('a handle revoked while the list loads answers empty and starts no enrichment', async () => {
  let linked = true;
  await withAccounts(() => (linked ? { status: 'linked' } : null), async () => {
    await withFetch(() => fullRecord(1, 'PG-13 - Teens 13 or older'), async (mocked) => {
      await withSession(async () => {
        linked = false;
        return [{ malId: 1 }];
      }, async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        assert.deepEqual(res.body.metas, []);
      });
      assert.equal(mocked.calls.length, 0, 'no /full work after revocation');
    });
  });
});

test('a handle revoked during enrichment answers empty', async () => {
  let linked = true;
  await withAccounts(() => (linked ? { status: 'linked' } : null), async () => {
    await withFetch(() => {
      linked = false;
      return fullRecord(7, 'PG-13 - Teens 13 or older');
    }, async () => {
      await withSession(async () => [{ malId: 7 }], async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        assert.deepEqual(res.body.metas, []);
      });
    });
  });
});

test('SFW keeps only recognized non-Rx ratings', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    const items = [
      { malId: 1, title: 'Safe' },
      { malId: 2, title: 'Explicit' },
      { kitsuId: 9, title: 'Kitsu only' },
      { malId: 3, title: 'No record' },
      { malId: 4, title: 'Null rating' },
      { malId: 5, title: 'Empty rating' },
      { malId: 6, title: 'Unknown rating' },
      { malId: 7, title: 'All ages' },
      { malId: 8, title: 'Mild nudity' },
      { malId: 9, title: 'Restricted' },
    ];
    await withFetch((url) => {
      if (url.endsWith('/anime/1/full')) return fullRecord(1, 'PG-13 - Teens 13 or older', 'Safe');
      if (url.endsWith('/anime/2/full')) return fullRecord(2, 'Rx - Hentai', 'Explicit');
      if (url.endsWith('/anime/4/full')) return fullRecord(4, null, 'Null rating');
      if (url.endsWith('/anime/5/full')) return fullRecord(5, '', 'Empty rating');
      if (url.endsWith('/anime/6/full')) return fullRecord(6, 'Unrated', 'Unknown rating');
      if (url.endsWith('/anime/7/full')) return fullRecord(7, 'G - All Ages', 'All ages');
      if (url.endsWith('/anime/8/full')) return fullRecord(8, 'R+ - Mild Nudity', 'Mild nudity');
      if (url.endsWith('/anime/9/full')) return fullRecord(9, 'R - 17+ (violence & profanity)', 'Restricted');
      return jsonResponse(404, { error: 'not found' });
    }, async () => {
      await withSession(async () => items, async () => {
        const all = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(all);
        assert.deepEqual(all.body.metas.map((meta) => meta.id), [
          'mal:1', 'mal:2', 'kitsu:9', 'mal:3', 'mal:4', 'mal:5', 'mal:6', 'mal:7', 'mal:8', 'mal:9',
        ]);
        const sfw = await catalog(CATALOG_ID, { account: HANDLE, sfw: true });
        assertPrivate(sfw);
        // Explicit (Rx), missing, empty and unknown ratings cannot prove
        // safety; recognized G/PG-13/R/R+ ratings pass.
        assert.deepEqual(sfw.body.metas.map((meta) => meta.id), ['mal:1', 'mal:7', 'mal:8', 'mal:9']);
      });
    });
  });
});

test('only well-formed ids become rows; title-only entries keep a display card', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    const items = [
      { malId: 'abc', anilistId: -1, kitsuId: 1.5, imdbId: 'javascript:alert(1)', title: 'Junk' },
      { malId: 5, anilistId: 6, kitsuId: 7, imdbId: 'tt0088247', title: 'Multi' },
      { imdbId: 'tt0133093', title: 'Imdb only' },
      { kitsuId: 42, title: 'Kitsu only' },
      { anilistId: 55, title: 'AniList only' },
      { title: 'Title only' },
      { title: '' },
      null,
    ];
    await withFetch(() => jsonResponse(404, { error: 'not found' }), async () => {
      await withSession(async () => items, async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        const ids = res.body.metas.map((meta) => meta.id);
        assert.match(ids[0], /^yomi-acct:[A-Za-z0-9_-]{1,40}$/, 'invalid ids fall back to a safe synthetic id');
        assert.deepEqual(ids.slice(1, 5), ['mal:5', 'tt0133093', 'kitsu:42', 'anilist:55']);
        assert.match(ids[5], /^yomi-acct:[A-Za-z0-9_-]{1,40}$/);
        assert.equal(res.body.metas[5].name, 'Title only');
        assert.equal(res.body.metas.length, 6, 'an entry with neither id nor title is not a row');
        assert.equal(new Set(ids).size, ids.length, 'row ids are unique');
      });
    });
  });
});

test('a deep skip slices a stable sequence and enriches only that window', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    // A leading unusable entry must not shift the offsets of the rest.
    const items = [null, ...Array.from({ length: 80 }, (_, index) => ({ malId: index + 1, title: `Show ${index + 1}` }))];
    await withFetch((url) => {
      const malId = Number(/\/anime\/(\d+)\/full$/.exec(url)[1]);
      return fullRecord(malId, 'PG-13 - Teens 13 or older');
    }, async (mocked) => {
      await withSession(async () => items, async () => {
        const first = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=40');
        assertPrivate(first);
        assert.deepEqual(first.body.metas.map((meta) => meta.id), Array.from({ length: 25 }, (_, index) => `mal:${41 + index}`));
        const second = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=65');
        assertPrivate(second);
        assert.deepEqual(second.body.metas.map((meta) => meta.id), Array.from({ length: 15 }, (_, index) => `mal:${66 + index}`));
        const repeat = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=40');
        assert.deepEqual(repeat.body.metas.map((meta) => meta.id), first.body.metas.map((meta) => meta.id));
        // Deep pages past the old 120-entry scan cap still work: the window is
        // sliced from the deterministic card list, not from enriched previews.
        const deep = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=75');
        assert.deepEqual(deep.body.metas.map((meta) => meta.id), Array.from({ length: 5 }, (_, index) => `mal:${76 + index}`));
        const past = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=80');
        assert.deepEqual(past.body.metas, []);
        const callsBefore = mocked.calls.length;
        const farPast = await catalog(CATALOG_ID, { account: HANDLE }, 'skip=200');
        assert.deepEqual(farPast.body.metas, []);
        assert.equal(mocked.calls.length, callsBefore, 'a skip past the list end starts no upstream work');
        assert.equal(mocked.calls.length, 25 + 15 + 25 + 5, 'only the four windows were enriched');
      });
    });
  });
});

test('enrichment runs with bounded concurrency', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    const items = Array.from({ length: 24 }, (_, index) => ({ malId: index + 1, title: `S${index + 1}` }));
    let active = 0;
    let peak = 0;
    await withFetch(async (url) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 20));
      active -= 1;
      const malId = Number(/\/anime\/(\d+)\/full$/.exec(url)[1]);
      return fullRecord(malId, 'PG-13 - Teens 13 or older');
    }, async () => {
      await withSession(async () => items, async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        assertPrivate(res);
        assert.equal(res.body.metas.length, 24);
        assert.ok(peak <= 4, `at most 4 calls in flight, saw ${peak}`);
        assert.ok(peak > 1, `work runs in parallel, saw ${peak}`);
      });
    });
  });
});

test('the total deadline bounds enrichment and keeps usable fallback rows', async () => {
  await withAccounts(() => ({ status: 'linked' }), async () => {
    const items = Array.from({ length: 25 }, (_, index) => ({ malId: index + 1, title: `S${index + 1}` }));
    const started = Date.now();
    await withFetch(() => new Promise(() => {}), async (mocked) => {
      await withSession(async () => items, async () => {
        const res = await catalog(CATALOG_ID, { account: HANDLE });
        const elapsed = Date.now() - started;
        assertPrivate(res);
        assert.ok(elapsed < DEADLINE_MS + SLACK_MS, `bounded by the deadline, took ${elapsed}ms`);
        assert.equal(res.body.metas.length, 25, 'unenriched rows keep their usable id card');
        assert.ok(res.body.metas.every((meta) => meta.id.startsWith('mal:')));
        assert.ok(mocked.calls.every((call) => call.at - started < DEADLINE_MS + 100), 'no /full starts after the deadline');
      });
    });
  });
});

test('an already-aborted deadline never starts a request', async () => {
  await withFetch(() => fullRecord(1, 'PG-13 - Teens 13 or older'), async (mocked) => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(getJson('/anime/1/full', { signal: controller.signal }), /timed out/);
    assert.equal(mocked.calls.length, 0);
  });
});
