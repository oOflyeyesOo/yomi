# Changelog

All notable changes to Yomi are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Yomi is a fork of [AN0NCER/kagami-api](https://github.com/AN0NCER/kagami-api)
(MIT). The fork started at upstream commit `1884963`.

## [Unreleased]

## [1.2.0] - 2026-12-31

### Added

- Group related seasons under a shared IMDb title and preserve episode numbering across split seasons.
- Search by common aliases, browse completed TV and top-rated ONAs, and use Continue Watching, Upcoming Episodes and Because You Watch with linked accounts.
- Read staff, forum topics, reviews and user updates through the local anime API. Request combined credits with `?include=staff` on the characters endpoint.
- Run offline and optional live release checks for franchise boundaries and client compatibility.

- A loopback API test that checks the running OpenAPI route inventory,
  pagination, validation, conditional requests and optional addon catalogs.
- Select the local AIOStreams schema image with `YOMI_AIO_TEST_TAG`.

### Fixed

- Concurrent Trakt progress rows share a pending read. Match progress by
  show ID across pages, retry a network failure once and report failed
  account list reads in `X-Yomi-List`.
- Fill missing air dates incrementally on long series. Check split-season
  numbering and dates before adding details. Preserve playable IDs when
  supplementing episodes with Cinemeta and TVmaze.

### Security

- Use patched domutils traversal through a local compatibility adapter for
  Cheerio's selectors. Retain HTML size and nesting limits.

## [1.1.0] - 2026-12-27

### Added

- Mapping lookups at `/v4/mappings/:kind/:value` and `/v4/anime/:id/mappings`, plus `/v4/openapi.json`.
- Built-in Stremio-format addon for AIOStreams, Stremio and Nuvio with `/manifest.json`, `/configure` (catalog reorder, SFW, language, page size, ID preference, season grouping), and `/admin` (encrypted settings, account linking, Manifest Builder with `publicBase` support, custom lists, local overrides, cache tools, diagnostics).
- Linked tracking accounts (AniList, Trakt, Simkl AUTH V2, MyAnimeList PKCE with `/callback`, public Kitsu usernames) with AES-256-GCM encrypted token storage and single-flight refresh for Trakt, Simkl and MAL.
- Custom external lists (MDBList/Trakt) and hot-reloaded local mapping overrides (`local-mappings.json`, `/api/local-mappings`).
- Poster template support (`POSTER_URL_TEMPLATE`) plus dedicated `RPDB_APIKEY` and `TOPPOSTERS_APIKEY` settings.
- `GET /health` — liveness/readiness payload (`status`, `name`, `version`,
  `uptime_seconds`, cache entry/pending counts, dataset status, refresh state).
  Answers before the Origin gate so Docker and Kubernetes probes work in strict mode.
- `GET /v4` — service descriptor with name, version, documentation and health
  URL. Previously this path 404'd, which breaks health checks that probe the API
  root.
- `GET /v4/top/anime` — parity route for Jikan's top list, scraped from
  `topanime.php`. Supports `page`, `limit` (capped at 25), `type`
  (tv/movie/ova/ona/special/tv_special) and `filter`
  (bypopularity/favorite/airing), cached 6 h.
- `GET /v4/genres/anime` — genre index scraped from `anime.php`, cached 7 days,
  with optional `filter=genres|themes|demographics|explicit_genres`.
- `GET /api/stats` — cache entries, bytes, oldest entry age, inflight count and
  hit/miss/update/stale counters.
- `POST /api/cache/clear` — drop every cached entry.
- `POST /api/cache/prune?older_than_days=N` — drop entries older than N days
  (default 30).
- `X-Request-Fingerprint` — stable 16-char hash of method + path + sorted query.
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` headers
  (informational by default).
- Route-class `Cache-Control` headers (hours-to-days, per endpoint volatility)
  with `no-store` on `/api/*`.
- `CACHE_STALE_GRACE_MS`, `ADMIN_TOKEN`, `RATE_LIMIT_PER_MIN` and
  `RATE_LIMIT_ENFORCE` environment variables.
- Root `Dockerfile` (Node 24 Alpine, non-root, `/app/data` volume, `/health`
  healthcheck) and `.dockerignore`.
- Tests: `test/swr.test.js`, `test/topAnime.parser.test.js`,
  `test/top.route.test.js`, `test/genres.parser.test.js`,
  `test/transport.test.js`.

### Changed

- Project renamed from Kagami to **Yomi** (`yomi-api`); upstream authorship is
  credited in the README, in `package.json` and here. Upstream repository
  history is preserved.
- `src/cache.js` is now stale-while-revalidate: an entry that is expired but
  inside `CACHE_STALE_GRACE_MS` is returned immediately as `STALE` while a
  single-flight background refresh runs. Beyond the window the previous
  blocking behaviour applies.
- `src/db.js` falls back to an in-memory cache instead of aborting the process
  when the data directory is read-only, locked or unwritable.
- `src/mal/client.js` resolves every page path against `MAL_BASE_URL` and
  refuses other origins (including absolute and protocol-relative URLs, and
  cross-origin redirects).
- `src/server.js` drains connections on `SIGTERM`/`SIGINT` (10 s force timeout),
  so `docker stop` no longer waits for the full kill grace period.
- CORS now allows `POST`, `Authorization` and `X-Admin-Token`, and exposes the
  new headers.

### Fixed

- `GET /v4/anime/{id}` and `GET /v4/characters/{id}` returned 404 even though
  the README listed the character route: only the `/full` variants existed. Both
  short forms now answer, reusing the `/full` cache entry (one upstream request
  per id) and dropping exactly the detail-only sections Jikan v4 omits
  (`relations`/`theme`/`external`/`streaming` for anime,
  `anime`/`manga`/`voices` for characters) - verified field-for-field against
  jikan-rest v4.2.4.
- Cold start no longer crashes on an unwritable or corrupt `DB_PATH`.
- Scraper requests can no longer be pointed at arbitrary hosts.
- `package.json` name/description now describe this fork rather than upstream.
- `GET /v4/top/anime` pagination sent MAL a `p=<page>` parameter that
  `topanime.php` ignores, so page 2 repeated page 1. MAL paginates in
  50-entry chunks via `?limit=<offset>`; the route now fetches the chunk(s)
  covering the requested Jikan page, slices locally (stitching across chunk
  boundaries when needed), and reports an exact `last_visible_page` derived
  from the size of MAL's final chunk.
- Cache hardening: `ttlMs=0` now forces a foreground refetch (no stale
  grace window), corrupt cached rows are dropped and refetched, and
  clear/prune bump a generation counter so an in-flight revalidation cannot
  resurrect a just-deleted entry.
- Transport hardening: redirects are followed manually with an origin check
  on every hop, the rate-limit map is bounded, `X-Forwarded-For` is only
  honoured with `TRUST_PROXY=true`, internal errors are hidden behind a
  generic 500, and shutdown is centralized (hit flush + connection drain).
- Strict pagination parameters on `/v4/top/anime`, `/v4/anime` (search) and
  `/v4/recommendations/anime`: a shared `intParam` helper now rejects
  non-integer or out-of-range `page`/`limit` with 400 `BadRequestException`
  instead of silently clamping (`page=abc`, `page=0`, `limit=26` on top,
  `limit=51` on search). `/v4/recommendations/anime` also gains the
  standard `pagination.items` object (`count`/`total: null`/`per_page: 100`).
- Top-list parser: the type/episode extraction no longer runs a
  backtracking regex over MAL's info string; it scans linearly for the
  episode parenthetical.

## Fork baseline

- Imports [`AN0NCER/kagami-api`](https://github.com/AN0NCER/kagami-api) at commit
  `1884963`, MIT licensed. Its features — direct MAL scraping, SQLite cache with
  per-endpoint TTL, stale-on-error, request coalescing, Origin allowlist, one
  file per endpoint — are the foundation of this fork.
