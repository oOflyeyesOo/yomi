# Yomi roadmap

Practical improvement ideas for Yomi, grounded in the current codebase and in how similar anime-metadata projects work. Yomi's product direction is **AIOStreams first** (a catalog addon you add to AIOStreams), with direct Stremio/Nuvio install as a secondary path.

Status checked against the current checkout on 2026-12-18.

Status key: `[x]` implemented in this checkout, `[~]` partial (a real gap remains), `[ ]` planned.

## Product direction

- Keep Yomi a single self-hosted service (one port, one container, SQLite cache).
- Optimize for the AIOStreams use case: easy install, reliable catalogs/meta, predictable IDs.
- Stay Jikan-v4 compatible where it matters, but be honest about unsupported surfaces.
- Prefer real behavior over claims (measured performance, clear caveats, no invented numbers).

## P0 - Correctness / quick wins

Small, high-impact fixes. These are the foundation for feature work.

- [x] **Include continuing series in Top Airing.**
  Accept: `/seasons/now` is requested with `continuing=true`, so long-running shows stay eligible.
  Limit: what MAL lists in the season still bounds the result. (`src/addon/router.js`, `test/addon.server.test.js`)
- [x] **Make genre filtering respect the selected catalog.**
  Accept: a genre request carries the catalog's type/status/order and forwards `sfw`, instead of collapsing to "most members".
  Limit: genre names resolve through MAL's genre index. (`src/addon/router.js`, `src/api/animeSearch.js`)
- [x] **Fix addon extra decoding (double-decode).**
  Accept: extras are decoded exactly once; a literal `%` and an encoded `+` survive.
  Limit: path extras still win over query extras. (`src/addon/router.js`, `test/addon.server.test.js`)
- [x] **Fix skip/pagination for addon catalogs.**
  Accept: `skip` is an item offset and each provider converts it with its own page size (Yomi/AniList 25, Kitsu 20). Only complete Kitsu snapshots can serve the first page; shorter snapshots could shift live offsets.
  Limit: deep skips still cost upstream pages, and resume scans are capped. (`src/addon/catalog.js`, `test/addon.catalog.test.js`)
- [x] **Fix preview/meta type consistency.**
  Accept: the requested `anime`/`series`/`movie` type is echoed on previews, while meta keeps MAL's real media kind.
  Limit: catalog rows do not carry an independent media type. (`src/addon/mapping.js`, `src/addon/router.js`)
- [x] **Fix IMDb episode mapping edge case.**
  Accept: `imdb_id`/`imdbSeason`/`imdbEpisode` and `video.season/episode` are emitted only when a valid `tt` id is known, and stay aligned.
  Limit: it needs an AniBridge range for the episode. (`src/addon/mapping.js`, `src/addon/refresh.js`)
- [x] **Return an empty meta on upstream 404.**
  Accept: a missing title returns HTTP 404 with `{ "meta": {} }`.
  Limit: other upstream failures remain 502. (`src/addon/router.js`)
- [x] **Keep `/health` lightweight.**
  Accept: the probe reads entry/pending counts without scanning payloads; bytes and oldest-entry age stay on `/api/stats`.
  Limit: `/api/stats` still computes those expensive figures. (`src/cache.js`, `src/server.js`)

## P1 - AIOStreams/Stremio addon quality

Make the addon feel native in AIOStreams and reliable as a metadata source.

- [x] **Add IMDb (`tt`) ID support end-to-end.**
  Accept: `ids.js`/`resolution.js`/`meta.js` accept and canonicalize `tt`/`tt:season:episode`, the crosswalk indexes IMDb, and the manifest advertises `tt` only when the loaded data can resolve it.
  Limit: a `tt` id resolves only through a unique crosswalk owner. (`src/addon/ids.js`, `src/addon/resolution.js`, `src/addon/meta.js`, `test/addon.imdb.test.js`)
- [x] **Emit IMDb-style video IDs for IMDb metas.**
  Accept: `tt` base ids produce `tt:season:episode` video ids; other id spaces keep their existing form.
  Limit: it requires a known IMDb base. (`src/addon/mapping.js`)
- [x] **Add manifest logo/background (absolute URLs).**
  Accept: `buildManifest()` emits absolute `/yomi-logo.svg` and `/yomi-banner.svg` from `YOMI_PUBLIC_URL` or a validated Host.
  Limit: forwarded host/proto headers are never trusted. (`src/addon/manifest.js`, `src/addon/routes.js`, `test/addon.manifest.test.js`)
