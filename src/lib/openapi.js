const pkg = require('../../package.json');

const OPENAPI_VERSION = '3.0.3';

// Express 4 path syntax -> OpenAPI templating: `:id` becomes `{id}` and the
// Express-only parts (custom patterns, `?`/`*`/`+` modifiers) are dropped.
function toOpenApiPath(expressPath) {
  return expressPath.replace(/:([A-Za-z0-9_]+)(?:\((?:\\.|[^)])*\))?[?*+]?/g, '{$1}');
}

function joinPath(basePath, routePath) {
  if (!basePath) return routePath;
  const base = basePath.replace(/\/+$/, '');
  if (routePath === '/') return base || '/';
  return `${base}${routePath}`;
}

function pathParameters(openApiPath) {
  const seen = new Set();
  const parameters = [];
  for (const match of openApiPath.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
  }
  return parameters;
}

// Only routes Express actually registered on this router, read from its stack
// at call time: a hardcoded list would drift, and non-GET routes (there are
// none under /v4 today) would be documented as callable.
function registeredGetRoutes(router) {
  const routePaths = [];
  const seen = new Set();
  const add = (routePath) => {
    if (typeof routePath !== 'string' || seen.has(routePath)) return;
    seen.add(routePath);
    routePaths.push(routePath);
  };
  for (const layer of router.stack || []) {
    const route = layer.route;
    if (!route || !route.methods || !route.methods.get) continue;
    // Express accepts a path array for one handler: every alias is a route.
    if (Array.isArray(route.path)) route.path.forEach(add);
    else add(route.path);
  }
  return routePaths;
}

const ERROR_SCHEMA = {
  type: 'object',
  required: ['status', 'type', 'message', 'error'],
  properties: {
    status: { type: 'integer', description: 'HTTP status code' },
    type: { type: 'string', description: 'Exception name, e.g. BadRequestException' },
    message: { type: 'string' },
    error: { nullable: true, description: 'Always null in current responses' },
  },
};

const PAGINATION_SCHEMA = {
  type: 'object',
  required: ['last_visible_page', 'has_next_page', 'current_page', 'items'],
  properties: {
    last_visible_page: { type: 'integer' },
    has_next_page: { type: 'boolean' },
    current_page: { type: 'integer' },
    items: {
      type: 'object',
      required: ['count', 'total', 'per_page'],
      properties: {
        count: { type: 'integer' },
        total: { type: 'integer', nullable: true },
        per_page: { type: 'integer' },
      },
    },
  },
};

// The shape every /v4 data endpoint returns. `data` is intentionally left
// untyped: each endpoint has its own payload and this document must not invent
// fields. `pagination` is optional because only list endpoints send it.
const DATA_ENVELOPE_SCHEMA = {
  type: 'object',
  required: ['data'],
  properties: {
    data: { description: 'Endpoint payload (object or array).' },
    pagination: { $ref: '#/components/schemas/Pagination' },
  },
};

const SERVICE_DESCRIPTOR_SCHEMA = {
  type: 'object',
  required: ['name', 'version', 'api', 'documentation', 'health', 'openapi'],
  properties: {
    name: { type: 'string' },
    version: { type: 'string' },
    api: { type: 'string' },
    documentation: { type: 'string', format: 'uri' },
    health: { type: 'string' },
    openapi: { type: 'string' },
  },
};

const MAPPING_EPISODES_SCHEMA = {
  type: 'object',
  nullable: true,
  properties: {
    tmdbId: { type: 'integer', nullable: true },
    tvdbId: { type: 'integer', nullable: true },
    ranges: {
      type: 'array',
      items: {
        type: 'object',
        required: ['s', 'a', 'b', 'o'],
        properties: {
          s: { type: 'integer' },
          a: { type: 'integer' },
          b: { type: 'integer' },
          o: { type: 'integer' },
        },
      },
    },
  },
};

const MAPPING_SCHEMA = {
  type: 'object',
  required: ['malId', 'kitsuId', 'provenance', 'ambiguous', 'candidates'],
  properties: {
    malId: { type: 'integer', nullable: true },
    kitsuId: { type: 'integer', nullable: true },
    provenance: { type: 'string' },
    ambiguous: { type: 'boolean' },
    candidates: { type: 'array', items: { type: 'integer' } },
    episodes: { $ref: '#/components/schemas/MappingEpisodes' },
  },
};

const MAPPING_ENVELOPE_SCHEMA = {
  type: 'object',
  required: ['data'],
  properties: { data: { $ref: '#/components/schemas/Mapping' } },
};

const MAPPING_ERROR_SCHEMA = {
  type: 'object',
  required: ['error'],
  properties: { error: { type: 'string' } },
};

function jsonResponse(description, schema) {
  return { description, content: { 'application/json': { schema } } };
}

const ERROR = { $ref: '#/components/schemas/Error' };

function successResponseFor(routePath) {
  if (routePath === '/') {
    return jsonResponse('Service descriptor', { $ref: '#/components/schemas/ServiceDescriptor' });
  }
  if (routePath === '/openapi.json') {
    return jsonResponse('This OpenAPI document', { type: 'object', description: 'OpenAPI 3.0 document' });
  }
  return jsonResponse('Successful response', { $ref: '#/components/schemas/DataEnvelope' });
}

