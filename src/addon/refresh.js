// Nightly dataset refresher.
//
// Once a day (and at startup when the on-disk crosswalk is stale) this
// rebuilds the local datasets anime-meta resolves from at runtime:
//   1. crosswalk.json — Fribb (primary) + Otaku-Mappings gap-fill +
//      hand edits, in the same compact tuple format the image bakes in
//      (see scripts/extract-crosswalk.js + scripts/merge-crosswalk.py),
//      enriched with Fribb's IMDb/TVDB/TMDB ids where the merged row lacks
//      them.
//   2. anibridge-index.json — AniBridge episode-level mappings reduced to
//      per-MAL ranges {season, from, to, offset} for IMDb episode lookup,
//      plus anibridge-ids.json: the reverse TVDB/TMDB show ownership index
//      (arrays, so split-season ownership stays explicit).
//   3. kitsu-catalogs.json — trending/upcoming/ova/special snapshots.
//   4. alias-index.json — local title/alias search index merged from the
//      Kitsu snapshots (grows with whatever callers add between refreshes).
// Baked-in files remain the fallback; every step soft-fails and keeps the
// last good dataset. Disabled with ANIME_META_REFRESH_DISABLED=true.
const fs = require('node:fs');
const { imdbRanges, addonImdbId } = require('./franchise');
const path = require('node:path');
const { loadCrosswalk } = require('./crosswalk');
const { getKitsuCatalog } = require('./external');
const { createAliasIndex } = require('./aliasIndex');
const { ANIME_META_DATA_DIR: DATA_DIR } = require('../config');
const FRIBB_REF_DEFAULT = 'aeaaf9b5b1647be4aa20541b669c017d127d22a8';
const OTAKU_REF_DEFAULT = '58f5e5799c3513fc047f308ce54c9c5435befed9';
const STALE_MS = 20 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 250;
const MAX_RETRY_AFTER_MS = 30 * 1000;

function intOrZero(value) {
  const n = Number.parseInt(value, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function nz(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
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
        firstImdbId(row.imdbId),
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
      row[4] = firstImdbId(change.imdb_id);
    }
    if (isNew && (row[1] || row[2] || row[3] || row[4])) {
      merged.push(row);
      byMalRow.set(mal, row);
    }
  }
  return merged;
}

function firstImdbId(value) {
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const id = item.trim().toLowerCase();
    if (/^tt\d+$/.test(id)) return id;
  }
  return null;
}

// Fold every Fribb row for a MAL id into the broader ids it can donate.
// IMDb may come from any row; TVDB/TMDB only from non-MOVIE rows because
// both id spaces are shared between movies and shows upstream and these
// indexes are show-oriented.
function fribbBroaderIds(fribbEntries) {
  const byMal = new Map();
  for (const entry of Array.isArray(fribbEntries) ? fribbEntries : []) {
    const malId = nz(entry && entry.mal_id);
    if (!malId) continue;
    let ids = byMal.get(malId);
    if (!ids) byMal.set(malId, (ids = { imdbId: null, tvdbId: 0, tmdbId: 0 }));
    ids.imdbId = ids.imdbId || firstImdbId(entry.imdb_id);
    if (String(entry.type || '').toUpperCase() === 'MOVIE') continue;
    ids.tvdbId = ids.tvdbId || nz(entry.tvdb_id);
    ids.tmdbId = ids.tmdbId || nz(entry.themoviedb_id && entry.themoviedb_id.tv);
  }
  return byMal;
}

