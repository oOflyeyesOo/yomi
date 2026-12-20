// Linked-account list lifecycle: read-only list fetches on top of the accounts
// store, with a single-flight Trakt token refresh. Every HTTP call goes through
// a fake fetch, so nothing here touches the network.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

// Unique per run so parallel agents and repeated runs never share a database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-linking-session-'));
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = tmpDir;
process['env'].TRAKT_CLIENT_ID = 'trakt-client-id';
process['env'].SIMKL_CLIENT_ID = 'simkl-client-id';
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const accounts = require('../src/accounts');
const settings = require('../src/settings');
const lists = require('../src/linking/lists');
const providers = require('../src/linking/providers');
const { fetchLinkedList, SessionError } = require('../src/linking/session');

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const NOW = 1_000_000;
const now = () => NOW;
const TRAKT_TOKEN_URL = 'https://auth.trakt.tv/oauth/token';
const TRAKT_PLAN_URL = 'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    const result = await route(options);
    return {
      ok: result.ok !== false,
      status: result.status || 200,
      json: async () => result.body,
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const noNetwork = async (url) => {
  throw new Error(`no network expected: ${url}`);
};

function seedTrakt({ accessToken = 'access-1', refreshToken = 'refresh-1', expiresAt = 1, refreshExpiresAt = null } = {}) {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, {
    provider: 'trakt',
    accountId: 'acct-1',
    accessToken,
    refreshToken,
    expiresAt,
    refreshExpiresAt,
  });
  return handle;
}

function tokenRoute(
  response,
  {
    clientId = 'trakt-client-id',
    clientSecret = null,
    refreshToken = 'refresh-1',
    redirectUri = 'urn:ietf:wg:oauth:2.0:oob',
  } = {}
) {
  return (options) => {
    assert.strictEqual(options.method, 'POST');
    assert.strictEqual(options.redirect, 'error');
    assert.strictEqual(options.headers['trakt-api-key'], clientId);
    assert.strictEqual(options.headers['trakt-api-version'], '2');
    assert.ok(options.signal instanceof AbortSignal, 'the refresh fetch carries an abort signal');
    const expected = {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      redirect_uri: redirectUri,
    };
    if (clientSecret) expected.client_secret = clientSecret;
    assert.deepStrictEqual(JSON.parse(options.body), expected);
    return response;
  };
}

function listRoute(entries, authorization) {
  return (options) => {
    if (authorization) assert.strictEqual(options.headers.authorization, authorization);
    return { body: entries };
  };
}

test('a pending account is rejected before any provider call', async () => {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl: noNetwork, now }),
    (err) => err instanceof SessionError && err.code === 'account_not_linked'
  );
});

test('forwards provider, token, status and signal to the list fetcher', async () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'anilist-token' });
  const controller = new AbortController();
  const seen = [];
  const original = lists.fetchAccountList;
  lists.fetchAccountList = async (input) => {
    seen.push(input);
    return [{ title: 'entry' }];
  };
  try {
    const result = await fetchLinkedList({ handle, status: 'watching', signal: controller.signal, now });
    assert.deepStrictEqual(result, [{ title: 'entry' }]);
  } finally {
    lists.fetchAccountList = original;
  }
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].provider, 'anilist');
  assert.strictEqual(seen[0].accessToken, 'anilist-token');
  assert.strictEqual(seen[0].status, 'watching');
  assert.strictEqual(seen[0].signal, controller.signal);
});

test('anilist entries flow through the real list fetcher', async () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  accounts.upsertLinked(handle, { provider: 'anilist', accountId: '21', accessToken: 'anilist-token' });
  const fetchImpl = fakeFetch({
    'https://graphql.anilist.co': () => ({
      body: {
        data: {
          MediaListCollection: {
            lists: [
              { entries: [{ progress: 2, media: { id: 21, title: { romaji: 'One Piece' }, episodes: 12 } }] },
            ],
          },
        },
      },
    }),
  });
  const entries = await fetchLinkedList({ handle, status: 'watching', fetchImpl, now });
  assert.deepStrictEqual(entries, [
    { anilistId: 21, title: 'One Piece', progress: 2, total: 12, status: 'watching' },
  ]);
});

