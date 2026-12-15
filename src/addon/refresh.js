// Nightly dataset refresher.
//
// Once a day (and at startup when the on-disk crosswalk is stale) this
// rebuilds the local datasets anime-meta resolves from at runtime:
//   1. crosswalk.json — Fribb (primary) + Otaku-Mappings gap-fill +
//      hand edits, in the same compact tuple format the image bakes in
//      (see scripts/extract-crosswalk.js + scripts/merge-crosswalk.py).
//   2. anibridge-index.json — AniBridge episode-level mappings reduced to
//      per-MAL ranges {season, from, to, offset} for IMDb episode lookup.
//   3. kitsu-catalogs.json — trending/upcoming/ova/special snapshots.
// Baked-in files remain the fallback; every step soft-fails and keeps the
// last good dataset. Disabled with ANIME_META_REFRESH_DISABLED=true.
const fs = require('node:fs');
const path = require('node:path');
const { loadCrosswalk } = require('./crosswalk');
const { getKitsuCatalog } = require('./external');

const DATA_DIR = process.env.ANIME_META_DATA_DIR
  || path.dirname(process.env.DB_PATH && process.env.DB_PATH !== ':memory:'
    ? process.env.DB_PATH
    : path.join(__dirname, '..', '..', 'data', 'cache.db'));
const FRIBB_REF_DEFAULT = 'aeaaf9b5b1647be4aa20541b669c017d127d22a8';
const OTAKU_REF_DEFAULT = '58f5e5799c3513fc047f308ce54c9c5435befed9';
const STALE_MS = 20 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function intOrZero(value) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function nz(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// --- pure builders (unit tested in test/refresh.test.js) ---

// Port of scripts/extract-crosswalk.js: Fribb entries -> deduped
// [mal, anilist, kitsu, anidb] tuples in source order.
function extractFribbTuples(entries) {
  const byKey = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const malId = intOrZero(entry && entry.mal_id);
    const anilistId = intOrZero(entry && entry.anilist_id);
    const kitsuId = intOrZero(entry && entry.kitsu_id);
    const anidbId = intOrZero(entry && entry.anidb_id);
    if (!(malId || anilistId || kitsuId || anidbId)) continue;
    const key = malId || anilistId || kitsuId || anidbId;
    if (!byKey.has(key)) byKey.set(key, [malId, anilistId, kitsuId, anidbId]);
  }
  return [...byKey.values()];
}

// Port of scripts/merge-crosswalk.py: Fribb-primary (conflicts keep
// Fribb), Otaku fills missing axes and supplies imdb_id, Otaku-only MAL
// rows with any axis are appended, mal-less Fribb tuples pass through,
// then the hand-edits overlay wins over both (including clearing links).
function mergeTuples(fribbTuples, otakuRows, edits) {
  const otakuByMal = new Map();
  for (const row of otakuRows || []) {
    const malId = nz(row && row.malId);
    if (malId && !otakuByMal.has(malId)) {
      otakuByMal.set(malId, [
        malId,
        nz(row.anilistId),
        nz(row.kitsuId),
        nz(row.anidbId),
        typeof row.imdbId === 'string' && row.imdbId.trim() ? row.imdbId.trim() : null,
      ]);
    }
  }

  const merged = [];
  const seenMal = new Set();
  for (const tup of fribbTuples || []) {
    const parts = (Array.isArray(tup) ? tup : []).slice(0, 4);
    let mal = nz(parts[0]);
    let anilist = nz(parts[1]);
    let kitsu = nz(parts[2]);
    let anidb = nz(parts[3]);
    let imdbId = null;
    if (mal > 0) {
      seenMal.add(mal);
      const other = otakuByMal.get(mal);
      if (other) {
        anilist = anilist || other[1];
        kitsu = kitsu || other[2];
        anidb = anidb || other[3];
        imdbId = other[4];
      }
    }
    merged.push([mal, anilist, kitsu, anidb, imdbId]);
  }
  for (const row of otakuByMal.values()) {
    if (seenMal.has(row[0])) continue;
    if (row[1] || row[2] || row[3] || row[4]) merged.push([...row]);
  }

  const editMap = edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {};
  const byMalRow = new Map();
  for (const row of merged) {
    if (row[0] > 0 && !byMalRow.has(row[0])) byMalRow.set(row[0], row);
  }
  for (const [malKey, change] of Object.entries(editMap)) {
    const mal = nz(malKey);
    if (!mal || !change || typeof change !== 'object') continue;
    const isNew = !byMalRow.has(mal);
    const row = isNew ? [mal, 0, 0, 0, null] : byMalRow.get(mal);
    if ('anilist_id' in change) row[1] = nz(change.anilist_id);
    if ('kitsu_id' in change) row[2] = nz(change.kitsu_id);
    if ('anidb_id' in change) row[3] = nz(change.anidb_id);
    if ('imdb_id' in change) {
      row[4] = typeof change.imdb_id === 'string' && change.imdb_id.trim() ? change.imdb_id.trim() : null;
    }
    if (isNew && (row[1] || row[2] || row[3] || row[4])) {
      merged.push(row);
      byMalRow.set(mal, row);
    }
  }
  return merged;
}

