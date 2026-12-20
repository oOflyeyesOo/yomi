const { cached } = require('../cache');
const { fetchPage } = require('../mal/client');
const { parseSeasonPage } = require('../parsers/seasons');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/** Current season (6-hour cache); shared by /seasons/now and the background studio index. */
function getSeasonNow() {
  return cached(
    'seasons/now',
    async () => parseSeasonPage(await fetchPage('/anime/season')),
    { ttlMs: SIX_HOURS_MS, skipEmpty: true }
  );
}

module.exports = { getSeasonNow };