// Fill IMDb/TVDB/TMDB from Fribb rows where the merged crosswalk lacks them.
// Existing values always win and an invalid existing IMDb id counts as
// missing, so a bad Otaku value cannot block the Fribb fallback. Rows with
// nothing to add keep their compact shape.
function enrichTuplesWithBroaderIds(tuples, fribbEntries) {
  const byMal = fribbBroaderIds(fribbEntries);
  const out = [];
  for (const tuple of Array.isArray(tuples) ? tuples : []) {
    if (!Array.isArray(tuple)) continue;
    const row = tuple.slice();
    const malId = nz(row[0]);
    const fribb = malId ? byMal.get(malId) : null;
    if (!fribb) {
      out.push(row);
      continue;
    }
    const imdbId = firstImdbId(row[4]) || fribb.imdbId;
    const tvdbId = nz(row[5]) || fribb.tvdbId;
    const tmdbId = nz(row[6]) || fribb.tmdbId;
    row[4] = imdbId || null;
    if (tvdbId || tmdbId) {
      row[5] = tvdbId || null;
      row[6] = tmdbId || null;
    }
    out.push(row);
  }
  return out;
}

function parseRangePart(part) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(String(part || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : start;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start ? [start, end] : null;
}

// Shared parse of AniBridge mappings.min.json: per-MAL show/range data plus
// reverse TVDB/TMDB show ownership (sets, so ambiguity survives). Source
// ranges are MAL-entry-global episode numbers. AniBridge links
// shows mal<->tvdb<->tmdb (there are no imdb_show edges for TV), so the
// tmdb_show season scopes are the bridge: they mirror IMDb's season
// numbering, and the show's IMDb id itself comes from the crosswalk /
// Lumiere at runtime. The TVDB show id is kept for fanart clearlogos and
// tvdb: id resolution.
function parseAnibridgeMappings(mappings) {
  const byMal = new Map();
  const tvdbToMal = new Map();
  const tmdbToMal = new Map();
  const addOwner = (map, id, malId) => {
    if (!id) return;
    let owners = map.get(id);
    if (!owners) map.set(id, (owners = new Set()));
    owners.add(malId);
  };
  if (!mappings || typeof mappings !== 'object') return { byMal, tvdbToMal, tmdbToMal };
  for (const [descriptor, targets] of Object.entries(mappings)) {
    const malMatch = /^mal:(\d+)$/.exec(descriptor);
    if (!malMatch || !targets || typeof targets !== 'object') continue;
    const malId = Number(malMatch[1]);
    let entry = byMal.get(malId);
    if (!entry) {
      entry = { tmdbId: null, tvdbId: null, ranges: [] };
      byMal.set(malId, entry);
    }
    for (const [target, rangeMap] of Object.entries(targets)) {
      const tvdbMatch = /^tvdb_show:(\d+)(?::s(\d+))?$/.exec(target);
      if (tvdbMatch) {
        const tvdbId = Number(tvdbMatch[1]);
        if (!entry.tvdbId) entry.tvdbId = tvdbId;
        addOwner(tvdbToMal, tvdbId, malId);
      }
      const tmdbMatch = /^tmdb_show:(\d+)(?::s(\d+))?$/.exec(target);
      if (!tmdbMatch) continue;
      const tmdbId = Number(tmdbMatch[1]);
      if (!entry.tmdbId) entry.tmdbId = tmdbId;
      addOwner(tmdbToMal, tmdbId, malId);
      const season = tmdbMatch[2] !== undefined ? Number(tmdbMatch[2]) : 1;
      if (!rangeMap || typeof rangeMap !== 'object') continue;
      for (const [srcRange, tgtRange] of Object.entries(rangeMap)) {
        const src = parseRangePart(String(srcRange).split(',')[0].split('|')[0]);
        const tgt = parseRangePart(String(tgtRange || '').split(',')[0].split('|')[0]);
        if (!src || !tgt) continue;
        entry.ranges.push({ s: season, a: src[0], b: src[1], o: tgt[0] - src[0] });
      }
    }
  }
  return { byMal, tvdbToMal, tmdbToMal };
}

function episodeIndexFromParsed(parsed) {
  const index = {};
  for (const [malId, entry] of parsed.byMal) {
    if (!entry.tmdbId || !entry.ranges.length) continue;
    entry.ranges.sort((x, y) => x.a - y.a || x.s - y.s);
    index[malId] = { tmdbId: entry.tmdbId, tvdbId: entry.tvdbId, ranges: entry.ranges };
  }
  return index;
}

function sortedIdsObject(map) {
  const out = {};
  for (const key of [...map.keys()].sort((a, b) => a - b)) {
    out[String(key)] = [...map.get(key)].sort((a, b) => a - b);
  }
  return out;
}

function idIndexFromParsed(parsed) {
  return { byTvdbId: sortedIdsObject(parsed.tvdbToMal), byTmdbId: sortedIdsObject(parsed.tmdbToMal) };
}

// Reduce AniBridge mappings.min.json to the compact per-MAL episode index
// used by makeEpisodeLookup (contract unchanged).
function buildEpisodeIndex(mappings) {
  return episodeIndexFromParsed(parseAnibridgeMappings(mappings));
}

// Reverse show-level index persisted next to the episode index so a
// tvdb:/tmdb: id can resolve to a MAL id without a network call.
function buildAnibridgeIdIndex(mappings) {
  return idIndexFromParsed(parseAnibridgeMappings(mappings));
}

// Rebuild the reverse index from an already-persisted episode index (older
// data dirs that predate anibridge-ids.json).
function buildIdIndexFromEpisodeIndex(index) {
  const tvdbToMal = new Map();
  const tmdbToMal = new Map();
  const add = (map, id, malId) => {
    if (!id) return;
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(malId);
  };
  for (const [malKey, entry] of Object.entries(index && typeof index === 'object' ? index : {})) {
    const malId = nz(malKey);
    if (!malId || !entry || typeof entry !== 'object') continue;
    add(tvdbToMal, nz(entry.tvdbId), malId);
    add(tmdbToMal, nz(entry.tmdbId), malId);
  }
  return { byTvdbId: sortedIdsObject(tvdbToMal), byTmdbId: sortedIdsObject(tmdbToMal) };
}

// Ambiguity-aware lookup: only a single owner becomes malId; multiple
// owners stay visible as candidates instead of picking one at random.
function resolveBroaderId(idIndex, kind, id) {
  const map = kind === 'tvdb' ? idIndex && idIndex.byTvdbId : kind === 'tmdb' ? idIndex && idIndex.byTmdbId : null;
  const key = nz(id) ? String(nz(id)) : '';
  const raw = map && key && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  const candidates = Array.isArray(raw) ? raw.filter((v) => Number.isInteger(v) && v > 0) : nz(raw) ? [nz(raw)] : [];
  return {
    malId: candidates.length === 1 ? candidates[0] : null,
    candidates,
    ambiguous: candidates.length > 1,
    provenance: 'anibridge',
  };
}

function makeEpisodeLookup(index, malId, imdbId) {
  imdbId = addonImdbId(malId, imdbId);
  const ranges = imdbRanges(index, malId, imdbId);
  if (!Array.isArray(ranges)) return () => null;
  return (absoluteEpisode) => {
    if (!Number.isInteger(absoluteEpisode)) return null;
    let match = null;
    for (const r of ranges) {
      if (absoluteEpisode < r.a || absoluteEpisode > r.b) continue;
      const candidate = { imdbId: imdbId || null, imdbSeason: r.s, imdbEpisode: absoluteEpisode + r.o };
      if (!match) {
        match = candidate;
      } else if (match.imdbSeason !== candidate.imdbSeason || match.imdbEpisode !== candidate.imdbEpisode) {
        // Overlapping ranges disagree: stay ambiguous instead of guessing.
        return null;
      }
    }
    return match;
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

let tmpWriteSeq = 0;

function writeJsonAtomic(filePath, data) {
  // Serialize first: a bad payload must not truncate the last good file.
  const serialized = JSON.stringify(data);
  // Unique temp name per call (pid + counter): interleaved writers must
  // never share a temp file and rename each other's payload into place.
  const tmp = `${filePath}.${process.pid}.${++tmpWriteSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, serialized);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* nothing to clean up */
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Retry-After is either delta-seconds or an HTTP-date; return milliseconds
// or null when the header is absent/unparseable.
function retryAfterMs(res) {
  const headers = res && res.headers && typeof res.headers.get === 'function' ? res.headers : null;
  const raw = headers ? headers.get('retry-after') : null;
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

// Console-safe label: an error code or HTTP status is useful and carries no
// URLs, local paths or upstream payloads.
function errorLabel(err) {
  if (!err) return 'unknown error';
  if (typeof err.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(err.code)) return err.code;
  if (Number.isSafeInteger(err.status) && err.status > 0) return `HTTP ${err.status}`;
  return 'request failed';
}

// Node's fetch reports a rejected redirect as TypeError('fetch failed')
// whose cause says the redirect was unexpected. Network failures are fetch
// TypeErrors too, so match the cause text rather than the class alone.
function isRedirectRejection(err) {
  return (
    err instanceof TypeError &&
    !err.status &&
    err.cause instanceof Error &&
    /redirect/i.test(String(err.cause.message))
  );
}

// The AniBridge mappings dataset is only published as a GitHub release
// asset, and GitHub answers that download with a single 302 to its asset
// CDN. Follow exactly that hop, only for the pinned official v3 asset URL,
// and only to the exact HTTPS CDN host: never to another origin, with
// credentials, a non-default port, or a second redirect. The pin fails
// closed for any other tag until it is deliberately updated. The signed CDN
// URL is untrusted input: it is requested but never logged or put into an
// error.
const ANIBRIDGE_MAPPINGS_PATH =
  /^\/anibridge\/anibridge-mappings\/releases\/download\/v3\/mappings\.min\.json$/;
const ANIBRIDGE_ASSET_HOST = 'release-assets.githubusercontent.com';

function parseHttpsUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  return url.protocol === 'https:' ? url : null;
}

function isOfficialAnibridgeMappingsUrl(value) {
  const url = parseHttpsUrl(value);
  return Boolean(
    url &&
      url.hostname === 'github.com' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ANIBRIDGE_MAPPINGS_PATH.test(url.pathname)
  );
}

function anibridgeReleaseHop(sourceUrl, location) {
  if (!isOfficialAnibridgeMappingsUrl(sourceUrl)) return null;
  const target = parseHttpsUrl(location);
  if (!target || target.hostname !== ANIBRIDGE_ASSET_HOST || target.port || target.username || target.password) {
    return null;
  }
  return target.href;
}

// Fetch JSON with bounded retries for transient failures (network errors,
// 5xx, 429). Client errors (404, ...) fail immediately: retrying cannot fix
// them and hides the real cause.
async function fetchJson(url, timeoutMs, options = {}) {
  const hop = typeof options.hop === 'function' ? options.hop : null;
  const attempts =
    Number.isInteger(options.attempts) && options.attempts > 0 ? options.attempts : FETCH_ATTEMPTS;
  const retryDelayMs = Number.isInteger(options.retryDelayMs) ? options.retryDelayMs : RETRY_DELAY_MS;
  const wait = typeof options.sleep === 'function' ? options.sleep : sleep;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let requestedWaitMs = 0;
    try {
      // One timeout budget covers both legs of an approved hop.
      const signal = AbortSignal.timeout(timeoutMs);
      let res = await fetch(url, {
        // Dataset URLs are fixed upstreams: a redirect is an error, never a
        // reason to follow the request to another origin. The AniBridge
        // release asset is the one approved exception: its hop is inspected
        // and validated instead of being followed blindly.
        redirect: hop ? 'manual' : 'error',
        signal,
        headers: { accept: 'application/json' },
      });
      if (hop && res.status >= 300 && res.status < 400) {
        const location =
          res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        const nextUrl = hop(url, location);
        if (!nextUrl) {
          const rejected = new Error('unexpected redirect');
          rejected.retryable = false;
          throw rejected;
        }
        res = await fetch(nextUrl, {
          // Exactly one hop: the asset CDN response must never redirect.
          redirect: 'error',
          signal,
          headers: { accept: 'application/json' },
        });
      }
      if (res.ok) {
        try {
          return await res.json();
        } catch {
          // A malformed body will not heal on retry, and parser text can
          // echo response content: keep it out of the error.
          const invalid = new Error('invalid JSON from upstream');
          invalid.retryable = false;
          throw invalid;
        }
      }
      const error = new Error(`HTTP ${res.status}`);
      error.status = res.status;
      if (res.status < 500 && res.status !== 429) throw error;
      const requested = retryAfterMs(res);
      if (requested !== null) {
        // Respect Retry-After, but never park a refresh for more than 30s.
        if (requested > MAX_RETRY_AFTER_MS) {
          const tooLong = new Error(`HTTP ${res.status} (Retry-After ${Math.ceil(requested / 1000)}s)`);
          tooLong.status = res.status;
          tooLong.retryable = false;
          throw tooLong;
        }
        requestedWaitMs = requested;
      }
      lastError = error;
    } catch (err) {
      if (err && err.retryable === false) throw err;
      if (err && err.status && err.status < 500 && err.status !== 429) throw err;
      // A rejected redirect is deterministic: retry only real transient
      // failures (the fixed error label is unchanged either way).
      if (isRedirectRejection(err)) throw err;
      lastError = err;
    }
    if (attempt < attempts) await wait(Math.max(retryDelayMs * attempt, requestedWaitMs));
  }
  throw lastError || new Error('fetch failed');
}

const refreshStatus = {
  running: false,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastError: null,
  steps: {},
};

function recordStep(name, ok, err) {
  refreshStatus.steps[name] = {
    ok,
    at: new Date().toISOString(),
    ...(err ? { error: errorLabel(err) } : {}),
  };
  if (!ok && err) refreshStatus.lastError = errorLabel(err);
}

/** Snapshot of the last refresh for /health; safe to serialize. */
function getRefreshStatus() {
  return {
    running: refreshStatus.running,
    lastStartedAt: refreshStatus.lastStartedAt,
    lastFinishedAt: refreshStatus.lastFinishedAt,
    lastError: refreshStatus.lastError,
    steps: Object.fromEntries(Object.entries(refreshStatus.steps).map(([name, step]) => [name, { ...step }])),
  };
}

async function runRefresh(callbacks = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let crosswalk = null;
  let snapshots = null;

  // 1) Crosswalk: Fribb + Otaku-Mappings + hand edits (+ Fribb broader ids).
  try {
    const fribbRef = process.env.FRIBB_REF || FRIBB_REF_DEFAULT;
    const fribbJson = await fetchJson(
      `https://raw.githubusercontent.com/Fribb/anime-lists/${fribbRef}/anime-list-full.json`,
      60000
    );
    // A 200 with []/null is a broken upstream, not an empty list: letting it
    // through would rewrite the crosswalk without Fribb whenever Otaku
    // succeeds, so fail the step and keep the last good crosswalk.
    if (!Array.isArray(fribbJson) || fribbJson.length === 0) {
      throw new Error('empty Fribb payload from upstream');
    }
    const otakuRef = process.env.OTAKU_REF || OTAKU_REF_DEFAULT;
    let otakuRows = [];
    // Otaku-Mappings is a gap-fill source: when it is down, keep the Fribb
    // crosswalk instead of losing the whole refresh.
    try {
      const otakuRes = await fetch(
        `https://raw.githubusercontent.com/Goldenfreddy0703/Otaku-Mappings/${otakuRef}/anime_mappings.db`,
        { redirect: 'error', signal: AbortSignal.timeout(60000) }
      );
      if (!otakuRes.ok) throw new Error(`otaku db HTTP ${otakuRes.status}`);
      // Unique per run: a shared fixed name lets concurrent refreshes
      // overwrite and delete each other's temp database.
      const tmpDb = path.join(DATA_DIR, `.otaku-tmp.${process.pid}.${Date.now()}.${++tmpWriteSeq}.db`);
      fs.writeFileSync(tmpDb, Buffer.from(await otakuRes.arrayBuffer()));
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
    } catch (err) {
      // A Fribb-only rewrite would silently drop IMDb/TVDB/TMDB ids, so
      // fail the step and keep the last good crosswalk instead.
      const otakuError = new Error('otaku mappings unavailable');
      otakuError.code = 'OTAKU_UNAVAILABLE';
      throw otakuError;
    }
    const edits =
      readJsonIfExists(path.join(DATA_DIR, 'crosswalk-edits.json')) ||
      readJsonIfExists(path.join(__dirname, 'data', 'crosswalk-edits.json')) ||
      {};
    const merged = enrichTuplesWithBroaderIds(
      mergeTuples(extractFribbTuples(fribbJson), otakuRows, edits),
      fribbJson
    );
    // An empty upstream response must never replace a good dataset.
    if (!merged.length) throw new Error('empty crosswalk from upstream');
    const crosswalkPath = path.join(DATA_DIR, 'crosswalk.json');
    writeJsonAtomic(crosswalkPath, merged);
    crosswalk = loadCrosswalk(crosswalkPath);
    if (!crosswalk.entries) throw new Error('crosswalk did not load after write');
    if (typeof callbacks.onCrosswalk === 'function') callbacks.onCrosswalk(crosswalk);
    recordStep('crosswalk', true);
    console.log(`[anime-meta] crosswalk refreshed: ${merged.length} entries`);
  } catch (err) {
    recordStep('crosswalk', false, err);
    console.warn('[anime-meta] crosswalk refresh failed (keeping previous):', errorLabel(err));
  }

  // 2) AniBridge episode + reverse show index.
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
    if (!isOfficialAnibridgeMappingsUrl(asset.browser_download_url)) {
      throw new Error('unexpected mappings asset URL');
    }
    const assetRevision = asset.id != null ? String(asset.id) : null;
    let storeDb = null;
    let mappingStore = null;
    try {
      const db = require('../db');
      const dbState = typeof db.dbStatus === 'function' ? db.dbStatus() : null;
      if (dbState && dbState.mode === 'sqlite' && !dbState.fallback) {
        storeDb = db;
        mappingStore = require('./mappingStore');
      }
    } catch {
      storeDb = null;
      mappingStore = null;
    }
    const idsPath = path.join(DATA_DIR, 'anibridge-ids.json');
    const indexPath = path.join(DATA_DIR, 'anibridge-index.json');
    const jsonReady = (() => {
      try {
        return fs.statSync(indexPath).size > 2 && fs.statSync(idsPath).size > 2;
      } catch {
        return false;
      }
    })();
    if (
      assetRevision &&
      storeDb &&
      mappingStore &&
      jsonReady &&
      mappingStore.getSourceRevision(storeDb, 'anibridge') === assetRevision &&
      mappingStore.hasStoreData(storeDb)
    ) {
      recordStep('anibridge', true);
      console.log('[anime-meta] anibridge index unchanged (skipped download)');
    } else {
      const mappings = await fetchJson(asset.browser_download_url, 60000, { hop: anibridgeReleaseHop });
      const parsed = parseAnibridgeMappings(mappings);
      const index = episodeIndexFromParsed(parsed);
      if (!Object.keys(index).length) throw new Error('empty anibridge index from upstream');
      const idIndex = idIndexFromParsed(parsed);
      writeJsonAtomic(idsPath, idIndex);
      writeJsonAtomic(indexPath, index);
      if (storeDb && mappingStore) {
        try {
          mappingStore.replaceAnibridge(storeDb, { episodeIndex: index, idIndex }, { revision: assetRevision });
        } catch {
          // Mapping store is best-effort while JSON files remain persisted.
        }
      }
      if (typeof callbacks.onEpisodeIndex === 'function') callbacks.onEpisodeIndex(index);
      if (typeof callbacks.onEpisodeIdIndex === 'function') callbacks.onEpisodeIdIndex(idIndex);
      recordStep('anibridge', true);
      console.log(`[anime-meta] anibridge index refreshed: ${Object.keys(index).length} shows`);
    }
  } catch (err) {
    recordStep('anibridge', false, err);
    console.warn('[anime-meta] anibridge refresh failed (keeping previous):', errorLabel(err));
  }

  // 3) Kitsu catalog snapshots (needs the fresh crosswalk).
  if (crosswalk) {
    try {
      const snapshotPath = path.join(DATA_DIR, 'kitsu-catalogs.json');
      const previous = readJsonIfExists(snapshotPath) || {};
      snapshots = {};
      let sawEntries = false;
      for (const kind of ['trending', 'upcoming', 'ova', 'special']) {
        const entries = await getKitsuCatalog(kind, 1);
        if (entries.length) sawEntries = true;
        const previews = [];
        for (const entry of entries) {
          // byKitsuId is last-wins: a kitsu id shared by several MAL
          // entries would show the wrong title. Only a unique owner is
          // usable; ambiguous ones are skipped (the router bypasses short
          // snapshots and resolves them live).
          const resolved = typeof crosswalk.resolve === 'function'
            ? crosswalk.resolve('kitsu', entry.kitsuId)
            : null;
          const malId = resolved && resolved.record ? resolved.record.malId : null;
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
        // Only a truly empty upstream (transient Kitsu failure) keeps the
        // last good snapshot. Live entries that are all ambiguous must
        // clear it instead of recycling stale mappings.
        snapshots[kind] = entries.length === 0 && Array.isArray(previous[kind]) ? previous[kind] : previews;
      }
      if (sawEntries || !fs.existsSync(snapshotPath)) {
        writeJsonAtomic(snapshotPath, snapshots);
        if (typeof callbacks.onSnapshots === 'function') callbacks.onSnapshots(snapshots);
        recordStep('snapshots', true);
        console.log('[anime-meta] kitsu catalog snapshots refreshed');
      } else {
        recordStep('snapshots', true);
      }
    } catch (err) {
      snapshots = null;
      recordStep('snapshots', false, err);
      console.warn('[anime-meta] kitsu snapshots failed (keeping previous):', errorLabel(err));
    }
  }

  // 4) Local alias search index: merge snapshot titles into the previous
  // index. Entries are never dropped just because a snapshot rotated out.
  if (snapshots) {
    try {
      const aliasPath = path.join(DATA_DIR, 'alias-index.json');
      const previous = readJsonIfExists(aliasPath);
      const aliasIndex = createAliasIndex(
        previous && Array.isArray(previous.entries) ? previous : {}
      );
      let added = 0;
      // Preserve synonyms and Japanese titles learned by /meta since the
      // last refresh before swapping in a new snapshot.
      const learned = callbacks.currentAliases?.()?.toJSON().entries || [];
      for (const record of learned) {
        if (aliasIndex.add(record)) added++;
      }
      for (const previews of Object.values(snapshots)) {
        for (const preview of Array.isArray(previews) ? previews : []) {
          const malMatch = /^mal:(\d+)$/.exec(String((preview && preview.id) || ''));
          if (!malMatch || !preview.name) continue;
          if (aliasIndex.add({ malId: Number(malMatch[1]), titles: [preview.name], type: preview.type, poster: preview.poster })) added++;
        }
      }
      if (added || !previous) {
        writeJsonAtomic(aliasPath, aliasIndex.toJSON());
        if (typeof callbacks.onAliasIndex === 'function') callbacks.onAliasIndex(aliasIndex);
        console.log(`[anime-meta] alias index refreshed: ${aliasIndex.size} entries`);
      }
      recordStep('aliases', true);
    } catch (err) {
      recordStep('aliases', false, err);
      console.warn('[anime-meta] alias index failed (keeping previous):', errorLabel(err));
    }
  }
}

// One refresh at a time: overlapping runs would share refreshStatus (each
// resetting `steps` under the other) and race on the same dataset files.
// Concurrent callers share the in-flight run; the first caller's callbacks
// win. Cleared in finally so the next call starts fresh.
let refreshInFlight = null;

function refreshAll(callbacks = {}) {
  if (refreshInFlight) return refreshInFlight;
  refreshStatus.running = true;
  refreshStatus.lastStartedAt = new Date().toISOString();
  refreshStatus.lastError = null;
  refreshStatus.steps = {};
  refreshInFlight = (async () => {
    try {
      await runRefresh(callbacks);
    } catch (err) {
      refreshStatus.lastError = errorLabel(err);
      throw err;
    } finally {
      refreshStatus.running = false;
      refreshStatus.lastFinishedAt = new Date().toISOString();
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

let nightlyTimer = null;

function startNightlyRefresh(callbacks = {}) {
  if (process.env.ANIME_META_REFRESH_DISABLED === 'true') return null;
  if (nightlyTimer) return nightlyTimer;
  let stale = true;
  try {
    const stat = fs.statSync(path.join(DATA_DIR, 'crosswalk.json'));
    stale = Date.now() - stat.mtimeMs > STALE_MS;
    if (!stale) {
      // A previous buggy/partial run can leave an empty index behind;
      // treat a missing or empty anibridge index as stale too.
      const aniStat = fs.statSync(path.join(DATA_DIR, 'anibridge-index.json'));
      stale = aniStat.size <= 2;
      if (!stale) {
        const idsStat = fs.statSync(path.join(DATA_DIR, 'anibridge-ids.json'));
        stale = idsStat.size <= 2;
      }
    }
  } catch {
    stale = true;
  }
  if (stale) {
    refreshAll(callbacks).catch((err) =>
      console.warn('[anime-meta] nightly refresh failed:', errorLabel(err))
    );
  }
  nightlyTimer = setInterval(() => {
    refreshAll(callbacks).catch((err) =>
      console.warn('[anime-meta] nightly refresh failed:', errorLabel(err))
    );
  }, DAY_MS);
  if (typeof nightlyTimer.unref === 'function') nightlyTimer.unref();
  return nightlyTimer;
}

// Router-facing loader: prefer the persisted reverse index, fall back to
// deriving it from the episode index older data dirs already have.
function hasBroaderIds(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload.byTvdbId && Object.keys(payload.byTvdbId).length > 0)
    || (payload.byTmdbId && Object.keys(payload.byTmdbId).length > 0);
}

function readIdIndex(dataDir, episodeIndex) {
  const persisted = readJsonIfExists(path.join(dataDir, 'anibridge-ids.json'));
  // An empty persisted index is a partial write, not a fact: rebuild it
  // from the episode index the data dir already has.
  if (hasBroaderIds(persisted)) return persisted;
  return buildIdIndexFromEpisodeIndex(episodeIndex);
}

module.exports = {
  extractFribbTuples,
  mergeTuples,
  enrichTuplesWithBroaderIds,
  buildEpisodeIndex,
  buildAnibridgeIdIndex,
  buildIdIndexFromEpisodeIndex,
  resolveBroaderId,
  readIdIndex,
  parseAnibridgeMappings,
  makeEpisodeLookup,
  fetchJson,
  writeJsonAtomic,
  refreshAll,
  startNightlyRefresh,
  getRefreshStatus,
};
