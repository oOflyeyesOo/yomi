const cheerio = require('cheerio');
const { parseImageQuality, imageSrc, commonImages } = require('../mal/utils');

/**
 * Parses an anime pictures page (https://myanimelist.net/anime/:id/_/pics)
 * into the Jikan v4 /anime/:id/pictures response format.
 * Element format: {jpg: {image_url, small_image_url, large_image_url}, webp: {...}}
 */
function parseAnimePictures(html) {
  const $ = cheerio.load(html);
  const out = [];
  const seen = new Set();

  $('a.js-picture-gallery').each((_, a) => {
    const $a = $(a);
    let url = $a.attr('href');
    if (!url || !/^https?:/.test(url)) {
      url = parseImageQuality(imageSrc($a.find('img').first()));
    }
    if (!url) return;
    // Gallery links often point to the large version (...123l.jpg) -
    // strip the l/t suffix down to the base name, otherwise we get ...ll.jpg (404)
    url = url.split('?')[0].replace(/(\d)[lt]\.(jpe?g|png|webp)$/i, '$1.$2');
    if (seen.has(url)) return;
    seen.add(url);

    out.push(commonImages(url));
  });

  return out;
}

module.exports = { parseAnimePictures };
