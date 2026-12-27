const pkg = require('../../package.json');
const { buildOpenApi } = require('../lib/openapi');

/**
 * GET /v4 - minimal service descriptor.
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
      documentation: pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''),
      health: '/health',
      openapi: '/v4/openapi.json',
    });
  });

  // Built from this router's own stack at request time, so the document cannot
  // drift from the routes Express actually serves.
  v4.get('/openapi.json', (req, res) => {
    res.json(buildOpenApi(v4, { basePath: '/v4' }));
  });
};
