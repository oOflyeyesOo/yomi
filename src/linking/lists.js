// Read-only list fetchers for linked accounts. Every provider call takes an
// injected fetch, so nothing here touches the network in tests. Errors carry a
// fixed code and message only: access tokens and provider URLs never appear in
// them (provider URLs are constants, but echoing them adds nothing useful).
//
// Status mapping is canonical -> provider:
//   watching, plan, completed, hold, dropped
//
// Trakt limitation: Trakt has no per-status anime lists and no hold/dropped
// list. Anime is a genre there, so `plan` reads the shows watchlist and
// `watching`/`completed` are derived from /sync/watched/shows episode progress,
// keeping only anime-genre rows. /sync/collection is deliberately not used: it
// means "owned", not "completed". `hold` and `dropped` throw
// unsupported_status for Trakt.

const providers = require('./providers');

const STATUSES = new Set(['watching', 'plan', 'completed', 'hold', 'dropped']);
const PROVIDER_IDS = new Set(['anilist', 'simkl', 'trakt', 'mal', 'kitsu']);

const ANILIST_URL = 'https://graphql.anilist.co';
const SIMKL_API = 'https://api.simkl.com';
const TRAKT_API = 'https://api.trakt.tv';
const MAL_API = 'https://api.myanimelist.net/v2';
const KITSU_API = 'https://kitsu.io/api/edge';
const MAL_MAX_PAGES = 10;
const KITSU_PAGE_LIMIT = 20;
const KITSU_MAX_PAGES = 15;
const USER_AGENT = `${providers.APP_NAME}/${providers.APP_VERSION}`;
// Trakt paginates every sync endpoint; 100 is the documented page maximum.
const TRAKT_PAGE_LIMIT = 100;
// Safety valve for a provider that never returns a short page.
const TRAKT_MAX_PAGES = 50;

const ANILIST_STATUS = Object.freeze({
  watching: 'CURRENT',
  plan: 'PLANNING',
  completed: 'COMPLETED',
  hold: 'PAUSED',
  dropped: 'DROPPED',
});

const SIMKL_STATUS = Object.freeze({
  watching: 'watching',
  plan: 'plantowatch',
  completed: 'completed',
  hold: 'hold',
  dropped: 'dropped',
});

const MAL_STATUS = Object.freeze({
  watching: 'watching',
  plan: 'plan_to_watch',
  completed: 'completed',
  hold: 'on_hold',
  dropped: 'dropped',
});

const KITSU_STATUS = Object.freeze({
  watching: 'current',
  plan: 'planned',
  completed: 'completed',
  hold: 'on_hold',
  dropped: 'dropped',
});

const ANILIST_VIEWER_QUERY = 'query { Viewer { id } }';

// Viewer-scoped: the bearer token identifies the account, but AniList does not
// infer it for MediaListCollection, so the caller (or a Viewer lookup) supplies
// the user id. `status` narrows the collection to one list.
const ANILIST_QUERY = `query ($status: MediaListStatus, $userId: Int!) {
  MediaListCollection(type: ANIME, status: $status, userId: $userId) {
    lists {
      entries {
        progress
        media {
          id
          idMal
          title { english romaji native }
          coverImage { large medium }
          episodes
          nextAiringEpisode { airingAt episode }
          seasonYear
          startDate { year }
        }
      }
    }
  }
}`;

class ListError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ListError';
    this.code = code;
  }
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function count(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : undefined;
}

function imdbId(value) {
  const id = text(value);
  return id && /^tt\d+$/.test(id) ? id : undefined;
}

// Drop absent optional fields so callers get a stable, compact entry.
function compact(entry) {
  const out = {};
  for (const key of Object.keys(entry)) {
    if (entry[key] !== undefined && entry[key] !== null) out[key] = entry[key];
  }
  return out;
}

function requireToken(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    throw new ListError('missing_token', 'an access token is required');
  }
  return accessToken;
}

// The caller's abort cancels work that can no longer be used; the timeout
// still bounds every request on its own.
function requestSignal(signal) {
  const timeout = AbortSignal.timeout(10000);
  return signal instanceof AbortSignal ? AbortSignal.any([signal, timeout]) : timeout;
}

// One HTTP shape for every provider: fixed provider label in errors, never the
// token or the response body. Only a 401 means the linked account is no longer
// authorized; a 403 (scope or VIP limits) is an ordinary provider error.
async function readJson(fetchImpl, provider, url, options = {}) {
  const { signal, onHeaders, ...rest } = options;
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'error', signal: requestSignal(signal), ...rest });
  } catch {
    if (signal && signal.aborted) throw new ListError('aborted', 'list request was cancelled');
    throw new ListError('network_error', `could not reach ${provider}`);
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401) {
    throw new ListError('unauthorized', `${provider} rejected the linked account`);
  }
  if (response.status === 429) {
    throw new ListError('rate_limited', `${provider} rate limit reached`);
  }
  if (!response.ok) {
    throw new ListError('provider_error', `${provider} list request failed`);
  }
  if (onHeaders) onHeaders(response.headers);
  return body;
}

