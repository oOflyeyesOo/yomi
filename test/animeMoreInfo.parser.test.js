const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeMoreInfo } = require('../src/parsers/animeMoreInfo');
const { MalPageError } = require('../src/parsers/detailCommon');

const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'anime_31240_moreinfo.html'), 'utf-8');
const d = parseAnimeMoreInfo(html, { id: 31240 });

assert.strictEqual(
  d.moreinfo,
  'Episode 1 was previewed at a screening at TOHO Cinemas Shinjuku on March 20, 2016. Regular broadcasting began on April 4, 2016.'
);

// No More Info text: Jikan serves null, never invented prose.
const empty = `<html><head><meta property="og:url" content="https://myanimelist.net/anime/31240/x/moreinfo"></head>
<body><div class="rightside"><h2>More Info</h2><div>ad</div></div></body></html>`;
assert.deepStrictEqual(parseAnimeMoreInfo(empty, { id: 31240 }), { moreinfo: null });

assert.throws(
  () => parseAnimeMoreInfo('<html><head><title>Just a moment...</title></head></html>', { id: 31240 }),
  (err) => err instanceof MalPageError && err.status === 502
);

console.log('animeMoreInfo.parser.test.js: OK');
