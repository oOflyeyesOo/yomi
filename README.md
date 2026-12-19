# Yomi

![Yomi banner: a black cat at a laptop between a server rack and a phone, with anime cards travelling along a film strip](public/yomi-banner.svg)

## Anime catalogs for AIOStreams, and a Jikan-compatible API

Yomi is a small anime service you run on your own machine or server. Add its
manifest to AIOStreams for browsable catalogs and richer title pages, and use
the same instance as a Jikan v4-compatible API. One Node + SQLite container
serves both, with one data volume to back up.

It is a standalone project: familiar API access for apps that already speak
Jikan, plus Stremio-format metadata that AIOStreams, Stremio, and Nuvio can
consume. No separate addon service to install, and no MongoDB or Typesense
sidecars to look after.

### What Yomi makes possible

- **Add anime to AIOStreams.** Paste the manifest URL into AIOStreams
  (Addons → Add by URL), or open `/configure` first to choose catalogs and
  defaults. The same manifest works in Stremio or Nuvio if you connect those
  apps directly.
- **Tune the addon without an account.** Selected catalogs, an SFW filter,
  title language, page size, and ID preference travel in the manifest URL.
  Nothing is stored on the server.
- **Keep using Jikan-based tools.** Point an app that already supports Jikan at
  your Yomi `/v4` address. Yomi fetches and caches MyAnimeList data for your
  instance instead of making every tool use a shared endpoint.
- **Open richer title pages.** Alongside the title and artwork, pages can show
  a synopsis, genres, year, cast, trailer, episode list, links, and episode
  titles with air dates and thumbnails. IMDb references and a logo appear when
  matching information is available.
- **Connect IDs from different places.** A title may be known by a MAL, Kitsu,
  AniList, AniDB, or IMDb ID, with TVDB and TMDB resolved through local
  indexes. Yomi's crosswalks help the addon recognize when those IDs refer to
  the same anime, and it keeps an ambiguous ID ambiguous instead of guessing.
- **Keep matching data on your own volume.** Nightly refreshes update ID links,
  episode mappings, catalog snapshots, and a local title index. They help
  avoid repeating the same discovery work, while uncached anime details and
  initial downloads still rely on internet access.
- **Keep the setup in your hands.** One Node + SQLite container serves both
  experiences, with one persistent data volume to back up and manage.

### One service, two ways in

The addon manifest is at `/manifest.json` (or `/<token>/manifest.json` for a
saved configuration), with `/configure`, `/catalog/...` and `/meta/...` behind
it. The Jikan-compatible API lives under `/v4`, and `/v4/openapi.json`
describes the routes it serves. Both use one process, one port, and the same
persistent data folder.

