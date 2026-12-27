'use strict';

const { normalizeAirdate } = require('./mapping');

// AniBridge indexes TMDB seasons. IMDb sometimes combines arcs, splits a
// continuous run or counts a special as a regular episode. Only apply a
// correction when BOTH identifiers agree. See docs/release-checks.md.
// [MAL id, season, offset, episode count] for the affected entries only.
const corrections = {
  tt0203082: [[44, 1, 0, 4]],
  tt0294885: [[401, 1, 0, 2]],
  tt0988824: [[1735, 1, 0, 500]],
  tt2098220: [[11061, 1, 0, 148]],
  tt0121220: [[813, 1, 0, 291]],
  tt12343534: [[51009, 2, 0, 23], [57658, 3, 0, 12]],
  tt15765670: [[53065, 2, 0, 12]],
  tt14986406: [[41467, 1, 0, 13], [53998, 2, 0, 13], [56784, 3, 0, 14], [60636, 4, 0, 10]],
  tt1528406: [[35972, 8, 0, 51]],
  tt2560140: [[51535, 4, 28, 2]],
  tt9335498: [[47778, 2, 7, 11], [51019, 3, 0, 11], [55701, 4, 0, 8]],
  tt5607616: [[39587, 2, 0, 13], [42203, 2, 13, 12], [54857, 3, 0, 16], [61316, 4, 0, 19]],
  tt0409591: [[20, 1, 0, 220]],
};

// The source crosswalk combines the original Bleach and its sequel under
// one TMDB series. Only redirect the reviewed MAL entries in addon output.
function addonImdbId(malId, imdbId) {
  if (imdbId === 'tt0182629') {
    if (Number(malId) === 44) return 'tt0203082';
    if (Number(malId) === 401) return 'tt0294885';
  }
  return imdbId === 'tt0434665' && corrections.tt14986406.some(([id]) => id === Number(malId))
    ? 'tt14986406' : imdbId;
}

function splitRun(lengths) {
  let end = 0;
  return lengths.map((length, i) => {
    const start = end + 1;
    end += length;
    return { s: i + 1, a: start, b: end, o: 1 - start };
  });
}

function imdbRanges(index, malId, imdbId) {
  imdbId = addonImdbId(malId, imdbId);
  if (imdbId === 'tt0434665' && Number(malId) === 269) {
    return splitRun([20, 21, 22, 28, 18, 22, 20, 16, 22, 16, 7, 17, 36, 51, 26, 24]);
  }
  if (imdbId === 'tt0182629' && Number(malId) === 45) return splitRun([27, 35, 32]);
  if (imdbId === 'tt1528406' && Number(malId) === 6702) {
    // The original four seasons retain absolute numbering on IMDb.
    return splitRun([48, 48, 54, 25]).map((r) => ({ ...r, o: 0 }));
  }
  const ranges = index?.[malId]?.ranges;
  if (!/^tt\d+$/.test(imdbId)) return ranges;
  const override = corrections[imdbId]?.find(([id]) => id === Number(malId));
  if (override) {
    const [, s, o, b] = override;
    return [{ s, a: 1, b, o }];
  }
  // One Piece uses absolute episode numbers on IMDb.
  if (imdbId === 'tt0388629' && Number(malId) === 21 && Array.isArray(ranges)) {
    return ranges.map((r) => ({ ...r, s: 1, o: 0 }));
  }
  return ranges;
}

// Only the configured addon can group an ambiguous IMDb ID. The mapping API
// must still report every candidate. Require one series and a unique pilot.
// Unmapped entries keep their own IDs. Never expand unbounded ranges.
function franchise(state, imdbId, preferences) {
  if (preferences?.seasonGrouping !== 'grouped' || !/^tt\d+$/.test(imdbId)) return null;
  const direct = state.crosswalk?.candidates?.('imdb', imdbId) || [];
  const legacy = imdbId === 'tt14986406'
    ? state.crosswalk?.candidates?.('imdb', 'tt0434665') || []
    : [];
  const owners = direct.length >= 2 ? direct : [...direct, ...legacy];
  if (owners.length < 2 || owners.length > 128) return null;
  const members = new Set();
  const slots = new Map();
  let series = null;
  for (const owner of owners) {
    const { malId, tmdbId } = owner;
    if (!malId || !tmdbId || addonImdbId(malId, owner.imdbId) !== imdbId) continue;
    const entry = state.episodeIndex?.[malId];
    const ranges = imdbRanges(state.episodeIndex, malId, imdbId);
    if (!Array.isArray(ranges) || !ranges.length) continue;
    // Standalone OVAs, shorts and films must not disappear into a show
    // merely because the source database files them under season zero.
    if (ranges.every((range) => range?.s === 0)) continue;
    if (ranges.some((range) => !range)) return null;
    if ((entry?.tmdbId && String(entry.tmdbId) !== String(tmdbId)) || (series && String(series) !== String(tmdbId))) return null;
    if (addonImdbId(malId, state.crosswalk.byMalId(malId)?.imdbId) !== imdbId) return null;
    series = tmdbId;
    const sources = new Set();
    for (const { s, a, b, o } of ranges) {
      if (![s, a, b, o, b + o].every(Number.isSafeInteger) ||
          s < 0 || a < 1 || b < a || a + o < 1 || b - a + 1 > 4096 - slots.size) return null;
      for (let n = a; n <= b; n++) {
        const key = s + ':' + (n + o);
        if (slots.has(key) || sources.has(n)) return null;
        sources.add(n);
        slots.set(key, { malId, number: n, season: s, episode: n + o });
      }
    }
    members.add(malId);
  }
  const pilot = slots.get('1:1');
  if (!pilot || pilot.number !== 1 || (members.size < 2 && imdbId !== 'tt0434665')) return null;
  // A partial series index must not hide an entire intervening season.
  const seasons = new Set([...slots.values()].map((slot) => slot.season));
  for (const { season, episode } of slots.values()) {
    if (season > 1 && !seasons.has(season - 1)) return null;
    if (season > 0 && episode > 1 && !slots.has(season + ':' + (episode - 1))) return null;
  }
  return { malId: pilot.malId, members, slots };
}

