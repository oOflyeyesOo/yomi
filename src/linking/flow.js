// Provider account linking without Express: start a link flow, poll its
// device/pin code, or exchange an AniList authorization code, then hand the
// result to the accounts store. Tokens never leave this module in returned
// objects; only the accounts store receives them.
const { randomUUID, randomBytes } = require('node:crypto');
const providers = require('./providers');

class LinkError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'LinkError';
    this.code = code;
  }
}

// Where each provider's OAuth client credentials come from: the settings
// store first, with the environment variable as fallback. Only AniList needs a
// client secret; Trakt's device flow works with just a client id (its secret is
// deprecated) and Simkl's PIN flow never uses one.
const CREDS = {
  anilist: {
    id: 'anilist:clientId',
    secret: 'anilist:clientSecret',
    redirectUri: 'anilist:redirectUri',
    envId: 'ANILIST_CLIENT_ID',
    envSecret: 'ANILIST_CLIENT_SECRET',
    envRedirectUri: 'ANILIST_REDIRECT_URI',
    secretRequired: true,
  },
  trakt: {
    id: 'trakt:clientId',
    secret: 'trakt:clientSecret',
    envId: 'TRAKT_CLIENT_ID',
    envSecret: 'TRAKT_CLIENT_SECRET',
  },
  simkl: { id: 'simkl:clientId', secret: null, envId: 'SIMKL_CLIENT_ID', envSecret: null },
  mal: {
    id: 'mal:clientId',
    secret: 'mal:clientSecret',
    redirectUri: 'mal:redirectUri',
    envId: 'MAL_CLIENT_ID',
    envSecret: 'MAL_CLIENT_SECRET',
    envRedirectUri: 'MAL_REDIRECT_URI',
  },
  kitsu: { id: null, secret: null, envId: null, envSecret: null, noCredsRequired: true },
};

const DEFAULT_INTERVAL_SECONDS = 5;
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
// AniList/MAL document no pending-code lifetime. This only bounds how much
// abandoned in-memory link state one process can accumulate.
const ANILIST_PENDING_TTL_MS = 60 * 60 * 1000;

