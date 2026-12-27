'use strict';

// These views reuse the linked provider's watching list. No watch history
// or recommendation results are persisted. Only public MAL IDs go to /v4.
const views = {
  resume: 'Continue Watching',
  airing: 'Upcoming Episodes',
  picks: 'Because You Watch',
};

function smartViews(provider) {
  return Object.entries(views).filter(([id]) =>
    id === 'resume' || provider === 'anilist' || (id === 'picks' && ['mal', 'simkl'].includes(provider))
  );
}

function resume(items) {
  return items.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const { progress, total, nextEpisode } = item;
    return Number.isSafeInteger(progress) && progress > 0 &&
      (!total || progress < total) && (!nextEpisode || progress + 1 < nextEpisode);
  }).map((item) => ({ ...item, note: 'Watched ' + item.progress + (item.total ? ' of ' + item.total : '') }));
}

function airing(items, now = Date.now()) {
  return items.filter(({ airingAt, nextEpisode, progress }) =>
    Number.isSafeInteger(airingAt) && airingAt * 1000 > now && airingAt < 8640000000000 &&
    Number.isSafeInteger(nextEpisode) && nextEpisode > (progress || 0)
  ).sort((a, b) => a.airingAt - b.airingAt).map((item) => ({
    ...item,
    note: 'Episode ' + item.nextEpisode + ' · ' + new Date(item.airingAt * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
  }));
}

async function picks(items, fetchRecommendations) {
  const watching = new Set(items.map((item) => item.malId).filter((id) => Number.isSafeInteger(id) && id > 0));
  const seeds = [...watching].slice(0, 3);
  const lists = await Promise.allSettled(seeds.map(fetchRecommendations));
  const candidates = new Map();
  for (const list of lists) {
    if (list.status !== 'fulfilled' || !Array.isArray(list.value)) continue;
    const seen = new Set();
    for (const row of list.value.slice(0, 50)) {
      const entry = row?.entry;
      const malId = entry?.mal_id;
      if (!Number.isSafeInteger(malId) || malId < 1 || watching.has(malId) || seen.has(malId)) continue;
      seen.add(malId);
      const item = candidates.get(malId) || {
        malId,
        title: entry.title,
        poster: entry.images?.jpg?.image_url || entry.images?.webp?.image_url,
        sources: 0,
        votes: 0,
      };
      item.sources++;
      item.votes += Number.isSafeInteger(row.votes) && row.votes > 0 ? row.votes : 0;
      candidates.set(malId, item);
    }
  }
  return [...candidates.values()].sort((a, b) => b.sources - a.sources || b.votes - a.votes || a.malId - b.malId);
}

module.exports = { smartViews, resume, airing, picks };
