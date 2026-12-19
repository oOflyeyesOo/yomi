const { loadPage } = require('./detailCommon');
const { idFromUrl, commonImages, parseImageQuality } = require('../mal/utils');

const MAL_BASE = 'https://myanimelist.net';

function absoluteUrl(href) {
  if (!href) return null;
  return href.startsWith('http') ? href : `${MAL_BASE}${href}`;
}

/**
 * Parses a MAL anime recommendation page
 * (https://myanimelist.net/anime/:id/jikan/userrecs) into the Jikan v4
 * /anime/:id/recommendations payload.
 *
 * Ported from jikan-me/jikan v4.0.13 Parser\Common\Recommendations and
 * Parser\Common\Recommendation: one div.borderClass per recommended entry,
 * with the entry meta, the recommendation permalink and the vote count.
 *
 * @param {string} html
 * @param {{id: number}} expected
 */
function parseAnimeRecommendations(html, { id }) {
  const $ = loadPage(html, { id, section: 'userrecs' });

  const results = [];
  $('div')
    .filter((_, el) => $(el).attr('class') === 'borderClass')
    .each((_, el) => {
      const $el = $(el);
      const row = $el.find('table').first().find('tr').first();
      if (!row.length) return;

      const left = row.children('td').eq(0);
      const right = row.children('td').eq(1);

      const titleLink = right.children('div').eq(1).find('a').first();
      const entryUrl = absoluteUrl(titleLink.attr('href'));
      if (!entryUrl) return;

      // /anime/{id}/jikan/userrecs: "Read recommendations by N more users".
      // Jikan stores N + 1, i.e. the total number of recommending users.
      const votesNode = right.children('div').eq(3).find('a').first().find('strong');
      const votes = votesNode.length
        ? Number.parseInt(votesNode.text().replace(/\D/g, ''), 10) + 1
        : 1;

      results.push({
        entry: {
          mal_id: idFromUrl(entryUrl),
          url: entryUrl,
          images: commonImages(parseImageQuality(left.find('img').first().attr('data-src'))),
          title: titleLink.text().trim(),
        },
        url: absoluteUrl(right.children('div').eq(1).find('span a').first().attr('href')),
        votes,
      });
    });

  return results;
}

module.exports = { parseAnimeRecommendations };
