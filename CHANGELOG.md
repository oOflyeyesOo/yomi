# Changelog

All notable changes to Yomi are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Yomi is a fork of [AN0NCER/kagami-api](https://github.com/AN0NCER/kagami-api)
(MIT). Everything under [Unreleased] is our work on top of upstream commit
`1884963` ("Merge pull request #2 from AN0NCER/dev"); upstream keeps its own
history in that repository.

## [Unreleased]

## [1.1.0] - 2026-12-27

### Added

- Built-in Stremio-format addon for AIOStreams, Stremio and Nuvio with `/manifest.json`, `/configure` (catalog reorder, SFW, language, page size, ID preference, season grouping), and `/admin` (encrypted settings, account linking, Manifest Builder with `publicBase` support, custom lists, local overrides, cache tools, diagnostics).
- Grouped IMDb franchise mapping (`src/addon/franchise.js`) with verified episode-boundary corrections, Cinemeta/TVmaze episode enrichment, and ongoing-series episode bounding for long runs (One Piece, Detective Conan).
- Search query shortcut expansion and page ranking (`src/addon/search.js`), smart personal views (`src/addon/smartLists.js`: Continue Watching, Upcoming Episodes, Because You Watch), and new MAL catalogs (`yomi-completed-tv`, `yomi-rated-ona`).
- Linked tracking accounts (AniList, Trakt, Simkl AUTH V2, MyAnimeList PKCE with `/callback`, public Kitsu usernames) with AES-256-GCM encrypted token storage and single-flight refresh for Trakt, Simkl and MAL.
- Custom external lists (MDBList/Trakt) and hot-reloaded local mapping overrides (`local-mappings.json`, `/api/local-mappings`).
- Jikan v4 endpoints: `/v4/anime/:id/staff`, `?include=staff` on `/v4/anime/:id/characters`, `/v4/anime/:id/forum`, `/v4/anime/:id/reviews`, `/v4/anime/:id/userupdates`, `/v4/mappings/:kind/:value`, `/v4/anime/:id/mappings`, and live `/v4/openapi.json`.
- Offline and optional live release verification (`scripts/release-check.js`, `docs/release-checks.md`) wired into GitHub Actions CI.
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