test('an expired trakt token refreshes first and stores the rotated tokens', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: tokenRoute(
      { body: { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer', expires_in: 3600 } },
      { refreshToken: 'old-refresh' }
    ),
    [TRAKT_PLAN_URL]: listRoute([{ title: 'Entry' }], 'Bearer new-access'),
  });

  const entries = await fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  assert.deepStrictEqual(entries, [{ title: 'Entry', status: 'plan' }]);

  const stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.accessToken, 'new-access');
  assert.strictEqual(stored.refreshToken, 'new-refresh');
  assert.strictEqual(stored.expiresAt, NOW + 3600 * 1000);
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_TOKEN_URL).length, 1);
  assert.ok(!JSON.stringify(accounts.get(handle)).includes('new-access'), 'tokens stay out of safe records');
});

test('a refresh response without a refresh token keeps the stored one', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'keep-refresh', expiresAt: 1 });
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: tokenRoute({ body: { access_token: 'new-access', expires_in: 60 } }, {
      refreshToken: 'keep-refresh',
    }),
    [TRAKT_PLAN_URL]: listRoute([], 'Bearer new-access'),
  });

  await fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  const stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.accessToken, 'new-access');
  assert.strictEqual(stored.refreshToken, 'keep-refresh');
});

test('a 401 on the list call refreshes once and retries once', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: NOW + 1000 });
  let listCalls = 0;
  const fetchImpl = fakeFetch({
    [TRAKT_PLAN_URL]: (options) => {
      listCalls += 1;
      if (listCalls === 1) {
        assert.strictEqual(options.headers.authorization, 'Bearer old-access');
        return { ok: false, status: 401, body: { error: 'invalid_token' } };
      }
      assert.strictEqual(options.headers.authorization, 'Bearer new-access');
      return { body: [{ title: 'Retried' }] };
    },
    [TRAKT_TOKEN_URL]: tokenRoute(
      { body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } },
      { refreshToken: 'old-refresh' }
    ),
  });

  assert.deepStrictEqual(await fetchLinkedList({ handle, status: 'plan', fetchImpl, now }), [{ title: 'Retried', status: 'plan' }]);
  assert.strictEqual(listCalls, 2);
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_TOKEN_URL).length, 1);
});

test('concurrent requests share one refresh', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const started = deferred();
  const response = deferred();
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: async () => {
      started.resolve();
      return response.promise;
    },
    [TRAKT_PLAN_URL]: (options) => ({ body: [{ title: options.headers.authorization }] }),
  });

  const first = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  const second = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  await started.promise;
  response.resolve({ body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } });

  const [one, two] = await Promise.all([first, second]);
  assert.deepStrictEqual(one, [{ title: 'Bearer new-access', status: 'plan' }]);
  assert.deepStrictEqual(two, one);
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_TOKEN_URL).length, 1);
});

test('a late refresh never overwrites newer rotated tokens', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const started = deferred();
  const response = deferred();
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: async () => {
      started.resolve();
      return response.promise;
    },
    [TRAKT_PLAN_URL]: (options) => ({ body: [{ title: options.headers.authorization }] }),
  });

  const pending = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  await started.promise;
  // Another process/request rotated the tokens while our refresh was in flight.
  accounts.updateTokens(handle, { accessToken: 'newer-access', refreshToken: 'newer-refresh', expiresAt: NOW + 1000 });
  response.resolve({ body: { access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 60 } });

  assert.deepStrictEqual(await pending, [{ title: 'Bearer newer-access', status: 'plan' }]);
  const stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.accessToken, 'newer-access');
  assert.strictEqual(stored.refreshToken, 'newer-refresh');
});

test('a definitive invalid grant expires the account with a fixed error', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: () => ({
      ok: false,
      status: 401,
      body: { error: 'invalid_grant', error_description: 'refresh old-refresh is revoked' },
    }),
  });

  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
    (err) =>
      err instanceof SessionError &&
      err.code === 'account_expired' &&
      !err.message.includes('old-refresh') &&
      !err.message.includes('revoked')
  );
  const record = accounts.get(handle);
  assert.strictEqual(record.status, 'expired');
  assert.deepStrictEqual(record.meta, { error: 'expired' });
});

