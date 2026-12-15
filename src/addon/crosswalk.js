// Local multi-source ID crosswalk (Fribb anime-lists, build-time extracted
// to compact [mal, anilist, kitsu, anidb] tuples — see
// scripts/extract-crosswalk.js). Loaded once at startup; a missing or
// corrupt file simply yields an empty crosswalk and callers fall back to
// the Yuna/AniList/Kitsu runtime lookups.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATH = path.join(__dirname, 'data', 'crosswalk.json');

function loadCrosswalk(filePath) {
  const byMal = new Map();
  const byAnilist = new Map();
  const byKitsu = new Map();
  const byAnidb = new Map();
  let entries = 0;
  try {
    const tuples = JSON.parse(fs.readFileSync(filePath || process.env.ANIME_META_CROSSWALK_PATH || DEFAULT_PATH, 'utf8'));
    if (!Array.isArray(tuples)) throw new Error('crosswalk is not an array');
    for (const [malId, anilistId, kitsuId, anidbId, imdbId] of tuples) {
      const record = {
        malId: malId || null,
        anilistId: anilistId || null,
        kitsuId: kitsuId || null,
        anidbId: anidbId || null,
        imdbId: typeof imdbId === 'string' && imdbId ? imdbId : null,
      };
      if (record.malId) byMal.set(record.malId, record);
      if (record.anilistId) byAnilist.set(record.anilistId, record);
      if (record.kitsuId) byKitsu.set(record.kitsuId, record);
      if (record.anidbId) byAnidb.set(record.anidbId, record);
      entries++;
    }
  } catch (err) {
    console.warn('[anime-meta] crosswalk unavailable:', err.message);
  }
  const index = {
    entries,
    byMalId: (id) => byMal.get(id) || null,
    byAnilistId: (id) => byAnilist.get(id) || null,
    byKitsuId: (id) => byKitsu.get(id) || null,
    byAnidbId: (id) => byAnidb.get(id) || null,
  };
  return index;
}

module.exports = { loadCrosswalk };