- [x] **Add manifest genre options.**
  Accept: every genre extra carries a curated option list that omits explicit genres.
  Limit: the list is static and MAL-named. (`src/addon/manifest.js`)
- [x] **Clean up catalog naming.**
  Accept: redundant `Yomi` prefixes are stripped (`Yomi Top Airing` becomes `Top Airing`) while the addon name stays `Yomi`.
  Limit: catalogs literally named `Yomi` keep their name. (`src/addon/manifest.js`)
- [x] **Add CORS for addon routes.**
  Accept: `/manifest.json`, `/catalog/*`, `/meta/*` answer with wildcard CORS and an OPTIONS 204.
  Limit: no credentials are allowed. (`src/server.js`, `test/ops.addonPaths.test.js`)
- [x] **Add search coverage for series/movies where useful.**
  Accept: anime, series (`type=tv`) and movie search catalogs are all registered.
  Limit: upstream search needs a term of at least 3 characters. (`src/addon/router.js`)
- [x] **Improve meta richness.**
  Accept: `mapping.js` now emits links (IMDb/MAL/AniList/Kitsu/official/streaming), website, background, runtime, releaseInfo, released, aliases/status and a cleaned description.
  Limit: the AniList banner lookup has a one-second budget; a trailer still or poster fills in when unavailable. (`src/addon/mapping.js`, `src/addon/meta.js`)
- [x] **Use voice actors for cast (optional).**
  Accept: English dub voice actors win, then Japanese, then character names; results are deduped and capped.
  Limit: it depends on MAL's characters payload. (`src/addon/mapping.js`, `test/addon.mapping.test.js`)
- [x] **Cache external enrichment.**
  Accept: Kitsu episodes/mappings, Yuna relations, AniList, Lumiere and logos use TTL+LRU caches with single-flight loading; negative answers expire in minutes.
  Limit: caches are in memory and reset on restart. (`src/lib/ttlCache.js`, `src/addon/external.js`)
- [x] **Bound cold episode retrieval.**
  Accept: one episode list has a total deadline, bounded concurrency (1-8) and a page cap; an incomplete list falls back instead of truncating silently.
  Limit: a very long show can still end up with synthesized episodes. (`src/addon/external.js`, `docs/operations.md`)

## P1 - ID mapping / metadata coverage

- [x] **Expand reverse indexes in crosswalk.**
  Accept: MAL, AniList, Kitsu, AniDB, IMDb, TVDB and TMDB axes are indexed both ways; AniBridge adds TVDB/TMDB show ownership.
  Limit: broader ids resolve only when the owner is unique; shared ids stay as candidates. (`src/addon/crosswalk.js`, `src/addon/refresh.js`)
- [x] **Make Lumiere/title matching safer.**
  Accept: crosswalk wins first; the title fallback tries alternate titles, guards title type and year, and rejects near misses or ties.
  Limit: matching still requires an exact normalized title. (`src/addon/external.js`, `src/addon/meta.js`)
- [x] **Cache negative external lookups with TTL.**
  Accept: failed lookups are retried after a short TTL instead of poisoning the process until restart; the genre map also refreshes.
  Limit: only in-memory persistence. (`src/addon/external.js`, `src/lib/ttlCache.js`)
- [x] **Persist/use AniBridge TVDB/TMDB IDs.**
  Accept: `anibridge-ids.json` stores reverse show ownership and is used by ID resolution and logo lookup.
  Limit: ownership lists stay arrays so split seasons remain explicit. (`src/addon/refresh.js`, `src/addon/resolution.js`, `docs/operations.md`)
- [x] **Document mapping provenance and limits.**
  Accept: README and `docs/operations.md` explain authoritative crosswalk hits versus best-effort title/runtime lookups and the lookup status codes.
  Limit: this is documentation, not runtime metadata.

## P2 - Jikan API completeness / compatibility

Prioritize endpoints that real clients and AIOStreams users actually hit.

- [x] **Expose already-parsed anime fields as endpoints.**
  Accept: `/v4/anime/:id/relations`, `/themes`, `/external` and `/streaming` answer from the same cached full parse.
  Limit: they expose exactly what the MAL page provides. (`src/api/anime.js`)