function parseRangePart(part) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(String(part || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : start;
  return Number.isInteger(start) && Number.isInteger(end) && end >= start ? [start, end] : null;
}

// Reduce AniBridge mappings.min.json to a compact per-MAL episode index:
// source ranges are MAL-entry-global episode numbers. AniBridge links
// shows mal<->tvdb<->tmdb (there are no imdb_show edges for TV), so the
// tmdb_show season scopes are the bridge: they mirror IMDb's season
// numbering, and the show's IMDb id itself comes from the crosswalk /
// Lumiere at runtime. The TVDB show id is kept for fanart clearlogos.
function buildEpisodeIndex(mappings) {
  const index = {};
  if (!mappings || typeof mappings !== 'object') return index;
  for (const [descriptor, targets] of Object.entries(mappings)) {
    const malMatch = /^mal:(\d+)$/.exec(descriptor);
    if (!malMatch || !targets || typeof targets !== 'object') continue;
    let tmdbId = null;
    let tvdbId = null;
    const ranges = [];
    for (const [target, rangeMap] of Object.entries(targets)) {
      const tvdbMatch = /^tvdb_show:(\d+)(?::s(\d+))?$/.exec(target);
      if (tvdbMatch && tvdbId === null) tvdbId = Number(tvdbMatch[1]);
      const tmdbMatch = /^tmdb_show:(\d+)(?::s(\d+))?$/.exec(target);
      if (!tmdbMatch) continue;
      if (tmdbId === null) tmdbId = Number(tmdbMatch[1]);
      const season = tmdbMatch[2] !== undefined ? Number(tmdbMatch[2]) : 1;
      if (!rangeMap || typeof rangeMap !== 'object') continue;
      for (const [srcRange, tgtRange] of Object.entries(rangeMap)) {
        const src = parseRangePart(String(srcRange).split(',')[0].split('|')[0]);
        const tgt = parseRangePart(String(tgtRange || '').split(',')[0].split('|')[0]);
        if (!src || !tgt) continue;
        ranges.push({ s: season, a: src[0], b: src[1], o: tgt[0] - src[0] });
      }
    }
    if (tmdbId && ranges.length) {
      ranges.sort((x, y) => x.a - y.a || x.s - y.s);
      index[malMatch[1]] = { tmdbId, tvdbId, ranges };
    }
  }
  return index;
}

function makeEpisodeLookup(index, malId, imdbId) {
  const entry = index && malId ? index[String(malId)] : null;
  if (!entry || !Array.isArray(entry.ranges)) return () => null;
  return (absoluteEpisode) => {
    if (!Number.isInteger(absoluteEpisode)) return null;
    for (const r of entry.ranges) {
      if (absoluteEpisode >= r.a && absoluteEpisode <= r.b) {
        return { imdbId: imdbId || null, imdbSeason: r.s, imdbEpisode: absoluteEpisode + r.o };
      }
    }
    return null;
  };
}

// --- refresh steps ---

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, filePath);
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function refreshAll(callbacks = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let crosswalk = null;

  // 1) Crosswalk: Fribb + Otaku-Mappings + hand edits.
  try {
    const fribbRef = process.env.FRIBB_REF || FRIBB_REF_DEFAULT;
    const fribbJson = await fetchJson(
      `https://raw.githubusercontent.com/Fribb/anime-lists/${fribbRef}/anime-list-full.json`,
      60000
    );
    const otakuRef = process.env.OTAKU_REF || OTAKU_REF_DEFAULT;
    const otakuRes = await fetch(
      `https://raw.githubusercontent.com/Goldenfreddy0703/Otaku-Mappings/${otakuRef}/anime_mappings.db`,
      { signal: AbortSignal.timeout(60000) }
    );
    if (!otakuRes.ok) throw new Error(`otaku db HTTP ${otakuRes.status}`);
    const tmpDb = path.join(DATA_DIR, '.otaku-tmp.db');
    fs.writeFileSync(tmpDb, Buffer.from(await otakuRes.arrayBuffer()));
    let otakuRows = [];
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(tmpDb, { readOnly: true });
      try {
        otakuRows = db
          .prepare('SELECT mal_id, anilist_id, kitsu_id, anidb_id, imdb_id FROM anime WHERE mal_id IS NOT NULL')
          .all()
          .map((r) => ({
            malId: nz(r.mal_id),
            anilistId: nz(r.anilist_id),
            kitsuId: nz(r.kitsu_id),
            anidbId: nz(r.anidb_id),
            imdbId: typeof r.imdb_id === 'string' && r.imdb_id.trim() ? r.imdb_id.trim() : null,
          }));
      } finally {
        db.close();
      }
    } finally {
      try {
        fs.unlinkSync(tmpDb);
      } catch {
        /* temp file already gone */
      }
    }
    const edits =
      readJsonIfExists(path.join(DATA_DIR, 'crosswalk-edits.json')) ||
      readJsonIfExists(path.join(__dirname, 'data', 'crosswalk-edits.json')) ||
      {};
    const merged = mergeTuples(extractFribbTuples(fribbJson), otakuRows, edits);
    const crosswalkPath = path.join(DATA_DIR, 'crosswalk.json');
    writeJsonAtomic(crosswalkPath, merged);
    crosswalk = loadCrosswalk(crosswalkPath);
    if (typeof callbacks.onCrosswalk === 'function') callbacks.onCrosswalk(crosswalk);
    console.log(`[anime-meta] crosswalk refreshed: ${merged.length} entries`);
  } catch (err) {
    console.warn('[anime-meta] crosswalk refresh failed (keeping previous):', err.message);
  }

  // 2) AniBridge episode index.
  try {
    const release = await fetchJson(
      'https://api.github.com/repos/anibridge/anibridge-mappings/releases/latest',
      30000
    );
    const asset =
      release && Array.isArray(release.assets)
        ? release.assets.find((a) => a && a.name === 'mappings.min.json')
        : null;
    if (!asset || !asset.browser_download_url) throw new Error('mappings.min.json asset not found');
    const mappings = await fetchJson(asset.browser_download_url, 60000);
    const index = buildEpisodeIndex(mappings);
    writeJsonAtomic(path.join(DATA_DIR, 'anibridge-index.json'), index);
    if (typeof callbacks.onEpisodeIndex === 'function') callbacks.onEpisodeIndex(index);
    console.log(`[anime-meta] anibridge index refreshed: ${Object.keys(index).length} shows`);
  } catch (err) {
    console.warn('[anime-meta] anibridge refresh failed (keeping previous):', err.message);
  }

  // 3) Kitsu catalog snapshots (needs the fresh crosswalk).
  if (crosswalk) {
    try {
      const snapshots = {};
      for (const kind of ['trending', 'upcoming', 'ova', 'special']) {
        const entries = await getKitsuCatalog(kind, 1);
        const previews = [];
        for (const entry of entries) {
          const record = crosswalk.byKitsuId(entry.kitsuId);
          const malId = record && record.malId;
          if (!malId) continue;
          const preview = {
            id: `mal:${malId}`,
            type: kind === 'ova' || kind === 'special' ? 'movie' : 'anime',
            name: entry.name,
            posterShape: 'poster',
          };
          if (entry.poster) preview.poster = entry.poster;
          if (entry.year) preview.releaseInfo = String(entry.year);
          if (entry.rating) preview.imdbRating = entry.rating;
          if (entry.genres && entry.genres.length) preview.genres = entry.genres;
          previews.push(preview);
        }
        snapshots[kind] = previews;
      }
      writeJsonAtomic(path.join(DATA_DIR, 'kitsu-catalogs.json'), snapshots);
      if (typeof callbacks.onSnapshots === 'function') callbacks.onSnapshots(snapshots);
      console.log('[anime-meta] kitsu catalog snapshots refreshed');
    } catch (err) {
      console.warn('[anime-meta] kitsu snapshots failed (keeping previous):', err.message);
    }
  }
}

function startNightlyRefresh(callbacks = {}) {
  if (process.env.ANIME_META_REFRESH_DISABLED === 'true') return;
  let stale = true;
  try {
    const stat = fs.statSync(path.join(DATA_DIR, 'crosswalk.json'));
    stale = Date.now() - stat.mtimeMs > STALE_MS;
    if (!stale) {
      // A previous buggy/partial run can leave an empty index behind;
      // treat a missing or empty anibridge index as stale too.
      const aniStat = fs.statSync(path.join(DATA_DIR, 'anibridge-index.json'));
      stale = aniStat.size <= 2;
    }
  } catch {
    stale = true;
  }
  if (stale) {
    refreshAll(callbacks).catch((err) =>
      console.warn('[anime-meta] nightly refresh failed:', err.message)
    );
  }
  const timer = setInterval(() => {
    refreshAll(callbacks).catch((err) =>
      console.warn('[anime-meta] nightly refresh failed:', err.message)
    );
  }, DAY_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

module.exports = {
  extractFribbTuples,
  mergeTuples,
  buildEpisodeIndex,
  makeEpisodeLookup,
  refreshAll,
  startNightlyRefresh,
};
