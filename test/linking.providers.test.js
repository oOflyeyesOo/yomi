// Account-linking flow tests: every HTTP call goes through an injected
// fetch, so nothing here touches the network.
const assert = require('node:assert');
const { test } = require('node:test');

const providers = require('../src/linking/providers');
const { createFlow, LinkError } = require('../src/linking/flow');

function fakeAccounts() {
  return {
    created: [],
    linked: [],
    errors: [],
    async createPending(input) {
      this.created.push(input);
      return { handle: input.handle, provider: input.provider };
    },
    async upsertLinked(handle, record) {
      this.linked.push({ handle, record });
    },
    async markError(handle, code) {
      this.errors.push({ handle, code });
    },
  };
}

function fakeSettings(values) {
  return {
    resolve(name, fallback) {
      const value = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : fallback;
      return { value, source: value ? 'stored' : 'default' };
    },
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    const result = typeof route === 'function' ? route(options) : route;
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

function flowWith({ accounts = fakeAccounts(), settings = fakeSettings({}), fetchImpl = noNetwork, now = () => 1000 } = {}) {
  const flow = createFlow({ accounts, settings, fetchImpl, now, env: {} });
  return { accounts, flow };
}

const traktDeviceBody = {
  device_code: 'device-1',
  user_code: 'USER1',
  verification_url: 'https://auth.trakt.tv/activate',
  expires_in: 600,
  interval: 5,
};

test('anilist start returns an authorize URL without any HTTP call', async () => {
  const { accounts, flow } = flowWith({
    settings: fakeSettings({
      'anilist:clientId': 'anilist-id',
      'anilist:clientSecret': 'anilist-secret',
    }),
  });

  const started = await flow.start('anilist');
  assert.strictEqual(started.status, 'pending');
  assert.strictEqual(started.provider, 'anilist');
  assert.strictEqual(started.auth.type, 'code');

  const url = new URL(started.auth.url);
  assert.strictEqual(url.origin, 'https://anilist.co');
  assert.strictEqual(url.pathname, '/api/v2/oauth/authorize');
  assert.strictEqual(url.searchParams.get('client_id'), 'anilist-id');
  assert.strictEqual(url.searchParams.get('response_type'), 'code');
  assert.strictEqual(url.searchParams.get('redirect_uri'), 'https://anilist.co/api/v2/oauth/pin');

  assert.strictEqual(accounts.created.length, 1);
  assert.strictEqual(accounts.created[0].provider, 'anilist');
});

test('trakt start then poll reports pending before linking and stores tokens', async () => {
  let tokenPolls = 0;
  const fetchImpl = fakeFetch({
    'https://auth.trakt.tv/oauth/device/code': (options) => {
      assert.deepStrictEqual(JSON.parse(options.body), { client_id: 'trakt-id' });
      assert.strictEqual(options.headers['trakt-api-key'], 'trakt-id');
      return { body: traktDeviceBody };
    },
    'https://auth.trakt.tv/oauth/device/token': (options) => {
      tokenPolls += 1;
      assert.deepStrictEqual(JSON.parse(options.body), {
        code: 'device-1',
        client_id: 'trakt-id',
        client_secret: 'trakt-secret',
      });
      if (tokenPolls === 1) return { ok: false, status: 400, body: {} };
      return {
        body: {
          access_token: 'trakt-access',
          refresh_token: 'trakt-refresh',
          token_type: 'bearer',
          expires_in: 7200,
          scope: 'public',
        },
      };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'trakt:clientId': 'trakt-id', 'trakt:clientSecret': 'trakt-secret' }),
  });

  const started = await flow.start('trakt');
  assert.strictEqual(started.status, 'pending');
  assert.deepStrictEqual(started.auth, {
    type: 'device',
    verificationUrl: 'https://auth.trakt.tv/activate',
    userCode: 'USER1',
    expiresAt: 1000 + 600 * 1000,
    intervalSeconds: 5,
  });
  assert.ok(!JSON.stringify(started).includes('device-1'));

  const first = await flow.poll(started.handle);
  assert.strictEqual(first.status, 'pending');
  assert.strictEqual(accounts.linked.length, 0);

  const second = await flow.poll(started.handle);
  assert.strictEqual(second.status, 'linked');
  assert.deepStrictEqual(second.account, { provider: 'trakt', accountId: null, label: null });

  assert.strictEqual(accounts.linked.length, 1);
  const { handle, record } = accounts.linked[0];
  assert.strictEqual(handle, started.handle);
  assert.strictEqual(record.provider, 'trakt');
  assert.strictEqual(record.accessToken, 'trakt-access');
  assert.strictEqual(record.refreshToken, 'trakt-refresh');
  assert.strictEqual(record.tokenType, 'bearer');
  assert.strictEqual(record.expiresAt, 1000 + 7200 * 1000);
  assert.strictEqual(record.accountId, null);
  assert.ok(!JSON.stringify(second).includes('trakt-access'));
});

test('trakt start only needs a client id and omits the deprecated secret', async () => {
  const tokenBodies = [];
  const fetchImpl = fakeFetch({
    'https://auth.trakt.tv/oauth/device/code': () => ({ body: traktDeviceBody }),
    'https://auth.trakt.tv/oauth/device/token': (options) => {
      tokenBodies.push(JSON.parse(options.body));
      return { body: { access_token: 'trakt-access', token_type: 'bearer', expires_in: 7200 } };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'trakt:clientId': 'trakt-id' }),
  });

  const started = await flow.start('trakt');
  await flow.poll(started.handle);
  assert.deepStrictEqual(tokenBodies, [{ code: 'device-1', client_id: 'trakt-id' }]);
  assert.strictEqual(accounts.linked.length, 1);
});

