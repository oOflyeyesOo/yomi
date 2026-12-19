const { loadPage, cleanse, youtubeMeta } = require('./detailCommon');

/** Jikan's WrapImageResource: a single jpg image URL. */
function wrapImage($img) {
  const raw = $img.length ? $img.attr('data-src') || null : null;
  // MAL serves a placeholder icon for region-blocked videos; Jikan reports null.
  const url = raw && !/icon-banned-youtube/.test(raw) ? raw : null;
  return { jpg: { image_url: url } };
}

/**
 * Parses a MAL anime video page (https://myanimelist.net/anime/:id/_/video?p=N)
 * into the Jikan v4 /anime/:id/videos and /anime/:id/videos/episodes data.
 *
 * @param {string} html
 * @param {{id: number, page?: number}} expected
 */
function parseAnimeVideos(html, { id, page = 1 }) {
  const $ = loadPage(html, { id, section: 'video' });

  const promo = [];
  $('div.video-block.promotional-video section div.video-list-outer').each((_, el) => {
    const $el = $(el);
    promo.push({
      title: cleanse($el.find('a div span').first().text()),
      trailer: youtubeMeta($el.find('a').first().attr('href')),
    });
  });

  const musicVideos = [];
  $('div.video-block.music-video section div.video-list-outer').each((_, el) => {
    const $el = $(el);
    const metaText = cleanse($el.children('div').first().text());
    const m = metaText.match(/(.*) by (.*)/);
    musicVideos.push({
      title: cleanse($el.find('a div span').first().text()),
      video: youtubeMeta($el.find('a').first().attr('href')),
      meta: {
        title: m ? cleanse(m[1]) : null,
        author: m ? cleanse(m[2]) : null,
      },
    });
  });

  const episodes = [];
  $('div.video-block.episode-video div.video-list-outer').each((_, el) => {
    const $el = $(el);
    const a = $el.find('a').first();
    const url = a.attr('href') || null;
    const idMatch = url ? url.match(/(\d+)$/) : null;
    const titleWrap = $el.find('span.title').first().clone();
    titleWrap.children().remove();

    episodes.push({
      mal_id: idMatch ? Number.parseInt(idMatch[1], 10) : null,
      title: cleanse($el.find('span.episode-title').first().text()),
      episode: cleanse(titleWrap.text()),
      url,
      images: wrapImage($el.find('img').first()),
    });
  });

  // MAL paginates episode videos with ?p=; "Last" names the final page, and on
  // the final page itself no forward link exists, so the requested page is a
  // lower bound.
  let lastPage = page;
  $('div.video-block.episode-video div.pagination a[href*="p="]').each((_, a) => {
    const m = ($(a).attr('href') || '').match(/[?&]p=(\d+)/);
    if (m) lastPage = Math.max(lastPage, Number.parseInt(m[1], 10));
  });

  return { promo, episodes, musicVideos, lastPage, hasNextPage: page < lastPage };
}

module.exports = { parseAnimeVideos };