function anilistEntry(item, status) {
  const media = item && item.media;
  if (!media) return null;
  const title = media.title || {};
  const cover = media.coverImage || {};
  return compact({
    anilistId: positiveInt(media.id),
    malId: positiveInt(media.idMal),
    title: text(title.english) || text(title.romaji) || text(title.native),
    year: positiveInt(media.seasonYear) || positiveInt(media.startDate && media.startDate.year),
    poster: text(cover.large) || text(cover.medium),
    progress: count(item.progress),
    total: positiveInt(media.episodes),
    nextEpisode: positiveInt(media.nextAiringEpisode?.episode),
    airingAt: positiveInt(media.nextAiringEpisode?.airingAt),
    status,
  });
}

async function fetchAnilistViewerId(fetchImpl, accessToken, signal) {
  const body = await readJson(fetchImpl, 'anilist', ANILIST_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ query: ANILIST_VIEWER_QUERY }),
    signal,
  });
  const viewer = body && body.data && body.data.Viewer;
  const id = viewer && positiveInt(viewer.id);
  if (!id) throw new ListError('provider_error', 'anilist account could not be resolved');
  return id;
}

async function fetchAnilist({ accessToken, status, fetchImpl, signal, accountId }) {
  // MediaListCollection does not infer the authenticated user (the docs
  // require userId or userName even with a bearer token). Prefer the id the
  // link flow stored; only ask the viewer when the caller did not pass it.
  const userId = positiveInt(accountId) || (await fetchAnilistViewerId(fetchImpl, accessToken, signal));
  const body = await readJson(fetchImpl, 'anilist', ANILIST_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ query: ANILIST_QUERY, variables: { status: ANILIST_STATUS[status], userId } }),
    signal,
  });
  if (body && Array.isArray(body.errors) && body.errors.length) {
    throw new ListError('provider_error', 'anilist list request failed');
  }
  const lists = body && body.data && body.data.MediaListCollection && body.data.MediaListCollection.lists;
  if (!Array.isArray(lists)) return [];
  const entries = [];
  for (const list of lists) {
    const items = list && Array.isArray(list.entries) ? list.entries : [];
    for (const item of items) {
      const entry = anilistEntry(item, status);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

function simklPoster(path) {
  const value = text(path);
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  return `https://simkl.in/posters/${value}_m.webp`;
}

function simklEntry(item, status) {
  if (!item) return null;
  // Shows and anime wrap metadata in `show`; movies in `movie`.
  const media = item.show || item.movie;
  if (!media) return null;
  const ids = media.ids || item.ids || {};
  return compact({
    malId: positiveInt(ids.mal),
    imdbId: imdbId(ids.imdb),
    anilistId: positiveInt(ids.anilist),
    kitsuId: positiveInt(ids.kitsu),
    title: text(media.title),
    year: positiveInt(media.year),
    poster: simklPoster(media.poster),
    progress: count(item.watched_episodes_count ?? item.progress),
    total: positiveInt(item.total_episodes_count ?? media.total_episodes),
    status,
  });
}

async function fetchSimkl({ accessToken, status, fetchImpl, clientId, signal }) {
  // client_id, app-name and app-version identify the app on every Simkl call.
  // `extended=full` is deliberately not requested: the default response already
  // carries title, poster, year, ids and episode counts, while full only adds
  // episode arrays (and with them the endpoint's max_items risk).
  const url = `${SIMKL_API}/sync/all-items/anime/${SIMKL_STATUS[status]}?${providers.simklParams(clientId).toString()}`;
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: 'application/json',
    'user-agent': USER_AGENT,
  };
  const body = await readJson(fetchImpl, 'simkl', url, { headers, signal });
  const items = body && Array.isArray(body.anime) ? body.anime : [];
  return items.map((item) => simklEntry(item, status)).filter(Boolean);
}

function traktHeaders(accessToken, clientId) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: 'application/json',
    'trakt-api-version': '2',
    'user-agent': USER_AGENT,
  };
  if (clientId) headers['trakt-api-key'] = clientId;
  return headers;
}

// Trakt images come back as arrays of URLs with extended=full (objects on
// older payloads), so accept every documented shape.
function traktImage(image) {
  if (!image) return undefined;
  if (Array.isArray(image)) return text(image[0]);
  if (typeof image === 'string') return text(image);
  return text(image.full) || text(image.medium) || text(image.thumb);
}

