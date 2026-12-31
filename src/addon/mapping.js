// Pure mapping from Yomi (Jikan v4-shaped) entries to Stremio meta
// previews and full metas. Kept dependency-free and side-effect free so it
// can be unit-tested without a server, a database or MAL access.

/** Year from a MAL year number, an ISO date string, or a legacy { year } object. */
function yearFrom(value) {
  if (Number.isInteger(value)) return value;
  if (value && Number.isInteger(value.year)) return value.year;
  const iso = normalizeAirdate(value);
  return iso ? Number.parseInt(iso.slice(0, 4), 10) : null;
}

function yearOf(entry) {
  if (!entry) return null;
  if (Number.isInteger(entry.year)) return entry.year;
  const aired = entry.aired || {};
  return yearFrom(aired.prop && aired.prop.from) || yearFrom(aired.from);
}

function posterOf(entry) {
  const jpg = entry && entry.images && entry.images.jpg;
  const webp = entry?.images?.webp;
  return jpg?.large_image_url || jpg?.image_url || webp?.large_image_url || webp?.image_url || undefined;
}

// Provider seasons may differ wildly on long runs. Never join by array
// position. A double broadcast needs an independently unique title too.
function fillByBroadcastDate(videos, source, schedule) {
  if (!source?.size && !schedule) return;
  function titleKey(row) {
    const title = row?.title;
    if (typeof title !== 'string' || /^(episode|chapter|special)\s*\d+$/i.test(title.trim())) return null;
    const key = title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    return key.length >= 6 ? key : null;
  }
  function index(rows) {
    const days = new Map(), titles = new Map();
    for (const row of rows) {
      const date = normalizeAirdate(row?.released);
      if (!date) continue;
      const key = new Date(date).toISOString().slice(0, 10);
      days.set(key, days.has(key) ? null : row);
      const title = titleKey(row);
      if (title) titles.set(title, titles.has(title) ? null : row);
    }
    return { days, titles };
  }
  const local = index(videos);
  const remote = index(source?.values() || []);
  for (const video of videos) {
    const date = normalizeAirdate(video.released);
    if (!date) continue;
    const day = new Date(date).toISOString().slice(0, 10);
    const unique = local.days.get(day) === video;
    const airing = unique && schedule?.dates?.get(day);
    if (airing?.regular) {
      if (!video.runtime && airing.runtime) video.runtime = airing.runtime;
      if (!video.thumbnail && airing.thumbnail) video.thumbnail = airing.thumbnail;
    }
    let row = unique && remote.days.get(day);
    if (!row) {
      const key = titleKey(video);
      const candidate = key && local.titles.get(key) === video && remote.titles.get(key);
      if (!candidate) continue;
      const other = new Date(candidate.released).toISOString().slice(0, 10);
      // A one-day timezone shift is safe only if neither date already
      // belongs to a different episode in the other source.
      if (day !== other && (remote.days.has(day) || local.days.has(other) ||
          Math.abs(Date.parse(day) - Date.parse(other)) !== 86400000)) continue;
      row = candidate;
    }
    if (!video.overview && row.overview) video.overview = row.overview;
    if (!video.thumbnail && row.thumbnail) video.thumbnail = row.thumbnail;
    if (row.title && (!video.title || /^Episode \d+$/i.test(video.title))) video.title = row.title;
  }
}

const TITLE_LANGUAGES = ['english', 'japanese', 'romaji'];

/** japanese/romaji/english from a preferences object or bare string, else null. */
function languageOf(preferences) {
  const raw = typeof preferences === 'string' ? preferences : preferences && preferences.language;
  const language = String(raw || '').toLowerCase();
  return TITLE_LANGUAGES.includes(language) ? language : null;
}

/** First valid language among mixed values (strings or {language} objects). */
function languageFrom(...values) {
  for (const value of values) {
    const language = languageOf(value);
    if (language) return language;
  }
  return null;
}

/**
 * Display title. English-first stays the default (existing behavior);
 * japanese/romaji follow the preference and fall back through the other
 * title fields rather than returning nothing.
 */
