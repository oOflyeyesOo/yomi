const pkg = require('../../package.json');
const { MAX_PAGE } = require('./query');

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

// Route keys use the Express spelling, independent of the mount prefix.
function query(name, schema, description) {
  return { name, in: 'query', required: false, schema, description };
}

const choice = (name, values, description) => query(name, { type: 'string', enum: values }, description);
const page = query('page', { type: 'integer', minimum: 1, maximum: MAX_PAGE, default: 1 });
const limit = (maximum, fallback = 25) =>
  query('limit', { type: 'integer', minimum: 1, maximum, default: fallback });
const sfw = query('sfw', { type: 'boolean' });
const sort = choice('sort', ['asc', 'desc']);
const types = ['tv', 'movie', 'ova', 'ona', 'special', 'music', 'cm', 'pv', 'tv_special'];
const rating = choice('rating', ['g', 'pg', 'pg13', 'r17', 'r', 'rx']);
const season = [page, limit(25), choice('filter', types), sfw, query('continuing', { type: 'boolean' })];
const schedule = [page, limit(25), sfw, query('kids', { type: 'boolean' }, 'Omit to include both audiences.')];
const title = query('q', { type: 'string' });
const number = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const year = { type: 'integer', minimum: 1800, maximum: 2100 };
const QUERY_PARAMETERS = {
  '/anime': [
    page, limit(50), sfw, choice('type', types), rating,
    query('q', { type: 'string', minLength: 3, maxLength: 255 }, 'Use q or letter, never both.'),
    query('letter', { type: 'string', pattern: '^[A-Za-z]$' }),
    choice('status', ['airing', 'complete', 'completed', 'upcoming']),
    choice('order_by', ['title', 'start_date', 'end_date', 'episodes', 'score', 'members', 'type', 'rated', 'rating']),
    sort, query('score', number(1, 9.99), 'Cannot be combined with min_score or max_score.'),
    query('min_score', number(0, 10)), query('max_score', number(1, 10)),
    ...['genres', 'genres_exclude'].map((key) =>
      query(key, { type: 'string' }, 'Comma-separated genre IDs. Use only one genre filter.')),
    ...['producer', 'producers'].map((key) =>
      query(key, { type: 'string', pattern: '^[1-9][0-9]*$' }, 'One producer ID. Use only one spelling.')),
    ...['start_date', 'end_date'].map((key) => query(key, { type: 'string' }, 'YYYY, YYYY-MM or YYYY-MM-DD.')),
    query('unapproved', { type: 'boolean' }, 'Unsupported; truthy values return 400.'),
  ],
  '/anime/:id/characters': [choice('include', ['staff'], 'Optional: set to staff to include production credits.')],
  '/anime/:id/episodes': [page],
  '/anime/:id/videos/episodes': [page],
  '/anime/:id/news': [page],
  '/anime/:id/forum': [choice('filter', ['all', 'episode', 'other'])],
  '/anime/:id/userupdates': [page],
  '/anime/:id/reviews': [
    page, query('preliminary', { type: 'boolean', default: false }),
    query('spoilers', { type: 'boolean', default: false }),
  ],
  '/recommendations/anime': [page],
  '/random/anime': [sfw],
  '/genres/anime': [choice('filter', ['genres', 'themes', 'demographics', 'explicit_genres', 'explicit'])],
  '/seasons/now': season,
  '/seasons/upcoming': season,
  '/seasons/:year/:season': season,
  '/schedules': [...schedule, choice('filter', [
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'other', 'unknown',
  ])],
  '/schedules/:filter': [...schedule, choice('filter', [
    'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'other', 'unknown',
  ], 'Optional; when present it must match the path segment.')],
  '/top/anime': [
    page, limit(25), sfw, rating,
    choice('type', types, 'music, cm and pv require a search-backed ranking with rating, SFW or a filter.'),
    choice('filter', ['airing', 'upcoming', 'bypopularity', 'favorite'], 'Use favorite without type, rating or SFW.'),
  ],
  '/top/characters': [page, limit(25)],
  '/top/people': [page, limit(25)],
  '/producers': [
    page, limit(100), title, sfw, sort,
    choice('order_by', ['members', 'titles', 'favorites', 'score', 'established', 'name']),
    query('founded_from', year), query('founded_to', year),
    choice('role', ['studio', 'all']), choice('adult', ['only', 'exclude']),
  ],
  '/producers/:id/similar': [limit(20, 5)],
  '/producers/:id/full': [sfw],
  '/producers/:id/anime': [
    page, limit(100), title, sfw, sort,
    choice('order_by', ['members', 'score', 'start_date', 'title']),
    choice('role', ['studio', 'producer', 'licensor', 'all']),
    choice('type', ['tv', 'movie', 'ova', 'ona', 'special', 'other']),
    choice('status', ['upcoming']),
  ],
};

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
  // Episodes, video episodes and news only return these two fields.
  required: ['last_visible_page', 'has_next_page'],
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
    const parameters = [...pathParameters(openApiPath), ...(QUERY_PARAMETERS[routePath] || [])];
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