// Cinemeta can use the five-arc TV layout for Demon Slayer. Identify
// the entire layout before translating display data. A partial response
// must never turn Entertainment District into Swordsmith Village.
function seriesDetails(imdbId, details) {
  if (!details) return () => null;
  if (imdbId !== 'tt9335498') return (id) => details.get(id);
  const matches = (counts) => counts.every((count, index) => {
    const prefix = imdbId + ':' + (index + 2) + ':';
    for (let n = 1; n <= count; n++) if (!details.get(prefix + n)) return false;
    return !details.has(prefix + (count + 1));
  });
  const arcs = matches([7, 11, 11, 8]) && !details.has(imdbId + ':6:1');
  const combined = matches([18, 11, 8]) && !details.has(imdbId + ':5:1');
  const byMal = new Map([[49926, 2], [47778, 3], [51019, 4], [55701, 5]]);
  return (id, slot) => {
    if (slot.season === 1 || combined) return details.get(id);
    if (!arcs || !byMal.has(slot.malId)) return null;
    return details.get(imdbId + ':' + byMal.get(slot.malId) + ':' + slot.number);
  };
}

function broadcastDay(value) {
  const stamp = normalizeAirdate(value);
  return stamp ? new Date(stamp).toISOString().slice(0, 10) : null;
}

// Broadcast calendars sometimes put late-night episodes a day apart.
// Only allow a shifted match when it is unique in BOTH directions.
function matchingAiring(days, airings, day, slot) {
  if (!airings || !day) return null;
  // A double broadcast is safe when the coordinate also agrees independently.
  const direct = airings.coordinates?.get(slot.season + ':' + slot.episode);
  if (direct && Math.abs(Date.parse(direct.day) - Date.parse(day)) <= 86400000) return direct;
  if (days.get(day) !== 1) return null;
  if (airings.dates.has(day)) return airings.dates.get(day);
  const neighbors = (date) => [-1, 1].map((n) =>
    new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10));
  const candidates = neighbors(day).filter((key) => airings.dates.has(key));
  if (candidates.length !== 1) return null;
  const other = candidates[0];
  if (days.has(other) || neighbors(other).some((key) => key !== day && days.has(key))) return null;
  return airings.dates.get(other);
}

function groupedVideos(group, imdbId, primary, details, airings) {
  const lookup = seriesDetails(imdbId, details);
  // Only match a unique broadcast day on both sides. A double feature
  // cannot safely be disambiguated by date alone.
  const days = new Map();
  if (airings && details) {
    for (const row of details.values()) {
      const day = broadcastDay(row?.released);
      if (day) days.set(day, (days.get(day) || 0) + 1);
    }
  }
  const rich = new Map(primary.map((video) => [video.id, video]));
  return [...group.slots.values()]
    .sort((a, b) => a.season - b.season || a.episode - b.episode)
    .map((slot) => {
      const { malId, season, episode } = slot;
      const id = imdbId + ':' + season + ':' + episode;
      const original = malId === group.malId && rich.get(id);
      const video = original ? { ...original } : {
        id, season, episode, title: 'Episode ' + episode,
        imdb_id: imdbId, imdbSeason: season, imdbEpisode: episode,
      };
      const extra = lookup(id, slot);
      if (extra) {
        if (extra.title && (!video.title || /^Episode \d+$/i.test(video.title))) video.title = extra.title;
        const released = normalizeAirdate(extra.released);
        if (!video.released && released) video.released = released;
        const day = broadcastDay(released || video.released);
        const airing = matchingAiring(days, airings, day, slot);
        const thumbnail = airing?.thumbnail || extra.thumbnail;
        if (!video.thumbnail && thumbnail) video.thumbnail = thumbnail;
        if (!video.runtime && airing?.runtime) video.runtime = airing.runtime;
        if (!video.overview && extra.overview) video.overview = extra.overview;
      }
      return video;
    });
}

module.exports = { franchise, groupedVideos, imdbRanges, addonImdbId };
