const assert = require('node:assert');
const { parseTopCharacters, parseTopPeople } = require('../src/parsers/topRankings');

const CHARACTERS_HTML = `
<table class="characters-favorites-ranking-table">
  <tr class="table-header"><td class="rank">Rank</td><td class="character">Character</td></tr>
  <tr class="ranking-list">
    <td class="rank"><span class="lightLink pepole-rank-text rank1">1</span></td>
    <td class="people">
      <a class="fl-l ml12 mr8" href="https://myanimelist.net/character/417/Lelouch_Lamperouge">
        <img width="50" height="78" alt="Lamperouge, Lelouch" class="lazyload"
             data-src="https://cdn.myanimelist.net/r/50x78/images/characters/8/406163.jpg?s=60d19" />
      </a>
      <div class="information mt24">
        <a href="https://myanimelist.net/character/417/Lelouch_Lamperouge" class="fs14 fw-b">Lamperouge, Lelouch</a>
        <div class="fs12 fn-grey6 text-ellipsis">(ルルーシュ・ランペルージ)</div>
      </div>
    </td>
    <td class="animeography"><div class="title"><a href="https://myanimelist.net/anime/1575/Code_Geass">Code Geass</a></div></td>
    <td class="mangaography"></td>
    <td class="favorites">182,261</td>
  </tr>
  <tr class="ranking-list">
    <td class="rank"><span class="lightLink pepole-rank-text rank2">2</span></td>
    <td class="people">
      <a href="https://myanimelist.net/character/40/Luffy_Monkey_D">
        <img alt="Monkey D., Luffy" data-src="https://cdn.myanimelist.net/r/50x78/images/characters/9/310307.jpg?s=1" />
      </a>
      <div class="information mt24">
        <a href="https://myanimelist.net/character/40/Luffy_Monkey_D" class="fs14 fw-b">Monkey D., Luffy</a>
        <div class="fs12 fn-grey6 text-ellipsis">(モンキー・D・ルフィ)</div>
      </div>
    </td>
    <td class="favorites">150,538</td>
  </tr>
</table>`;

const PEOPLE_HTML = `
<table class="people-favorites-ranking-table">
  <tr class="table-header"><td class="rank">Rank</td><td class="people">People</td><td class="birthday">Birthday</td><td class="favorites">Favorites</td></tr>
  <tr class="ranking-list">
    <td class="rank"><span class="lightLink pepole-rank-text rank1">1</span></td>
    <td class="people">
      <a class="fl-l ml12 mr8" href="https://myanimelist.net/people/118/Hiroshi_Kamiya">
        <img alt="Kamiya, Hiroshi" data-src="https://cdn.myanimelist.net/r/50x78/images/voiceactors/1/66163.jpg?s=79dc" />
      </a>
      <div class="information mt24">
        <a href="https://myanimelist.net/people/118/Hiroshi_Kamiya" class="fs14 fw-b">Kamiya, Hiroshi</a>
        <div class="fs12 fn-grey6 text-ellipsis">(神谷 浩史)</div>
      </div>
    </td>
    <td class="birthday">Jan  28, 1975</td>
    <td class="favorites">108,731</td>
  </tr>
  <tr class="ranking-list">
    <td class="rank"><span class="lightLink pepole-rank-text rank2">2</span></td>
    <td class="people">
      <a href="https://myanimelist.net/people/185/Kana_Hanazawa">
        <img alt="Hanazawa, Kana" data-src="https://cdn.myanimelist.net/r/50x78/images/voiceactors/3/69318.jpg?s=c0a" />
      </a>
      <div class="information mt24">
        <a href="https://myanimelist.net/people/185/Kana_Hanazawa" class="fs14 fw-b">Hanazawa, Kana</a>
        <div class="fs12 fn-grey6 text-ellipsis">(花澤 香菜)</div>
      </div>
    </td>
    <td class="birthday">Feb  25, 1989</td>
    <td class="favorites">103,171</td>
  </tr>
</table>`;

const characters = parseTopCharacters(CHARACTERS_HTML).entries;
assert.strictEqual(characters.length, 2);
const lelouch = characters[0];
assert.strictEqual(lelouch.mal_id, 417);
assert.strictEqual(lelouch.url, 'https://myanimelist.net/character/417/Lelouch_Lamperouge');
assert.strictEqual(lelouch.name, 'Lamperouge, Lelouch');
assert.strictEqual(lelouch.name_kanji, 'ルルーシュ・ランペルージ');
assert.deepStrictEqual(lelouch.nicknames, []);
assert.strictEqual(lelouch.favorites, 182261);
assert.strictEqual(lelouch.about, null);
assert.strictEqual(
  lelouch.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/characters/8/406163.jpg'
);
assert.strictEqual(
  lelouch.images.webp.image_url,
  'https://cdn.myanimelist.net/images/characters/8/406163.webp'
);
assert.strictEqual(characters[1].mal_id, 40);

const people = parseTopPeople(PEOPLE_HTML).entries;
assert.strictEqual(people.length, 2);
const kamiya = people[0];
assert.strictEqual(kamiya.mal_id, 118);
assert.strictEqual(kamiya.url, 'https://myanimelist.net/people/118/Hiroshi_Kamiya');
assert.strictEqual(kamiya.name, 'Kamiya, Hiroshi');
assert.strictEqual(kamiya.family_name, 'Kamiya');
assert.strictEqual(kamiya.given_name, 'Hiroshi');
assert.deepStrictEqual(kamiya.alternate_names, ['神谷 浩史']);
assert.strictEqual(kamiya.birthday, '1975-01-28T00:00:00+00:00');
assert.strictEqual(kamiya.favorites, 108731);
assert.strictEqual(kamiya.about, null);
assert.strictEqual(kamiya.website_url, null);
assert.strictEqual(
  kamiya.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/voiceactors/1/66163.jpg'
);
assert.strictEqual(people[1].birthday, '1989-02-25T00:00:00+00:00');

// Empty HTML parses to an empty list, never throws.
assert.deepStrictEqual(parseTopCharacters('<html></html>'), { entries: [] });
assert.deepStrictEqual(parseTopPeople('<html></html>'), { entries: [] });

console.log('topRankings.parser.test.js: OK');