test('invalid grant from a stale token does not expire a freshly rotated account', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const started = deferred();
  const response = deferred();
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: async () => {
      started.resolve();
      return response.promise;
    },
    [TRAKT_PLAN_URL]: (options) => ({ body: [{ title: options.headers.authorization }] }),
  });

  const pending = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  await started.promise;
  accounts.updateTokens(handle, { accessToken: 'newer-access', refreshToken: 'newer-refresh', expiresAt: NOW + 1000 });
  response.resolve({ ok: false, status: 401, body: { error: 'invalid_grant' } });

  assert.deepStrictEqual(await pending, [{ title: 'Bearer newer-access', status: 'plan' }]);
  assert.strictEqual(accounts.get(handle).status, 'linked', 'the rotated account is not expired');
});

test('an expired token without a refresh token expires the account', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: null, expiresAt: 1 });
  const fetchImpl = fakeFetch({});
  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
    (err) => err instanceof SessionError && err.code === 'account_expired'
  );
  assert.strictEqual(accounts.get(handle).status, 'expired');
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('an expired refresh token expires without contacting the provider', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1, refreshExpiresAt: 1 });
  const fetchImpl = fakeFetch({});
  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
    (err) => err instanceof SessionError && err.code === 'account_expired'
  );
  assert.strictEqual(accounts.get(handle).status, 'expired');
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('transient refresh failures leave the account linked', async () => {
  const failures = [
    () => ({ ok: false, status: 503, body: {} }),
    () => ({ ok: false, status: 429, body: {} }),
    () => {
      throw new Error('socket hang up');
    },
  ];
  for (const failure of failures) {
    const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
    const fetchImpl = fakeFetch({ [TRAKT_TOKEN_URL]: failure });
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
      (err) => err instanceof SessionError && err.code === 'refresh_failed'
    );
    assert.strictEqual(accounts.get(handle).status, 'linked');
    assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_PLAN_URL).length, 0);
  }
});

test('a 401 after a successful refresh expires instead of looping', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: NOW + 1000 });
  let listCalls = 0;
  const fetchImpl = fakeFetch({
    [TRAKT_PLAN_URL]: () => {
      listCalls += 1;
      return { ok: false, status: 401, body: {} };
    },
    [TRAKT_TOKEN_URL]: tokenRoute(
      { body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } },
      { refreshToken: 'old-refresh' }
    ),
  });

  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
    (err) => err instanceof SessionError && err.code === 'account_expired'
  );
  assert.strictEqual(listCalls, 2);
  assert.strictEqual(accounts.get(handle).status, 'expired');
});

test('a definitive 401 expires anilist and simkl accounts without a refresh', async () => {
  const routes = {
    anilist: 'https://graphql.anilist.co',
    simkl: `https://api.simkl.com/sync/all-items/anime/watching?${providers.simklParams(process['env'].SIMKL_CLIENT_ID).toString()}`,
  };
  for (const [provider, url] of Object.entries(routes)) {
    const { handle } = accounts.createPending({ provider });
    accounts.upsertLinked(handle, { provider, accessToken: `${provider}-token` });
    const fetchImpl = fakeFetch({ [url]: () => ({ ok: false, status: 401, body: {} }) });
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'watching', fetchImpl, now }),
      (err) => err instanceof SessionError && err.code === 'account_expired'
    );
    assert.strictEqual(accounts.get(handle).status, 'expired');
    assert.strictEqual(fetchImpl.calls.length, 1);
  }
});

test('stored trakt client credentials win over the environment', async () => {
  settings.set('trakt:clientId', 'stored-id');
  settings.set('trakt:clientSecret', 'stored-secret');
  const handle = seedTrakt({ expiresAt: 1 });
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: tokenRoute(
      { body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } },
      { clientId: 'stored-id', clientSecret: 'stored-secret', refreshToken: 'refresh-1' }
    ),
    [TRAKT_PLAN_URL]: listRoute([], 'Bearer new-access'),
  });
  try {
    await fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  } finally {
    settings.remove('trakt:clientId');
    settings.remove('trakt:clientSecret');
  }
});

