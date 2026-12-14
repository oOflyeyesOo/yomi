# PHP track — full Jikan REST (v4 and v5)

Yomi's main server (`../src`) is a lean Node process that scrapes MyAnimeList
and caches pages in SQLite. This directory carries the *other* way to run a
Jikan-compatible API: the real [jikan-rest](https://github.com/jikan-me/jikan-rest)
application, which speaks the complete v4 surface (and, on the experimental
image, the v5 data model) and stores parsed entries in MongoDB.

Pick one track — you do not need both:

| | Node server (`../`) | PHP / jikan-rest (here) |
|---|---|---|
| State | SQLite file | MongoDB |
| Cache | page HTML, 6 h – 7 d | parsed entities + endpoint cache |
| Surface | search, seasons, top, genres, anime/character/producer details | the full v4/v5 API |
| Search | scraped MAL search | MongoDB query (Typesense optional) |
| Footprint | one container, ~216 MB | app container + MongoDB (v5 image 437 MB) |
| Maturity here | Yomi v1 | v4 build proven; v5 experimental |

## Variant A — stable (Jikan core v4.2.4, RoadRunner)

`./Dockerfile` builds the proven image used by the AIOStreams-All-Local stack:
pinned upstream `v4.2.4` (`2fa3958a`), Alpine multi-stage, non-root, healthcheck
on `/health`, RoadRunner worker, supercronic scheduler, and the
`RepositoryQuery::queryable(true)` worker-leak patch.

```sh
docker build -f jikan-rest-slim/Dockerfile -t yomi-php:v4.2.4 jikan-rest-slim
docker run -d --name yomi-php -p 8001:8080 \
  -e DB_HOST=mongo -e DB_USERNAME=jikan -e DB_PASSWORD=... \
  yomi-php:v4.2.4
```

Redis and Typesense are optional; the image installs both PHP extensions so you
can enable them with environment variables later.

## Variant B — experimental (Jikan core v5, Laravel 13, Octane/Swoole)

`./Dockerfile.laravel13` builds the `laravel-12` branch of jikan-rest, pinned to
`d668dda3` (2026-11-11): PHP 8.4.27, Laravel 13, Octane on Swoole, jikan core
`^5.0`, brotli compression, `/up` liveness probe, and route caching baked at
build time.

```sh
docker build -f jikan-rest-slim/Dockerfile.laravel13 -t yomi-php:v5-dev jikan-rest-slim
docker run -d --name yomi-php-v5 -p 8101:8080 \
  -e DB_HOST=mongo -e DB_USERNAME=jikan -e DB_PASSWORD=... \
  -e SCOUT_DRIVER=null -e CACHE_DRIVER=file \
  yomi-php:v5-dev
```

MongoDB is mandatory (it is jikan's data store, not a cache). Everything else is
optional:

- `SCOUT_DRIVER=null` (default) — search queries MongoDB; no Typesense needed.
  Setting `typesense` requires a Typesense server and a populated index.
- `CACHE_DRIVER=file` (default) — works in a single container. Use `redis` when
  you run several replicas, otherwise each replica has its own cache and rate
  limit counters.
- `RATE_LIMIT_PER_MINUTE=0` (default) — disabled. Enabling it without a shared
  cache store or `TRUSTED_PROXIES` puts every client behind a proxy in one
  bucket.
- `OCTANE_MAX_REQUESTS=500` recycles workers, bounding memory growth; the
  entrypoint also caches config at start so runtime env vars apply.

### Why this is labelled experimental

It is a newer, less-travelled code path: Laravel 13, Octane/Swoole instead of
RoadRunner, and the v5 data model. The image is pinned and reproducible, but it
has not been exercised against this stack's endpoints yet. Both images keep the
same worker-leak hardening (`RepositoryQuery` builds a fresh query per call);
upstream has since fixed the same bug in `RepositoryQueryBase` by cloning the
memoised builder, so the patch is belt-and-braces.

### Verified so far (2026-12-14, local build)

- Build succeeds end-to-end, including `composer dump-autoload` and
  `php artisan route:cache` at image build time (the Laravel 13 app boots with a
  cold config file). Measured image size: **437 MiB**.
- Boots against a throwaway `mongo:7-jammy` in about 2 seconds; `/up` returns
  `200`.
- `GET /v4` reports `"version": "4.3.0"` and `"parser_version": "v5.0.0"`.
- `php artisan route:list` shows the full v4 table (~100 routes) plus
  `/v4/docs`, `/v4/ai/manifest.json` and Swagger UI at `/v4/api/documentation`.
  **There are no `/v4/news` or `/v4/articles` routes** — jikan core 5.0.0 has
  the methods, but `laravel-12` does not expose them; only the per-title
  `/{id}/news` routes exist.
- Seeded genres with `php artisan indexer:genres` (exit 0, 45 anime genre
  pages + manga genres + 5 manga demographics). `/v4/genres/anime` then returned
  **78 genres, first entry `1 Action 5077`** — identical to the Node build and to
  live MAL, a real cross-track parity point.
- Seeded anime with `php artisan indexer:items anime --limit=4 --delay=1` and
  got `4 indexed; 0 failed`. `/v4/anime?q=cowboy&limit=2` then returned `200`
  with Cowboy Bebop, and `/v4/anime/1` returned a full v4-shaped payload.
- Two prerequisites are **not** handled by the upstream entrypoint and must be
  done once per fresh database, or the track looks broken:

  1. **`APP_URL` must be the container's own reachable URL, including the port**
     (e.g. `APP_URL=http://127.0.0.1:8080`). The indexers fetch the API through
     `config('app.url')`; Laravel's default `http://localhost` makes every entry
     fail with `[SKIPPED] Failed to fetch` while the command still exits `0`.
  2. **Run `php artisan migrate --force` once** before the first search. The text
     indexes live in `database/migrations/2022_12_04_210448_squash`; without
     them every `/v4/{anime,manga}?q=` request is a `500`
     `text index required for $text query`. After migrating, search returns `200`
     normally.

  `--source=auto` (the default) downloads `purarue/mal-id-cache` from GitHub to
  get the ~30k MAL id list, so the first indexing run needs outbound HTTPS.

### Measured comparison (2026-12-14, same host, warm caches)

Three servers on one machine, identical routes, cold hit then median of five warm
hits, all timed with `curl -w %{time_total}` so the client adds no measurable
overhead. Node = `yomi-api:dev`; Yomi v5 = `yomi-php:v5-dev`, built from
`Dockerfile.laravel13` in this directory; v4 = `aio-jikan-api:patched`, jikan-rest
v4.2.4 as used by the AIOStreams stack. PHP timings are MongoDB/endpoint-cache
reads; Node timings are SQLite reads.

| | Yomi Node (SQLite) | Yomi v5 (PHP/Octane) | jikan-rest v4.2.4 (RoadRunner) |
|---|---|---|---|
| Image | 216 MB | 458 MB | 435 MB |
| RSS after warm traffic | **66 MiB** | 462 MiB + 101 MiB mongo | 379 MiB (cap 384) + 116 MiB mongo |
| Boot to healthy | 662 ms | ~2 s | not timed |
| `/v4/anime/1` | **1.6 ms** | 7.7 ms | 478 ms |
| `/v4/anime/1/full` | **1.5 ms** | 9.7 ms | 496 ms |
| `/v4/genres/anime` | **2.1 ms** | 12 ms | 413 ms |
| `/v4/top/anime?limit=25` | **2.2 ms** | 13 ms | 61 ms |
| `/v4/seasons/now?limit=25` | 4.8 ms | **9 ms** | 128 ms |
| `/v4/anime?q=cowboy&limit=5` | **1.9 ms** | 14 ms | 183 ms |
| `/v4/anime/1/characters` | 5.3 ms | 21 ms | 539 ms¹ |
| `/v4/characters/1` | **1.5 ms** | 7.5 ms | 37 ms² |

Cold first hit is a different story by design: Node always reaches MAL on the
first request for a key (301–1220 ms), while both PHP builds answer from MongoDB
in 12–101 ms once the entity is indexed, and pay 590–760 ms only when they have to
scrape.

Result counts for the same URLs (they differ because PHP serves its seeded
database, while Node answers live):

| | Node | Yomi v5 | v4 |
|---|---|---|---|
| `/v4/genres/anime` | 78, `1 Action 5077` | 78, identical | 78, identical |
| `/v4/top/anime?limit=25` | 25 (live MAL) | 5 (seeded) | 7 (seeded) |
| `/v4/seasons/now` | 25 | 0 | 6 |
| `/v4/anime?q=cowboy` | 5 (live search) | 2 (5 docs) | 1 (7 docs) |
| `/v4/anime/1/characters` | 126 | 126 | 126 |

Notes and caveats:

1. The v4 app was running against its compose memory cap (`JIKAN_API_MEM_LIMIT`,
   384 MiB). One `/v4/anime/1/characters` request returned `500` with an empty
   body during the run while the container sat at 379/384 MiB; a manual retry
   returned `200` with 228,169 bytes. Give that container headroom.
2. v4's logs showed transient `Predis ... Error while reading line from the
   server` before it was restarted, and micro-caching did not visibly apply to
   these routes. Treat its warm numbers as pessimistic but repeatable across
   five attempts.
3. `/v4/anime/{id}/full` returns the same 40 top-level keys on both PHP builds and
   matches on score, episodes and dates. The v4 response had `streaming: []` and
   `external: []` (read from its indexed document); the v5 live parse had 11
   streaming links and 6 external links. Node always scrapes, so its cached copy
   carries the full set.
4. Node's `/v4/anime/{id}` and `/v4/characters/{id}` short forms were added the
   same day as this run, so their rows come from a second pass with the identical
   harness. They serve from the same cache entry as the `/full` variants, so a
   short call followed by `/full` costs one MAL request, not two.
5. ² v4's `/v4/characters/1` returned 558 ms on the first run and 37 ms on the
   rerun once its endpoint cache was warm; the table keeps the repeatable number
   and notes the spread.

Reading: the Node server is 6–7× smaller in RAM and 2–250× faster warm, at the
cost of a smaller endpoint set and a real scrape on cold keys. v5 fixes v4's
latency and leak problem and is the only PHP build worth running going forward;
v4.2.4 is now only justified when byte-exact v4.2.4 JSON matters.

Still open: the cross-request bleed test on one Octane worker, and
`php artisan endpoints:check` inside the v5 image.


### Parity checklist before making it the default

1. `docker build` succeeds and `docker run` reaches a healthy `/up`.
2. `php artisan endpoints:check` passes inside the container.
3. Crawl the `/v4` surface and diff against v4.2.4: `/v4/anime?q=`,
   `/v4/anime/{id}/full`, `/v4/seasons/now`, `/v4/genres/anime`,
   `/v4/top/anime`, `/v4/producers`, `/v4/recommendations/anime`.
4. Seed a small slice (`indexer:anime --delay=... --resume`) and confirm search
   and genre filters return rows with `SCOUT_DRIVER=null`.
5. Confirm no cross-request bleed after ~100 mixed requests on one worker
   (the original leak symptom: filters from earlier requests applied to later
   ones).
6. Compare image size, cold-start time and RSS under identical load.
7. Update `../README.md`, `../CHANGELOG.md` and this file with the result.

## Credit

jikan-rest and jikan core are MIT-licensed projects by jikan-me. These images
only repackage them; all API behaviour and data model credit belongs upstream.