test('simkl start uses AUTH V2 POST /oauth2/device and poll links via /oauth2/token', async () => {
  let checks = 0;
  const fetchImpl = fakeFetch({
    'https://api.simkl.com/oauth2/device': (options) => {
      assert.strictEqual(options.method, 'POST');
      const sent = JSON.parse(options.body);
      assert.strictEqual(sent.client_id, 'simkl-id');
      assert.strictEqual(sent.scope, 'media:read');
      return {
        body: {
          device_code: 'simkl-dev-1',
          user_code: 'PIN12345',
          verification_uri: 'https://simkl.com/pin',
          verification_uri_complete: 'https://simkl.com/pin/PIN12345',
          expires_in: 900,
          interval: 5,
        },
      };
    },
    'https://api.simkl.com/oauth2/token': (options) => {
      assert.strictEqual(options.method, 'POST');
      const sent = JSON.parse(options.body);
      assert.strictEqual(sent.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
      assert.strictEqual(sent.client_id, 'simkl-id');
      assert.strictEqual(sent.device_code, 'simkl-dev-1');
      checks += 1;
      if (checks === 1) return { ok: false, status: 400, body: { error: 'authorization_pending' } };
      return {
        body: {
          access_token: 'simkl-access',
          refresh_token: 'simkl-refresh',
          token_type: 'Bearer',
          expires_in: 604800,
        },
      };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'simkl:clientId': 'simkl-id' }),
    now: () => 5000,
  });

  const started = await flow.start('simkl');
  assert.strictEqual(started.auth.type, 'pin');
  assert.strictEqual(started.auth.userCode, 'PIN12345');
  assert.strictEqual(started.auth.verificationUrl, 'https://simkl.com/pin');
  assert.strictEqual(started.auth.verificationUrlComplete, 'https://simkl.com/pin/PIN12345');
  assert.strictEqual(started.auth.expiresAt, 5000 + 900 * 1000);

  const first = await flow.poll(started.handle);
  assert.strictEqual(first.status, 'pending');

  const second = await flow.poll(started.handle);
  assert.strictEqual(second.status, 'linked');
  assert.strictEqual(accounts.linked[0].record.provider, 'simkl');
  assert.strictEqual(accounts.linked[0].record.accessToken, 'simkl-access');
  assert.strictEqual(accounts.linked[0].record.refreshToken, 'simkl-refresh');
});

test('simkl start prefers verification_uri over the legacy alias', async () => {
  const fetchImpl = fakeFetch({
    'https://api.simkl.com/oauth2/device': () => ({
      body: {
        device_code: 'simkl-dev-1',
        user_code: 'PIN123',
        verification_uri: 'https://simkl.com/pin',
        verification_url: 'https://legacy.example/pin',
        expires_in: 900,
        interval: 5,
      },
    }),
  });
  const { flow } = flowWith({ fetchImpl, settings: fakeSettings({ 'simkl:clientId': 'simkl-id' }) });
  const started = await flow.start('simkl');
  assert.strictEqual(started.auth.verificationUrl, 'https://simkl.com/pin');
});

