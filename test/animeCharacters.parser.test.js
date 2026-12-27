const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeCharacters, parseAnimeCredits } = require('../src/parsers/animeCharacters');

const html = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'anime_31240_characters.html'),
  'utf-8'
);

const data = parseAnimeCharacters(html);

assert.strictEqual(data.length, 2);

const emilia = data[0];
assert.strictEqual(emilia.character.mal_id, 118737);
assert.strictEqual(emilia.character.name, 'Emilia');
assert.strictEqual(emilia.character.url, 'https://myanimelist.net/character/118737/Emilia');
assert.strictEqual(
  emilia.character.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/characters/16/551926.jpg'
);
assert.strictEqual(
  emilia.character.images.webp.image_url,
  'https://cdn.myanimelist.net/images/characters/16/551926.webp'
);
assert.strictEqual(emilia.role, 'Main');
assert.strictEqual(emilia.favorites, 24445);
assert.strictEqual(emilia.voice_actors.length, 2);
assert.strictEqual(emilia.voice_actors[0].language, 'Japanese');
assert.strictEqual(emilia.voice_actors[0].person.mal_id, 34785);
assert.strictEqual(emilia.voice_actors[0].person.name, 'Takahashi, Rie');
assert.strictEqual(
  emilia.voice_actors[0].person.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/voiceactors/3/86541.jpg'
);
assert.strictEqual(emilia.voice_actors[1].language, 'English');

const puck = data[1];
assert.strictEqual(puck.character.mal_id, 118739);
assert.strictEqual(puck.character.name, 'Puck');
assert.strictEqual(puck.role, 'Supporting');
assert.strictEqual(puck.favorites, 0);
assert.deepStrictEqual(puck.voice_actors, []);

const staffTable = '<table><tr><td></td><td><a href="/people/123/Demo">Demo</a><small>Director</small></td></tr></table>';
const body = html.split('<body>')[1].split('</body>')[0];
const staff = '<div class="border_solid"><h2>Staff</h2></div>' + staffTable + '<footer></footer>' + staffTable;
const page = (n) => html.replace(body, body.repeat(n) + staff);
const single = parseAnimeCredits(page(1), 31240);
const large = page(120);
assert.ok(large.length > 256 * 1024);
const batched = parseAnimeCredits(large, 31240);
assert.strictEqual(single.staff.length, 1);
assert.deepStrictEqual(batched.staff, single.staff);
assert.deepStrictEqual(batched.characters, Array(120).fill(data).flat());
assert.throws(() => parseAnimeCredits(large, 999), { status: 502 });
assert.throws(() => parseAnimeCredits(large.replace('og:url', 'og:title'), 31240), { status: 502 });

const badStaff = '<div class="border_solid"><h2>Staff</h2></div>' +
  '<table><tr><td></td><td><a href="http://[invalid/people/1/Bad">Bad</a><small>Dir</small></td></tr></table>' +
  '<table><tr><td></td><td><a href="/people/2/Good">Good</a><small>Director</small><small>Script</small></td></tr></table>';
const cleanedStaff = parseAnimeCredits(html.replace(body, badStaff), 31240);
assert.deepStrictEqual(cleanedStaff.staff.map((s) => [s.person.mal_id, s.positions]), [[2, ['Director', 'Script']]]);

const strayCast = '<table class="js-anime-character-table"><tr><td></td><td><a href="/character/99/Stray">Stray</a></td></tr></table>';
const largeStray = parseAnimeCredits(html.replace(body, body.repeat(120) + strayCast), 31240);
assert.strictEqual(largeStray.characters.length, data.length * 120);

const borderLeak = '<div class="wrapper"><div class="border_solid"><h2>Characters</h2></div><h2>Staff</h2>' +
  '<table><tr><td></td><td><a href="/people/10/Real">Real</a><small>Director</small></td></tr></table>' +
  '<div><p>other</p></div></div>' +
  '<table><tr><td></td><td><a href="/people/11/Fake">Fake</a><small>Director</small></td></tr></table>';
const leakSmall = parseAnimeCredits(html.replace(body, borderLeak), 31240);
const leakLarge = parseAnimeCredits(html.replace(body, body.repeat(120) + borderLeak), 31240);
assert.deepStrictEqual(leakLarge.staff, leakSmall.staff);
assert.deepStrictEqual(leakLarge.staff.map((s) => s.person.mal_id), [10]);

console.log('animeCharacters.parser.test.js: OK');