**Jump to:** [Quick start](#quick-start) · [Add to AIOStreams](#add-yomi-to-aiostreams) ·
[What the API does](#what-the-api-does) · [Jikan v4 compatibility](#jikan-v4-compatibility) · [The addon](#the-addon) ·
[Configure the addon](#configure-the-addon) · [How Yomi compares](#how-yomi-compares) ·
[Settings](#settings) · [Mapping lookups and monitoring](docs/operations.md) · [Reference](#reference)

## Quick start

The quickest way to try Yomi is with Docker. This starts the published image
and gives it a named volume for its cache and addon datasets:

```bash
docker run -d --name yomi \
  -p 3000:3000 \
  -v yomi-data:/app/data \
  ghcr.io/ooflyeyesoo/yomi-api:latest
```

Open <http://localhost:3000> to see the Yomi homepage. Keep the `yomi-data`
volume: it holds the local cache and the addon's matching data, and survives
container restarts. Back up that volume to keep your local data safe.

Prefer Docker Compose? The same setup looks like this:

```yaml
services:
  yomi:
    image: ghcr.io/ooflyeyesoo/yomi-api:latest
    ports:
      - "3000:3000"
    volumes:
      - yomi-data:/app/data
    restart: unless-stopped

volumes:
  yomi-data:
```

### Add Yomi to AIOStreams

AIOStreams accepts any Stremio-format manifest as a custom addon:

1. Open your AIOStreams configuration page.
2. Under **Addons**, choose **Add by URL** (called **Custom addon** in
   Configure Options).
3. Paste `http://<your-host>:3000/manifest.json` and choose **Save changes**.

To pick catalogs or defaults first, open `http://<your-host>:3000/configure`,
make your choices, and paste the manifest URL that page builds instead.

A `localhost` manifest only works from a self-hosted AIOStreams on the same
machine; a public AIOStreams instance needs a Yomi address it can reach. To
connect an app directly instead, use the same manifest in Stremio (Add-ons →
Install from URL) or Nuvio.

## What the API does

Yomi's `/v4` routes follow the Jikan v4 shape, so existing clients can use
familiar requests for anime search and details. For example:

```bash
# Search by title
curl -s "http://localhost:3000/v4/anime?q=frieren"

# Get a full record, including the details available for this anime
curl -s http://localhost:3000/v4/anime/1/full
```

The API also covers pictures, characters, seasons, schedules, top lists,
genres, and recommendations. The result is a practical local source for an
app, script, or media setup that already knows how to talk to Jikan. Yomi is
not a new anime database you have to fill in by hand: it reads from
MyAnimeList and builds up its local cache as requests come in. The served
routes are listed in `/v4/openapi.json`.

### Jikan v4 compatibility

Yomi implements the Jikan v4 routes below on top of MyAnimeList pages.
`/v4/openapi.json` lists the routes the running server registers. For a
conditional GET, send the previous `ETag` in `If-None-Match`. A `304`
means you can reuse the response body you already have.

Use HTTP status codes when handling errors. Yomi uses Jikan-style
`{status, type, message, error}` responses, but exception names and
validation details can differ. A `429` includes `Retry-After` in seconds.
Yomi can return `502` for invalid upstream pages and omits internal traces
from server errors.

| Surface | Status | Notes |
| --- | --- | --- |
| `/v4`, `/v4/openapi.json` | Yomi-specific | Service descriptor; OpenAPI 3 document generated from the live router |
| `/v4/mappings/:kind/:value` | Yomi extension | Resolve `mal`, `kitsu`, `anilist`, `anidb`, `imdb` (`tt`), `tvdb`, `tmdb`, `simkl` and `animeplanet` IDs to `{data: {malId, kitsuId, provenance, ambiguous, candidates}}`. Invalid IDs return 400, unknown mappings 404, ambiguous matches 409. Simkl/Anime-Planet need `local-mappings.json`. |
| `/anime` | Supported | `q` (3-255 chars), `page`, `limit` <= 50, `letter`, `type`, `status`, `rating`, `score`, `min_score`, `max_score`, `genres`, `genres_exclude`, `producer(s)`, `start_date`, `end_date`, `order_by`, `sort`, `sfw`. `order_by` is limited to fields MAL can sort: `mal_id`, `scored_by`, `rank`, `popularity` and `favorites` are rejected with 400. `unapproved` is unsupported. |
| `/anime/:id` and subresources | Supported | `/full`, `/characters`, `/episodes`, `/episodes/:episode`, `/pictures`, `/news`, `/statistics`, `/videos`, `/videos/episodes`, `/moreinfo`, `/relations`, `/themes`, `/external`, `/streaming`. The short form omits relations/themes/external/streaming, as in Jikan. |
| `/anime/:id/recommendations` | Supported | Per-title user recommendations from MAL; returns `data` only, with no pagination parameters. |
| `/characters/:id` and subresources | Supported | `/full`, `/anime`, `/manga`, `/voices`, `/pictures` |
| `/genres/anime` | Supported | `filter` is one of `genres`, `themes`, `demographics`, `explicit_genres` |
| `/producers`, `/producers/:id` | Supported | Studio list and record |
| `/producers/:id/full`, `/anime`, `/similar` | Yomi extension | Not part of Jikan v4 |
| `/seasons`, `/seasons/now`, `/seasons/upcoming`, `/seasons/:year/:season` | Supported | `page`, `limit` <= 25, `filter`, `sfw`, `continuing`; continuing titles are excluded unless `continuing=true`; year 1917-2100; `unapproved` is unsupported |
| `/schedules`, `/schedules/:filter` | Supported with limits | Day filter (`monday`...`sunday`, `other`, `unknown`), `sfw`, tri-state `kids`, `page`, `limit` <= 25. `broadcast.time` is always `null`: MAL's schedule page does not expose air times. `unapproved` is unsupported. |
| `/top/anime` | Supported with limits | `page`, `limit` <= 25, `type`, `filter`, `sfw`, `rating`. Rating filters and combined type/filter requests use MAL search and may omit global rank. `filter=favorite` cannot be combined with `sfw`, `rating` or `type`. |
| `/top/characters`, `/top/people` | Supported | `page`, `limit` <= 25 |
| `/recommendations/anime` | Supported | Recent recommendations; MAL serves 100 per page and there is no `limit` parameter |
| `/random/anime` | Limited | Draws from the current season list, not the whole anime database; `sfw` filters adult entries; `unapproved` is unsupported |
| `/manga*`, `/people*`, `/clubs*`, `/watch*`, `/reviews*`, `/top/manga`, `/top/reviews`, `/genres/manga`, `/recommendations/manga`, `/random/{manga,characters,people}` | Not implemented | Jikan families with no Yomi scraper yet |

### A cache that helps when upstream is slow

The first request for a particular item may need to fetch it from
MyAnimeList. Yomi stores the result in SQLite so later requests can be served
from your own disk. If a cached item is due for an update, Yomi can return the
saved copy while refreshing it in the background. If that refresh fails, it
keeps serving the last good copy.

That is useful when an upstream service is slow or temporarily unavailable—but
it is not a promise that every title is already stored. A title Yomi has never
seen, or a cache that has aged beyond its grace period, may still need a live
upstream request.

### Studio discovery

Yomi also covers studios (producers). The routes are:

- `GET /v4/producers` - the MyAnimeList studio list with pagination, plus a
  studio catalog when you pass any of `order_by`, `sort`, `founded_from`,
  `founded_to`, `adult`, `sfw`, or `role`. The catalog includes companies with
  at least `INDEX_MIN_TITLES` titles (10 by default) and lists studios only
  unless `role=all`.
- `GET /v4/producers/:id` and `GET /v4/producers/:id/full` - a studio record and
  a richer page with stats, genres, years, and top titles.
- `GET /v4/producers/:id/anime` - the studio's titles with filters.
- `GET /v4/producers/:id/similar` - studios with a similar genre mix.

A background indexer walks studio pages one at a time so the catalog fills in
without blocking requests. It is on by default, starts a few seconds after boot,
pauses 2 seconds between MyAnimeList requests (`INDEX_DELAY_MS`), and rebuilds
its queue every 6 hours (`INDEX_CYCLE_MS`). Set `INDEXER_ENABLED=false` to turn
the crawl off.

## The addon

Yomi includes its own Stremio-format addon. Point AIOStreams, Stremio, or Nuvio
at the manifest from the same host and port as the API; there is no second
anime service to configure or keep running. The addon offers catalog browsing,
search, a title page for anime and movies, and a configure page for its
settings.

### Catalogs for different kinds of browsing

| Looking for… | Yomi offers… |
| --- | --- |
| What's airing now | **Top Airing**, based on the current MAL season and including continuing shows |
| Popular or highly rated picks | **Most Popular** and **Highest Rated** |
| Films | **Top Movies** |
| Something specific | **Anime Search**, plus **Series Search** and **Movie Search** |
| What's catching on or coming soon | **Yomi Trending**, **Yomi Upcoming**, and **AniList Trending** / **AniList Most Popular** |
| Shorter or special releases | **Yomi OVAs** and **Yomi Specials** |
| Continue browsing from recent activity | **Last videos**, a resume-style catalog based on the IDs Stremio provides |
| Discovery rows | **Seasonal** (year/season), **Airing Today**, **Studio**, **Hidden Gems**, and **Random** |

Several Yomi catalogs also accept a genre filter, with a curated genre list in
the manifest so clients can render a picker. The exact rows shown depend on the
catalog and on the data returned by its source. `skip` is treated as an item
offset, so catalogs from providers with different page sizes (Yomi, AniList,
Kitsu) stay consistent across pages.

Airing Today follows the current UTC weekday through Yomi's schedule route.
Random walks Top Anime pages with a day-seeded start, so the first page changes
per day while later pages remain consistent. With SFW enabled it shuffles
four score-ranked search pages each day (up to 100 titles). When a search cannot
answer - a very short term or a failed first page - the addon can fall back to
its local title index, but never when the SFW filter is on.

### Configure the addon

Open `/configure` (linked from the homepage) to choose which catalogs appear
and set defaults for the manifest. The available settings are:

- **Catalogs** - which catalog rows AIOStreams shows for Yomi.
- **Hide adult titles (SFW)** - applies the SFW filter to catalogs and search.
- **Title language** - English, Romaji, or Japanese.
- **Items per page** - 10, 20, or 25.
- **ID preference** - MAL, Kitsu, or AniList.

The page builds a manifest URL shaped like `/<token>/manifest.json`, where the
token is `y1-` followed by base64url-encoded JSON. The same token can be
appended to the addon paths (`/<token>/catalog/...`, `/<token>/meta/...`) and
`/<token>/configure` reopens the page with the saved choices.

The token holds no secrets: it is readable, editable, and shareable by design,
and Yomi validates it strictly rather than trusting it. Settings live only in
the URL - no account, no secret, nothing stored on the server. Keep the URL to
keep the configuration. Invalid tokens return HTTP 400 on the manifest,
catalog and metadata routes. Reopen the configuration page to rebuild a broken link.

### One title, several ID systems

Anime services do not all identify the same show the same way. One library
might hold a Kitsu ID, while another app starts with a MAL ID. Yomi accepts
`mal:`, `kitsu:`, `anilist:`, and `anidb:` IDs, plus IMDb `tt` IDs and
`tvdb:`/`tmdb:` IDs where local indexes can resolve them, and uses crosswalk
data to find the corresponding MyAnimeList record when a match is available.
For `simkl:` and `animeplanet:` IDs, supply your own verified matches in
[`local-mappings.json`](docs/operations.md#troubleshooting-a-missing-title-in-aiostreams).
Use `/v4/mappings/{kind}/{value}` to inspect the match and its source.

For example, a Stremio request can arrive as `kitsu:123`; Yomi can resolve it
to the matching MAL record, use that record for the details, and keep the
requested ID on the returned title. The crosswalk connects the records - it
does not guarantee that every title in every catalog has a known match.

Not every match is equally certain, and Yomi tries to be explicit about that:

- A hit in the local Fribb/Otaku-Mappings crosswalk (with hand edits) is
  treated as authoritative.
- Kitsu mappings, AniList lookups, Yuna relations, and the AniBridge
  TVDB/TMDB show index are best-effort fallbacks used only when the crosswalk
  has no answer.
- An IMDb ID gap can be filled by a local Lumiere-style index, but only on an
  exact normalized title match, guarded by title type and year. A near miss or
  several equally good candidates are left blank.
- When one broader ID belongs to several MAL entries, Yomi keeps the
  candidates and returns no single match rather than choosing one at random.

The ID preference in the configure page only remaps a preview to `kitsu:` or
`anilist:` when the crosswalk has one unique, agreeing target; otherwise the
`mal:` ID is left untouched.

### Episode lists and enrichment

For series, Yomi can provide episode entries from Kitsu when it can identify a
matching Kitsu record, including episode titles, air dates, thumbnails,
synopses, and runtimes. Otherwise it builds a basic episode list from the
MyAnimeList episode count. For movies, an episode list is not applicable.

When mapping data is available, Yomi can also attach an IMDb title ID and map
an episode to its IMDb season and episode numbers through AniBridge ranges.
That helps services agree on which episode is meant even when their numbering
systems differ. For IMDb-shaped titles, video IDs use `tt:season:episode` so
stream and resume matching line up. It depends on a match being present; it is
enrichment, not a guarantee for every series. A partial Kitsu list is merged
with synthesized episodes rather than hiding the ones Kitsu did not cover.

The optional enrichments are off unless their data or key is available:

- A logo is added only when a TVDB ID is known and `FANART_APIKEY` is set.
- An IMDb ID gap can be filled from a local Lumiere-style index only when
  `LUMIERE_API_BASE` is set.

Upstream answers are cached with a time limit and a size bound, and
concurrent lookups for the same title share one request. Failed lookups are
retried after a short delay instead of being remembered until restart.

### Artwork and title details

Yomi builds Stremio pages from the anime details it fetches, including the
poster, description, genres, year, background, runtime, cast, trailer,
aliases, status, and links to IMDb, MyAnimeList, AniList, Kitsu, official
sites, and streaming services. Cast uses voice actors when available (English
dub first, then Japanese), with character names as the fallback. Ratings come
from the anime source data. For backgrounds, Yomi tries an AniList banner
matched by MAL ID, then a trailer still, then the poster.

A missing logo or episode match does not prevent the main anime details from
being shown. The addon is designed to add useful context where sources line up,
not to hide a title when an optional enrichment is missing.

### Metadata only

The addon declares only the `catalog` and `meta` resources; it does not serve
streams or subtitles. Subtitles are left to a dedicated add-on such as
BttrSubs. Episode entries are metadata rather than playable links.

### Local datasets and refreshes

Yomi refreshes its addon datasets when they are missing or stale at startup,
then checks again about once a day. The refresh brings together:

- **Fribb anime-lists** crosswalk data as the main set of title links, with
  pinned dataset revisions.
- **Otaku-Mappings** to fill gaps in those cross-source links, plus optional
  hand edits in `crosswalk-edits.json`.
- **AniBridge** episode mappings for season/episode matching, along with a
  reverse TVDB/TMDB show-ownership index.
- Selected **Kitsu catalog snapshots** for trending, upcoming, OVA, and special
  browsing.
- A local **title/alias index** built from those snapshots and from titles seen
  at runtime, used as the search fallback.

The downloaded files live beside Yomi's database by default, on the same
volume shown in Quick start. Writes are atomic, and if a refresh step fails it
keeps the previous good dataset where possible. `/health` reports the dataset
timestamp and addon dataset state. This reduces repeated lookups, but does
not make the whole service offline: new anime details and some optional
metadata still come from external sources.

## How Yomi compares

There is no single right way to get anime data. The difference is mostly about
who runs the service and how many pieces you want to manage:

- **Hosted Jikan API:** easiest to start because someone else runs it, but
  that provider controls its availability and usage limits. With Yomi, you run
  the endpoint and keep a local cache; you also maintain the container, and
  uncached data still needs internet access.
- **Separate anime-kitsu / anime-meta components:** running addons or services
  separately means more pieces to configure and look after. Yomi folds its
  Stremio addon into the Yomi service, sharing the image, port, and data volume.

Yomi's tradeoff is straightforward: more control and a combined API-plus-addon
setup in exchange for looking after one self-hosted service. It is a fit if you
want to own the endpoint and local cache; a hosted API may suit you better if
you do not want to run a server at all.

## Try both sides

The homepage at <http://localhost:3000> puts both entries side by side.

- **AIOStreams addon:** copy `http://localhost:3000/manifest.json` (the
  homepage Copy button fills in this instance's address) and add it in
  AIOStreams under **Addons → Add by URL** (Custom addon). The same manifest
  works directly in Stremio or Nuvio. Use `/configure` if you want a custom
  catalog selection or defaults. The addon runs on the same host and calls
  Yomi's own `/v4` API behind the scenes.
- **API:** open <http://localhost:3000/v4/anime/5114> (Fullmetal Alchemist:
  Brotherhood) to see the Jikan v4 shape, or check from a shell with
  `curl -s http://localhost:3000/v4/anime/5114`.

Check service status with `curl -s http://localhost:3000/health`.

## Settings

Defaults are enough for most installations. These are the settings you may
want to change:

| Setting | Default | When to change it |
| --- | --- | --- |
| `PORT` | `3000` | If Yomi should listen on a different container port |
| `DB_PATH` | `/app/data/cache.db` in Docker | If the cache database should live somewhere else |
| `CACHE_TTL_MS` | `604800000` (7 days) | How long a cached item stays fresh before it is refreshed |
| `CACHE_STALE_GRACE_MS` | `3600000` (1 hour) | How long a stale copy is still served while a refresh runs or fails |
| `CACHE_PRUNE_INTERVAL_MS` | `21600000` (6 hours) | How often cache rows past the stale window are pruned; `0` disables the prune |
| `DB_BUSY_TIMEOUT_MS` | `5000` | How long SQLite waits for a competing writer before returning busy |
| `ADMIN_TOKEN` | *(not set)* | Set a private token to enable the admin endpoints and protect `/metrics` |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | If a browser-based app on another site needs API access |
| `STRICT_ORIGIN` | `false` | Set to `true` to reject API requests that send no `Origin` header |
| `RATE_LIMIT_PER_MIN` | `180` | Per-IP request budget reported in `X-RateLimit-*` headers; `0` turns the headers off |
| `RATE_LIMIT_ENFORCE` | `false` | Set to `true` to return HTTP 429 when the budget is exceeded |
| `RATE_LIMIT_MAX_BUCKETS` | `5000` | Cap on in-memory per-IP buckets; least-recently-used ones are evicted |
| `TRUST_PROXY` | `false` | Set to `true` only behind a proxy you control, so `X-Forwarded-For` sets the client address |
| `REQUEST_LOG` | `false` | Set to `true` for JSON request log lines (no query strings or client addresses) |
| `METRICS_ENABLED` | `false` | Set to `true` to serve Prometheus-style `/metrics` |
| `YOMI_BASE_URL` | `http://127.0.0.1:<PORT>/v4` | Override the `/v4` base the addon calls, for example behind a reverse proxy |
| `YOMI_PUBLIC_URL` | *(not set)* | Public origin (optionally with a path prefix) used for manifest links and assets when Yomi is behind a proxy |
| `ANIME_META_DATA_DIR` | Folder containing `DB_PATH` | If addon datasets should live in a different folder |
| `ANIME_META_REFRESH_DISABLED` | `false` | Set to `true` to pause automatic addon dataset refreshes |
| `INDEXER_ENABLED` | `true` | Set to `false` to stop the background studio crawl |
| `INDEX_DELAY_MS` | `2000` | Pause between studio requests to MyAnimeList |
| `INDEX_CYCLE_MS` | `21600000` (6 hours) | How often the studio queue is rebuilt |
| `INDEX_MIN_TITLES` | `10` | Studios with fewer titles stay out of the catalog |
| `FANART_APIKEY` | *(not set)* | Set to enable logo lookups on FanArt.tv |
| `LUMIERE_API_BASE` | *(not set)* | Set to a local LumiereDB base URL to fill missing IMDb IDs |

`YOMI_PUBLIC_URL` must be an `http` or `https` URL without credentials, a query
string, or a fragment. A path is kept, so a reverse-proxy prefix such as
`https://example.com/yomi` works. Without it, Yomi derives the origin from the
request's protocol and Host header (never from forwarded headers), so set it
when the public address differs from what the container sees.

The Docker example already stores the database and addon datasets on the same
persistent volume. For the complete configuration list, see
[configuration defaults](src/config.js).

## Run from source

For development, install Node.js 22.13 or newer (the Docker image uses Node
24), then run:

```bash
npm install
npm start
```

Yomi listens on <http://localhost:3000> by default. While working on the code,
`npm run dev` restarts the server when files change. Run the tests with:

```bash
npm test
```

## Troubleshooting

- **The page will not open:** check `docker ps` to see whether the container is
  running. If another app already uses port 3000 on your computer, change the
  left side of the port mapping to `-p 3001:3000`, then open
  <http://localhost:3001>.
- **The API says `403 Origin not allowed`:** add the browser app's exact site
  address to `ALLOWED_ORIGINS`. Separate multiple addresses with commas.
  Requests from tools such as `curl` do not normally send an Origin header.
- **A configuration link is rejected:** the `y1-` token was edited or
  truncated. Open `/configure` and build a fresh URL; an invalid token returns
  HTTP 400.
- **The manifest shows an internal host or the logo is missing:** set
  `YOMI_PUBLIC_URL` to the public address (including any proxy path prefix).
- **Addon catalogs are empty after first start:** Yomi needs internet access
  to download its initial matching datasets. Give the refresh some time, then
  check `crosswalkEntries` in `/health` for progress.
- **An ID resolves to nothing, or a title 404s:** the ID may be ambiguous in
  the source data, or the title may only be known by its MAL ID. Try the
  `mal:` form.
- **An episode list, IMDb match, or logo is missing:** these enrichments depend
  on the title being matched in the source data. A title can still have its
  regular Yomi details when an optional match is unavailable.
- **Admin endpoints return 403:** they are disabled until you set `ADMIN_TOKEN`.
  When enabled, send it as `Authorization: Bearer <token>`.
- **`/metrics` returns 401:** it uses the same `ADMIN_TOKEN`; send it too.
- **You want to start fresh:** remove the `yomi-data` volume after stopping the
  container. This also deletes the cache and downloaded addon data; Yomi will
  need to build them again.

## Reference

The README is the guided tour. For deeper details, browse the material already
in this repository:

- [CHANGELOG.md](CHANGELOG.md) - notable changes by version.
- [docs/ROADMAP.md](docs/ROADMAP.md) - planned and in-progress improvements.
- `/v4/openapi.json` on a running instance - the routes the API actually serves.
- [jikan-rest-slim/README.md](jikan-rest-slim/README.md) - the separate,
  experimental PHP-based full-Jikan track; it is not required for the Node
  Yomi service described here.
- [LICENSE](LICENSE) - MIT license text.
- [API routes](src/api/), [addon](src/addon/),
  [configuration defaults](src/config.js), and [service wiring](src/server.js).

## License

MIT. See [LICENSE](LICENSE).

## Credits

- **AN0NCER/kagami-api** - the original scrapers, cache design, and endpoint
  layout that seeded Yomi (MIT; see License above).
  <https://github.com/AN0NCER/kagami-api>
- **Jikan** - parser selectors follow the Jikan project.
  <https://github.com/jikan-me/jikan>
- **anime-meta** - standalone Stremio metadata service whose design was
  incorporated into Yomi's built-in addon. (No public repository is linked.)
- **anime-kitsu** - Stremio addon whose catalog and metadata features influenced
  Yomi's addon. <https://github.com/TheBeastLT/stremio-kitsu-anime> (checked at
  commit `1420ccb`).
- **Fribb anime-lists** - crosswalk data. <https://github.com/Fribb/anime-lists>
- **Otaku-Mappings** - gap-fill cross-source links.
  <https://github.com/Goldenfreddy0703/Otaku-Mappings>
- **AniBridge** - episode mappings. <https://github.com/anibridge/anibridge-mappings>
- **Kitsu** - selected catalog snapshots (trending, upcoming, OVA, specials).
  <https://kitsu.app>
- **AniList** - catalog rows and ID lookups. <https://anilist.co>
- **Yuna relations API** - cross-source ID relations.
  <https://relations.yuna.moe>
- **FanArt.tv** - optional clearlogos. <https://fanart.tv>
- **LumiereDB** - optional local IMDb title index for best-effort IMDb
  matching.
