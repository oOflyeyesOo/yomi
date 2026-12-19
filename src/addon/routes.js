const path = require('node:path');
const express = require('express');
const { decodePreferences } = require('./preferences');
const { buildManifest } = require('./manifest');
const { prefixesFor, titleIdOf } = require('./ids');
const { resolveTitleId } = require('./resolution');

const assets = path.resolve(__dirname, '../../public');

// Both installs share one handler. Express removes the mount prefix, keeping
// catalog extras encoded until the catalog parser sees them.
function addonRoutes({ manifest, state, handler }) {
  const root = express.Router();
  const addon = express.Router({ mergeParams: true });
  for (const file of ['yomi-logo.svg', 'yomi-banner.svg']) {
    root.get(`/${file}`, (_req, res) => res.sendFile(file, { root: assets }));
  }

  // Unlike the addon, this API accepts title identifiers only, never videos.
  root.get('/v4/mappings/:kind/:value', async (req, res, next) => {
    // A refresh can resolve a miss or change the candidate set immediately.
    res.set('Cache-Control', 'no-store');
    const { kind, value } = req.params;
    const valid = kind === 'imdb' ? /^tt\d+$/.test(value)
      : kind === 'animeplanet' ? /^[a-z0-9][a-z0-9-]*$/.test(value)
      : /^(mal|anilist|anidb|kitsu|tmdb|tvdb|simkl)$/.test(kind) && /^\d+$/.test(value);
    const id = valid && titleIdOf(`${kind}:${value}`);
    if (!id) return res.status(400).json({ error: 'Invalid title identifier' });
    try {
      const data = await resolveTitleId(state, id);
      if (!data) return res.status(404).json({ error: 'No mapping found' });
      return res.status(data.ambiguous ? 409 : 200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  // The editor can recover a truncated link. Data routes must fail closed.
  addon.get('/configure', (_req, res) => res.sendFile('configure.html', { root: assets }));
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
    res.set('Cache-Control', 'no-store').json(buildManifest(base, req, req.preferences));
  });
  addon.get(['/catalog/*', '/meta/*'], handler);
  root.use('/:token(y1-[A-Za-z0-9_-]+)', addon);
  root.use(addon);
  return root;
}

module.exports = { addonRoutes };
