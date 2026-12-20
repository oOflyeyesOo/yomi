// Linked tracking-account store: OAuth tokens for AniList, Trakt and Simkl,
// encrypted by src/lib/secrets.js before they reach SQLite.
//
// Handles are opaque random strings, and every read or revoke goes through the
// handle only. Public records never include token columns; internal callers use
// getSecrets() and must not log its result.
const crypto = require('node:crypto');
const db = require('./db');
const secrets = require('./lib/secrets');
const storeGuard = require('./lib/storeGuard');

const PROVIDERS = Object.freeze(['anilist', 'trakt', 'simkl', 'mal', 'kitsu']);
const STATUSES = Object.freeze(['pending', 'linked', 'error', 'expired']);
const HANDLE_PATTERN = /^ya_[A-Za-z0-9_-]{20,}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

// Fixed code strings only: provider responses, tokens and handles must never
// end up in an error message that leaves the process.
class AccountsError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AccountsError';
    this.code = code;
    this.status = status;
  }
}

function assertHandle(handle) {
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) {
    throw new AccountsError('INVALID_HANDLE', 'invalid account handle');
  }
}

function assertProvider(provider) {
  if (typeof provider !== 'string' || !PROVIDERS.includes(provider)) {
    throw new AccountsError('INVALID_PROVIDER', 'invalid account provider');
  }
}

function optionalString(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', `invalid account field: ${field}`);
  }
  return value;
}

function optionalTimestamp(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', `invalid account field: ${field}`);
  }
  return value;
}

function serializeMeta(meta) {
  if (meta === undefined || meta === null) return null;
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', 'invalid account field: meta');
  }
  try {
    return JSON.stringify(meta);
  } catch {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', 'invalid account field: meta');
  }
}