test('a refresh without a client id fails without expiring the account', async () => {
  const saved = process['env'].TRAKT_CLIENT_ID;
  delete process['env'].TRAKT_CLIENT_ID;
  try {
    const handle = seedTrakt({ expiresAt: 1 });
    const fetchImpl = fakeFetch({});
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
      (err) => err instanceof SessionError && err.code === 'missing_credentials'
    );
    assert.strictEqual(accounts.get(handle).status, 'linked');
    assert.strictEqual(fetchImpl.calls.length, 0);
  } finally {
    process['env'].TRAKT_CLIENT_ID = saved;
  }
});

test('a nonpersistent token write is rejected, not swallowed', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
  const original = accounts.updateTokens;
  accounts.updateTokens = () => {
    throw new accounts.AccountsError(
      'ACCOUNTS_NOT_PERSISTENT',
      'linked accounts require persistent database storage',
      503
    );
  };
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: tokenRoute(
      { body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } },
      { refreshToken: 'old-refresh' }
    ),
    [TRAKT_PLAN_URL]: listRoute([], 'Bearer new-access'),
  });
  try {
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
      (err) => err instanceof accounts.AccountsError && err.code === 'ACCOUNTS_NOT_PERSISTENT'
    );
  } finally {
    accounts.updateTokens = original;
  }
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_PLAN_URL).length, 0);
});

test('a refresh without a client secret omits the deprecated field', async () => {
  assert.strictEqual(process['env'].TRAKT_CLIENT_SECRET, undefined, 'the suite runs without a secret');
  const handle = seedTrakt({ expiresAt: 1 });
  const fetchImpl = fakeFetch({
    [TRAKT_TOKEN_URL]: tokenRoute({ body: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 60 } }),
    [TRAKT_PLAN_URL]: listRoute([], 'Bearer new-access'),
  });
  await fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  assert.strictEqual(fetchImpl.calls[0].url, 'https://auth.trakt.tv/oauth/token');
  assert.ok(!JSON.parse(fetchImpl.calls[0].options.body).client_secret);
});

test('the redirect uri resolves settings, then environment, then the out-of-band default', async () => {
  const saved = process['env'].TRAKT_REDIRECT_URI;
  process['env'].TRAKT_REDIRECT_URI = 'https://env.example/callback';
  try {
    const envHandle = seedTrakt({ accessToken: 'old-access', refreshToken: 'env-refresh', expiresAt: 1 });
    const envFetch = fakeFetch({
      [TRAKT_TOKEN_URL]: tokenRoute(
        { body: { access_token: 'env-access', refresh_token: 'env-new', expires_in: 60 } },
        { refreshToken: 'env-refresh', redirectUri: 'https://env.example/callback' }
      ),
      [TRAKT_PLAN_URL]: listRoute([], 'Bearer env-access'),
    });
    await fetchLinkedList({ handle: envHandle, status: 'plan', fetchImpl: envFetch, now });

    settings.set('trakt:redirectUri', 'https://stored.example/callback');
    try {
      const storedHandle = seedTrakt({ accessToken: 'old-access', refreshToken: 'stored-refresh', expiresAt: 1 });
      const storedFetch = fakeFetch({
        [TRAKT_TOKEN_URL]: tokenRoute(
          { body: { access_token: 'stored-access', refresh_token: 'stored-new', expires_in: 60 } },
          { refreshToken: 'stored-refresh', redirectUri: 'https://stored.example/callback' }
        ),
        [TRAKT_PLAN_URL]: listRoute([], 'Bearer stored-access'),
      });
      await fetchLinkedList({ handle: storedHandle, status: 'plan', fetchImpl: storedFetch, now });
    } finally {
      settings.remove('trakt:redirectUri');
    }
  } finally {
    if (saved === undefined) delete process['env'].TRAKT_REDIRECT_URI;
    else process['env'].TRAKT_REDIRECT_URI = saved;
  }
});
test('an elapsed expiry expires anilist before any fetch (simkl V2 refreshes)', async () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  accounts.upsertLinked(handle, {
    provider: 'anilist',
    accessToken: 'anilist-token',
    refreshToken: null,
    expiresAt: 1,
  });
  const fetchImpl = fakeFetch({});
  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'watching', fetchImpl, now }),
    (err) => err instanceof SessionError && err.code === 'account_expired'
  );
  assert.strictEqual(accounts.get(handle).status, 'expired');
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('an account in the error state is rejected without a fetch', async () => {
  const handle = seedTrakt({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: NOW + 1000 });
  accounts.markError(handle, 'PROVIDER_AUTH_FAILED');
  const fetchImpl = fakeFetch({});
  await assert.rejects(
    () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
    (err) => err instanceof SessionError && err.code === 'account_error'
  );
  assert.strictEqual(accounts.get(handle).status, 'error');
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('403, 429, 5xx and network failures do not expire the account', async () => {
  const cases = [
    { status: 403, code: 'provider_error' },
    { status: 429, code: 'rate_limited' },
    { status: 500, code: 'provider_error' },
    { network: true, code: 'network_error' },
  ];
  for (const item of cases) {
    const { handle } = accounts.createPending({ provider: 'anilist' });
    accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'anilist-token' });
    const fetchImpl = fakeFetch({
      'https://graphql.anilist.co': () => {
        if (item.network) throw new Error('socket hang up');
        return { ok: false, status: item.status, body: {} };
      },
    });
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'watching', fetchImpl, now }),
      (err) => err instanceof lists.ListError && err.code === item.code
    );
    assert.strictEqual(accounts.get(handle).status, 'linked', `${item.status || 'network'} is not definitive`);
  }
});