test('simkl poll handles expired_token and slow_down', async () => {
  let step = 0;
  const fetchImpl = fakeFetch({
    'https://api.simkl.com/oauth2/device': () => ({
      body: { device_code: 'simkl-dev-1', user_code: 'PIN123', expires_in: 900, interval: 5 },
    }),
    'https://api.simkl.com/oauth2/token': () => {
      step += 1;
      if (step === 1) return { ok: false, status: 400, body: { error: 'slow_down' } };
      return { ok: false, status: 400, body: { error: 'expired_token' } };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'simkl:clientId': 'simkl-id' }),
  });

  const started = await flow.start('simkl');
  const slow = await flow.poll(started.handle);
  assert.strictEqual(slow.status, 'pending');
  assert.strictEqual(slow.intervalSeconds, 10);

  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'expired'
  );
  assert.deepStrictEqual(accounts.errors, [{ handle: started.handle, code: 'expired' }]);
  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );
});

test('mal start uses PKCE plain and completeMalCode exchanges the code and fetches @me', async () => {
  const fetchImpl = fakeFetch({
    'https://myanimelist.net/v1/oauth2/token': (options) => {
      assert.strictEqual(options.method, 'POST');
      const sent = new URLSearchParams(options.body);
      assert.strictEqual(sent.get('grant_type'), 'authorization_code');
      assert.strictEqual(sent.get('client_id'), 'mal-id');
      assert.strictEqual(sent.get('code'), 'mal-code-1');
      assert.ok(sent.get('code_verifier').length >= 43);
      return {
        body: {
          access_token: 'mal-access',
          refresh_token: 'mal-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
        },
      };
    },
    'https://api.myanimelist.net/v2/users/@me': (options) => {
      assert.strictEqual(options.headers.authorization, 'Bearer mal-access');
      return { body: { id: 777, name: 'maluser' } };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'mal:clientId': 'mal-id' }),
    now: () => 3000,
  });

  const started = await flow.start('mal');
  assert.strictEqual(started.auth.type, 'code');
  const url = new URL(started.auth.url);
  assert.strictEqual(url.origin, 'https://myanimelist.net');
  assert.strictEqual(url.searchParams.get('code_challenge_method'), 'plain');

  const done = await flow.completeMalCode(started.handle, 'mal-code-1');
  assert.strictEqual(done.status, 'linked');
  assert.deepStrictEqual(done.account, { provider: 'mal', accountId: '777', label: 'maluser' });
  assert.strictEqual(accounts.linked[0].record.accessToken, 'mal-access');
  assert.strictEqual(accounts.linked[0].record.refreshToken, 'mal-refresh');
});

test('completeMalByState matches the authorize URL state and links automatically', async () => {
  const fetchImpl = fakeFetch({
    'https://myanimelist.net/v1/oauth2/token': () => ({
      body: { access_token: 'mal-access-2', refresh_token: 'mal-refresh-2', token_type: 'Bearer', expires_in: 3600 },
    }),
    'https://api.myanimelist.net/v2/users/@me': () => ({
      body: { id: 888, name: 'maluser2' },
    }),
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'mal:clientId': 'mal-id' }),
    now: () => 4000,
  });

  const started = await flow.start('mal');
  const state = new URL(started.auth.url).searchParams.get('state');
  assert.ok(state && state.length > 0);

  await assert.rejects(
    () => flow.completeMalByState('wrong-state', 'mal-code-2'),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );

  const done = await flow.completeMalByState(state, 'mal-code-2');
  assert.strictEqual(done.status, 'linked');
  assert.deepStrictEqual(done.account, { provider: 'mal', accountId: '888', label: 'maluser2' });
  assert.strictEqual(accounts.linked[0].record.accessToken, 'mal-access-2');
});

test('anilist supports custom redirectUri with state and completeAnilistByState', async () => {
  const fetchImpl = fakeFetch({
    'https://anilist.co/api/v2/oauth/token': (options) => {
      const sent = JSON.parse(options.body);
      assert.strictEqual(sent.redirect_uri, 'http://localhost:3000/callback');
      return { body: { access_token: 'al-cb-access', token_type: 'Bearer', expires_in: 3600 } };
    },
    'https://graphql.anilist.co': () => ({
      body: { data: { Viewer: { id: 55, name: 'alcb' } } },
    }),
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({
      'anilist:clientId': 'al-id',
      'anilist:clientSecret': 'al-secret',
      'anilist:redirectUri': 'http://localhost:3000/callback',
    }),
    now: () => 5000,
  });
  const started = await flow.start('anilist');
  assert.strictEqual(started.auth.autoCallback, true);
  const state = new URL(started.auth.url).searchParams.get('state');
  assert.ok(state && state.length > 0);
  const done = await flow.completeAnilistByState(state, 'al-code-cb');
  assert.strictEqual(done.status, 'linked');
  assert.strictEqual(accounts.linked[0].record.accessToken, 'al-cb-access');
});

