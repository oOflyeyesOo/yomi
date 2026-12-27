'use strict';

const { normalizeTitle, nearWord } = require('./aliasIndex');

// Expand only whole queries. Partial strings, explicit seasons and punctuation
// inside a longer search must still reach MAL as the user entered them.
const shortcuts = new Map(Object.entries({
  '86': '86 Eighty Six', aot: 'Shingeki no Kyojin', '進撃の巨人': 'Shingeki no Kyojin',
  fmab: 'Fullmetal Alchemist Brotherhood', hxh: 'Hunter x Hunter',
  mha: 'Boku no Hero Academia', jjk: 'Jujutsu Kaisen', kny: 'Kimetsu no Yaiba',
  opm: 'One Punch Man', dbz: 'Dragon Ball Z', sao: 'Sword Art Online',
  onepiece: 'One Piece', deathnote: 'Death Note',
  rezero: 'Re:Zero kara Hajimeru Isekai Seikatsu', 're:zero': 'Re:Zero kara Hajimeru Isekai Seikatsu',
}));

function expandQuery(term) {
  return shortcuts.get(term.normalize('NFKC').toLowerCase()) || term;
}

// Rank a whole provider page before skip/window slicing. A sequel should
// remain first when explicitly requested. Equal scores retain provider order.
function rankPage(rows, term) {
  const original = normalizeTitle(term);
  const query = normalizeTitle(expandQuery(term));
  if (!query || query.length > 128) return rows;
  const compact = query.replaceAll(' ', '');
  function score(row) {
    let best = 0;
    for (const raw of [row?.title, row?.title_english, row?.title_japanese]) {
      if (!raw) continue;
      const title = normalizeTitle(raw);
      if (title === original) return 1100;
      if (title === query) best = Math.max(best, 1000);
      else if (title.replaceAll(' ', '') === compact) best = Math.max(best, 950);
      else if (title.startsWith(query + ' ')) best = Math.max(best, 700 + query.length / title.length);
      else if (title.includes(' ' + query + ' ') || title.endsWith(' ' + query)) {
        best = Math.max(best, 500 + query.length / title.length);
      } else if (nearWord(query, title)) best = Math.max(best, 400);
    }
    return best;
  }
  return rows.map(row => ({ row, score: score(row) })).sort((a, b) => b.score - a.score).map(hit => hit.row);
}

module.exports = { expandQuery, rankPage };
