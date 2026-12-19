const { MalPageError, loadPage, isoDate, cleanse } = require('./detailCommon');

const EPISODES_PER_PAGE = 100;

/**
 * Parses a MAL anime episode list
 * (https://myanimelist.net/anime/:id/_/episode?offset=N) into the Jikan v4
 * /anime/:id/episodes payload.
 *
 * @param {string} html
 * @param {{id: number, page?: number}} expected
 */
function parseAnimeEpisodes(html, { id, page = 1 }) {
  const $ = loadPage(html, { id, section: 'episode' });

  const results = [];
  $('table.js-watch-episode-list tbody tr').each((_, tr) => {
    const $tr = $(tr);
    const malId = Number.parseInt($tr.find('td.episode-number').first().text().trim(), 10);
    if (!malId) return;

    const titleCell = $tr.find('td.episode-title').first();
    const subtitle = titleCell.find('span.di-ib').first().text().trim();
    let titleJapanese = null;
    let titleRomanji = null;
    if (subtitle) {
      const m = subtitle.match(/(.*)\((.*)\)/);
      if (m) {
        titleRomanji = cleanse(m[1]) || null;
        titleJapanese = cleanse(m[2]) || null;
      } else {
        titleRomanji = cleanse(subtitle) || null;
      }
    }

    const scoreRaw = $tr.find('td.episode-poll').first().attr('data-raw');
    const score = Number.parseFloat(scoreRaw);
    const video = $tr.find('td.episode-video').first().find('a').first();
    const forum = $tr.find('td.episode-forum').first().find('a').first();
    const badges = titleCell
      .find('span.icon-episode-type-bg')
      .map((_, el) => $(el).text().trim())
      .get();

    results.push({
      mal_id: malId,
      url: video.length ? video.attr('href') || null : null,
      title: cleanse(titleCell.find('a').first().text()),
      title_japanese: titleJapanese,
      title_romanji: titleRomanji,
      aired: isoDate($tr.find('td.episode-aired').first().text()),
      score: Number.isFinite(score) ? score : null,
      filler: badges.includes('Filler'),
      recap: badges.includes('Recap'),
      forum_url: forum.length ? forum.attr('href') || null : null,
    });
  });

  // MAL addresses episode pages by ?offset= (100 rows each); the largest
  // offset in the pager is the last page.
  const offsets = [];
  $('div.pagination a[href*="offset="]').each((_, a) => {
    const m = ($(a).attr('href') || '').match(/[?&]offset=(\d+)/);
    if (m) offsets.push(Number.parseInt(m[1], 10));
  });
  const lastPage = offsets.length
    ? Math.floor(Math.max(...offsets) / EPISODES_PER_PAGE) + 1
    : 1;

  return { results, lastPage, hasNextPage: page < lastPage };
}

/**
 * Parses a single MAL episode page
 * (https://myanimelist.net/anime/:id/_/episode/:episode) into the Jikan v4
 * /anime/:id/episodes/:episode payload.
 *
 * @param {string} html
 * @param {{id: number, episode: number}} expected
 */
function parseAnimeEpisode(html, { id, episode }) {
  const $ = loadPage(html, { id, episode });

  const heading = $('h2.fs18').first();
  const numberNode = heading.find('span').first();
  if (!heading.length || !numberNode.length) {
    // MAL returns HTTP 200 for a page that does not exist.
    throw new MalPageError(404, 'Resource does not exist');
  }
  const malId = Number.parseInt(numberNode.text().replace(/[-#]/g, '').trim(), 10);
  if (!Number.isInteger(malId) || malId <= 0) {
    throw new MalPageError(404, 'Resource does not exist');
  }

  const titleHeading = heading.clone();
  titleHeading.find('span').remove();

  const subtitle = $('p.fn-grey2').first().text();
  let titleJapanese = null;
  let titleRomanji = null;
  const m = subtitle.match(/(.*)\((.*)\)/);
  if (m) {
    titleRomanji = cleanse(m[1]) || null;
    titleJapanese = cleanse(m[2]) || null;
  } else if (cleanse(subtitle)) {
    titleRomanji = cleanse(subtitle);
  }

  const info = $('div.di-tc.pt4.pb4.pl8.pr8.ar.fn-grey2').first().text();
  const durationMatch = info.match(/Duration:\s*(.*?)Aired:/);
  let duration = null;
  if (durationMatch) {
    const hms = durationMatch[1].trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
    if (hms) {
      duration =
        Number.parseInt(hms[1], 10) * 3600 +
        Number.parseInt(hms[2], 10) * 60 +
        Number.parseInt(hms[3], 10);
    }
  }

  const airedMatch = info.match(/Aired:\s*(.*)$/);
  const aired = airedMatch ? isoDate(airedMatch[1].replace(/\s*\([^)]*\)\s*$/, '').trim()) : null;

  const badges = $('span.icon-episode-type-bg')
    .map((_, el) => $(el).text().trim())
    .get();

  const synopsis = $('meta[property="og:description"]').attr('content') || null;

  return {
    mal_id: malId,
    url: $('meta[property="og:url"]').attr('content') || null,
    title: cleanse(titleHeading.text()),
    title_japanese: titleJapanese,
    title_romanji: titleRomanji,
    duration,
    aired,
    filler: badges.includes('Filler'),
    recap: badges.includes('Recap'),
    synopsis: synopsis && !/^Looking for episode specific information/.test(synopsis) ? synopsis : null,
  };
}

module.exports = { parseAnimeEpisodes, parseAnimeEpisode };
