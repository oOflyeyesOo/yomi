const { loadPage, cleanse, removeChildNodes } = require('./detailCommon');

/**
 * Parses a MAL anime more-info page
 * (https://myanimelist.net/anime/:id/_/moreinfo) into the Jikan v4
 * /anime/:id/moreinfo payload. The free text is made of the direct text nodes
 * of the right column; headings, navigation and ads are child elements.
 *
 * @param {string} html
 * @param {{id: number}} expected
 */
function parseAnimeMoreInfo(html, { id }) {
  const $ = loadPage(html, { id, section: 'moreinfo' });
  const rightside = $('div.rightside').first();
  if (!rightside.length) return { moreinfo: null };

  const text = cleanse(removeChildNodes($, rightside).text());
  return { moreinfo: text || null };
}

module.exports = { parseAnimeMoreInfo };