function nameOf(entry, preferences) {
  if (!entry) return undefined;
  const titles = Array.isArray(entry.titles) ? entry.titles : [];
  const firstTitle = titles.length && titles[0] && titles[0].title;
  const byType = (type) => {
    const hit = titles.find(
      (t) => t && String(t.type || '').toLowerCase() === type && typeof t.title === 'string' && t.title
    );
    return hit ? hit.title : undefined;
  };
  const fallback = entry.title_english || entry.title || firstTitle || undefined;
  const language = languageOf(preferences);
  if (language === 'japanese') {
    return entry.title_japanese || byType('japanese') || entry.title || byType('default') || fallback;
  }
  if (language === 'romaji') {
    return entry.title || byType('default') || entry.title_english || byType('english') || entry.title_japanese || byType('japanese') || firstTitle;
  }
  if (language === 'english') {
    return entry.title_english || byType('english') || entry.title || byType('default') || entry.title_japanese || byType('japanese') || firstTitle;
  }
  return fallback;
}

function genreNames(entry) {
  const names = [];
  for (const group of [entry.genres, entry.themes, entry.demographics]) {
    if (!Array.isArray(group)) continue;
    for (const g of group) {
      const name = typeof g === 'string' ? g : g && g.name;
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** Stremio meta preview for one catalog entry. */
function toPreview(entry, type, preferences) {
  if (!entry || !Number.isInteger(entry.mal_id)) return null;
  const preview = {
    id: `mal:${entry.mal_id}`,
    type: type === 'movie' ? 'movie' : type === 'series' ? 'series' : 'anime',
    name: nameOf(entry, preferences),
    posterShape: 'poster',
  };
  const poster = posterOf(entry);
  if (poster) preview.poster = poster;
  const releaseInfo = releaseInfoOf(entry);
  if (releaseInfo) preview.releaseInfo = releaseInfo;
  if (typeof entry.score === 'number') preview.imdbRating = String(entry.score);
  if (typeof entry.synopsis === 'string' && entry.synopsis) preview.description = entry.synopsis;
  const genres = genreNames(entry);
  if (genres.length) preview.genres = genres;
  return preview;
}

/**
 * Stremio videos from raw Kitsu episode attributes (see external.js).
 * `baseId` is the requested title id (`kitsu:1`, `mal:5114`, ...), so
 * video ids keep the caller's ID space and stream resolution is unchanged.
 */
function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** MAL lists people surname-first ("Elric, Edward"); flip to natural order. */
function naturalName(name) {
  const comma = name.indexOf(', ');
  return comma > 0 ? `${name.slice(comma + 2)} ${name.slice(0, comma)}` : name;
}

/**
 * Stremio cast list. Stremio's Cast is a people list, so voice actors win
 * over character names (English dub first, then Japanese, then any language
 * the payload tags); the character name is the fallback when no actor name
 * is usable. Deduped and capped, since one actor can voice many characters.
 */
function castOf(entries) {
  const cast = [];
  for (const entry of entries) {
    const character =
      entry && entry.character && typeof entry.character.name === 'string' ? entry.character.name : null;
    const actors = Array.isArray(entry && entry.voice_actors) ? entry.voice_actors : [];
    const usable = (va) =>
      va && va.person && typeof va.person.name === 'string' && va.person.name.trim();
    const byLanguage = (language) =>
      actors.find((va) => usable(va) && String(va.language || '').toLowerCase() === language);
    const voiceActor = byLanguage('english') || byLanguage('japanese') || actors.find(usable);
    let name = null;
    if (voiceActor) name = naturalName(voiceActor.person.name.trim());
    else if (character) name = naturalName(character);
    if (name && !cast.includes(name)) cast.push(name);
    if (cast.length >= 12) break;
  }
  return cast;
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\/\S+$/i.test(value);
}

/** Year or year range for Stremio releaseInfo; open range while airing. */
function releaseInfoOf(entry) {
  const fromYear = yearOf(entry);
  if (!fromYear) return undefined;
  const aired = (entry && entry.aired) || {};
  const toYear = yearFrom(aired.prop && aired.prop.to) || yearFrom(aired.to);
  if (toYear && toYear > fromYear) return `${fromYear}-${toYear}`;
  if (entry.airing === true) return `${fromYear}-`;
  return String(fromYear);
}

/** Stremio `released`: only an ISO date is emitted. */
function releasedOf(entry) {
  return normalizeAirdate(entry && entry.aired && entry.aired.from);
}

/** Synopsis without MAL's rewrite credit; background text as fallback. */
function descriptionOf(entry) {
  const clean = (value) => {
    if (typeof value !== 'string' || !value) return undefined;
    const text = value
      .replace(/\[\s*written by mal rewrite\s*\]/gi, '')
      .replace(/\(?\s*written by mal rewrite\s*\)?/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return text || undefined;
  };
  return clean(entry.synopsis) || clean(entry.background);
}

/** "24 min per ep" -> "24 min"; anything already short stays as-is. */
function runtimeOf(entry) {
  const duration = entry && entry.duration;
  if (typeof duration !== 'string' || !duration.trim()) return undefined;
  const normalized = duration.trim().replace(/\s+per\s+ep\b.*$/i, '').trim();
  return normalized || undefined;
}

/**
 * Landscape background, best available source first: an explicit one from
 * the caller (AniList banner / Kitsu cover / fanart), the trailer's 16:9
 * still, then the portrait poster so the field is never empty.
 */
function backgroundOf(entry, opts) {
  if (isHttpUrl(opts.background)) return opts.background;
  const images = entry && entry.trailer && entry.trailer.images;
  if (images) {
    if (isHttpUrl(images.maximum_image_url)) return images.maximum_image_url;
    if (isHttpUrl(images.medium_image_url)) return images.medium_image_url;
  }
  return posterOf(entry);
}

/** Stremio links: IMDb first, then MAL/AniList/Kitsu/official/streaming. */
function linksOf(entry, opts, imdbLink) {
  const links = [];
  const seen = new Set();
  const push = (name, category, url) => {
    if (!isHttpUrl(url) || seen.has(url)) return;
    seen.add(url);
    links.push({ name, category, url });
  };
  if (imdbLink) {
    seen.add(imdbLink.url);
    links.push(imdbLink);
  }
  push('MyAnimeList', 'mal', entry && entry.url);
  if (Number.isInteger(opts.anilistId) && opts.anilistId > 0) {
    push('AniList', 'anilist', `https://anilist.co/anime/${opts.anilistId}`);
  }
  if (Number.isInteger(opts.kitsuId) && opts.kitsuId > 0) {
    push('Kitsu', 'kitsu', `https://kitsu.app/anime/${opts.kitsuId}`);
  }
  for (const item of Array.isArray(entry && entry.external) ? entry.external : []) {
    const name = (item && typeof item.name === 'string' && item.name) || 'Official Site';
    push(name, /official/i.test(name) ? 'official' : 'external', item && item.url);
  }
  for (const item of Array.isArray(entry && entry.streaming) ? entry.streaming : []) {
    push((item && item.name) || 'Streaming', 'streaming', item && item.url);
  }
  return links.slice(0, 20);
}

/** Official site when known, else the MAL page. */
function websiteOf(entry, opts) {
  if (isHttpUrl(opts.website)) return opts.website;
  const external = Array.isArray(entry && entry.external) ? entry.external : [];
  const official = external.find((item) => item && /official/i.test(String(item.name || '')) && isHttpUrl(item.url));
  if (official) return official.url;
  return isHttpUrl(entry && entry.url) ? entry.url : undefined;
}

function applyImdbEpisode(video, imdbLookup, absoluteEpisode, expectedImdbId) {
  if (typeof imdbLookup !== 'function') return;
  const hit = imdbLookup(absoluteEpisode);
  if (!hit) return;
  // refresh.js can return season/episode with imdbId: null when the
  // crosswalk has no IMDb target; such a hit is unusable by the player.
  if (typeof hit.imdbId !== 'string' || !/^tt\d+$/.test(hit.imdbId)) return;
  // A hit for another title would corrupt the requested tt's coordinates.
  if (expectedImdbId && hit.imdbId !== expectedImdbId) return;
  video.imdb_id = hit.imdbId;
  if (Number.isInteger(hit.imdbSeason)) {
    video.imdbSeason = hit.imdbSeason;
    video.season = hit.imdbSeason;
  }
  if (Number.isInteger(hit.imdbEpisode)) {
    video.imdbEpisode = hit.imdbEpisode;
    video.episode = hit.imdbEpisode;
  }
}

/** Base tt id for an IMDb-shaped id (`tt123` or `tt123:1:2`), else null. */
function imdbBaseOf(id) {
  const match = /^(tt\d+)(?::\d+:\d+)?$/.exec(String(id || ''));
  return match ? match[1] : null;
}

// tvdb/tmdb title ids carry a season:episode video suffix (ids.titleIdOf
// validates exactly that family); anime id spaces take one episode number.
const SEASON_EPISODE_BASE_RE = /^(?:tvdb|tmdb):\d+$/;

/**
 * Stremio video id for a title base. tt/tvdb/tmdb ids are matched by
 * season:episode; other id spaces keep `<base>:<ordinal>`, where ordinal is
 * the episode number or the absolute index when numbers repeat across
 * seasons.
 */
function videoIdOf(baseId, video, ordinal) {
  const imdbBase = imdbBaseOf(baseId);
  if (imdbBase) return `${imdbBase}:${video.season}:${video.episode}`;
  if (SEASON_EPISODE_BASE_RE.test(String(baseId || ''))) {
    return `${baseId}:${video.season}:${video.episode}`;
  }
  return `${baseId}:${ordinal}`;
}

// ISO 8601 date or date-time is the only shape Stremio's `released` accepts.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Date components must round-trip: 2020-02-30 is not March 1. */
function hasRealDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** ISO airdate -> Stremio `released`; invalid or non-ISO dates are dropped. */
function normalizeAirdate(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed) || !hasRealDate(trimmed)) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const iso = `${trimmed}T00:00:00.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

/** True when two videos share an id (Stremio would silently drop one). */
function hasDuplicateIds(videos) {
  const seen = new Set();
  for (const video of videos) {
    if (seen.has(video.id)) return true;
    seen.add(video.id);
  }
  return false;
}

/** Keep the first video per id; ids are Stremio's matching key. */
function uniqueById(videos) {
  const seen = new Set();
  return videos.filter((video) => {
    if (seen.has(video.id)) return false;
    seen.add(video.id);
    return true;
  });
}

function kitsuEpisodeVideos(episodes, baseId, imdbLookup) {
  if (!Array.isArray(episodes)) return [];
  const seenSource = new Set();
  const videos = episodes
    .map((ep) => {
      const attrs = (ep && ep.attributes) || ep || {};
      const number = Number.isInteger(attrs.number) ? attrs.number : null;
      if (!number || number <= 0) return null;
      const season = Number.isInteger(attrs.seasonNumber) && attrs.seasonNumber > 0 ? attrs.seasonNumber : 1;
      // Kitsu occasionally repeats an episode resource; one video per id.
      const sourceKey = `${season}:${number}`;
      if (seenSource.has(sourceKey)) return null;
      seenSource.add(sourceKey);
      const titles = attrs.titles || {};
      const title =
        (typeof attrs.canonicalTitle === 'string' && attrs.canonicalTitle.trim()) ||
        (typeof titles.en_us === 'string' && titles.en_us.trim()) ||
        (typeof titles.en_jp === 'string' && titles.en_jp.trim()) ||
        (typeof titles.ja_jp === 'string' && titles.ja_jp.trim()) ||
        `Episode ${number}`;
      const video = { id: `${baseId}:${number}`, title, season, episode: number };
      const released = normalizeAirdate(attrs.airdate);
      if (released) video.released = released;
      const thumb = attrs.thumbnail && (attrs.thumbnail.original || attrs.thumbnail.large);
      if (isHttpUrl(thumb)) video.thumbnail = thumb;
      const overview =
        (typeof attrs.synopsis === 'string' && attrs.synopsis.trim()) ||
        (typeof attrs.description === 'string' && attrs.description.trim()) ||
        undefined;
      if (overview) video.overview = overview;
      if (Number.isInteger(attrs.length) && attrs.length > 0) video.runtime = `${attrs.length} min`;
      return video;
    })
    .filter(Boolean)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  // absoluteEpisode is the running index in sorted order (MAL-entry-global
  // episode when the Kitsu entry maps 1:1), used for the AniBridge IMDb lookup.
  // Repeated numbers across seasons (S2E1 after S1E1) would collapse onto one
  // non-IMDb id, so any repeat switches the whole list to absolute indexes.
  // Lists with unique numbers keep the familiar `${baseId}:${number}`.
  const numbers = new Set();
  let repeatedNumber = false;
  for (const video of videos) {
    if (numbers.has(video.episode)) repeatedNumber = true;
    numbers.add(video.episode);
  }
  const imdbBase = imdbBaseOf(baseId);
  const sourceCoordinates = videos.map((video) => ({ season: video.season, episode: video.episode }));
  let absolute = 0;
  for (const video of videos) {
    absolute += 1;
    // Source position in sorted order; the id dedupe below never renumbers it.
    video.absoluteEpisode = absolute;
    // Ordinal comes from the source list: IMDb renumbering (S1 1..12 then
    // S2 1..12) must not collapse two episodes onto one non-tt id.
    const sourceOrdinal = repeatedNumber ? absolute : video.episode;
    applyImdbEpisode(video, imdbLookup, absolute, imdbBase || undefined);
    // Stremio matches streams/resume by the id family of the requested title.
    video.id = videoIdOf(baseId, video, sourceOrdinal);
  }
  // A partial IMDb mapping can collide with an unmapped episode's
  // coordinates (ep1 -> tt:1:5 while ep5 stays tt:1:5). The mapping is not
  // trustworthy then: keep every episode by reverting the whole list to
  // source coordinates instead of inventing suffixes or dropping videos.
  if (imdbBase && hasDuplicateIds(videos)) {
    videos.forEach((video, i) => {
      video.season = sourceCoordinates[i].season;
      video.episode = sourceCoordinates[i].episode;
      delete video.imdbSeason;
      delete video.imdbEpisode;
      video.id = videoIdOf(baseId, video, sourceCoordinates[i].episode);
    });
  }
  return uniqueById(videos);
}

/** Stremio full meta for one Yomi /anime/{id}/full payload. */
function toMeta(full, characters, opts = {}) {
  const entries = Array.isArray(characters) ? characters : [];
  const isMovie = String(full.type || '').toLowerCase() === 'movie';
  const type = isMovie ? 'movie' : 'series';
  const metaId = opts.metaId || `mal:${full.mal_id}`;
  // preferences.language is the config-object form; opts.language wins only
  // when it is itself a valid language.
  const language = languageFrom(opts.language, opts.preferences);

  const meta = {
    id: metaId,
    type,
    name: nameOf(full, language),
    posterShape: 'poster',
  };

  const poster = posterOf(full);
  if (poster) meta.poster = poster;
  const background = backgroundOf(full, opts);
  if (background) meta.background = background;
  const description = descriptionOf(full);
  if (description) meta.description = description;
  const genres = genreNames(full);
  if (genres.length) meta.genres = genres;
  if (typeof full.score === 'number') meta.imdbRating = String(full.score);
  if (typeof opts.imdbId === 'string' && /^tt\d+$/.test(opts.imdbId)) meta.imdb_id = opts.imdbId;
  if (typeof opts.logo === 'string' && opts.logo) meta.logo = opts.logo;
  // Slug stays on the canonical default title so switching display language
  // never changes it (a Japanese title would slugify to nothing).
  const slug = slugify(nameOf(full));
  if (slug) meta.slug = slug;
  const imdbLink = meta.imdb_id
    ? {
        name: typeof full.score === 'number' ? String(full.score) : 'IMDb',
        category: 'imdb',
        url: `https://www.imdb.com/title/${meta.imdb_id}`,
      }
    : null;
  const links = linksOf(full, opts, imdbLink);
  if (links.length) meta.links = links;
  const website = websiteOf(full, opts);
  if (website) meta.website = website;
  const releaseInfo = releaseInfoOf(full);
  if (releaseInfo) meta.releaseInfo = releaseInfo;
  const year = yearOf(full);
  if (year) meta.year = year;
  const released = releasedOf(full);
  if (released) meta.released = released;

  const cast = castOf(entries);
  if (cast.length) meta.cast = cast;
  if (Array.isArray(opts.staff)) {
    for (const [field, roles] of [['director', ['Director', 'Chief Director']], ['writer', ['Series Composition', 'Script']]]) {
      const names = new Set();
      for (const row of opts.staff) {
        const name = row?.person?.name;
        if (typeof name !== 'string' || !name.trim() || !Array.isArray(row.positions)) continue;
        if (roles.some(role => row.positions.includes(role))) names.add(naturalName(name.trim()));
      }
      if (names.size) meta[field] = [...names].slice(0, 10);
    }
  }

  const youtubeId = full.trailer && full.trailer.youtube_id;
  if (youtubeId) meta.trailers = [{ source: youtubeId, type: 'Trailer' }];

  const aliases = [full.title, full.title_english, full.title_japanese,
    ...(Array.isArray(full.title_synonyms) ? full.title_synonyms : []),
    ...(Array.isArray(full.titles) ? full.titles.map(row => row?.title) : [])];
  const names = new Set(aliases.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()));
  names.delete(meta.name);
  if (names.size) meta.aliases = [...names];
  if (typeof full.status === 'string' && full.status) meta.status = full.status;
  const runtime = runtimeOf(full);
  if (runtime) meta.runtime = runtime;
  if (Number.isInteger(full.members) && full.members > 0) meta.userCount = full.members;

  const providedVideos = uniqueById(
    Array.isArray(opts.videos)
      ? opts.videos.filter(
          (video) => video && typeof video === 'object' && typeof video.id === 'string' && video.id.trim()
        )
      : []
  );
  if (!isMovie && providedVideos.length) {
    meta.videos = providedVideos;
  } else if (!isMovie && Number.isInteger(full.episodes) && full.episodes > 0) {
    const imdbBase = imdbBaseOf(metaId);
    const synthesized = Array.from({ length: full.episodes }, (_, i) => {
      const video = {
        title: `Episode ${i + 1}`,
        season: 1,
        episode: i + 1,
        absoluteEpisode: i + 1,
      };
      applyImdbEpisode(video, opts.imdbLookup, i + 1, imdbBase || undefined);
      video.id = videoIdOf(metaId, video, i + 1);
      return video;
    });
    // Same partial-mapping collision rule as the Kitsu path.
    if (imdbBase && hasDuplicateIds(synthesized)) {
      for (const video of synthesized) {
        video.season = 1;
        video.episode = video.absoluteEpisode;
        delete video.imdbSeason;
        delete video.imdbEpisode;
        video.id = videoIdOf(metaId, video, video.episode);
      }
    }
    meta.videos = uniqueById(synthesized);
  }

  return meta;
}

