// Pure mapping from Yomi (Jikan v4-shaped) entries to Stremio meta
// previews and full metas. Kept dependency-free and side-effect free so it
// can be unit-tested without a server, a database or MAL access.

function yearOf(entry) {
  if (!entry) return null;
  if (Number.isInteger(entry.year)) return entry.year;
  const propYear = entry.aired && entry.aired.prop && entry.aired.prop.from && entry.aired.prop.from.year;
  if (Number.isInteger(propYear)) return propYear;
  const fromYear = entry.aired && entry.aired.from && entry.aired.from.year;
  return Number.isInteger(fromYear) ? fromYear : null;
}

function posterOf(entry) {
  const jpg = entry && entry.images && entry.images.jpg;
  if (!jpg) return undefined;
  return jpg.large_image_url || jpg.image_url || undefined;
}

function nameOf(entry) {
  return entry.title_english || entry.title || (entry.titles && entry.titles[0] && entry.titles[0].title) || undefined;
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
function toPreview(entry, type) {
  if (!entry || !Number.isInteger(entry.mal_id)) return null;
  const preview = {
    id: `mal:${entry.mal_id}`,
    type: type === 'movie' ? 'movie' : 'anime',
    name: nameOf(entry),
    posterShape: 'poster',
  };
  const poster = posterOf(entry);
  if (poster) preview.poster = poster;
  const year = yearOf(entry);
  if (year) preview.releaseInfo = String(year);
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

function applyImdbEpisode(video, imdbLookup, absoluteEpisode) {
  if (typeof imdbLookup !== 'function') return;
  const hit = imdbLookup(absoluteEpisode);
  if (!hit) return;
  if (hit.imdbId) video.imdb_id = hit.imdbId;
  if (Number.isInteger(hit.imdbSeason)) video.imdbSeason = hit.imdbSeason;
  if (Number.isInteger(hit.imdbEpisode)) video.imdbEpisode = hit.imdbEpisode;
}

function kitsuEpisodeVideos(episodes, baseId, imdbLookup) {
  if (!Array.isArray(episodes)) return [];
  const videos = episodes
    .map((ep) => {
      const attrs = (ep && ep.attributes) || ep || {};
      const number = Number.isInteger(attrs.number) ? attrs.number : null;
      if (!number || number <= 0) return null;
      const video = {
        id: `${baseId}:${number}`,
        title:
          attrs.canonicalTitle ||
          (attrs.titles && (attrs.titles.en_us || attrs.titles.en_jp)) ||
          `Episode ${number}`,
        season: Number.isInteger(attrs.seasonNumber) && attrs.seasonNumber > 0 ? attrs.seasonNumber : 1,
        episode: number,
      };
      if (typeof attrs.airdate === 'string' && attrs.airdate) {
        video.released = attrs.airdate.includes('T') ? attrs.airdate : `${attrs.airdate}T00:00:00.000Z`;
      }
      const thumb = attrs.thumbnail && attrs.thumbnail.original;
      if (thumb) video.thumbnail = thumb;
      const overview = attrs.synopsis || attrs.description;
      if (overview) video.overview = overview;
      if (Number.isInteger(attrs.length) && attrs.length > 0) video.runtime = `${attrs.length} min`;
      return video;
    })
    .filter(Boolean)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  // absoluteEpisode is the running index in sorted order (MAL-entry-global
  // episode when the Kitsu entry maps 1:1), used for the AniBridge IMDb lookup.
  let absolute = 0;
  for (const video of videos) {
    absolute += 1;
    video.absoluteEpisode = absolute;
    applyImdbEpisode(video, imdbLookup, absolute);
  }
  return videos;
}

/** Stremio full meta for one Yomi /anime/{id}/full payload. */
function toMeta(full, characters, opts = {}) {
  const entries = Array.isArray(characters) ? characters : [];
  const isMovie = String(full.type || '').toLowerCase() === 'movie';
  const type = isMovie ? 'movie' : 'series';
  const metaId = opts.metaId || `mal:${full.mal_id}`;

  const meta = {
    id: metaId,
    type,
    name: nameOf(full),
    posterShape: 'poster',
  };

  const poster = posterOf(full);
  if (poster) {
    meta.poster = poster;
    meta.background = poster;
  }
  if (typeof full.synopsis === 'string' && full.synopsis) meta.description = full.synopsis;
  const genres = genreNames(full);
  if (genres.length) meta.genres = genres;
  if (typeof full.score === 'number') meta.imdbRating = String(full.score);
  if (typeof opts.imdbId === 'string' && /^tt\d+$/.test(opts.imdbId)) meta.imdb_id = opts.imdbId;
  if (typeof opts.logo === 'string' && opts.logo) meta.logo = opts.logo;
  const slug = slugify(nameOf(full));
  if (slug) meta.slug = slug;
  if (meta.imdb_id) {
    meta.links = [{
      name: typeof full.score === 'number' ? String(full.score) : 'IMDb',
      category: 'imdb',
      url: `https://www.imdb.com/title/${meta.imdb_id}`,
    }];
  }
  const year = yearOf(full);
  if (year) {
    meta.releaseInfo = String(year);
    meta.year = year;
  }

  const cast = entries
    .slice(0, 12)
    .map((e) => (e && e.character && e.character.name) || (e && e.name))
    .filter(Boolean)
    // MAL lists people surname-first ("Elric, Edward"); flip to natural order.
    .map((name) => {
      const comma = name.indexOf(', ');
      return comma > 0 ? `${name.slice(comma + 2)} ${name.slice(0, comma)}` : name;
    });
  if (cast.length) meta.cast = cast;

  const youtubeId = full.trailer && full.trailer.youtube_id;
  if (youtubeId) meta.trailers = [{ source: youtubeId, type: 'Trailer' }];

  if (Array.isArray(full.title_synonyms) && full.title_synonyms.length) {
    meta.aliases = full.title_synonyms.filter((s) => typeof s === 'string' && s);
  }
  if (typeof full.status === 'string' && full.status) meta.status = full.status;
  if (typeof full.duration === 'string' && full.duration) meta.runtime = full.duration;
  if (Number.isInteger(full.members) && full.members > 0) meta.userCount = full.members;

  if (!isMovie && Array.isArray(opts.videos) && opts.videos.length) {
    meta.videos = opts.videos;
  } else if (!isMovie && Number.isInteger(full.episodes) && full.episodes > 0) {
    meta.videos = Array.from({ length: full.episodes }, (_, i) => {
      const video = {
        id: `${metaId}:${i + 1}`,
        title: `Episode ${i + 1}`,
        season: 1,
        episode: i + 1,
        absoluteEpisode: i + 1,
      };
      applyImdbEpisode(video, opts.imdbLookup, i + 1);
      return video;
    });
  }

  return meta;
}

/** Stremio meta preview for one AniList catalog Media entry (idMal required). */
function anilistPreview(media, type) {
  const malId = media && Number.isInteger(media.idMal) ? media.idMal : null;
  if (!malId) return null;
  const title = media.title || {};
  const preview = {
    id: `mal:${malId}`,
    type: type === 'movie' ? 'movie' : 'anime',
    name: title.english || title.romaji || undefined,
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

module.exports = { toPreview, toMeta, kitsuEpisodeVideos, anilistPreview, yearOf, posterOf, genreNames, slugify };
