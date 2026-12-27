const path = require('node:path');
const express = require('express');
const { decodePreferences } = require('./preferences');
const { buildManifest, accountCatalogs } = require('./manifest');
const { customListCatalogs } = require('./customLists');
const { prefixesFor, titleIdOf } = require('./ids');
const { resolveTitleId } = require('./resolution');

const assets = path.resolve(__dirname, '../../public');

// The stored yomi:publicUrl setting wins over YOMI_PUBLIC_URL. It is read at
// call time so an admin change applies without a restart; an unavailable
// settings store falls back to the environment, and manifest.js then falls
// back to the request origin.
function publicUrlFor(settings) {
  const fallback = process.env.YOMI_PUBLIC_URL || '';
  try {
    const store = settings || require('../settings');
    const value = store.resolve('yomi:publicUrl', fallback).value;
    return typeof value === 'string' ? value : '';
  } catch {
    return fallback;
  }
}

// Account rows are only exposed while the account is linked: pending,
// expired and errored rows have no usable list access.
function linkedAccountCatalogs(preferences, accounts) {
  if (!preferences || typeof preferences !== 'object') return [];
  if (Array.isArray(preferences.accounts) && preferences.accounts.length > 0) {
    const linked = [];
    for (const handle of preferences.accounts) {
      try {
        const account = accounts.get(handle);
        if (account && account.status === 'linked') linked.push(account.provider);
      } catch {
        // Skip invalid/revoked handles.
      }
    }
    return linked.length ? accountCatalogs(linked) : [];
  }
  const handle = preferences.account;
  if (typeof handle !== 'string' || !handle) return [];
  try {
    const account = accounts.get(handle);
    return account && account.status === 'linked' ? accountCatalogs(null, account.provider) : [];
  } catch {
    return [];
  }
}

// Episode mapping lookup for a resolved MAL id: checks the in-memory index
// first, then falls back to the SQLite mapping store when healthy.
function episodesFor(state, malId) {
  if (!Number.isInteger(malId) || malId <= 0) return null;
  const index = state && state.episodeIndex;
  if (index && typeof index === 'object' && Object.prototype.hasOwnProperty.call(index, String(malId))) {
    const entry = index[String(malId)];
    if (entry && typeof entry === 'object') return entry;
  }
  try {
    const db = require('../db');
    const dbState = typeof db.dbStatus === 'function' ? db.dbStatus() : null;
    if (!dbState || dbState.mode !== 'sqlite' || dbState.fallback) return null;
    const mappingStore = require('./mappingStore');
    return mappingStore.lookupEpisodes(db, malId);
  } catch {
    return null;
  }
}

// Both installs share one handler. Express removes the mount prefix, keeping
// catalog extras encoded until the catalog parser sees them.
function addonRoutes({ manifest, state, handler, settings = null, accountStore = null }) {
  const accounts = accountStore || require('../accounts');
  const root = express.Router();
  const addon = express.Router({ mergeParams: true });
  for (const file of ['yomi-logo.svg', 'yomi-banner.svg']) {
    root.get(`/${file}`, (_req, res) => res.sendFile(file, { root: assets }));
  }

  // Unlike the addon, this API accepts title identifiers only, never videos.
  root.get('/v4/mappings/:kind/:value', async (req, res, next) => {
    // A refresh can resolve a miss or change the candidate set immediately.
    res.set('Cache-Control', 'no-store');
    const includeRaw = req.query && req.query.include;
    if (includeRaw !== undefined && includeRaw !== '' && includeRaw !== 'episodes') {
      return res.status(400).json({ error: 'Invalid include parameter' });
    }
    const includeEpisodes = includeRaw === 'episodes';
    const { kind, value } = req.params;
    const valid = kind === 'imdb' ? /^tt\d+$/.test(value)
      : kind === 'animeplanet' ? /^[a-z0-9][a-z0-9-]*$/.test(value)
      : /^(mal|anilist|anidb|kitsu|tmdb|tvdb|simkl)$/.test(kind) && /^\d+$/.test(value);
    const id = valid && titleIdOf(`${kind}:${value}`);
    if (!id) return res.status(400).json({ error: 'Invalid title identifier' });
    try {
      const data = await resolveTitleId(state, id);
      if (!data) return res.status(404).json({ error: 'No mapping found' });
      const payload = includeEpisodes && data.malId ? { ...data, episodes: episodesFor(state, data.malId) } : data;
      return res.status(data.ambiguous ? 409 : 200).json({ data: payload });
    } catch (err) {
      next(err);
    }
  });

  // Anime-scoped mapping extension: keeps Jikan /v4/anime/:id payloads pure.
  root.get('/v4/anime/:id/mappings', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const rawId = String(req.params.id || '');
    const id = /^\d+$/.test(rawId) && titleIdOf(`mal:${rawId}`);
    if (!id) return res.status(400).json({ error: 'Invalid title identifier' });
    try {
      const data = await resolveTitleId(state, id);
      if (!data) return res.status(404).json({ error: 'No mapping found' });
      const payload = data.malId ? { ...data, episodes: episodesFor(state, data.malId) } : data;
      return res.status(data.ambiguous ? 409 : 200).json({ data: payload });
    } catch (err) {
      next(err);
    }
  });

  // The editor can recover a truncated link. Data routes must fail closed.
  // The page is static, but its URL may carry a capability handle: keep it
  // out of shared caches and send no Referer for anything it navigates to.
  addon.get('/configure', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    return res.sendFile('configure.html', { root: assets });
  });
  addon.use((req, res, next) => {
    if (req.params.token) {
      const prefs = decodePreferences(req.params.token);
      if (!prefs) return res.status(400).json({ error: 'Invalid Yomi configuration' });
      req.preferences = prefs;
    }
    next();
  });
  addon.get('/manifest.json', (req, res) => {
    const base = { ...manifest, idPrefixes: prefixesFor(state.crosswalk, state.localMappings, state.idIndex) };
    const extra = [
      ...linkedAccountCatalogs(req.preferences, accounts),
      ...customListCatalogs(req.preferences?.sfw ? [] : state.customLists),
    ];
    res
      .set('Cache-Control', 'no-store')
      .json(buildManifest(base, req, req.preferences, publicUrlFor(settings), { accountCatalogs: extra }));
  });
  // Full catalog list for the configure page: a token-scoped manifest filters
  // catalogs by the token's own selection, so the editor cannot rebuild its
  // list from that response alone. Account rows follow the same linked gate.
  addon.get('/configure/catalogs.json', (req, res) => {
    const extra = [
      ...linkedAccountCatalogs(req.preferences, accounts),
      ...customListCatalogs(state.customLists),
    ];
    const full = buildManifest(manifest, null, null, null, { accountCatalogs: extra });
    res.set('Cache-Control', 'no-store').json({ catalogs: full ? full.catalogs : [] });
  });
  addon.get(['/catalog/*', '/meta/*'], handler);
  root.use('/:token(y1-[A-Za-z0-9_-]+)', addon);
  root.use(addon);
  return root;
}

module.exports = { addonRoutes };
