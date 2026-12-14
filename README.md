# Yomi

**A lean, self-hosted, Jikan v4-compatible API for MyAnimeList.**

> 黄泉 *(yomi)* — the land you pass through; also, here, "a mirror on your own
> side of the wire."

Yomi scrapes MyAnimeList directly, caches every response in a local SQLite file,
and serves Jikan-v4-shaped JSON. One Node process, one database file, no
MongoDB, no Redis, no Typesense, no scheduler indexers.

**Fork notice.** Yomi is a fork of
[`AN0NCER/kagami-api`](https://github.com/AN0NCER/kagami-api) (MIT). The scrapers,
cache design and endpoint layout are upstream's work; this fork adds SWR
caching, health/index endpoints, two parity routes, hardening, packaging and
docs. Upstream history is preserved in `git log`.

---

## Why

Jikan's public API is shared by thousands of apps. When MAL throttles or blocks
its IPs you get `504 — Jikan failed to connect to MyAnimeList`, and you can do
nothing about it.

Yomi runs on *your* server, with *your* IP and *your* cache. Cached responses
come back instantly, expired-but-usable responses are served while a background
refresh runs, and if MAL is unreachable you get the last good copy instead of an
error.

## Features

- **Jikan v4 response shape** — `{ "pagination": ..., "data": ... }`, drop-in for
  existing Jikan clients and for AIOMetadata / AIOStreams-style consumers.
- **Direct MAL scraping** — selectors ported from Jikan's open-source parsers.
  No `api.jikan.moe` dependency.
- **SQLite cache** — per-endpoint TTL, WAL mode, stale-while-revalidate with a
  configurable grace window, single-flight coalescing so duplicate concurrent
  requests cause one upstream fetch.
- **Resilient by default** — serves stale data when MAL fails; falls back to an
  in-memory cache if the data volume is read-only or locked.
- **Observable** — `/health`, `X-Cache` on every response, `X-Request-Fingerprint`,
  `X-RateLimit-*`, route-class `Cache-Control`, and token-guarded `/api/stats`.
- **Small surface** — Origin allowlist, an SSRF guard that pins fetches to the
  configured MAL origin, non-root container, no root filesystem writes.

## Quick start

Requires Node.js 18+ (22.5+ uses the built-in `node:sqlite`, otherwise the
optional `better-sqlite3` binary is used).

```bash
npm install
npm start                      # http://localhost:3000
```

```bash
curl -s localhost:3000/health
curl -s 'localhost:3000/v4/anime?q=frieren'
curl -s 'localhost:3000/v4/top/anime?limit=3'
```

On first request each endpoint fetches from MAL and stores the result. Later
requests are served from SQLite until the TTL expires.

## Docker

```bash
docker build -t yomi-api .
docker run -d --name yomi-api \
  -p 3000:3000 \
  -v yomi-data:/app/data \
  -e ADMIN_TOKEN=change-me \
  yomi-api
```

Compose:

```yaml
services:
  yomi:
    image: ghcr.io/oOflyeyesOo/yomi-api:latest   # or build: .
    ports:
      - "3000:3000"
    environment:
      ADMIN_TOKEN: change-me
      # CACHE_TTL_MS: "604800000"
      # ALLOWED_ORIGINS: "https://my-web-ui.example"
    volumes:
      - yomi-data:/app/data
    restart: unless-stopped

volumes:
  yomi-data:
```

The image runs as the unprivileged `node` user and keeps the cache in
`/app/data/cache.db` (declared as a volume).

## Endpoints

| Endpoint | TTL | Notes |
| --- | --- | --- |
| `GET /health` | — | liveness + cache summary, no Origin required |
| `GET /v4` | — | service descriptor (name, version, docs) |
| `GET /v4/anime?q=` | 1 d | search; `page`, `limit` (≤50), `type`, `status`, `rating`, `order_by`, `sort`, `sfw` |
| `GET /v4/anime/:id` | 7 d | short record: `/full` minus `relations`/`theme`/`external`/`streaming` (same cache entry) |
| `GET /v4/anime/:id/full` | 7 d | full record |
| `GET /v4/anime/:id/pictures` | 7 d | posters |
| `GET /v4/anime/:id/characters` | 7 d | cast |
| `GET /v4/characters/:id` | 7 d | short record: `/full` minus `anime`/`manga`/`voices` (same cache entry) |
| `GET /v4/characters/:id/full` | 7 d | full character record |
| `GET /v4/characters/:id/pictures` | 7 d | character art |
| `GET /v4/producers` | 7 d | studios/producers, `?q=` |
| `GET /v4/producers/:id` | 7 d | producer record |
| `GET /v4/producers/:id/anime` | 7 d | producer works |
| `GET /v4/producers/:id/similar` | 7 d | similar producers |
| `GET /v4/recommendations/anime` | 6 h | recommendations |
| `GET /v4/seasons` | 7 d | season archive |
| `GET /v4/seasons/now` | 6 h | current season |
| `GET /v4/seasons/:year/:season` | 7 d | a specific season |
| `GET /v4/top/anime` | 6 h | **fork addition**; `page`, `limit` (≤25), `type`, `filter` |
| `GET /v4/genres/anime` | 7 d | **fork addition**; `?filter=genres\|themes\|demographics\|explicit_genres` |

Response headers:

- `X-Cache: HIT | MISS | UPDATED | STALE`
- `X-Request-Fingerprint: <16 hex chars>`
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
- `Cache-Control` per route class (`no-store` for `/api/*`)

## Admin endpoints

Disabled unless `ADMIN_TOKEN` is set. Send it as `Authorization: Bearer <token>`
or `X-Admin-Token: <token>`; comparison is constant-time.

| Endpoint | Returns |
| --- | --- |
| `GET /api/stats` | entries, bytes, oldest entry age, pending fetches, counters |
| `POST /api/cache/clear` | `{ "cleared": <n> }` |
| `POST /api/cache/prune?older_than_days=30` | `{ "pruned": <n> }` |

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/stats
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `<repo>/data/cache.db` | SQLite file; falls back to `:memory:` if unusable |
| `CACHE_TTL_MS` | `604800000` (7 d) | default entry TTL |
| `CACHE_STALE_GRACE_MS` | `3600000` (1 h) | serve stale + refresh in background; `0` disables |
| `MAL_BASE_URL` | `https://myanimelist.net` | upstream origin; fetches are pinned to it |
| `USER_AGENT` | Chrome 126 / Windows | scraper user agent |
| `REQUEST_TIMEOUT_MS` | `15000` | upstream request timeout |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | comma-separated CORS allowlist (localhost always allowed) |
| `STRICT_ORIGIN` | `false` | reject requests without an `Origin` header |
| `ADMIN_TOKEN` | *(unset)* | enables `/api/*`; unset means 403 |
| `RATE_LIMIT_PER_MIN` | `180` | informational budget per IP per minute; `0` disables headers |
| `RATE_LIMIT_ENFORCE` | `false` | answer 429 once the budget is spent |
| `INDEXER_ENABLED` | `true` | background hot-index producer |
| `INDEX_DELAY_MS` | `2000` | delay between background MAL fetches (`0` allowed) |
| `INDEX_CYCLE_MS` | 6 h | producer cycle interval |
| `HITS_HALF_LIFE_DAYS` | `7` | popularity decay for producer ordering |

Rate limiting is *off by default on purpose*: behind Docker NAT every client
shares one source address, so enforcement would throttle the whole household.
Turn it on only if Yomi is exposed directly to untrusted clients.

## Using it with AIOMetadata / AIOStreams

Point the addon's Jikan base URL at `http://<host>:3000/v4`.

**Container environment wins.** AIOMetadata reads `JIKAN_API_BASE` and
`JIKAN_API_URL` from its environment *before* the per-user value stored in a
profile. If a profile was saved pointing at `api.jikan.moe`, set the environment
variables on the AIOMetadata container and restart it — editing the profile
alone will not move traffic.

```yaml
environment:
  JIKAN_API_BASE: http://yomi:3000/v4
  JIKAN_API_URL: http://yomi:3000/v4
```

Yomi's dev stack also uses `/v4/anime?q=`, `/v4/genres/anime`, `/v4/seasons/now`
and bare `/v4` as probes; all of them answer 200 here.

## Client etiquette

If you write a client against Yomi (or Jikan):

- cache locally and revalidate; do not poll per keystroke,
- back off on `429` and honour `Retry-After` when enforcement is on,
- send a descriptive `User-Agent`,
- prefer a custom base URL over hardcoding `api.jikan.moe`,
- treat `X-Cache: STALE` as "valid but old", not as an error.

## PHP track (full jikan-rest, v4 and v5)

Two images live in `jikan-rest-slim/` — see
[`jikan-rest-slim/README.md`](jikan-rest-slim/README.md) for build commands,
environment variables and the parity checklist:

- **Stable — Jikan core v4.2.4 + RoadRunner.** Pinned upstream `v4.2.4`
  (`2fa3958a`), Alpine multi-stage, non-root, healthcheck, supercronic. This is
  the full-fidelity v4 reference and the proven image.
- **Experimental — Jikan core v5 + Laravel 13 + Octane/Swoole.** Upstream
  `laravel-12` pinned at `d668dda3` (PHP 8.4.27, `/up` liveness, brotli). Same
  slim packaging, its own Dockerfile. Labelled experimental until it passes the
  parity checklist; Node Yomi remains the default.

Both images need MongoDB (jikan's data store). Redis and Typesense are optional
on v5: `CACHE_DRIVER=file` and `SCOUT_DRIVER=null` are the defaults.

**What the v5 track actually changes.** Verified on the built image: the HTTP
surface is the familiar v4 API plus `/v4/docs`, `/v4/ai/manifest.json` and
Swagger UI at `/v4/api/documentation`, and `GET /v4` reports
`"version": "4.3.0"` with `"parser_version": "v5.0.0"`.

Be aware of one trap: jikan core 5.0.0 adds eleven news/article methods
(`getNews*`, `getArticle*`, `getPinnedArticles`, …), but jikan-rest's
`laravel-12` branch exposes **no** `/v4/news` or `/v4/articles` routes — only
the per-title `/{id}/news` routes that already existed. So the v5 win today is
the parser fixes (UTC-midnight dates instead of JST-shifted ones, `null`
instead of placeholder MAL images, no cross-request parser DOM mutation,
two-digit-year and empty-list/pagination fixes, no unbounded browser-history
growth in the HTTP client), not new endpoints.

Search is MongoDB `$text`-based on both builds, so a fresh container needs two
one-time steps before it behaves — both were measured, and neither is automated
by the upstream entrypoint:

1. Set **`APP_URL` to the container's own reachable URL, port included**
   (`APP_URL=http://127.0.0.1:8080`). The indexers fetch the API through
   `config('app.url')`; with the Laravel default `http://localhost` every entry
   is skipped with `Failed to fetch` while the command still exits `0`.
2. Run **`php artisan migrate --force`** before the first search. The text
   indexes live in `database/migrations/2022_12_04_210448_squash`; without them
   `/v4/anime?q=…` answers `500 text index required for $text query`. After
   migrating, search on a seeded slice returned Cowboy Bebop normally, and
   `php artisan indexer:genres` produced 78 genres with `1 Action 5077` — the
   same numbers the Node build and live MAL report.

Typesense is only needed if you set `SCOUT_DRIVER=typesense`; the indexer's
default `--source=auto` pulls the ~30k MAL id list from
`purarue/mal-id-cache` on GitHub, so the first run needs outbound HTTPS.
Measured: 437 MiB image, `/up` green in about 2 seconds.

The original RoadRunner worker leak (queries accumulating on a shared builder)
was fixed upstream on `laravel-12` by cloning the memoised builder; our
`RepositoryQuery.php` patch forces `queryable(true)` and is compatible with
both branches, so it stays as belt-and-braces.

## Differences from upstream kagami-api

Additions: `/health`, `/v4`, `/v4/top/anime`, `/v4/genres/anime`, admin cache
endpoints, SWR grace window, `:memory:` fallback, SSRF guard, route-class cache
headers, rate-limit/fingerprint headers, graceful shutdown, Dockerfile, tests,
CHANGELOG.

Unchanged: scraper selectors and endpoint shapes, autoload-one-file-per-endpoint
layout, Origin allowlist semantics, `X-Cache` contract.

## License

MIT, inherited from [`AN0NCER/kagami-api`](https://github.com/AN0NCER/kagami-api).
See [LICENSE](LICENSE).
