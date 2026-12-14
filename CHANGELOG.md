# Changelog

All notable changes to Yomi are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Yomi is a fork of [AN0NCER/kagami-api](https://github.com/AN0NCER/kagami-api)
(MIT). Everything under [Unreleased] is our work on top of upstream commit
`1884963` ("Merge pull request #2 from AN0NCER/dev"); upstream keeps its own
history in that repository.

## [Unreleased]

### Added

- `GET /health` — liveness/readiness payload (`status`, `name`, `version`,
  `uptime_seconds`, cache entry/pending counts). Answers before the Origin gate
  so Docker and Kubernetes probes work in strict mode.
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
- Root `Dockerfile` (Node 24 slim, non-root, `/app/data` volume, `/health`
  healthcheck) and `.dockerignore`.
- Tests: `test/swr.test.js`, `test/topAnime.parser.test.js`,
  `test/top.route.test.js`, `test/genres.parser.test.js`,
  `test/transport.test.js`.
- PHP track in `jikan-rest-slim/`: the pinned Jikan core v4.2.4 RoadRunner build
  plus an **experimental** Jikan core v5 / Laravel 13 / Octane image
  (`Dockerfile.laravel13`, upstream `laravel-12` at `d668dda3`, PHP 8.4.27,
  `/up` liveness), each with `RepositoryQuery` worker-leak hardening.
  The v5 track ships jikan core 5.0.0's parser consistency fixes (UTC-midnight
  dates, null placeholder images, no cross-request DOM mutation) and the same v4
  HTTP surface plus `/v4/docs`, `/v4/ai/manifest.json` and Swagger UI — note that
  the core's new news/article methods are **not** exposed as `/v4/news` or
  `/v4/articles` routes on `laravel-12`. v4.2.4 stays the byte-exact v4
  reference. Measured: 437 MiB image, `/up` in ~2 s, `indexer:genres` yields the
  same 78 genres / `1 Action 5077` as the Node build, and indexing + Mongo `$text`
  search work once `APP_URL` points at the container itself (port included) and
  `php artisan migrate --force` has run once. See `jikan-rest-slim/README.md` for
  build instructions, the measured prerequisites, and the parity checklist.
- Three-way benchmark of the Node server, the v4.2.4 build and the v5 image on
  one host (cold hit + median of five warm hits, identical routes, `curl` timing):
  Node 216 MB image / **66 MiB RSS** / 662 ms boot / 1.5–5.3 ms warm; Yomi v5
  458 MB / 462 MiB + 101 MiB MongoDB / ~2 s / 7.5–21 ms warm; v4.2.4 435 MB /
  379 MiB at its 384 MiB cap + 116 MiB MongoDB / 37–539 ms warm. Genres agree
  across all three (78 entries, `1 Action 5077`). The same run flagged two Node
  surface gaps, `/v4/anime/{id}` and `/v4/characters/{id}`, which are fixed
  in the entry below.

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
