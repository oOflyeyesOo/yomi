const cheerio = require('cheerio');
const { Parser } = require('htmlparser2');
const { loadPage } = require('./detailCommon');
const {
  parseImageQuality,
  idFromUrl,
  imageSrc,
  characterImages,
  personImages,
} = require('../mal/utils');

/**
 * Parses an anime characters page (https://myanimelist.net/anime/:id/_/characters)
 * into the Jikan v4 /anime/:id/characters response format.
 * Structure: div.anime-character-container > table.js-anime-character-table
 */
function parseAnimeCharacters(html) {
  const $ = typeof html === 'function' ? html : cheerio.load(html);
  const out = [];

  $('div.anime-character-container table.js-anime-character-table').each((_, tableEl) => {
    const $t = $(tableEl);

    const h3 = $t.find('h3.h3_character_name').first();
    const link = h3.closest('a');
    const href = link.attr('href');
    if (!href) return;

    const name = clean(h3.text());
    const img = parseImageQuality(imageSrc($t.find('td').first().find('img').first()));

    // role: role: the second div.spaceit_pad in the second column (the first contains the name link)
    const infoTd = $t.children('tbody').length
      ? $t.children('tbody').children('tr').first().children('td').eq(1)
      : $t.children('tr').first().children('td').eq(1);
    let role = null;
    infoTd.children('div.spaceit_pad').each((_, div) => {
      const $div = $(div);
      if ($div.find('a').length) return;
      const text = clean($div.text());
      if (!role && text && !/Favorites/i.test(text)) role = text;
    });

    // favorites: div.js-anime-character-favorites favorites: div.js-anime-character-favorites contains a plain number
    let favorites = 0;
    const favEl = $t.find('div.js-anime-character-favorites').first();
    if (favEl.length) {
      favorites = Number.parseInt(favEl.text().replace(/\D/g, ''), 10) || 0;
    } else {
      const favText = infoTd
        .children('div.spaceit_pad')
        .filter((_, el) => /Favorites/i.test($(el).text()))
        .first()
        .text();
      favorites = Number.parseInt(favText.replace(/\D/g, ''), 10) || 0;
    }

    // Voice actors: table.js-anime-character-va, one row = one actor
    const voiceActors = [];
    $t.find('table.js-anime-character-va tr').each((_, tr) => {
      const $tr = $(tr);
      const personLink = $tr
        .find('a')
        .filter((_, a) => $(a).find('img').length === 0 && !!$(a).attr('href'))
        .first();
      if (!personLink.length) return;

      const pHref = personLink.attr('href');
      voiceActors.push({
        person: {
          mal_id: idFromUrl(pHref),
          url: pHref,
          images: personImages(parseImageQuality(imageSrc($tr.find('img').first()))),
          name: clean(personLink.text()),
        },
        language: clean($tr.find('.js-anime-character-language').first().text()) || null,
      });
    });

    out.push({
      character: {
        mal_id: idFromUrl(href),
        url: href,
        images: characterImages(toJpg(img)),
        name,
      },
      role,
      favorites,
      voice_actors: voiceActors,
    });
  });

  return out;
}

function toJpg(url) {
  return url ? url.replace(/\.webp$/i, '.jpg') : null;
}