// Errors the server can produce for any /v4 operation (Origin gate, rate
// limit, handler failures) plus a default for upstream-specific ones. The
// descriptor and this document cannot return 400: they take no input.
function responsesFor(routePath) {
  const responses = { 200: successResponseFor(routePath) };
  if (routePath !== '/' && routePath !== '/openapi.json') {
    responses[400] = jsonResponse('BadRequestException - invalid request parameter', ERROR);
  }
  responses[403] = jsonResponse('ForbiddenException - Origin not allowed or required', ERROR);
  responses[429] = jsonResponse('RateLimitException - rate limit exceeded', ERROR);
  responses[500] = jsonResponse('Exception - internal server error', ERROR);
  responses.default = jsonResponse('Upstream or other error (for example 404, 502 or 503)', ERROR);
  return responses;
}

// /v4/mappings/:kind/:value is registered on the addon router mounted at the
// app root (src/addon/routes.js), not on the /v4 router this module
// introspects, so it is declared here. It accepts title identifiers only
// (never video ids) and answers with the Jikan error envelope only for
// middleware failures - its own 400/404 bodies are { error }.
const EXTERNAL_ROUTES = [
  {
    path: '/v4/mappings/{kind}/{value}',
    parameters: [
      {
        name: 'kind',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'Title id kind: mal, anilist, anidb, kitsu, tmdb, tvdb, simkl, imdb or animeplanet.',
      },
      {
        name: 'value',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'Numeric id for numeric kinds, tt-prefixed id for imdb, slug for animeplanet.',
      },
      {
        name: 'include',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['episodes'] },
        description: 'Optional comma-free include flag; set to episodes to attach AniBridge episode ranges.',
      },
    ],
    responses: {
      200: jsonResponse('Resolved mapping', { $ref: '#/components/schemas/MappingEnvelope' }),
      400: jsonResponse('Invalid title identifier or include parameter', { $ref: '#/components/schemas/MappingError' }),
      403: jsonResponse('ForbiddenException - Origin not allowed or required', ERROR),
      404: jsonResponse('No mapping found', { $ref: '#/components/schemas/MappingError' }),
      409: jsonResponse(
        'Ambiguous mapping: data.ambiguous is true and data.candidates lists the matches',
        { $ref: '#/components/schemas/MappingEnvelope' }
      ),
      429: jsonResponse('RateLimitException - rate limit exceeded', ERROR),
      500: jsonResponse('Exception - internal server error', ERROR),
    },
  },
  {
    path: '/v4/anime/{id}/mappings',
    parameters: [
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'Positive numeric MyAnimeList anime id.',
      },
    ],
    responses: {
      200: jsonResponse('Resolved mapping and episode ranges', { $ref: '#/components/schemas/MappingEnvelope' }),
      400: jsonResponse('Invalid title identifier', { $ref: '#/components/schemas/MappingError' }),
      403: jsonResponse('ForbiddenException - Origin not allowed or required', ERROR),
      404: jsonResponse('No mapping found', { $ref: '#/components/schemas/MappingError' }),
      409: jsonResponse(
        'Ambiguous mapping: data.ambiguous is true and data.candidates lists the matches',
        { $ref: '#/components/schemas/MappingEnvelope' }
      ),
      429: jsonResponse('RateLimitException - rate limit exceeded', ERROR),
      500: jsonResponse('Exception - internal server error', ERROR),
    },
  },
];

function sorted(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Build an OpenAPI 3.0 document from the GET routes registered on an Express 4
 * router, plus routes this process serves outside that router. Called per
 * request (see src/api/index.js) so it always matches the router's current stack.
 *
 * @param {import('express').Router} router
 * @param {{ basePath?: string, title?: string, version?: string, externalRoutes?: Array }} [options]
 */
function buildOpenApi(
  router,
  { basePath = '', title = 'Yomi API', version = pkg.version, externalRoutes = EXTERNAL_ROUTES } = {}
) {
  const paths = {};
  for (const routePath of registeredGetRoutes(router)) {
    const openApiPath = joinPath(basePath, toOpenApiPath(routePath));
    const parameters = pathParameters(openApiPath);
    const operation = {
      summary: `GET ${openApiPath}`,
      responses: responsesFor(routePath),
    };
    if (parameters.length) operation.parameters = parameters;
    paths[openApiPath] = { get: operation };
  }

  for (const { path, parameters, responses } of externalRoutes) {
    // A route actually registered on the router is authoritative.
    if (paths[path]) continue;
    paths[path] = { get: { summary: `GET ${path}`, parameters, responses } };
  }

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title,
      version,
      description: 'Yomi: a self-hosted anime API, Jikan v4 compatible.',
    },
    paths: sorted(paths),
    components: {
      schemas: {
        Error: ERROR_SCHEMA,
        Pagination: PAGINATION_SCHEMA,
        DataEnvelope: DATA_ENVELOPE_SCHEMA,
        ServiceDescriptor: SERVICE_DESCRIPTOR_SCHEMA,
        Mapping: MAPPING_SCHEMA,
        MappingEpisodes: MAPPING_EPISODES_SCHEMA,
        MappingEnvelope: MAPPING_ENVELOPE_SCHEMA,
        MappingError: MAPPING_ERROR_SCHEMA,
      },
    },
  };
}

module.exports = { buildOpenApi, toOpenApiPath };