test('a delayed 401 after a rotation retries the newer token without refreshing', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: NOW + 1000 });
  const started = deferred();
  const delayed = deferred();
  let listCalls = 0;
  const fetchImpl = fakeFetch({
    [TRAKT_PLAN_URL]: async (options) => {
      listCalls += 1;
      if (listCalls === 1) {
        started.resolve();
        await delayed.promise;
        return { ok: false, status: 401, body: {} };
      }
      return { body: [{ title: options.headers.authorization }] };
    },
  });

  const pending = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  await started.promise;
  accounts.updateTokens(handle, { accessToken: 'newer-access', refreshToken: 'newer-refresh', expiresAt: NOW + 1000 });
  delayed.resolve();

  assert.deepStrictEqual(await pending, [{ title: 'Bearer newer-access', status: 'plan' }]);
  assert.strictEqual(listCalls, 2);
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_TOKEN_URL).length, 0);
  assert.strictEqual(accounts.getSecrets(handle).refreshToken, 'newer-refresh');
});

test('a delayed 401 never expires a newer credential', async () => {
  const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: NOW + 1000 });
  const started = deferred();
  const delayed = deferred();
  let listCalls = 0;
  const fetchImpl = fakeFetch({
    [TRAKT_PLAN_URL]: async () => {
      listCalls += 1;
      if (listCalls === 1) {
        started.resolve();
        await delayed.promise;
      }
      return { ok: false, status: 401, body: {} };
    },
  });

  const pending = fetchLinkedList({ handle, status: 'plan', fetchImpl, now });
  await started.promise;
  accounts.updateTokens(handle, { accessToken: 'newer-access', refreshToken: 'newer-refresh', expiresAt: NOW + 1000 });
  delayed.resolve();

  await assert.rejects(
    pending,
    (err) => err instanceof lists.ListError && err.code === 'unauthorized'
  );
  assert.strictEqual(listCalls, 2);
  assert.strictEqual(accounts.get(handle).status, 'linked', 'the newer credential is not expired');
  assert.strictEqual(fetchImpl.calls.filter((call) => call.url === TRAKT_TOKEN_URL).length, 0);
});
test('a 401 without a known OAuth error does not expire the account', async () => {
  const bodies = [undefined, {}, { error: 'invalid_client' }, '<html>bad gateway</html>'];
  for (const body of bodies) {
    const handle = seedTrakt({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1 });
    const fetchImpl = fakeFetch({
      [TRAKT_TOKEN_URL]: () => ({ ok: false, status: 401, body }),
    });
    await assert.rejects(
      () => fetchLinkedList({ handle, status: 'plan', fetchImpl, now }),
      (err) => err instanceof SessionError && err.code === 'refresh_failed'
    );
    const record = accounts.get(handle);
    assert.strictEqual(record.status, 'linked', 'a transient 401 never expires the account');
    assert.strictEqual(record.meta, null, 'no error was recorded');
  }
});