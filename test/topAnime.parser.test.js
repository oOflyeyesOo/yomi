const assert = require('node:assert');
const { parseTopAnime } = require('../src/parsers/topAnime');

const HTML = `
<table>
  <tbody>
    <tr class="ranking-list">
      <td class="rank ac"><span>1</span></td>
      <td class="title al va-t word-break">
        <a class="hoverinfo_trigger fl-l ml12 mr8"
           href="https://myanimelist.net/anime/5114/Fullmetal_Alchemist:_Brotherhood"
           title="Fullmetal Alchemist: Brotherhood">
          <img data-src="https://cdn.myanimelist.net/r/50x70/images/anime/1208/94745.jpg?s=abc"
               src="data:image/gif;base64,R0lGOD">
        </a>
        <div class="detail">
          <div class="di-ib clearfix">
            <h3 class="anime_ranking_h3">
              <a href="https://myanimelist.net/anime/5114/Fullmetal_Alchemist:_Brotherhood">Fullmetal Alchemist: Brotherhood</a>
            </h3>
            <div class="information di-ib mt4">TV (64 eps)<br>Apr 2009 - Jul 2010<br>2,123,456 members</div>
          </div>
        </div>
      </td>
      <td class="score al ac"><span class="score-label">9.09</span></td>
    </tr>
    <tr class="ranking-list">
      <td class="rank ac"><span>2</span></td>
      <td class="title al va-t word-break">
        <a class="hoverinfo_trigger fl-l ml12 mr8" href="https://myanimelist.net/anime/32281/Kimi_no_Na_wa.">
          <img data-src="https://cdn.myanimelist.net/r/50x70/images/anime/5/87048.jpg?s=def">
        </a>
        <div class="detail">
          <div class="di-ib clearfix">
            <h3 class="anime_ranking_h3"><a href="https://myanimelist.net/anime/32281/Kimi_no_Na_wa.">Kimi no Na wa.</a></h3>
            <div class="information di-ib mt4">Movie (1 eps)<br>Aug 2016 - <br>1,500,000 members</div>
          </div>
        </div>
      </td>
      <td class="score al ac"><span class="score-label">8.80</span></td>
    </tr>
  </tbody>
</table>
`;

const { entries, lastPage } = parseTopAnime(HTML);

assert.strictEqual(lastPage, 1);
assert.strictEqual(entries.length, 2);

const [first, second] = entries;

assert.strictEqual(first.mal_id, 5114);
assert.strictEqual(first.title, 'Fullmetal Alchemist: Brotherhood');
assert.strictEqual(first.type, 'TV');
assert.strictEqual(first.episodes, 64);
assert.strictEqual(first.score, 9.09);
assert.strictEqual(first.rank, 1);
assert.strictEqual(first.members, 2123456);
assert.strictEqual(first.url, 'https://myanimelist.net/anime/5114');
assert.strictEqual(
  first.images.jpg.image_url,
  'https://cdn.myanimelist.net/images/anime/1208/94745.jpg'
);
assert.strictEqual(first.aired.from, '2009-04-01T00:00:00+00:00');
assert.strictEqual(first.aired.to, '2010-07-01T00:00:00+00:00');
assert.deepStrictEqual(first.aired.prop.from, { day: null, month: 4, year: 2009 });
assert.strictEqual(first.titles[0].type, 'Default');

assert.strictEqual(second.mal_id, 32281);
assert.strictEqual(second.type, 'Movie');
assert.strictEqual(second.members, 1500000);
assert.strictEqual(second.aired.to, null);
assert.strictEqual(second.aired.string, 'Aug 2016 - ?');

console.log('topAnime.parser.test.js: OK');
