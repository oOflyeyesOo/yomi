const assert = require('node:assert');
const { parseGenres } = require('../src/parsers/genres');

const HTML = `
<div class="genre-link-text">
  <ul>
    <li><a href="/anime/genre/1/Action" title="Action">Action</a> <span>(1,234,567)</span></li>
    <li><a href="/anime/genre/12/Hentai" title="Hentai">Hentai</a> <span>(98,765)</span></li>
    <li><a href="/anime/genre/25/Shoujo" title="Shoujo">Shoujo</a> <span>(1,000)</span></li>
    <li><a href="/anime/genre/999/Made_Up" title="Made Up">Made Up</a> <span>(42)</span></li>
  </ul>
</div>
`;

const genres = parseGenres(HTML);
assert.strictEqual(genres.length, 4);

const byId = new Map(genres.map((g) => [g.mal_id, g]));

assert.strictEqual(byId.get(1).name, 'Action');
assert.strictEqual(byId.get(1).count, 1234567);
assert.strictEqual(byId.get(1).bucket, 'genres');
assert.strictEqual(byId.get(1).url, 'https://myanimelist.net/anime/genre/1');

assert.strictEqual(byId.get(12).bucket, 'explicit_genres');
assert.strictEqual(byId.get(25).bucket, 'demographics');
assert.strictEqual(byId.get(999).bucket, 'themes');

// Sorted by MAL id, ids deduplicated.
assert.deepStrictEqual(
  genres.map((g) => g.mal_id),
  [1, 12, 25, 999]
);

console.log('genres.parser.test.js: OK');