function parseMeta(text) {
  if (typeof text !== 'string' || text === '') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// A successful token update makes any stored error code stale: the admin
// console renders meta.error regardless of status. Clear only that key when
// the caller passed no meta; an explicit meta is stored exactly as given.
function metaForUpdate(stored, provided) {
  if (provided !== undefined) return serializeMeta(provided);
  const meta = parseMeta(stored);
  if (!meta || !Object.prototype.hasOwnProperty.call(meta, 'error')) return stored;
  delete meta.error;
  return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

function rowFor(handle) {
  assertHandle(handle);
  return db.prepare('SELECT * FROM linked_accounts WHERE handle = ?').get(handle) || null;
}

function requireRow(handle) {
  const row = rowFor(handle);
  if (!row) throw new AccountsError('ACCOUNT_NOT_FOUND', 'linked account not found', 404);
  return row;
}

// An in-memory database - the automatic fallback or an explicit
// DB_PATH=:memory: - would accept a write and drop it on restart. Linking
// secrets must not report success unless the backing DB persists. Deletion
// stays allowed: it never promises a secret was kept.
function assertPersistentStorage() {
  const storage = typeof db.dbStatus === 'function' ? db.dbStatus() : { mode: 'sqlite', fallback: false };
  if (storage && (storage.fallback || storage.mode === 'memory')) {
    throw new AccountsError('ACCOUNTS_NOT_PERSISTENT', 'linked accounts require persistent database storage', 503);
  }
}

// The shared guard spans both encrypted stores, so account writes are refused
// while only settings are unreadable too. The server maps SecretError on
// account routes to a fixed 503; there is no dedicated ACCOUNTS_LOCKED entry
// yet, so a locked key surfaces through that existing contract.
function assertStoredTokensReadable() {
  try {
    storeGuard.assertStoredSecretsReadable();
  } catch (err) {
    if (err && err.code === 'STORE_LOCKED') {
      throw new secrets.SecretError('DECRYPT_FAILED', 'secret could not be decrypted');
    }
    throw err;
  }
}

// Whitelisted columns only: token columns never leave the store through here.
function toSafe(row) {
  return {
    handle: row.handle,
    provider: row.provider,
    accountId: row.account_id,
    label: row.label,
    status: row.status,
    tokenType: row.token_type,
    scope: row.scope,
    expiresAt: row.expires_at,
    refreshExpiresAt: row.refresh_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    meta: parseMeta(row.meta),
  };
}

function newHandle() {
  return `ya_${crypto.randomBytes(24).toString('base64url')}`;
}

function createPending(options) {
  const provider = options && typeof options === 'object' ? options.provider : undefined;
  assertProvider(provider);
  assertPersistentStorage();
  const exists = db.prepare('SELECT 1 FROM linked_accounts WHERE handle = ?');
  let handle = newHandle();
  while (exists.get(handle)) handle = newHandle();
  const now = Date.now();
  db.prepare(
    `INSERT INTO linked_accounts (handle, provider, status, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?)`
  ).run(handle, provider, now, now);
  return { handle, provider, status: 'pending', createdAt: now };
}

function get(handle) {
  const row = rowFor(handle);
  return row ? toSafe(row) : null;
}

function list() {
  return db
    .prepare('SELECT * FROM linked_accounts ORDER BY updated_at DESC, handle ASC')
    .all()
    .map(toSafe);
}

// Only a pending handle can be completed, and only by the provider that
// created it: this blocks finishing another flow's handle even if it leaks.
function upsertLinked(handle, details) {
  const row = requireRow(handle);
  const input = details && typeof details === 'object' ? details : {};
  assertProvider(input.provider);
  if (input.provider !== row.provider) {
    throw new AccountsError('PROVIDER_MISMATCH', 'provider does not match the pending account');
  }
  if (row.status !== 'pending') {
    throw new AccountsError('ACCOUNT_NOT_PENDING', 'account is not pending');
  }
  assertPersistentStorage();
  const accountId = optionalString(input.accountId, 'accountId');
  const label = optionalString(input.label, 'label');
  const accessToken = optionalString(input.accessToken, 'accessToken');
  const refreshToken = optionalString(input.refreshToken, 'refreshToken');
  const tokenType = optionalString(input.tokenType, 'tokenType');
  const scope = optionalString(input.scope, 'scope');
  const expiresAt = optionalTimestamp(input.expiresAt, 'expiresAt');
  const refreshExpiresAt = optionalTimestamp(input.refreshExpiresAt, 'refreshExpiresAt');
  const meta = serializeMeta(input.meta);
  if (!accessToken && !refreshToken) {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', 'invalid account field: tokens');
  }
  // Ciphertext only: a failure here aborts before the row is touched.
  assertStoredTokensReadable();
  const accessCipher = accessToken ? secrets.encrypt(`${row.provider}:${handle}:access`, accessToken) : null;
  const refreshCipher = refreshToken
    ? secrets.encrypt(`${row.provider}:${handle}:refresh`, refreshToken)
    : null;
  const now = Date.now();
  db.prepare(
    `UPDATE linked_accounts
        SET account_id = ?, label = ?, status = 'linked', access_token = ?, refresh_token = ?,
            token_type = ?, scope = ?, expires_at = ?, refresh_expires_at = ?, meta = ?, updated_at = ?
      WHERE handle = ?`
  ).run(
    accountId,
    label,
    accessCipher,
    refreshCipher,
    tokenType,
    scope,
    expiresAt,
    refreshExpiresAt,
    meta,
    now,
    handle
  );
  return get(handle);
}

// Refresh/update tokens for an already linked account. Used for Trakt/Simkl
// token refresh; AniList has no refresh token.
function updateTokens(handle, details) {
  const row = requireRow(handle);
  if (row.status !== 'linked' && row.status !== 'expired' && row.status !== 'error') {
    throw new AccountsError('ACCOUNT_NOT_LINKED', 'account is not linked');
  }
  const input = details && typeof details === 'object' ? details : {};
  assertPersistentStorage();
  const accountId = input.accountId === undefined ? row.account_id : optionalString(input.accountId, 'accountId');
  const label = input.label === undefined ? row.label : optionalString(input.label, 'label');
  const accessToken = input.accessToken === undefined ? undefined : optionalString(input.accessToken, 'accessToken');
  const refreshToken = input.refreshToken === undefined ? undefined : optionalString(input.refreshToken, 'refreshToken');
  const tokenType = input.tokenType === undefined ? row.token_type : optionalString(input.tokenType, 'tokenType');
  const scope = input.scope === undefined ? row.scope : optionalString(input.scope, 'scope');
  const expiresAt = input.expiresAt === undefined ? row.expires_at : optionalTimestamp(input.expiresAt, 'expiresAt');
  const refreshExpiresAt = input.refreshExpiresAt === undefined ? row.refresh_expires_at : optionalTimestamp(input.refreshExpiresAt, 'refreshExpiresAt');
  const meta = metaForUpdate(row.meta, input.meta);
  assertStoredTokensReadable();
  const accessCipher = accessToken === undefined
    ? row.access_token
    : (accessToken ? secrets.encrypt(`${row.provider}:${handle}:access`, accessToken) : null);
  const refreshCipher = refreshToken === undefined
    ? row.refresh_token
    : (refreshToken ? secrets.encrypt(`${row.provider}:${handle}:refresh`, refreshToken) : null);
  if (!accessCipher && !refreshCipher) {
    throw new AccountsError('INVALID_ACCOUNT_FIELD', 'invalid account field: tokens');
  }
  const now = Date.now();
  db.prepare(
    `UPDATE linked_accounts
        SET account_id = ?, label = ?, status = 'linked', access_token = ?, refresh_token = ?,
            token_type = ?, scope = ?, expires_at = ?, refresh_expires_at = ?, meta = ?, updated_at = ?
      WHERE handle = ?`
  ).run(accountId, label, accessCipher, refreshCipher, tokenType, scope, expiresAt, refreshExpiresAt, meta, now, handle);
  return get(handle);
}

// Decrypted tokens for provider calls. The result is secret: never log it,
// never put it in a response body, and drop it as soon as the call is done.
function getSecrets(handle) {
  const row = requireRow(handle);
  return {
    handle: row.handle,
    provider: row.provider,
    accountId: row.account_id,
    status: row.status,
    accessToken: row.access_token
      ? secrets.decrypt(`${row.provider}:${row.handle}:access`, row.access_token)
      : null,
    refreshToken: row.refresh_token
      ? secrets.decrypt(`${row.provider}:${row.handle}:refresh`, row.refresh_token)
      : null,
    tokenType: row.token_type,
    scope: row.scope,
    expiresAt: row.expires_at,
    refreshExpiresAt: row.refresh_expires_at,
  };
}

// Records a fixed error code without touching the encrypted tokens. The code
// is validated so a caller cannot smuggle a provider message or token in.
function markError(handle, messageCode) {
  const row = requireRow(handle);
  if (typeof messageCode !== 'string' || !ERROR_CODE_PATTERN.test(messageCode)) {
    throw new AccountsError('INVALID_ERROR_CODE', 'invalid error code');
  }
  assertPersistentStorage();
  const meta = parseMeta(row.meta) || {};
  meta.error = messageCode;
  const status = messageCode === 'expired' ? 'expired' : 'error';
  const now = Date.now();
  db.prepare('UPDATE linked_accounts SET status = ?, meta = ?, updated_at = ? WHERE handle = ?').run(
    status,
    JSON.stringify(meta),
    now,
    handle
  );
  return get(handle);
}

function remove(handle) {
  assertHandle(handle);
  const result = db.prepare('DELETE FROM linked_accounts WHERE handle = ?').run(handle);
  return Number(result.changes) > 0;
}

module.exports = {
  createPending,
  get,
  getSecrets,
  list,
  upsertLinked,
  updateTokens,
  markError,
  remove,
  PROVIDERS,
  STATUSES,
  AccountsError,
};