// Read-only list lifecycle for linked tracking accounts.
//
// fetchLinkedList is the public entry point: it loads one account by its
// opaque handle, resolves provider credentials from settings/environment,
// refreshes an expired or rejected Trakt token at most once (single-flight per
// handle), and returns the provider list entries. Account secrets never leave
// this module: callers get list entries or a fixed error code, never tokens.
const accountsStore = require('../accounts');
const settingsStore = require('../settings');
const lists = require('./lists');

// Canonical OAuth host per the current Trakt docs: authorization, device auth,
// token exchange and refresh all live on auth.trakt.tv.
const TRAKT_TOKEN_URL = 'https://auth.trakt.tv/oauth/token';
const SIMKL_TOKEN_URL = 'https://api.simkl.com/oauth2/token';
const MAL_TOKEN_URL = 'https://myanimelist.net/v1/oauth2/token';
const TRAKT_REDIRECT_URI_ENV = 'TRAKT_REDIRECT_URI';
const DEFAULT_TRAKT_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';
const REFRESH_TIMEOUT_MS = 10000;
const STATUSES = new Set(['watching', 'plan', 'completed', 'hold', 'dropped']);
const REFRESHABLE = new Set(['trakt', 'simkl', 'mal']);

// Where list/refresh credentials come from: the settings store first, with the
// environment variable as fallback (same layering as the linking flow).
const CREDS = Object.freeze({
  trakt: Object.freeze({
    id: 'trakt:clientId',
    secret: 'trakt:clientSecret',
    idEnv: 'TRAKT_CLIENT_ID',
    secretEnv: 'TRAKT_CLIENT_SECRET',
  }),
  simkl: Object.freeze({ id: 'simkl:clientId', idEnv: 'SIMKL_CLIENT_ID' }),
  mal: Object.freeze({
    id: 'mal:clientId',
    secret: 'mal:clientSecret',
    idEnv: 'MAL_CLIENT_ID',
    secretEnv: 'MAL_CLIENT_SECRET',
  }),
});

class SessionError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'SessionError';
    this.code = code;
  }
}

// One refresh per handle: concurrent list requests share the same token POST,
// so a rotating refresh token is consumed exactly once. The refresh is not
// tied to one caller's abort signal - it is a shared state mutation that must
// finish so the rotation is recorded.
const refreshing = new Map();

function credential(settings, name, envName, environment) {
  const fallback = envName ? environment[envName] : undefined;
  if (!settings || typeof settings.resolve !== 'function') return fallback || undefined;
  const resolved = settings.resolve(name, fallback);
  return resolved && resolved.value ? resolved.value : undefined;
}

function clientIdFor(provider, deps) {
  const creds = CREDS[provider];
  if (!creds) return undefined;
  return credential(deps.settings, creds.id, creds.idEnv, deps.environment);
}

function expiredAt(value, at) {
  return Number.isFinite(value) && value <= at;
}

// Only a 401 means the linked account is no longer authorized. 403, 429, 5xx
// and network failures are ordinary provider trouble, not a dead credential.
function isUnauthorized(err) {
  return Boolean(err) && (err.code === 'unauthorized' || err.status === 401 || err.statusCode === 401);
}

function sameCredential(a, b) {
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
}

function dependencies(options) {
  return {
    accounts: options.accounts || accountsStore,
    settings: options.settings || settingsStore,
    fetchImpl: options.fetchImpl || fetch,
    now: typeof options.now === 'function' ? options.now : Date.now,
    environment: options.environment || process['env'],
    signal: options.signal,
    allWatched: options.allWatched,
  };
}

function callList(deps, secrets, status) {
  const request = {
    provider: secrets.provider,
    accessToken: secrets.accessToken,
    status,
    clientId: clientIdFor(secrets.provider, deps),
    accountId: secrets.accountId,
    fetchImpl: deps.fetchImpl,
  };
  // Only add a signal when the caller has one: passing signal: undefined would
  // override the list fetcher's own request timeout.
  if (deps.signal !== undefined) request.signal = deps.signal;
  if (deps.allWatched && secrets.provider === 'trakt') request.allWatched = true;
  return lists.fetchAccountList(request);
}

// A terminal auth state is persisted so the next request fails fast instead of
// retrying a grant the provider has already rejected.
async function expire(handle, deps) {
  await deps.accounts.markError(handle, 'expired');
  throw new SessionError('account_expired', 'linked account has expired');
}

