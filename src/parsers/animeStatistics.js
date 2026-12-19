const { loadPage } = require('./detailCommon');

/**
 * Parses a MAL anime stats page (https://myanimelist.net/anime/:id/jikan/stats)
 * into the Jikan v4 /anime/:id/statistics payload.
 *
 * @param {string} html
 * @param {{id: number}} expected
 */
function parseAnimeStatistics(html, { id }) {
  const $ = loadPage(html, { id, section: 'stats' });

  const count = (label) => {
    const span = $('span.dark_text')
      .filter((_, el) => $(el).text().trim() === label)
      .first();
    if (!span.length) return 0;
    const digits = span.parent().text().replace(/\D/g, '');
    return digits ? Number.parseInt(digits, 10) : 0;
  };

  const scores = [];
  const heading = $('h2')
    .filter((_, el) => $(el).text().trim() === 'Score Stats')
    .first();

  heading
    .nextAll('table')
    .first()
    .find('tr')
    .each((_, tr) => {
      const $tr = $(tr);
      const score = Number.parseInt($tr.find('td').eq(0).text().replace(/\D/g, ''), 10);
      if (!score) return;
      const votes = Number.parseInt($tr.find('small').text().replace(/\D/g, ''), 10) || 0;
      const percentageText = $tr
        .find('td')
        .eq(1)
        .find('span')
        .clone()
        .children()
        .remove()
        .end()
        .text();
      const percentage =
        Number.parseFloat(percentageText.replace(/%/g, '').replace(/\u00a0/g, ' ').trim()) || 0;
      scores.push({ score, votes, percentage });
    });

  if (scores.length) {
    // Jikan always returns all ten buckets, even for scores nobody voted on.
    for (let score = 1; score <= 10; score++) {
      if (!scores.some((s) => s.score === score)) scores.push({ score, votes: 0, percentage: 0 });
    }
    scores.sort((a, b) => a.score - b.score);
  }

  return {
    watching: count('Watching:'),
    completed: count('Completed:'),
    on_hold: count('On-Hold:'),
    dropped: count('Dropped:'),
    plan_to_watch: count('Plan to Watch:'),
    total: count('Total:'),
    scores,
  };
}

module.exports = { parseAnimeStatistics };