function traktEntry(media, status, extra = {}) {
  if (!media) return null;
  const ids = media.ids || {};
  return compact({
    imdbId: imdbId(ids.imdb),
    title: text(media.title),
    year: positiveInt(media.year),
    poster: traktImage(media.images && media.images.poster),
    ...extra,
    status,
  });
}

// Trakt has no anime media type - anime is a genre. Rows without genres are
// kept so a response without extended info is never silently emptied.
function isAnime(media) {
  const genres = media && media.genres;
  if (!Array.isArray(genres) || genres.length === 0) return true;
  return genres.some((genre) => String(genre).toLowerCase() === 'anime');
}

// Reads a Trakt list endpoint page by page until a short page ends it.
// readJson enforces the caller's abort signal on every page, so an abort
// rejects the whole read instead of returning a partial list as complete.
async function fetchTraktPages(fetchImpl, path, headers, signal, { needed } = {}) {
  const rows = [];
  for (let page = 1; page <= TRAKT_MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const url = `${TRAKT_API}${path}${separator}page=${page}&limit=${TRAKT_PAGE_LIMIT}`;
    // Progress pages can be smaller than requested. Respect the provider's
    // page count even on a short page, with the same hard cap as before.
    let last;
    const body = await readJson(fetchImpl, 'trakt', url, {
      headers, signal,
      onHeaders: (h) => { last = positiveInt(h?.get?.('x-pagination-page-count')); },
    });
    if (!Array.isArray(body)) throw new ListError('provider_error', 'invalid Trakt page');
    if (needed) {
      // Progress pages can include hundreds of unrelated shows. Stop as
      // soon as every anime from the full listing has been accounted for.
      for (const row of body) {
        if (Array.isArray(row?.seasons) && needed.delete(positiveInt(row?.show?.ids?.trakt))) {
          rows.push(row);
        }
      }
      if (!needed.size) break;
    } else rows.push(...body);
    if (!body.length || (last ? page >= last : (!needed && body.length < TRAKT_PAGE_LIMIT))) break;
  }
  return rows;
}

function watchedEpisodes(item) {
  let watched = 0;
  const seasons = Array.isArray(item.seasons) ? item.seasons : [];
  for (const season of seasons) {
    if (season?.number === 0) continue; // aired_episodes excludes specials
    const episodes = season && Array.isArray(season.episodes) ? season.episodes : [];
    for (const episode of episodes) {
      if (Number(episode && episode.plays) > 0) watched += 1;
    }
  }
  return watched;
}

async function fetchTrakt({ accessToken, status, fetchImpl, clientId, signal, allWatched }) {
  if (!clientId) throw new ListError('missing_client_id', 'trakt requires a client id');
  const headers = traktHeaders(accessToken, clientId);

  if (status === 'plan') {
    // /sync/watchlist/{type} only accepts movies, shows, seasons and episodes.
    // Anime is a genre, so read shows page by page and filter locally.
    const items = await fetchTraktPages(fetchImpl, '/sync/watchlist/shows?extended=full', headers, signal);
    return items
      .map((item) => item && (item.show || item.movie || item))
      .filter((media) => media && isAnime(media))
      .map((media) => traktEntry(media, status))
      .filter(Boolean);
  }

  if (status === 'watching' || status === 'completed') {
    const items = await fetchTraktPages(fetchImpl, '/sync/watched/shows?extended=full', headers, signal);
    // Trakt's full response has genres but no seasons. The progress
    // response has seasons but no genres. Match only by stable show ID,
    // never by index, title, or total plays (which includes rewatches).
    const anime = items.filter((item) => item?.show && isAnime(item.show));
    const missing = new Set(anime.filter((row) => !Array.isArray(row.seasons))
      .map((row) => positiveInt(row.show.ids?.trakt)).filter(Boolean));
    const progressRows = new Map();
    if (missing.size) {
      try {
        const progress = await fetchTraktPages(fetchImpl, '/sync/watched/shows?extended=progress', headers, signal, { needed: missing });
        for (const row of progress) {
          const key = positiveInt(row?.show?.ids?.trakt);
          progressRows.set(key, row);
        }
      } catch (err) {
        // A shared snapshot must not silently classify completed shows as
        // watching on a failed progress request. Let the caller retry it.
        if (signal?.aborted || err.code === 'unauthorized' || allWatched) throw err;
      }
    }
    const entries = [];
    for (const item of anime) {
      const show = item.show;
      const key = positiveInt(show.ids?.trakt);
      if (allWatched && missing.has(key)) continue;
      const progress = watchedEpisodes(progressRows.get(key) || item);
      const total = positiveInt(show.aired_episodes);
      // A finished show needs a known total; an unknown total stays "watching"
      // rather than being silently reported as complete.
      const finished = total !== undefined && progress >= total;
      const actual = finished ? 'completed' : 'watching';
      if (!allWatched && status !== actual) continue;
      const entry = traktEntry(show, actual, { progress, total });
      if (entry) entries.push(entry);
    }
    return entries;
  }

  throw new ListError('unsupported_status', `trakt does not expose a ${status} list`);
}