async function performRefresh(handle, deps) {
  const current = await deps.accounts.getSecrets(handle);
  if (!REFRESHABLE.has(current.provider)) return current;
  if (!current.refreshToken) return expire(handle, deps);
  if (expiredAt(current.refreshExpiresAt, deps.now())) return expire(handle, deps);

  const creds = CREDS[current.provider];
  const clientId = credential(deps.settings, creds.id, creds.idEnv, deps.environment);
  if (!clientId) {
    throw new SessionError('missing_credentials', `${current.provider} client id is not configured`);
  }
  const clientSecret = creds.secret
    ? credential(deps.settings, creds.secret, creds.secretEnv, deps.environment)
    : undefined;

  const usedAccess = current.accessToken;
  const usedRefresh = current.refreshToken;

  let url = TRAKT_TOKEN_URL;
  let headers;
  let bodyPayload;
  if (current.provider === 'trakt') {
    const redirectUri =
      credential(deps.settings, 'trakt:redirectUri', TRAKT_REDIRECT_URI_ENV, deps.environment) ||
      DEFAULT_TRAKT_REDIRECT_URI;
    headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': clientId,
    };
    bodyPayload = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: usedRefresh,
      client_id: clientId,
      redirect_uri: redirectUri,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    });
  } else if (current.provider === 'simkl') {
    url = SIMKL_TOKEN_URL;
    headers = { 'content-type': 'application/json', accept: 'application/json' };
    bodyPayload = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: usedRefresh,
      client_id: clientId,
    });
  } else {
    url = MAL_TOKEN_URL;
    headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: usedRefresh,
      client_id: clientId,
    });
    if (clientSecret) form.set('client_secret', clientSecret);
    bodyPayload = form.toString();
  }

  let response;
  try {
    response = await deps.fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      headers,
      body: bodyPayload,
    });
  } catch {
    throw new SessionError('refresh_failed', `${current.provider} token refresh failed`);
  }
  const body = await response.json().catch(() => null);

  if (response.ok && body && typeof body.access_token === 'string' && body.access_token) {
    // Never overwrite a newer rotation: another process may have refreshed
    // while this request was in flight.
    const latest = await deps.accounts.getSecrets(handle);
    if (!sameCredential(latest, { accessToken: usedAccess, refreshToken: usedRefresh })) return latest;
    const expiresIn = Number(body.expires_in);
    await deps.accounts.updateTokens(handle, {
      accessToken: body.access_token,
      // Preserve rotation: only replace the refresh token when one was sent.
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined,
      tokenType: body.token_type === undefined ? undefined : body.token_type,
      scope: body.scope === undefined ? undefined : body.scope,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? deps.now() + expiresIn * 1000 : null,
    });
    return deps.accounts.getSecrets(handle);
  }

  const errorCode = body && typeof body.error === 'string' ? body.error : '';
  const definitive =
    errorCode === 'invalid_grant';
  if (definitive) {
    const latest = await deps.accounts.getSecrets(handle);
    if (!sameCredential(latest, { accessToken: usedAccess, refreshToken: usedRefresh })) return latest;
    return expire(handle, deps);
  }
  // Any other refresh failure - proxy/gateway 401 without an OAuth error,
  // invalid_client, 5xx, rate limits, network - is transient: keep the account.
  throw new SessionError('refresh_failed', `${current.provider} token refresh failed`);
}

function refresh(handle, deps) {
  const existing = refreshing.get(handle);
  if (existing) return existing;
  const promise = performRefresh(handle, deps).finally(() => {
    if (refreshing.get(handle) === promise) refreshing.delete(handle);
  });
  refreshing.set(handle, promise);
  return promise;
}

// Retry a list call once. Expiry is only allowed when the credential used for
// the retry is still the stored one afterwards: a delayed 401 that belongs to
// an older token must never expire the newer credential that replaced it.
async function retryList(deps, status, secrets, allowExpire) {
  try {
    return await callList(deps, secrets, status);
  } catch (err) {
    if (!allowExpire || !isUnauthorized(err)) throw err;
    const latest = await deps.accounts.getSecrets(secrets.handle);
    if (sameCredential(latest, secrets)) return expire(secrets.handle, deps);
    throw err;
  }
}

async function fetchLinkedList(options = {}) {
  const handle = options.handle;
  const status = options.status;
  const deps = dependencies(options);
  if (!STATUSES.has(status)) {
    throw new lists.ListError('unsupported_status', 'unsupported list status');
  }

  let secrets = await deps.accounts.getSecrets(handle);
  if (secrets.status === 'pending') {
    throw new SessionError('account_not_linked', 'linked account is not ready');
  }
  if (secrets.status === 'expired') {
    throw new SessionError('account_expired', 'linked account has expired');
  }
  if (secrets.status === 'error') {
    throw new SessionError('account_error', 'linked account is in an error state');
  }

  let refreshed = false;
  if (expiredAt(secrets.expiresAt, deps.now())) {
    if (!REFRESHABLE.has(secrets.provider)) return expire(handle, deps);
    secrets = await refresh(handle, deps);
    refreshed = true;
  }

  try {
    return await callList(deps, secrets, status);
  } catch (err) {
    if (!isUnauthorized(err)) throw err;
    // The 401 may be delayed: another request could have rotated the
    // credential after this call started.
    const latest = await deps.accounts.getSecrets(handle);
    if (!sameCredential(latest, secrets)) {
      return retryList(deps, status, latest, false);
    }
    if (!REFRESHABLE.has(secrets.provider)) return expire(handle, deps);
    // A fresh token that is still rejected is a dead grant: never loop.
    if (refreshed) return expire(handle, deps);
    secrets = await refresh(handle, deps);
    return retryList(deps, status, secrets, true);
  }
}

module.exports = { fetchLinkedList, SessionError };