test('kitsu start requires no credentials and completeKitsuUsername resolves a public profile', async () => {
  const fetchImpl = fakeFetch({
    'https://kitsu.io/api/edge/users?filter[slug]=kitsu-user': () => ({
      body: { data: [{ id: '99', attributes: { slug: 'kitsu-user', name: 'Kitsu User' } }] },
    }),
  });
  const { accounts, flow } = flowWith({ fetchImpl });

  const started = await flow.start('kitsu');
  assert.strictEqual(started.auth.type, 'username');

  const done = await flow.completeKitsuUsername(started.handle, 'kitsu-user');
  assert.strictEqual(done.status, 'linked');
  assert.deepStrictEqual(done.account, { provider: 'kitsu', accountId: '99', label: 'Kitsu User' });
  assert.strictEqual(accounts.linked[0].record.accessToken, 'public');
});

test('completeAnilistCode exchanges the code and resolves the viewer', async () => {
  const fetchImpl = fakeFetch({
    'https://anilist.co/api/v2/oauth/token': (options) => {
      const sent = JSON.parse(options.body);
      assert.strictEqual(sent.grant_type, 'authorization_code');
      assert.strictEqual(sent.code, 'code-1');
      assert.strictEqual(sent.client_id, 'anilist-id');
      assert.strictEqual(sent.redirect_uri, 'https://anilist.co/api/v2/oauth/pin');
      return { body: { access_token: 'anilist-access', token_type: 'Bearer', expires_in: 3600 } };
    },
    'https://graphql.anilist.co': (options) => {
      assert.strictEqual(options.headers.authorization, 'Bearer anilist-access');
      return { body: { data: { Viewer: { id: 42, name: 'tester' } } } };
    },
  });
  const { accounts, flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({
      'anilist:clientId': 'anilist-id',
      'anilist:clientSecret': 'anilist-secret',
    }),
    now: () => 2000,
  });

  const started = await flow.start('anilist');
  const done = await flow.completeAnilistCode(started.handle, ' code-1 ');
  assert.strictEqual(done.status, 'linked');
  assert.deepStrictEqual(done.account, { provider: 'anilist', accountId: '42', label: 'tester' });

  const record = accounts.linked[0].record;
  assert.strictEqual(record.accessToken, 'anilist-access');
  assert.strictEqual(record.refreshToken, null);
  assert.strictEqual(record.tokenType, 'Bearer');
  assert.strictEqual(record.expiresAt, 2000 + 3600 * 1000);
  assert.strictEqual(record.accountId, '42');
  assert.strictEqual(record.label, 'tester');
});

test('start rejects unsupported providers and missing credentials', async () => {
  const { flow } = flowWith();

  await assert.rejects(
    () => flow.start('myanimelist'),
    (err) => err instanceof LinkError && err.code === 'unsupported_provider'
  );
  await assert.rejects(
    () => flow.start('trakt'),
    (err) => err instanceof LinkError && err.code === 'missing_credentials'
  );
  await assert.rejects(
    () => flow.start('anilist'),
    (err) => err instanceof LinkError && err.code === 'missing_credentials'
  );
  await assert.rejects(
    () => flow.start('simkl'),
    (err) => err instanceof LinkError && err.code === 'missing_credentials'
  );
});

test('poll and code completion reject an unknown handle', async () => {
  const { flow } = flowWith();

  await assert.rejects(
    () => flow.poll('missing'),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );
  await assert.rejects(
    () => flow.completeAnilistCode('missing', 'code'),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );
});

test('cancel drops the in-memory pending handle', async () => {
  const fetchImpl = fakeFetch({
    'https://auth.trakt.tv/oauth/device/code': () => ({ body: traktDeviceBody }),
  });
  const { flow } = flowWith({
    fetchImpl,
    settings: fakeSettings({ 'trakt:clientId': 'trakt-id' }),
  });

  const started = await flow.start('trakt');
  assert.deepStrictEqual(flow.cancel(started.handle), { handle: started.handle, cancelled: true });
  assert.deepStrictEqual(flow.cancel(started.handle), { handle: started.handle, cancelled: false });
  assert.deepStrictEqual(flow.cancel(undefined), { handle: '', cancelled: false });
  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );
});