- [x] **Expose already-parsed character fields.**
  Accept: `/v4/characters/:id/anime`, `/manga`, `/voices` and `/pictures` are served.
  Limit: same shared full parse. (`src/api/characters.js`)
- [x] **Add high-value missing anime endpoints.**
  Accept: `/anime/:id/episodes`, `/episodes/:episode`, `/videos`, `/videos/episodes`, `/news`, `/statistics`, `/moreinfo`, `/pictures` and `/anime/:id/recommendations` are implemented.
  Limit: each endpoint depends on the corresponding MAL page. (`src/api/anime.js`, `src/api/recommendations.js`)
- [x] **Add common list endpoints.**
  Accept: `/seasons/upcoming`, `/schedules`, `/top/characters`, `/top/people` and `/random/anime` all respond.
  Limit: random draws from the current season, and schedule entries have no air times. (`src/api/`)
- [x] **Improve search/filter parity.**
  Accept: `max_score`, `genres_exclude`, `producer(s)`, date ranges and `order_by` validation are supported, and documented-but-unsupported values return 400 instead of being ignored.
  `/top/anime` uses MAL search for `sfw`, `rating` and type/filter combinations. These rows may lack rank; incompatible favorite filters return 400.
  Limit: `unapproved` is unsupported across endpoints. (`src/api/animeSearch.js`, `src/api/top.js`, `src/lib/query.js`)
- [x] **Add a compatibility matrix to README.**
  Accept: README lists each Jikan surface with status and limits.
  Limit: the table is maintained by hand.

## P2 - Operations / reliability

- [x] **Make STRICT_ORIGIN work with the built-in addon.**
  Accept: internal loopback calls send a per-process `X-Yomi-Internal` token; no loopback or forwarded IP is trusted.
  Limit: an explicit `YOMI_BASE_URL` override does not receive the token. (`src/server.js`, `src/addon/apiClient.js`)
- [x] **Bound cache growth.**
  Accept: expired rows are pruned in the background on an interval; `0` disables it.
  Limit: the prune floor is TTL + stale grace, and `/api/cache/prune` remains available. (`src/cache.js`, `src/server.js`)
- [x] **Fix rate-limit bucket eviction.**
  Accept: expired buckets are removed first, then least-recently-used ones down to a low-water mark.
  Limit: enforcement is enabled by default (`RATE_LIMIT_ENFORCE=true`); set `false` for report-only mode. (`src/server.js`, `test/ops.rateLimit.test.js`)
- [x] **Improve health/status detail.**
  Accept: `/health` reports dataset timestamp/age, last upstream error and cheap cache stats.
  Limit: the probe does no file or network reads. (`src/server.js`, `src/addon/state.js`)
- [x] **Add CI test workflow.**
  Accept: GitHub Actions runs `npm ci`, `npm test` and `npm run release:check` on pushes to `main`, PRs, manual and reusable workflow triggers.
  Limit: Linux/Node 24 only. (`.github/workflows/ci.yml`)
- [x] **Harden SQLite startup/ops.**
  Accept: WAL, `synchronous=NORMAL`, a configurable `busy_timeout`, and malformed legacy producer rows no longer abort boot.
  Limit: the cache is rebuildable, not a system of record. (`src/db.js`, `src/lib/producerIndex.js`)
- [x] **Add request logging/metrics option.**
  Accept: `REQUEST_LOG=true` emits JSON request lines, `METRICS_ENABLED=true` serves Prometheus-style `/metrics`, and `ADMIN_TOKEN` guards it when set.
  Limit: no query strings, headers or client addresses are logged. (`src/server.js`, `test/ops.observability.test.js`)

## P3 - Larger bets / ecosystem

- [x] **Manifest config / configure page.**
  Accept: `/configure`, `y1-` URL preferences (catalogs, SFW, language, page size, ID preference), manifest filtering, and per-token catalog behavior are implemented and tested.
  Limit: public-only tokens are readable and editable; tokens carrying a linked-account handle are capability secrets. (`src/addon/preferences.js`, `public/configure.html`, `src/addon/routes.js`, `test/addon.configured.test.js`)