function clean(s) {
  if (s == null) return '';
  return s.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

// MAL serves cast and staff on one page. Scope to the consecutive tables
// after the Staff heading so voice actors cannot leak into production roles.
function parseStaff($, tables) {
  const staff = [];
  tables.each((_, table) => {
    const cells = $(table).find('tr').first().children('td');
    const link = cells.eq(1).find('a[href*="/people/"]').first();
    const href = link.attr('href');
    const malId = idFromUrl(href);
    const name = clean(link.text());
    if (!malId || !name || !href) return;
    let url;
    try {
      const parsed = new URL(href, 'https://myanimelist.net');
      if (parsed.origin !== 'https://myanimelist.net') return;
      url = parsed.href;
    } catch {
      return;
    }
    const positions = cells.eq(1).find('small').toArray()
      .flatMap((el) => clean($(el).text()).split(','))
      .map(clean)
      .filter(Boolean);
    const image = parseImageQuality(imageSrc(cells.first().find('img').first()));
    staff.push({
      person: {
        mal_id: malId, url,
        images: personImages(image), name,
      },
      positions,
    });
  });
  return staff;
}

// Large casts can contain thousands of nested tables. A full Cheerio DOM
// for One Piece exceeds a 256 MiB container. Tokenize once, retaining only
// one batch of complete tables, including each character's nested actors.
function parseAnimeCredits(html, id) {
  const expected = { id, section: 'characters' };
  if (html.length < 256 * 1024) {
    const $ = loadPage(html, expected);
    const heading = $('h2').filter((_, el) => clean($(el).text()) === 'Staff').first();
    const block = heading.parent().hasClass('border_solid') ? heading.parent() : heading;
    return { characters: parseAnimeCharacters($), staff: parseStaff($, block.nextUntil(':not(table)')) };
  }

  const characters = [];
  const staff = [];
  const options = { xml: { xmlMode: false } };
  let verified = false;
  let heading = null;
  let inStaff = false;
  let staffSeen = false;
  let staffBorderDepth = 0;
  let staffDepth = null;
  let characterDepth = 0;
  let divBorderStack = [];
  let table = null;
  let batch = '';
  let batchKind;
  function flush() {
    if (!batch) return;
    if (batchKind === 'staff') {
      const $ = cheerio.load(batch, options, false);
      staff.push(...parseStaff($, $.root().children('table')));
    } else {
      characters.push(...parseAnimeCharacters(cheerio.load('<div class="anime-character-container">' + batch + '</div>', options, false)));
    }
    batch = '';
  }

  const parser = new Parser({
    onopentag(name, attrs) {
      if (!verified && name === 'meta' && attrs.property === 'og:url') {
        loadPage(html.slice(parser.startIndex, parser.endIndex + 1), expected);
        verified = true;
      }
      if (!verified) return;
      const classes = (attrs.class || '').split(/\s+/);
      if (name === 'div') {
        if (characterDepth > 0) characterDepth++;
        else if (classes.includes('anime-character-container')) characterDepth = 1;
        if (staffBorderDepth > 0) staffBorderDepth++;
        divBorderStack.push(classes.includes('border_solid'));
      }
      if (table) {
        if (name === 'table') table.depth++;
        return;
      }
      if (name === 'h2') heading = '';
      if (name !== 'table') {
        if (staffDepth === null || (staffBorderDepth === 0 && !(name === 'h2' && heading === ''))) {
          inStaff = false;
        }
        if (staffDepth !== null) staffDepth++;
        return;
      }
      const cast = characterDepth > 0 && classes.includes('js-anime-character-table');
      if (!cast && !inStaff) return;
      table = { start: parser.startIndex, depth: 1, kind: cast ? 'cast' : 'staff' };
    },
    ontext(text) {
      if (heading !== null) heading += text;
    },
    onclosetag(name) {
      if (name === 'h2') {
        const matched = !staffSeen && clean(heading) === 'Staff';
        inStaff = matched;
        heading = null;
        if (matched) {
          staffSeen = true;
          if (divBorderStack.length && divBorderStack[divBorderStack.length - 1]) {
            staffBorderDepth = 1;
          }
        }
      }
      let justClosedBorder = false;
      if (name === 'div') {
        divBorderStack.pop();
        if (characterDepth > 0) characterDepth--;
        if (staffBorderDepth > 0 && --staffBorderDepth === 0) {
          // Staff tables live immediately after the .border_solid heading wrapper.
          inStaff = true;
          staffDepth = 0;
          justClosedBorder = true;
        }
      }
      if (table) {
        if (name !== 'table' || --table.depth) return;
        const end = parser.endIndex + 1;
        if (batchKind !== table.kind || batch.length + end - table.start > 65536) flush();
        batchKind = table.kind;
        batch += html.slice(table.start, end);
        table = null;
        return;
      }
      if (!justClosedBorder && inStaff && staffDepth !== null && name !== 'table') {
        if (--staffDepth < 0) {
          inStaff = false;
          staffDepth = null;
        }
      }
    },
  });
  parser.end(html);
  if (!verified) loadPage('', expected);
  if (table && html.length > table.start) {
    const end = html.length;
    if (batchKind !== table.kind || batch.length + end - table.start > 65536) flush();
    batchKind = table.kind;
    batch += html.slice(table.start, end);
  }
  flush();
  return { characters, staff };
}

module.exports = { parseAnimeCharacters, parseAnimeCredits };
