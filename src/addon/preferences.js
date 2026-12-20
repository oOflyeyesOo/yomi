'use strict';

// Stateless addon preferences, carried in the URL as
// /<token>/manifest.json (and /<token>/configure):
//
//   y1-<base64url(UTF-8 JSON)>
//   {"catalogs":["yomi-popular"],"sfw":false,"language":"english",
//    "pageSize":25,"idPreference":"mal"}
//
// account is an optional opaque capability handle for linked-account data -
// never a provider token, username or key. It is omitted from tokens created
// before it existed, so legacy five-key tokens still work.
//
// The token holds no secrets: it is readable, editable and shareable by
// design, so decoding never trusts it. Validation is exact and all-or-
// nothing - one unknown key, wrong type or out-of-range value returns null,
// so data routes reject the token and the editor can offer recovery.
// The version prefix leaves room for a future format.

const TOKEN_PREFIX = 'y1-';

// Bounds keep a hand-crafted URL from becoming a parsing workload. A real
// token with every catalog selected and a maximum account handle is well
// under 1 KB.
const MAX_TOKEN_LENGTH = 8192;
const MAX_CATALOGS = 64;

// Catalog ids are opaque strings from the manifest (yomi-popular,
// anilist-trending, ...). The shape is checked here; membership in the
// manifest is the router's job, so this module stays independent of it.
const CATALOG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Opaque linked-account handle: URL-safe, 16-128 characters. No fixed
// prefix is required, so future handle formats keep working; only the
// character set and length are pinned.
const ACCOUNT_HANDLE = /^[A-Za-z0-9_-]{16,128}$/;

const LANGUAGES = ['english', 'romaji', 'japanese'];
const PAGE_SIZES = [10, 20, 25];
const ID_PREFERENCES = ['mal', 'kitsu', 'anilist'];
const KEYS = ['catalogs', 'sfw', 'language', 'pageSize', 'idPreference'];
const ACCOUNT_KEY = 'account';

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Validate and normalize a preference object.
 * Returns a fresh object with the five required keys plus an account
 * handle (null when absent), or null.
 * Duplicate catalog ids are collapsed (first occurrence wins).
 */
function validatePreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const keys = Object.keys(value);
  if (keys.length > KEYS.length + 1) return null;
  if (!keys.every((key) => key === ACCOUNT_KEY || KEYS.includes(key))) return null;
  if (!KEYS.every((key) => keys.includes(key))) return null;

  const { catalogs, sfw, language, pageSize, idPreference } = value;

  if (!Array.isArray(catalogs) || catalogs.length > MAX_CATALOGS) return null;
  const seen = new Set();
  const ids = [];
  for (const id of catalogs) {
    if (typeof id !== 'string' || !CATALOG_ID.test(id)) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  if (typeof sfw !== 'boolean') return null;
  if (!LANGUAGES.includes(language)) return null;
  if (!PAGE_SIZES.includes(pageSize)) return null;
  if (!ID_PREFERENCES.includes(idPreference)) return null;

  // Absent means no account; an explicit null is not a valid wire value.
  const account = keys.includes(ACCOUNT_KEY) ? value.account : undefined;
  if (account !== undefined && (typeof account !== 'string' || !ACCOUNT_HANDLE.test(account))) return null;

  return { catalogs: ids, sfw, language, pageSize, idPreference, account: account === undefined ? null : account };
}

/**
 * Decode a /<token>/ manifest token.
 * @param {unknown} token
 * @returns {{catalogs: string[], sfw: boolean, language: string, pageSize: number, idPreference: string, account: string|null} | null}
 */
function decodePreferences(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  if (!token.startsWith(TOKEN_PREFIX)) return null;

  const raw = token.slice(TOKEN_PREFIX.length);
  if (!BASE64URL.test(raw)) return null;

  let parsed;
  try {
    const bytes = Buffer.from(raw, 'base64url');
    // Buffer's decoder is lenient; only the canonical spelling is accepted.
    if (bytes.toString('base64url') !== raw) return null;
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }

  return validatePreferences(parsed);
}

/**
 * Encode a preference object as a manifest token.
 * The account handle is optional; null or undefined omits it from the token.
 * Throws TypeError when the object would not decode.
 * @param {object} preferences
 * @returns {string}
 */
function encodePreferences(preferences) {
  let candidate = preferences;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && candidate.account === null) {
    candidate = { ...candidate };
    delete candidate.account;
  }
  const value = validatePreferences(candidate);
  if (!value) throw new TypeError('Invalid Yomi preferences');
  const { account, ...base } = value;
  const payload = account === null ? base : value;
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

module.exports = { TOKEN_PREFIX, decodePreferences, encodePreferences };
