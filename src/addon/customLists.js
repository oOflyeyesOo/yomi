'use strict';

// Operator-configured custom external lists (MDBList JSON feeds and public
// Trakt lists). Stored atomically in <DATA_DIR>/custom-lists.json.
// Strict host allowlist prevents SSRF; all outbound fetches reject redirects
// and enforce a timeout budget.

const fs = require('node:fs');
const path = require('node:path');

const CUSTOM_LISTS_FILE = 'custom-lists.json';
const MAX_CUSTOM_LISTS = 25;
const FETCH_TIMEOUT_MS = 6000;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ALLOWED_HOSTS = new Set(['mdblist.com', 'api.mdblist.com', 'trakt.tv', 'api.trakt.tv']);

function invalid(message) {
  const err = new Error(message);
  err.code = 'INVALID_CUSTOM_LISTS';
  return err;
}

function normalizeCustomListUrl(raw) {
  if (typeof raw !== 'string') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return null;
  if (host === 'mdblist.com' && !url.pathname.endsWith('/json')) {
    url.pathname = url.pathname.replace(/\/+$/, '') + '/json';
  }
  return url.toString();
}

function detectSource(urlString) {
  try {
    const host = new URL(urlString).hostname.toLowerCase();
    if (host.includes('mdblist.com')) return 'mdblist';
    if (host.includes('trakt.tv')) return 'trakt';
  } catch {
    // fall through
  }
  return null;
}

function readCustomLists(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return [];
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(path.join(dataDir, CUSTOM_LISTS_FILE), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const slug = typeof row.slug === 'string' ? row.slug.trim().toLowerCase() : '';
    const name = typeof row.name === 'string' ? row.name.trim().slice(0, 64) : '';
    const url = normalizeCustomListUrl(row.url);
    const source = url ? detectSource(url) : null;
    if (!SLUG_RE.test(slug) || !name || !url || !source || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, name, url, source });
    if (out.length >= MAX_CUSTOM_LISTS) break;
  }
  return out;
}

function writeCustomLists(dataDir, rows) {
  if (!Array.isArray(rows) || rows.length > MAX_CUSTOM_LISTS) {
    throw invalid(`custom lists must be an array of at most ${MAX_CUSTOM_LISTS} entries`);
  }
  const clean = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalid('each list must be an object');
    const slug = typeof row.slug === 'string' ? row.slug.trim().toLowerCase() : '';
    const name = typeof row.name === 'string' ? row.name.trim().slice(0, 64) : '';
    const url = normalizeCustomListUrl(row.url);
    const source = url ? detectSource(url) : null;
    if (!SLUG_RE.test(slug)) throw invalid('slug must match [a-z0-9-] (1-48 chars)');
    if (!name) throw invalid('each list requires a name');
    if (!url || !source) throw invalid('url must be an HTTPS mdblist.com or trakt.tv list URL');
    if (seen.has(slug)) throw invalid('duplicate list slug');
    seen.add(slug);
    clean.push({ slug, name, url, source });
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, CUSTOM_LISTS_FILE);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, target);
  return clean;
}

function customListCatalogs(lists) {
  return (Array.isArray(lists) ? lists : []).map((list) => ({
    id: `yomi-list-${list.slug}`,
    name: list.name,
    type: 'anime',
    extra: [{ name: 'skip' }],
    customSource: list.source,
  }));
}

function parseCustomListItem(item) {
  if (!item || typeof item !== 'object') return null;
  // Trakt wraps items in { show: { ... } } or { movie: { ... } }; MDBList is flat.
  const media = item.show || item.movie || item;
  const ids = media.ids || {};
  const imdbRaw = ids.imdb || media.imdb_id || media.imdb || '';
  const imdbId = typeof imdbRaw === 'string' && /^tt\d+$/.test(imdbRaw.trim().toLowerCase())
    ? imdbRaw.trim().toLowerCase()
    : null;
  const title = typeof media.title === 'string' && media.title.trim() ? media.title.trim().slice(0, 200) : null;
  const year = Number.isInteger(Number(media.year || media.release_year)) ? Number(media.year || media.release_year) : null;
  const malId = Number.isSafeInteger(Number(ids.mal || media.mal_id)) && Number(ids.mal || media.mal_id) > 0
    ? Number(ids.mal || media.mal_id)
    : null;
  if (!imdbId && !malId) return null;
  return {
    id: malId ? `mal:${malId}` : imdbId,
    type: media.mediatype === 'movie' || item.movie ? 'movie' : 'series',
    name: title || imdbId || `mal:${malId}`,
    ...(year && year >= 1900 && year <= 2100 ? { releaseInfo: String(year) } : {}),
  };
}

function traktApiUrlFor(rawUrl) {
  const url = new URL(rawUrl);
  if (url.hostname.toLowerCase() === 'api.trakt.tv') return url.toString();
  // Convert https://trakt.tv/users/<user>/lists/<slug> -> https://api.trakt.tv/users/<user>/lists/<slug>/items
  const m = /^\/users\/([^/]+)\/lists\/([^/]+)\/?$/.exec(url.pathname);
  if (m) return `https://api.trakt.tv/users/${encodeURIComponent(m[1])}/lists/${encodeURIComponent(m[2])}/items`;
  return null;
}

async function fetchCustomListItems(list, { fetchImpl = fetch, traktClientId = null } = {}) {
  if (!list || !list.url) return [];
  let targetUrl = list.url;
  const headers = { accept: 'application/json' };
  if (list.source === 'trakt') {
    const converted = traktApiUrlFor(list.url);
    if (!converted) return [];
    targetUrl = converted;
    headers['trakt-api-version'] = '2';
    if (traktClientId) headers['trakt-api-key'] = traktClientId;
  }
  const response = await fetchImpl(targetUrl, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers,
  });
  if (!response.ok) return [];
  const body = await response.json().catch(() => null);
  const rawItems = Array.isArray(body) ? body : (body && Array.isArray(body.items) ? body.items : []);
  const out = [];
  const seen = new Set();
  for (const item of rawItems) {
    const parsed = parseCustomListItem(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

module.exports = {
  CUSTOM_LISTS_FILE,
  normalizeCustomListUrl,
  readCustomLists,
  writeCustomLists,
  customListCatalogs,
  parseCustomListItem,
  fetchCustomListItems,
};
