const { loadPage, isoDate, cleanse, removeChildNodes } = require('./detailCommon');
const { parseImageQuality } = require('../mal/utils');

const MAL_BASE = 'https://myanimelist.net';

function absoluteUrl(href) {
  if (!href) return null;
  return href.startsWith('http') ? href : `${MAL_BASE}${href}`;
}

/**
 * Parses a MAL anime news page (https://myanimelist.net/anime/:id/_/news?p=N)
 * into the Jikan v4 /anime/:id/news payload.
 *
 * @param {string} html
 * @param {{id: number, page?: number}} expected
 */
function parseAnimeNews(html, { id }) {
  const $ = loadPage(html, { id, section: 'news' });

  const results = [];
  $('div.js-scrollfix-bottom-rel')
    .first()
    .children('div.clearfix')
    .filter((_, el) => $(el).attr('class') === 'clearfix')
    .each((_, el) => {
      const $el = $(el);
      const titleLink = $el.find('p a strong').first().parent();
      const url = absoluteUrl(titleLink.attr('href'));
      const idMatch = url ? url.match(/(\d+)$/) : null;

      const image = $el.find('img').first();
      const imageUrl = image.length
        ? parseImageQuality(image.attr('data-src'))
        : null;

      const meta = $el.find('p.lightLink').last();
      const dateText = meta.text().split(' by')[0].trim();
      const author = $el.find('a[href*="profile"]').first();
      const discuss = $el.find('a[href*="forum"]').last();
      const commentsMatch = discuss.text().match(/Discuss \((\d+)/);

      results.push({
        mal_id: idMatch ? Number.parseInt(idMatch[1], 10) : null,
        url,
        title: cleanse($el.find('p a strong').first().text()),
        date: isoDate(dateText),
        author_username: cleanse(author.text()) || null,
        author_url: absoluteUrl(author.attr('href')),
        forum_url: absoluteUrl(discuss.attr('href')),
        images: { jpg: { image_url: imageUrl } },
        comments: commentsMatch ? Number.parseInt(commentsMatch[1], 10) : 0,
        excerpt: cleanse(removeChildNodes($, $el.children('div.clearfix').children('p').first()).text()),
      });
    });

  // MAL renders a "More News" link while another page exists. Page links, when
  // present, give the last page; otherwise Jikan reports 1.
  let lastPage = 1;
  $('a[href*="news?p="]').each((_, a) => {
    const m = ($(a).attr('href') || '').match(/[?&]p=(\d+)/);
    if (m) lastPage = Math.max(lastPage, Number.parseInt(m[1], 10));
  });
  const hasNextPage = $('a')
    .filter((_, a) => /More News/.test($(a).text()))
    .length > 0;

  return { results, lastPage, hasNextPage };
}

module.exports = { parseAnimeNews };
