// Runtime settings store: encrypted user-supplied values in SQLite, layered
// over environment variables and code defaults.
//
// Values are read at call time so a future admin console can change them
// without a restart. list() deliberately reports only names, whether a value
// is stored, and where the effective value comes from - never the values
// themselves, not even masked fragments.
const db = require('./db');
const secrets = require('./lib/secrets');
const storeGuard = require('./lib/storeGuard');

// Names the admin console offers by default today: provider keys plus the
// OAuth client credentials the linking code reads (src/linking/flow.js,
// src/linking/session.js). AniList needs a client id and secret, Trakt a
// client id (device flow) plus secret and redirect URI (token refresh),
// Simkl only a client id (PIN flow). The pattern below still accepts future
// names, and list() merges names already stored in SQLite, so a name removed
// here stays visible and deletable while a value for it exists.
const KNOWN_NAMES = new Set([
  'fanart:apiKey',
  'lumiere:apiBase',
  'rpdb:apiKey',
  'tmdb:token',
  'topposters:apiKey',
  'tvdb:apiKey',
  'mal:clientId',
  'mal:clientSecret',
  'mal:redirectUri',
  'anilist:clientId',
  'anilist:clientSecret',
  'anilist:redirectUri',
  'trakt:clientId',
  'trakt:clientSecret',
  'trakt:redirectUri',
  'simkl:clientId',
  'yomi:publicUrl',
  'yomi:posterUrlTemplate',
]);

// Environment fallbacks the resolve() callers in src/ use for each known name.
// list() reports only whether one is set, never its value.
const ENV_FALLBACKS = Object.freeze({
  'fanart:apiKey': 'FANART_APIKEY',
  'lumiere:apiBase': 'LUMIERE_API_BASE',
  'rpdb:apiKey': 'RPDB_APIKEY',
  'tmdb:token': 'TMDB_TOKEN',
  'topposters:apiKey': 'TOPPOSTERS_APIKEY',
  'tvdb:apiKey': 'TVDB_APIKEY',
  'mal:clientId': 'MAL_CLIENT_ID',
  'mal:clientSecret': 'MAL_CLIENT_SECRET',
  'mal:redirectUri': 'MAL_REDIRECT_URI',
  'anilist:clientId': 'ANILIST_CLIENT_ID',
  'anilist:clientSecret': 'ANILIST_CLIENT_SECRET',
  'anilist:redirectUri': 'ANILIST_REDIRECT_URI',
  'trakt:clientId': 'TRAKT_CLIENT_ID',
  'trakt:clientSecret': 'TRAKT_CLIENT_SECRET',
  'trakt:redirectUri': 'TRAKT_REDIRECT_URI',
  'simkl:clientId': 'SIMKL_CLIENT_ID',
  'yomi:publicUrl': 'YOMI_PUBLIC_URL',
  'yomi:posterUrlTemplate': 'POSTER_URL_TEMPLATE',
});
// namespace:key - lowercase namespace, no whitespace or path tricks.
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}:[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_NAME_LENGTH = 96;

class SettingsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SettingsError';
    this.code = code;
    this.status = 400;
  }
}

function isValidName(name) {
  return (
    typeof name === 'string' &&
    name.length <= MAX_NAME_LENGTH &&
    (KNOWN_NAMES.has(name) || NAME_PATTERN.test(name))
  );
}

function assertName(name) {
  if (!isValidName(name)) {
    throw new SettingsError('INVALID_SETTING_NAME', 'invalid setting name');
  }
}

function get(name) {
  assertName(name);
  const row = db.prepare('SELECT value FROM settings WHERE name = ?').get(name);
  if (!row) return null;
  return secrets.decrypt(name, row.value);
}

// A memory fallback would accept a value and drop it on restart, so a write
// must fail loudly instead of reporting success for nothing. An explicit
// :memory: database is a supported process-lifetime mode and stays writable.
function assertPersistentStorage() {
  const storage = typeof db.dbStatus === 'function' ? db.dbStatus() : { mode: 'sqlite', fallback: false };
  if (storage.fallback) {
    throw new SettingsError(
      'SETTINGS_NOT_PERSISTENT',
      'settings storage is not persistent: the database is using an in-memory fallback'
    );
  }
}

// A missing or rotated master key must not silently re-key the store: writing
// under a new key leaves every existing row undecryptable while list() still
// reports it as stored. The shared guard spans both encrypted stores, so a
// settings write is refused while only account tokens are unreadable too.
// First use (no stored ciphertext anywhere) may still provision a key.
function assertStoredValuesReadable() {
  try {
    storeGuard.assertStoredSecretsReadable();
  } catch (err) {
    if (err && err.code === 'STORE_LOCKED') {
      throw new SettingsError(
        'SETTINGS_LOCKED',
        'stored settings cannot be decrypted: restore the master key or delete them'
      );
    }
    throw err;
  }
}

function set(name, value) {
  assertName(name);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SettingsError('INVALID_SETTING_VALUE', 'setting value must be a non-empty string');
  }
  assertPersistentStorage();
  assertStoredValuesReadable();
  const payload = secrets.encrypt(name, value);
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(name, payload, updatedAt);
  return updatedAt;
}

function remove(name) {
  assertName(name);
  const result = db.prepare('DELETE FROM settings WHERE name = ?').run(name);
  return Number(result.changes) > 0;
}

// list() source: stored wins; otherwise a configured environment fallback is
// reported by name only (never its value); otherwise the code default.
function sourceFor(name, stored) {
  if (stored.has(name)) return 'stored';
  const envName = ENV_FALLBACKS[name];
  const envValue = envName ? process['env'][envName] : undefined;
  return typeof envValue === 'string' && envValue !== '' ? 'env' : 'default';
}

function list() {
  const stored = new Set(db.prepare('SELECT name FROM settings').all().map((row) => row.name));
  const names = [...new Set([...KNOWN_NAMES, ...stored])].sort();
  return names.map((name) => ({
    name,
    set: stored.has(name),
    source: sourceFor(name, stored),
  }));
}

// Stored value wins over the environment fallback; empty means unset.
function resolve(name, envFallback) {
  assertName(name);
  let stored = null;
  try {
    stored = get(name);
  } catch {
    // A stored value that cannot be decrypted (rotated key, corrupt row)
    // falls through to the environment instead of breaking the caller.
    stored = null;
  }
  if (stored !== null && stored !== '') return { value: stored, source: 'stored' };
  if (envFallback !== undefined && envFallback !== null && envFallback !== '') {
    return { value: envFallback, source: 'env' };
  }
  return { value: undefined, source: 'default' };
}

// Honest storage report: an in-memory fallback keeps settings for this
// process only, and secrets may be locked when no master key is available.
function status() {
  const storage = typeof db.dbStatus === 'function' ? db.dbStatus() : { mode: 'sqlite', fallback: false };
  const persistent = storage.mode === 'sqlite' && !storage.fallback;
  return { storage, persistent, secrets: secrets.keyStatus({ create: false }) };
}

module.exports = { get, set, remove, list, resolve, status, isValidName, SettingsError };