- [x] **Broader ID support.**
  Accept: TVDB/TMDB/Simkl/Anime-Planet are understood by `ids.js`/`resolution.js`. `/v4/mappings/:kind/:value` returns `{data: {malId, kitsuId, provenance, ambiguous, candidates}}` for matches (200) and ambiguous results (409), or 400/404 for invalid or unknown IDs.
  Limit: ambiguous mappings return 409 with candidate MAL ids, and Simkl/Anime-Planet resolve only from the opt-in `local-mappings.json`. (`src/addon/routes.js`, `docs/operations.md`, `test/addon.lookup.test.js`)
- [x] **Richer catalog rows.**
  Accept: Seasonal (year/season), Airing Today (UTC weekday), Studio, Hidden Gems and Random builders are implemented and tested.
  Limit: schedule data has no broadcast times. (`src/addon/manifest.js`, `test/addon.manifest.test.js`)
- [x] **Episode metadata depth.**
  Accept: Kitsu supplies episode fields. Local episode pages repair gaps incrementally. Grouped and separate seasons can use Cinemeta and TVmaze without changing playable IDs.
  Limit: full per-episode coverage depends on upstream provider mappings. (`src/addon/mapping.js`, `src/addon/meta.js`, `src/addon/external.js`)
- [x] **Local search index.**
  Accept: `aliasIndex.js` persists a title/alias index and `localSearch.js` can serve it as a search fallback.
  Limit: the fallback never runs when SFW is on, since the index carries no ratings. (`src/addon/aliasIndex.js`, `src/addon/localSearch.js`)
- [x] **Contract/golden tests.**
  Accept: parser fixtures, addon contracts (search encoding, pagination, IDs, type correctness), an OpenAPI contract and Jikan pagination checks exist.
  Limit: live-upstream parity still needs manual checks. (`test/`)
- [x] **Jikan response compatibility.**
  Accept: `/v4/openapi.json` is generated from the live router, route-class cache headers are set, and Express already answers conditional GETs with ETag/304 (contract-tested).
  HTTP 429 uses `RateLimitException` with `Retry-After`; unhandled 500 errors use `Exception`. Error responses are not cached.
  Limit: Yomi omits internal traces and retains HTTP 502 for invalid upstream pages. (`src/lib/openapi.js`, `src/server.js`)

## Sources reviewed

Research inputs for the direction above (inspiration, not copying):

- **Local API** - [release contract checks](release-checks.md), ETag/304, rate limits and error handling.
- **Fribb anime-lists** - broad MAL/AniDB/AniList/Kitsu/TVDB/TMDB/IMDb mappings: <https://github.com/Fribb/anime-lists>
- **anime-offline-database** - aggregate metadata and versioned exports: <https://github.com/manami-project/anime-offline-database>
- **ARM / Hato / shinkrodb** - community ID-mapping and correction patterns (no stable public link recorded here)
- **Anime Kitsu** - catalog, ID-prefix and resume behavior: <https://github.com/TheBeastLT/stremio-kitsu-anime>
- **AIOStreams** - addon install UX and metadata expectations: <https://github.com/Viren070/AIOStreams>
- **Stremio addon protocol** - <https://github.com/Stremio/stremio-addon-sdk>
- **AniBridge** - episode mappings: <https://github.com/anibridge/anibridge-mappings>
- **Otaku-Mappings** - cross-source gap filling: <https://github.com/Goldenfreddy0703/Otaku-Mappings>
- **Yuna relations** - cross-source ID relations: <https://relations.yuna.moe>
- **Kitsu** - catalog data: <https://kitsu.app>; **AniList** - catalog and ID lookups: <https://anilist.co>; **FanArt.tv** - clearlogos: <https://fanart.tv>

## Release checks

1. Run `npm test` and keep the README compatibility matrix current as routes are added.
2. Check a configured manifest in AIOStreams, including genre selection, pagination and episode resume.
3. Check live provider coverage with a long-running series and a movie, including artwork fallback.
4. Run the [live API and catalog checks](release-checks.md#running-instance) against a local deployment.

## Notes

- Do not claim Bypassarr/other-project speed numbers here; keep performance claims measured.
- Keep README English-only and credit upstream sources (MAL/Jikan ecosystem, AN0NCER/kagami-api seed, anime-kitsu reference, Kitsu/AniList/AniBridge/Lumiere/fanart data sources as applicable).
- Before publishing images/pushing releases, get explicit user confirmation.