test('poll expires a pending handle once its window passes', async () => {
  let clock = 1000;
  const { accounts, flow } = flowWith({
    now: () => clock,
    fetchImpl: fakeFetch({
      'https://api.simkl.com/oauth2/device': () => ({
        body: { device_code: 'simkl-dev-1', user_code: 'PIN123', expires_in: 900, interval: 5 },
      }),
    }),
    settings: fakeSettings({ 'simkl:clientId': 'simkl-id' }),
  });

  const started = await flow.start('simkl');
  clock = started.auth.expiresAt;
  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'expired'
  );
  assert.deepStrictEqual(accounts.errors, [{ handle: started.handle, code: 'expired' }]);
  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'unknown_handle'
  );
});

test('poll still reports expiry when the stored row was already removed', async () => {
  let clock = 1000;
  const accounts = fakeAccounts();
  accounts.markError = async () => {
    const err = new Error('linked account not found');
    err.code = 'ACCOUNT_NOT_FOUND';
    throw err;
  };
  const flow = createFlow({
    accounts,
    settings: fakeSettings({ 'simkl:clientId': 'simkl-id' }),
    fetchImpl: fakeFetch({
      'https://api.simkl.com/oauth2/device': () => ({
        body: { device_code: 'simkl-dev-1', user_code: 'PIN123', expires_in: 900, interval: 5 },
      }),
    }),
    now: () => clock,
    env: {},
  });

  const started = await flow.start('simkl');
  clock = started.auth.expiresAt;
  await assert.rejects(
    () => flow.poll(started.handle),
    (err) => err instanceof LinkError && err.code === 'expired'
  );
});

test('trakt poll handles denied, expired, invalid and slow-down responses', async () => {
  function traktFlow(statuses) {
    let index = 0;
    const fetchImpl = fakeFetch({
      'https://auth.trakt.tv/oauth/device/code': () => ({ body: traktDeviceBody }),
      'https://auth.trakt.tv/oauth/device/token': () => {
        const status = statuses[index];
        index += 1;
        if (status === 200) {
          return { body: { access_token: 'trakt-access', token_type: 'bearer', expires_in: 7200 } };
        }
        return { ok: false, status, body: {} };
      },
    });
    return flowWith({ fetchImpl, settings: fakeSettings({ 'trakt:clientId': 'trakt-id' }) });
  }

  {
    const { accounts, flow } = traktFlow([418]);
    const started = await flow.start('trakt');
    await assert.rejects(
      () => flow.poll(started.handle),
      (err) => err instanceof LinkError && err.code === 'provider_error'
    );
    assert.deepStrictEqual(accounts.errors, [{ handle: started.handle, code: 'denied' }]);
    await assert.rejects(
      () => flow.poll(started.handle),
      (err) => err instanceof LinkError && err.code === 'unknown_handle'
    );
  }

  {
    const { accounts, flow } = traktFlow([410]);
    const started = await flow.start('trakt');
    await assert.rejects(
      () => flow.poll(started.handle),
      (err) => err instanceof LinkError && err.code === 'expired'
    );
    assert.deepStrictEqual(accounts.errors, [{ handle: started.handle, code: 'expired' }]);
  }

  {
    const { accounts, flow } = traktFlow([404]);
    const started = await flow.start('trakt');
    await assert.rejects(
      () => flow.poll(started.handle),
      (err) => err instanceof LinkError && err.code === 'provider_error'
    );
    assert.deepStrictEqual(accounts.errors, [{ handle: started.handle, code: 'provider_error' }]);
  }

  {
    const { accounts, flow } = traktFlow([429, 200]);
    const started = await flow.start('trakt');
    const slow = await flow.poll(started.handle);
    assert.strictEqual(slow.status, 'pending');
    assert.strictEqual(slow.intervalSeconds, 10);
    const linked = await flow.poll(started.handle);
    assert.strictEqual(linked.status, 'linked');
    assert.strictEqual(accounts.linked.length, 1);
  }
});

test('every provider endpoint constant is https', () => {
  for (const id of providers.PROVIDER_IDS) {
    for (const value of Object.values(providers.get(id))) {
      if (typeof value === 'string' && value.includes('://')) {
        assert.ok(providers.isHttpsUrl(value), `${id}: ${value}`);
      }
    }
  }
});