/** Stremio meta preview for one AniList catalog Media entry (idMal required). */
function anilistPreview(media, type, preferences) {
  const malId = media && Number.isInteger(media.idMal) ? media.idMal : null;
  if (!malId) return null;
  const title = media.title || {};
  const language = languageOf(preferences);
  let name = title.english || title.romaji;
  if (language === 'japanese') name = title.native || title.romaji || title.english;
  else if (language === 'romaji') name = title.romaji || title.english || title.native;
  else if (language === 'english') name = title.english || title.romaji || title.native;
  const preview = {
    id: `mal:${malId}`,
    type: type === 'movie' ? 'movie' : type === 'series' ? 'series' : 'anime',
    name: name || undefined,
    posterShape: 'poster',
  };
  const cover = media.coverImage || {};
  const poster = cover.extraLarge || cover.large;
  if (poster) preview.poster = poster;
  if (Number.isInteger(media.seasonYear)) preview.releaseInfo = String(media.seasonYear);
  if (typeof media.averageScore === 'number') preview.imdbRating = String(media.averageScore / 10);
  if (Array.isArray(media.genres) && media.genres.length) preview.genres = media.genres;
  if (typeof media.description === 'string' && media.description) {
    const clean = media.description
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) preview.description = clean;
  }
  return preview;
}

module.exports = {
  fillByBroadcastDate,
  normalizeAirdate,
  toPreview,
  toMeta,
  kitsuEpisodeVideos,
  anilistPreview,
  yearOf,
  posterOf,
  genreNames,
  slugify,
  imdbBaseOf,
  releaseInfoOf,
};
