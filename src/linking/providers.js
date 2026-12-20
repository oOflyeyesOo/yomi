// Fixed account-linking endpoints per provider. Everything here is a
// constant, so callers only ever combine these URLs with encoded values.
const pkg = require('../../package.json');

const APP_NAME = 'yomi';
const APP_VERSION = typeof pkg.version === 'string' && pkg.version ? pkg.version : '1.0';
const DEFAULT_MAL_REDIRECT_URI = 'http://localhost:3000/callback';

const PROVIDERS = Object.freeze({
  anilist: Object.freeze({
    id: 'anilist',
    flow: 'code',
    authorizeUrl: 'https://anilist.co/api/v2/oauth/authorize',
    tokenUrl: 'https://anilist.co/api/v2/oauth/token',
    redirectUri: 'https://anilist.co/api/v2/oauth/pin',
    graphqlUrl: 'https://graphql.anilist.co',
  }),
  trakt: Object.freeze({
    id: 'trakt',
    flow: 'device',
    // OAuth runs on auth.trakt.tv; api.trakt.tv only serves API data.
    deviceCodeUrl: 'https://auth.trakt.tv/oauth/device/code',
    deviceTokenUrl: 'https://auth.trakt.tv/oauth/device/token',
  }),
  simkl: Object.freeze({
    id: 'simkl',
    flow: 'device',
    // Simkl AUTH V2 device/PIN flow (legacy V1 GET /oauth/pin is closed for new apps).
    deviceUrl: 'https://api.simkl.com/oauth2/device',
    tokenUrl: 'https://api.simkl.com/oauth2/token',
    pinVerifyUrl: 'https://simkl.com/pin',
    scope: 'media:read',
  }),
  mal: Object.freeze({
    id: 'mal',
    flow: 'code',
    authorizeUrl: 'https://myanimelist.net/v1/oauth2/authorize',
    tokenUrl: 'https://myanimelist.net/v1/oauth2/token',
    apiUrl: 'https://api.myanimelist.net/v2',
  }),
  kitsu: Object.freeze({
    id: 'kitsu',
    flow: 'username',
    // Public read-only anime lists by username/slug (no password auth stored).
    apiUrl: 'https://kitsu.io/api/edge',
  }),
});

const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

function get(provider) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, provider) ? PROVIDERS[provider] : null;
}

function isSupported(provider) {
  return get(provider) !== null;
}

function isHttpsUrl(value) {
  return typeof value === 'string' && /^https:\/\/[^\s]+$/.test(value);
}

function anilistAuthorizeUrl(clientId, redirectUri, state) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri || PROVIDERS.anilist.redirectUri,
  });
  if (state) params.set('state', state);
  return `${PROVIDERS.anilist.authorizeUrl}?${params.toString()}`;
}

function malAuthorizeUrl(clientId, codeChallenge, redirectUri, state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: 'plain',
    redirect_uri: redirectUri || DEFAULT_MAL_REDIRECT_URI,
  });
  if (state) params.set('state', state);
  return `${PROVIDERS.mal.authorizeUrl}?${params.toString()}`;
}

function authWindow(body, now) {
  const expiresIn = Number(body && body.expires_in);
  const interval = Number(body && body.interval);
  return {
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null,
    intervalSeconds: Number.isFinite(interval) && interval > 0 ? interval : 5,
  };
}

function traktDeviceAuth(body, now) {
  return {
    type: 'device',
    verificationUrl: String((body && body.verification_url) || 'https://auth.trakt.tv/activate'),
    userCode: String((body && body.user_code) || ''),
    ...authWindow(body, now),
  };
}

function simklPinAuth(body, now) {
  const complete = body && typeof body.verification_uri_complete === 'string' && isHttpsUrl(body.verification_uri_complete)
    ? body.verification_uri_complete
    : null;
  return {
    type: 'pin',
    // verification_uri is the RFC 8628 spelling; verification_url is a legacy alias.
    verificationUrl: String((body && (body.verification_uri || body.verification_url)) || PROVIDERS.simkl.pinVerifyUrl),
    ...(complete ? { verificationUrlComplete: complete } : {}),
    userCode: String((body && body.user_code) || ''),
    ...authWindow(body, now),
  };
}

// Simkl wants client_id, app-name and app-version on every request.
function simklParams(clientId) {
  const params = new URLSearchParams({ 'app-name': APP_NAME, 'app-version': APP_VERSION });
  if (clientId) params.set('client_id', clientId);
  return params;
}

module.exports = {
  PROVIDERS,
  PROVIDER_IDS,
  APP_NAME,
  APP_VERSION,
  DEFAULT_MAL_REDIRECT_URI,
  get,
  isSupported,
  isHttpsUrl,
  anilistAuthorizeUrl,
  malAuthorizeUrl,
  traktDeviceAuth,
  simklPinAuth,
  simklParams,
};