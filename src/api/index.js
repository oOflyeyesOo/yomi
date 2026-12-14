const pkg = require('../../package.json');

/**
 * GET /v4 — minimal service descriptor.
 *
 * Jikan answers /v4 with a welcome payload; AIOStreams/aio health checks only
 * need a 200 with JSON, and humans get the version + where to report bugs.
 */
module.exports = function register(v4) {
  v4.get('/', (req, res) => {
    res.json({
      name: 'Yomi',
      version: pkg.version,
      api: 'Jikan v4 compatible',
      documentation: 'https://github.com/oOflyeyesOo/yomi-api',
      health: '/health',
    });
  });
};