function createFlow({ accounts, settings, fetchImpl = fetch, now = () => Date.now(), env = process.env } = {}) {
  // Pending device/pin details live for this process only. They are never
  // written to the accounts store, so a restart forgets in-flight links.
  const pending = new Map();

  function credential(name, envName) {
    const fallback = envName ? env[envName] : undefined;
    if (!settings || typeof settings.resolve !== 'function') return fallback || null;
    const resolved = settings.resolve(name, fallback);
    return resolved && resolved.value ? resolved.value : null;
  }

  async function request(url, options = {}) {
    // Simkl requires a User-Agent on every call; merging keeps per-provider headers.
    const headers = {
      'user-agent': `${providers.APP_NAME}/${providers.APP_VERSION}`,
      ...(options.headers || {}),
    };
    const response = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      ...options,
      headers,
    });
    const body = await response.json().catch(() => ({}));
    return { ok: Boolean(response.ok), status: response.status, body };
  }

  async function createPending(provider) {
    if (accounts && typeof accounts.createPending === 'function') {
      const created = await accounts.createPending({ provider });
      const id = created && (created.handle || created.id);
      if (id) return String(id);
    }
    // Fallback for tests/fakes; real store should always return a handle.
    return randomUUID();
  }

  async function markError(handle, code) {
    if (!accounts || typeof accounts.markError !== 'function') return;
    try {
      await accounts.markError(handle, code);
    } catch (err) {
      // A cancel or disconnect can remove the row while a poll is in flight;
      // there is nothing left to mark in that case.
      if (!err || err.code !== 'ACCOUNT_NOT_FOUND') throw err;
    }
  }

  function pendingResult(handle, record) {
    return {
      handle,
      provider: record.provider,
      status: 'pending',
      intervalSeconds: record.intervalSeconds || DEFAULT_INTERVAL_SECONDS,
    };
  }

  async function link(handle, provider, body, account = {}) {
    if (!body || !body.access_token) throw new LinkError('provider_error', 'provider returned no token');
    const expiresIn = Number(body.expires_in);
    const accountId = account.accountId === undefined || account.accountId === null ? null : String(account.accountId);
    const label = account.label === undefined || account.label === null ? null : String(account.label);
    await accounts.upsertLinked(handle, {
      provider,
      accessToken: body.access_token,
      refreshToken: provider === 'anilist' ? null : body.refresh_token || null,
      tokenType: body.token_type || 'bearer',
      scope: body.scope || null,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : null,
      accountId,
      label,
    });
    pending.delete(handle);
    return { handle, provider, status: 'linked', account: { provider, accountId, label } };
  }

  // Expired entries are otherwise only noticed when their handle is polled.
  function pruneExpired() {
    const at = now();
    for (const [id, record] of pending) {
      if (record.expiresAt && at >= record.expiresAt) pending.delete(id);
    }
  }

  async function start(provider) {
    const def = providers.get(provider);
    if (!def) throw new LinkError('unsupported_provider', 'unsupported provider');
    pruneExpired();
    const creds = CREDS[provider];
    const clientId = creds.id ? credential(creds.id, creds.envId) : null;
    const clientSecret = creds.secret ? credential(creds.secret, creds.envSecret) : null;
    if (!creds.noCredsRequired && (!clientId || (creds.secretRequired && !clientSecret))) {
      throw new LinkError('missing_credentials', `missing ${provider} client credentials`);
    }

    if (provider === 'anilist') {
      const redirectUri = credential(creds.redirectUri, creds.envRedirectUri) || def.redirectUri;
      const state = redirectUri !== def.redirectUri ? randomBytes(16).toString('base64url') : null;
      const handle = await createPending(provider);
      pending.set(handle, {
        provider,
        clientId,
        clientSecret,
        redirectUri,
        ...(state ? { state } : {}),
        expiresAt: now() + ANILIST_PENDING_TTL_MS,
      });
      return {
        handle,
        provider,
        status: 'pending',
        auth: {
          type: 'code',
          url: providers.anilistAuthorizeUrl(clientId, redirectUri, state),
          autoCallback: Boolean(state),
          instructions: state
            ? 'Approve access on AniList and this card will finish automatically.'
            : 'Approve access, then paste the code shown by AniList.',
        },
      };
    }

    if (provider === 'trakt') {
      const { ok, body } = await request(def.deviceCodeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'trakt-api-version': '2',
          'trakt-api-key': clientId,
        },
        body: JSON.stringify({ client_id: clientId }),
      });
      if (!ok) throw new LinkError('provider_error', 'trakt device code request failed');
      const auth = providers.traktDeviceAuth(body, now());
      if (!body || typeof body.device_code !== 'string' || !body.device_code || !auth.userCode || !auth.expiresAt) {
        throw new LinkError('provider_error', 'trakt device code response invalid');
      }
      const handle = await createPending(provider);
      pending.set(handle, {
        provider,
        clientId,
        clientSecret,
        deviceCode: body.device_code,
        expiresAt: auth.expiresAt,
        intervalSeconds: auth.intervalSeconds,
      });
      return { handle, provider, status: 'pending', auth };
    }

    if (provider === 'mal') {
      const redirectUri = credential(creds.redirectUri, creds.envRedirectUri) || providers.DEFAULT_MAL_REDIRECT_URI;
      const codeVerifier = randomBytes(48).toString('base64url');
      const state = randomBytes(16).toString('base64url');
      const handle = await createPending(provider);
      pending.set(handle, {
        provider,
        clientId,
        clientSecret,
        redirectUri,
        codeVerifier,
        state,
        expiresAt: now() + ANILIST_PENDING_TTL_MS,
      });
      return {
        handle,
        provider,
        status: 'pending',
        auth: {
          type: 'code',
          url: providers.malAuthorizeUrl(clientId, codeVerifier, redirectUri, state),
          instructions: 'Approve access on MyAnimeList, then paste the code query parameter from the redirect URL.',
        },
      };
    }

    if (provider === 'kitsu') {
      const handle = await createPending(provider);
      pending.set(handle, { provider, expiresAt: now() + ANILIST_PENDING_TTL_MS });
      return {
        handle,
        provider,
        status: 'pending',
        auth: {
          type: 'username',
          instructions: 'Enter your public Kitsu username or profile slug (no password required).',
        },
      };
    }

    // Simkl AUTH V2 device/PIN flow.
    const { ok, body } = await request(def.deviceUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        'app-name': providers.APP_NAME,
        'app-version': providers.APP_VERSION,
        scope: def.scope,
      }),
    });
    if (!ok) throw new LinkError('provider_error', 'simkl device code request failed');
    const auth = providers.simklPinAuth(body, now());
    if (!auth.userCode || !auth.expiresAt) {
      throw new LinkError('provider_error', 'simkl device code response invalid');
    }
    const handle = await createPending(provider);
    pending.set(handle, {
      provider,
      clientId,
      deviceCode: body && typeof body.device_code === 'string' && body.device_code ? body.device_code : 'DEVICE_CODE',
      userCode: auth.userCode,
      expiresAt: auth.expiresAt,
      intervalSeconds: auth.intervalSeconds,
    });
    return { handle, provider, status: 'pending', auth };
  }

  // Trakt signals device-poll state with HTTP statuses: 400 pending, 404
  // invalid code, 409 already used, 410 expired, 418 denied, 429 polling too
  // fast. Only pending and slow-down keep the flow alive.
  async function pollTrakt(handle, record) {
    const { ok, status, body } = await request(providers.PROVIDERS.trakt.deviceTokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': record.clientId,
      },
      body: JSON.stringify({
        code: record.deviceCode,
        client_id: record.clientId,
        ...(record.clientSecret ? { client_secret: record.clientSecret } : {}),
      }),
    });
    if (status === 400) return pendingResult(handle, record);
    if (status === 429) {
      // Trakt resets the poll window on every attempt, so actually wait longer.
      record.intervalSeconds = Math.max(Number(record.intervalSeconds) || DEFAULT_INTERVAL_SECONDS, 10);
      return pendingResult(handle, record);
    }
    if (status === 404 || status === 409 || status === 410 || status === 418) {
      pending.delete(handle);
      if (status === 410) {
        await markError(handle, 'expired');
        throw new LinkError('expired', 'trakt link request expired');
      }
      await markError(handle, status === 418 ? 'denied' : 'provider_error');
      throw new LinkError('provider_error', status === 418 ? 'trakt link request was denied' : 'trakt device code is no longer valid');
    }
    if (!ok) throw new LinkError('provider_error', 'trakt token request failed');
    return link(handle, 'trakt', body);
  }

  async function pollSimkl(handle, record) {
    const { ok, status, body } = await request(providers.PROVIDERS.simkl.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: DEVICE_CODE_GRANT,
        client_id: record.clientId,
        device_code: record.deviceCode,
      }),
    });
    if (ok && body && body.access_token) return link(handle, 'simkl', body);
    const errorCode = body && typeof body.error === 'string' ? body.error : '';
    if (status === 400 && errorCode === 'authorization_pending') return pendingResult(handle, record);
    if (status === 400 && errorCode === 'slow_down') {
      record.intervalSeconds = Math.max(Number(record.intervalSeconds) || DEFAULT_INTERVAL_SECONDS, 5) + 5;
      return pendingResult(handle, record);
    }
    if (errorCode === 'expired_token' || status === 410) {
      pending.delete(handle);
      await markError(handle, 'expired');
      throw new LinkError('expired', 'simkl link request expired');
    }
    if (errorCode === 'access_denied' || status === 418) {
      pending.delete(handle);
      await markError(handle, 'denied');
      throw new LinkError('provider_error', 'simkl link request was denied');
    }
    if (!ok) throw new LinkError('provider_error', 'simkl token request failed');
    return pendingResult(handle, record);
  }

  async function poll(handle) {
    const record = pending.get(handle);
    if (!record) throw new LinkError('unknown_handle', 'unknown or expired link handle');
    if (record.expiresAt && now() >= record.expiresAt) {
      pending.delete(handle);
      await markError(handle, 'expired');
      throw new LinkError('expired', 'link request expired');
    }
    if (record.provider === 'trakt') return pollTrakt(handle, record);
    if (record.provider === 'simkl') return pollSimkl(handle, record);
    throw new LinkError('invalid_code', 'this provider is completed with an authorization code');
  }

  async function fetchAnilistViewer(accessToken) {
    try {
      const { ok, body } = await request(providers.PROVIDERS.anilist.graphqlUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ query: 'query { Viewer { id name } }' }),
      });
      const viewer = ok && body && body.data && body.data.Viewer;
      if (!viewer || viewer.id === undefined || viewer.id === null) return null;
      return { id: String(viewer.id), name: viewer.name ? String(viewer.name) : null };
    } catch {
      return null;
    }
  }

  async function completeAnilistCode(handle, code) {
    const record = pending.get(handle);
    if (!record) throw new LinkError('unknown_handle', 'unknown or expired link handle');
    if (record.expiresAt && now() >= record.expiresAt) {
      pending.delete(handle);
      await markError(handle, 'expired');
      throw new LinkError('expired', 'link request expired');
    }
    if (record.provider !== 'anilist') throw new LinkError('invalid_code', 'handle is not an AniList link');
    if (typeof code !== 'string' || !code.trim()) {
      throw new LinkError('invalid_code', 'missing authorization code');
    }
    const { ok, status, body } = await request(providers.PROVIDERS.anilist.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: record.clientId,
        client_secret: record.clientSecret,
        redirect_uri: record.redirectUri || providers.PROVIDERS.anilist.redirectUri,
        code: code.trim(),
      }),
    });
    if (!ok || !body.access_token) {
      if (status === 400 || status === 401) throw new LinkError('invalid_code', 'anilist rejected the code');
      throw new LinkError('provider_error', 'anilist token exchange failed');
    }
    let accountId = body.accountId ?? body.account_id ?? null;
    let label = body.accountName ?? body.account_name ?? null;
    if (accountId === null) {
      const viewer = await fetchAnilistViewer(body.access_token);
      if (viewer) {
        accountId = viewer.id;
        label = viewer.name;
      }
    }
    return link(handle, 'anilist', body, { accountId, label });
  }

  async function fetchMalViewer(accessToken) {
    try {
      const { ok, body } = await request(`${providers.PROVIDERS.mal.apiUrl}/users/@me`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
      });
      if (!ok || !body || body.id === undefined || body.id === null) return null;
      return { id: String(body.id), name: body.name ? String(body.name) : null };
    } catch {
      return null;
    }
  }

  async function completeMalCode(handle, code) {
    const record = pending.get(handle);
    if (!record) throw new LinkError('unknown_handle', 'unknown or expired link handle');
    if (record.expiresAt && now() >= record.expiresAt) {
      pending.delete(handle);
      await markError(handle, 'expired');
      throw new LinkError('expired', 'link request expired');
    }
    if (record.provider !== 'mal') throw new LinkError('invalid_code', 'handle is not a MyAnimeList link');
    if (typeof code !== 'string' || !code.trim()) {
      throw new LinkError('invalid_code', 'missing authorization code');
    }
    const form = new URLSearchParams({
      client_id: record.clientId,
      grant_type: 'authorization_code',
      code: code.trim(),
      code_verifier: record.codeVerifier,
      redirect_uri: record.redirectUri,
    });
    if (record.clientSecret) form.set('client_secret', record.clientSecret);
    const { ok, status, body } = await request(providers.PROVIDERS.mal.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    if (!ok || !body.access_token) {
      if (status === 400 || status === 401) throw new LinkError('invalid_code', 'mal rejected the code');
      throw new LinkError('provider_error', 'mal token exchange failed');
    }
    const viewer = await fetchMalViewer(body.access_token);
    return link(handle, 'mal', body, viewer ? { accountId: viewer.id, label: viewer.name } : {});
  }

  async function completeKitsuUsername(handle, username) {
    const record = pending.get(handle);
    if (!record) throw new LinkError('unknown_handle', 'unknown or expired link handle');
    if (record.expiresAt && now() >= record.expiresAt) {
      pending.delete(handle);
      await markError(handle, 'expired');
      throw new LinkError('expired', 'link request expired');
    }
    if (record.provider !== 'kitsu') throw new LinkError('invalid_code', 'handle is not a Kitsu link');
    const clean = typeof username === 'string' ? username.trim() : '';
    if (!clean || !/^[A-Za-z0-9_.-]{1,64}$/.test(clean)) {
      throw new LinkError('invalid_code', 'invalid kitsu username');
    }
    const headers = { accept: 'application/vnd.api+json' };
    let user = null;
    for (const filter of ['slug', 'name']) {
      const url = `${providers.PROVIDERS.kitsu.apiUrl}/users?filter[${filter}]=${encodeURIComponent(clean)}`;
      const { ok, body } = await request(url, { method: 'GET', headers });
      if (!ok) throw new LinkError('provider_error', 'kitsu user lookup failed');
      const first = body && Array.isArray(body.data) ? body.data[0] : null;
      if (first && first.id) {
        user = {
          id: String(first.id),
          name: (first.attributes && (first.attributes.name || first.attributes.slug)) || clean,
        };
        break;
      }
    }
    if (!user) throw new LinkError('invalid_code', 'kitsu user not found');
    return link(
      handle,
      'kitsu',
      { access_token: 'public', token_type: 'public', scope: 'public:read' },
      { accountId: user.id, label: user.name }
    );
  }

  async function completeByState(provider, state, code) {
    if (typeof state !== 'string' || !state.trim()) {
      throw new LinkError('unknown_handle', 'missing state parameter');
    }
    const target = state.trim();
    for (const [handle, record] of pending) {
      if (record.provider === provider && record.state === target) {
        return provider === 'mal' ? completeMalCode(handle, code) : completeAnilistCode(handle, code);
      }
    }
    throw new LinkError('unknown_handle', 'unknown or expired link state');
  }

  const completeMalByState = (state, code) => completeByState('mal', state, code);
  const completeAnilistByState = (state, code) => completeByState('anilist', state, code);

  // Drops in-memory pending details for a handle. The caller owns the stored
  // row (src/server.js removes it after this), so cancelling an unknown or
  // already-finished handle is a no-op rather than an error.
  function cancel(handle) {
    const id = typeof handle === 'string' ? handle : '';
    return { handle: id, cancelled: id ? pending.delete(id) : false };
  }

  return {
    start,
    poll,
    completeAnilistCode,
    completeAnilistByState,
    completeMalCode,
    completeMalByState,
    completeKitsuUsername,
    cancel,
  };
}

module.exports = { createFlow, LinkError, CREDS };