async function fetchMal({ accessToken, status, fetchImpl, signal }) {
  const malStatus = MAL_STATUS[status];
  const entries = [];
  const limit = 100;
  for (let page = 0; page < MAL_MAX_PAGES; page += 1) {
    const offset = page * limit;
    const url = `${MAL_API}/users/@me/animelist?fields=list_status,num_episodes&limit=${limit}&offset=${offset}&nsfw=true&status=${encodeURIComponent(malStatus)}`;
    const body = await readJson(fetchImpl, 'mal', url, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      signal,
    });
    const items = body && Array.isArray(body.data) ? body.data : [];
    for (const item of items) {
      const node = item && item.node;
      const malId = positiveInt(node && node.id);
      if (!malId) continue;
      const title = text(node && node.title);
      const poster = text(node && node.main_picture && (node.main_picture.medium || node.main_picture.large));
      const listStatus = item && item.list_status;
      const progress = listStatus && Number.isFinite(Number(listStatus.num_episodes_watched))
        ? Number(listStatus.num_episodes_watched)
        : undefined;
      entries.push({
        provider: 'mal',
        ...(positiveInt(node.num_episodes) ? { total: positiveInt(node.num_episodes) } : {}),
        status,
        malId,
        ...(title ? { title } : {}),
        ...(poster ? { poster } : {}),
        ...(progress !== undefined ? { progress } : {}),
      });
    }
    if (!body || !body.paging || !body.paging.next || items.length < limit) break;
  }
  return entries;
}

async function fetchKitsu({ accountId, status, fetchImpl, signal }) {
  const userId = text(accountId);
  if (!userId) throw new ListError('provider_error', 'kitsu account id is missing');
  const kitsuStatus = KITSU_STATUS[status];
  const entries = [];
  for (let page = 0; page < KITSU_MAX_PAGES; page += 1) {
    const offset = page * KITSU_PAGE_LIMIT;
    const url = `${KITSU_API}/users/${encodeURIComponent(userId)}/library-entries?filter[kind]=anime&filter[status]=${encodeURIComponent(kitsuStatus)}&include=anime&page[limit]=${KITSU_PAGE_LIMIT}&page[offset]=${offset}`;
    const body = await readJson(fetchImpl, 'kitsu', url, {
      headers: {
        accept: 'application/vnd.api+json',
        'user-agent': USER_AGENT,
      },
      signal,
    });
    const items = body && Array.isArray(body.data) ? body.data : [];
    const animeById = new Map();
    for (const inc of body && Array.isArray(body.included) ? body.included : []) {
      if (inc && inc.type === 'anime' && inc.id) animeById.set(String(inc.id), inc.attributes || {});
    }
    for (const item of items) {
      const rel = item && item.relationships && item.relationships.anime && item.relationships.anime.data;
      const kitsuId = positiveInt(rel && rel.id);
      if (!kitsuId) continue;
      const attrs = animeById.get(String(kitsuId)) || {};
      const title = text(attrs.canonicalTitle || (attrs.titles && (attrs.titles.en || attrs.titles.en_jp)));
      const poster = text(attrs.posterImage && (attrs.posterImage.medium || attrs.posterImage.small || attrs.posterImage.original));
      const progress = item && item.attributes && Number.isFinite(Number(item.attributes.progress))
        ? Number(item.attributes.progress)
        : undefined;
      const total = positiveInt(attrs.episodeCount);
      entries.push({
        provider: 'kitsu',
        status,
        kitsuId,
        ...(title ? { title } : {}),
        ...(poster ? { poster } : {}),
        ...(progress !== undefined ? { progress } : {}),
        ...(total !== undefined ? { total } : {}),
      });
    }
    if (!body || !body.links || !body.links.next || items.length < KITSU_PAGE_LIMIT) break;
  }
  return entries;
}

async function fetchAccountList({ provider, accessToken, status, fetchImpl = fetch, clientId, signal, accountId, allWatched } = {}) {
  if (!PROVIDER_IDS.has(provider)) {
    throw new ListError('unsupported_provider', 'unsupported provider');
  }
  if (!STATUSES.has(status)) {
    throw new ListError('unsupported_status', 'unsupported list status');
  }
  const token = requireToken(accessToken);
  const options = { accessToken: token, status, fetchImpl, clientId: text(clientId), signal, accountId };
  if (provider === 'anilist') return fetchAnilist(options);
  if (provider === 'simkl') return fetchSimkl(options);
  if (provider === 'mal') return fetchMal(options);
  if (provider === 'kitsu') return fetchKitsu(options);
  return fetchTrakt({ ...options, allWatched });
}

module.exports = { fetchAccountList, ListError };
