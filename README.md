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

Yomi serves `/v4` locally and never falls back to public Jikan. Cache misses
can still require MyAnimeList, and artwork, episode details and personal
lists use their respective providers. A warm cache can serve some requests
during an outage. See [operations](docs/operations.md) for provider settings.

### What Yomi makes possible

- **Add anime to AIOStreams.** Paste the manifest URL into AIOStreams
  (Addons → Add by URL), or open `/configure` first to choose catalogs and
  defaults. The same manifest works in Stremio or Nuvio if you connect those
  apps directly.
- **Tune the addon without an account.** Selected catalogs, an SFW filter,
  title language, page size, and ID preference travel in the manifest URL, so
  a plain configuration stores nothing on the server. Optional linked tracking
  accounts are stored encrypted in the data volume.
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
and gives it a named volume for its cache, settings and addon datasets:

```bash
docker run -d --name yomi \
  --init --stop-timeout 15 \
  -p 3000:3000 \
  -v yomi-data:/app/data \
  ghcr.io/ooflyeyesoo/yomi:latest
```

Open <http://localhost:3000> to see the Yomi homepage. Keep the `yomi-data`
volume: it holds the local cache, the addon's matching data, stored settings,
encrypted linked-account tokens, and the key that decrypts them, and it
survives container restarts. Back up that volume to keep your local data safe.

The image runs as a non-root user (uid/gid 1000) and stops on `SIGTERM`, draining
open connections for up to 10 seconds - exactly Docker's default stop grace
period. `--init` forwards signals and reaps zombies, and `--stop-timeout 15`
leaves room for the full drain. Published images carry provenance and SBOM
attestations (visible with `docker buildx imagetools inspect`), and the publish
workflow pins every action to a commit SHA.

Prefer Docker Compose? The same setup looks like this:

```yaml
services:
  yomi:
    image: ghcr.io/ooflyeyesoo/yomi:latest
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

Use a URL reachable **from AIOStreams**. In Docker, `localhost` normally
points to the AIOStreams container. On a shared network with Yomi listening
on port 8080 under service name `yomi`, use `http://yomi:8080/manifest.json`.
Keep the full path for a configured manifest. Treat linked URLs like passwords.

Install the resulting **AIOStreams** manifest in Stremio. For direct use in
Stremio or Nuvio, use Yomi's client-reachable address instead. Set
`YOMI_PUBLIC_URL` to that address for links and assets. Playback requires a
separate stream provider that understands the selected IDs.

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
routes are listed in `/v4/openapi.json`. Paged endpoints accept `page` values
up to 500; a larger page returns 400 instead of an empty result (an endpoint
may impose a smaller limit).

### Jikan v4 compatibility

Yomi implements the Jikan v4 routes below on top of MyAnimeList pages.
`/v4/openapi.json` lists registered routes, search filters, sort options and
page limits. For a conditional GET, send the previous `ETag` in
`If-None-Match`. A `304`
means you can reuse the response body you already have.

Use HTTP status codes when handling errors. Yomi uses Jikan-style
`{status, type, message, error}` responses, but exception names and
validation details can differ. A `429` includes `Retry-After` in seconds.
Yomi can return `502` for invalid upstream pages and omits internal traces
from server errors. The two mapping extensions return `{error}` for bad
input or missing mappings and `{data}` for ambiguous matches.

| Surface | Status | Notes |
| --- | --- | --- |
| `/v4`, `/v4/openapi.json` | Yomi-specific | Service descriptor; OpenAPI 3 document generated from the live router |
| `/v4/mappings/:kind/:value` | Yomi extension | Resolve `mal`, `kitsu`, `anilist`, `anidb`, `imdb` (`tt`), `tvdb`, `tmdb`, `simkl` and `animeplanet` IDs to `{data: {malId, kitsuId, provenance, ambiguous, candidates}}`. Pass `?include=episodes` to attach AniBridge episode ranges when resolved. Invalid IDs or unknown `include` values return 400, unknown mappings 404, ambiguous matches 409. Simkl/Anime-Planet need `local-mappings.json`. |
| `/v4/anime/:id/mappings` | Yomi extension | Resolve a MAL ID together with its AniBridge episode ranges without changing Jikan `/v4/anime/:id` payloads. Invalid IDs return 400. |
| `/anime` | Supported | `q` (3-255 chars), `page`, `limit` <= 50, `letter`, `type`, `status`, `rating`, `score`, `min_score`, `max_score`, `genres`, `genres_exclude`, `producer(s)`, `start_date`, `end_date`, `order_by`, `sort`, `sfw`. `order_by` is limited to fields MAL can sort: `mal_id`, `scored_by`, `rank`, `popularity` and `favorites` are rejected with 400. `unapproved` is unsupported. |
| `/anime/:id` and subresources | Supported | `/full`, `/characters` (optional `?include=staff`), `/staff`, `/episodes`, `/episodes/:episode`, `/pictures`, `/news`, `/statistics`, `/videos`, `/videos/episodes`, `/moreinfo`, `/relations`, `/themes`, `/external`, `/streaming`. The short form omits relations/themes/external/streaming, as in Jikan. Upstream HTML responses are capped at 16 MiB and 256 nested elements. |
| `/anime/:id/forum` | Supported with limits | Recent topics. Accepts `filter=all`, `episode` or `other`. |
| `/anime/:id/reviews` | Supported with limits | Accepts `page`, `preliminary` and `spoilers`. Both flags default to false. |
| `/anime/:id/userupdates` | Supported with limits | Recent public list updates by page. Relative timestamps are approximate. When MAL shows only a next link, follow `has_next_page` because `last_visible_page` is a lower bound. |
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

Producer IDs are strict: digits only, positive, and within the safe integer
range, otherwise 400. Invalid `page`/`limit` values also return 400 - the list
and `/anime` accept `limit` up to 100, and `/similar` takes only `limit`
(default 5, max 20).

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
| Popular or highly rated picks | **Most Popular**, **Highest Rated**, **Top Completed TV Series**, and **Top Web Series (ONA)** |
| Films | **Top Movies** |
| Something specific | **Anime Search**, plus **Series Search** and **Movie Search** |
| What's catching on or coming soon | **Yomi Trending**, **Yomi Upcoming**, and **AniList Trending** / **AniList Most Popular** |
| Shorter or special releases | **Yomi OVAs** and **Yomi Specials** |
| Continue browsing from recent activity | **Last videos**, a resume-style catalog based on the IDs Stremio provides |
| Discovery rows | **Seasonal** (year/season), **Airing Today**, **Studio**, **Hidden Gems**, and **Random** |

Several Yomi catalogs also accept a genre filter (with a curated genre list in
the manifest so clients can render a picker), and **Most Popular**, **Highest
Rated**, and **Top Movies** also accept a **decade** filter (`2020s`, `2010s`,
`2000s`, `1990s`, `1980s`, `Classic`). The exact rows shown depend on the
catalog and on the data returned by its source. `skip` is treated as an item
offset, so catalogs from providers with different page sizes (Yomi, AniList,
Kitsu) stay consistent across pages.

Airing Today follows the current UTC weekday through Yomi's schedule route.
Random walks Top Anime pages with a day-seeded start, so the first page changes
per day while later pages remain consistent. With SFW enabled it shuffles
four score-ranked search pages each day (up to 100 titles).

Very short queries and empty or failed first pages can use the local title
index. When strict matches run out, it tries compact spellings, initials
such as AOT, and single typos in longer Latin titles. Results depend on the
aliases indexed so far. SFW mode disables this fallback because local
previews have no age ratings.

### Configure the addon

Open `/configure` (or use the **Addon manifest builder** directly inside
`/admin`) to choose which catalogs appear and set defaults for the manifest.
The available settings are:

- **Catalogs** - which catalog rows AIOStreams shows for Yomi (each labeled
  with its upstream source: `MAL`, `Kitsu`, `AniList`, `Stremio`, or your
  custom `MDBList`/`Trakt` lists). In `/configure`, choose **Reorder selected**
  and move rows up or down. The manifest URL includes the new order.
  Clients may also apply their own sorting.
- **Per-account lists** - pick individual lists from each connected tracking
  account (for example, `Trakt · Watching` and `MAL · Plan to Watch`) instead of
  bundling every list. **Continue Watching** shows unfinished titles with
  reported progress. **Upcoming Episodes** sorts AniList air dates in UTC.
  **Because You Watch** uses up to three watching titles from MAL, AniList
  or Simkl and ranks recommendations by overlap and votes. These rows
  are read-only and do not control the player.
- **Hide adult titles (SFW)** - applies the SFW filter to catalogs and search.
  Custom MDBList and Trakt feeds are hidden in SFW mode because their
  previews lack reliable age ratings.
- **Title language** - English, Romaji, or Japanese.
- **Items per page** - 10, 20, or 25.
- **ID preference** - MAL, Kitsu, or AniList.
- **Season grouping** - `Separate (MAL)` keeps each season as its own entry;
  `Grouped (IMDb)` collapses sibling seasons onto the unique show-level IMDb
  `tt` ID when available. Shared IDs require compatible episode ranges and
  a unique series premiere. Unresolved seasons retain separate IDs.
  Grouped shows can display episode titles, synopses, air dates, thumbnails
  and runtimes across seasons. Unmatched episodes keep numbered labels.

See [release checks](docs/release-checks.md) for the franchise examples,
grouped pagination limits and reproducible client compatibility checks.

The page builds a manifest URL shaped like `/<token>/manifest.json`, where the
token is `y1-` followed by base64url-encoded JSON. The same token can be
appended to the addon paths (`/<token>/catalog/...`, `/<token>/meta/...`) and
`/<token>/configure` reopens the page with the saved choices.

The token is readable and editable, not encrypted, and Yomi validates it
strictly rather than trusting it. For a plain configuration it holds only your
choices, so settings live in the URL and nothing is stored on the server; keep
the URL to keep the configuration. A token built for a linked account also
carries that account's opaque handle: anyone with the URL can read the
account's lists through your Yomi, so treat it as a secret and do not share
it. Disconnecting the account revokes it. Invalid tokens return HTTP 400 on
the manifest, catalog and metadata routes. Reopen the configuration page to
rebuild a broken link.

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

For ongoing series with an unknown episode count, the addon checks the
first and last episode pages of Yomi's local API. This keeps blank future
entries from extending the list. Standalone season-zero entries stay visible
as separate titles in grouped catalogs.

For grouped seasons, Yomi sends the public IMDb show ID to Cinemeta and
TVmaze to fill gaps. Separate seasons can also use Cinemeta when the local
crosswalk confirms the show. For runs of at least 100 episodes, TVmaze can
supply missing artwork and runtimes on unique regular broadcast dates.
Double broadcasts require a unique matching title for Cinemeta details.
These lookups preserve playable IDs and existing Kitsu details. Set
`CINEMETA_EPISODES=false` to disable both, or `TVMAZE_EPISODES=false`
to disable only TVmaze.

When a long-running show's episode guide is incomplete, each request can
repair up to four additional 100-episode pages from the local API within a
shared two-second budget. Later requests can reuse verified interior pages
for 30 minutes and continue filling gaps. Missing or conflicting details may
remain blank.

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
timestamp, addon dataset state, database mode, provider availability and
settings-key status. This reduces repeated lookups, but does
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
| `DB_PATH` | `/app/data/cache.db` in Docker | If the database should live somewhere else. It also holds stored settings and encrypted linked accounts, so keep it backed up |
| `CACHE_TTL_MS` | `604800000` (7 days) | How long a cached item stays fresh before it is refreshed |
| `CACHE_STALE_GRACE_MS` | `3600000` (1 hour) | How long a stale copy is still served while a refresh runs or fails |
| `CACHE_PRUNE_INTERVAL_MS` | `21600000` (6 hours) | How often cache rows past the stale window are pruned; `0` disables the prune |
| `DB_BUSY_TIMEOUT_MS` | `5000` | How long SQLite waits for a competing writer before returning busy |
| `ADMIN_TOKEN` | *(not set)* | Private token for the admin console API, the cache/stats routes and `/metrics`; unset disables them (settings/refresh API and `/metrics` answer 401, the older admin routes 403) |
| `YOMI_SECRET_KEY` | *(not set)* | 32-byte key (64 hex characters or base64) that encrypts stored settings and linked-account tokens; unset generates a `0600` `secret.key` in the data directory on first write. Keep it with your backups - without it those values cannot be decrypted |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | Comma-separated exact browser origins (`scheme://host[:port]`, no path) allowed to send an `Origin` header. Add your deployment origin for admin writes from a non-local address; `localhost` and `127.0.0.1` are always allowed |
| `STRICT_ORIGIN` | `false` | Set to `true` to reject API requests that send no `Origin` header |
| `RATE_LIMIT_PER_MIN` | `180` | Per-IP request budget reported in `X-RateLimit-*` headers; `0` turns the headers off |
| `RATE_LIMIT_BURST` | `120` | Extra requests in a client's first window only (startup bursts); `0` disables the allowance |
| `RATE_LIMIT_ENFORCE` | `true` | Returns HTTP 429 when the budget is exceeded; set to `false` for report-only `X-RateLimit-*` headers |
| `RATE_LIMIT_MAX_BUCKETS` | `5000` | Cap on in-memory per-IP buckets; least-recently-used ones are evicted |
| `TRUST_PROXY` | `false` | Set to `true` only behind a proxy you control, so `X-Forwarded-For` sets the client address |
| `TRUST_PROXY_HOPS` | `1` | Proxy hops trusted in `X-Forwarded-For`, read from the right; `0` ignores the header. Applies when `TRUST_PROXY=true`, and the proxy must set or overwrite the header |
| `REQUEST_LOG` | `false` | Set to `true` for JSON request log lines (route templates only - no token, handle, query or client-address values) |
| `METRICS_ENABLED` | `false` | Set to `true` to serve Prometheus-style `/metrics` |
| `YOMI_BASE_URL` | `http://127.0.0.1:<PORT>/v4` | Override the `/v4` base the addon calls, for example behind a reverse proxy |
| `YOMI_PUBLIC_URL` | *(not set)* | Public origin (optionally with a path prefix) used for manifest links, assets and linked-account manifest URLs; set it whenever clients use a non-loopback address or a proxy |
| `ANIME_META_DATA_DIR` | Folder containing `DB_PATH` | If addon datasets should live in a different folder |
| `ANIME_META_REFRESH_DISABLED` | `false` | Set to `true` to pause automatic addon dataset refreshes |
| `LAST_VIDEOS_DEADLINE_MS` | `4000` | Time budget for one Last Videos catalog request (50-15000 ms); the page returns the rows resolved so far |
| `LAST_VIDEOS_MAX_SCAN` | `30` | Maximum library IDs scanned per Last Videos page (1-100); deep pages can be partial |
| `ACCOUNT_CATALOG_DEADLINE_MS` | `7000` | Total budget for a linked-account catalog request (50–15000 ms), including list retrieval and enrichment. SFW mode drops rows with unverified ratings. |
| `INDEXER_ENABLED` | `true` | Set to `false` to stop the background studio crawl |
| `INDEX_DELAY_MS` | `2000` | Pause between studio requests to MyAnimeList |
| `INDEX_CYCLE_MS` | `21600000` (6 hours) | How often the studio queue is rebuilt |
| `INDEX_MIN_TITLES` | `10` | Studios with fewer titles stay out of the catalog |
| `ANILIST_BANNER_TIMEOUT_MS` | `1000` | Time budget for optional AniList landscape artwork (50–1000 ms) |
| `KITSU_EPISODE_DEADLINE_MS` | `5000` | Total time budget for fetching one Kitsu episode list |
| `KITSU_EPISODE_CONCURRENCY` | `4` | Concurrent Kitsu episode page requests per list (1–8) |
| `KITSU_EPISODE_MAX_PAGES` | `250` | Maximum number of 20-episode pages fetched per Kitsu list |
| `CINEMETA_EPISODES` | `true` | Enable episode metadata from Cinemeta and the optional TVmaze supplement. Also enables Stremio Metahub poster URLs for IMDb account cards without artwork |
| `CINEMETA_TIMEOUT_MS` | `2000` | Cinemeta request timeout, bounded to 100–5000 ms |
| `TVMAZE_EPISODES` | `true` | Add runtimes and images for grouped episodes and separate runs of 100+ episodes, with a 2500 ms timeout |
| `FANART_APIKEY` | *(not set)* | Set to enable logo lookups on FanArt.tv |
| `TMDB_TOKEN` | *(not set)* | Optional TMDB bearer token for backdrop artwork fallbacks |
| `TVDB_APIKEY` | *(not set)* | Optional TheTVDB API key for poster artwork fallbacks |
| `RPDB_APIKEY` | *(not set)* | Optional RatingPosterDB key for poster ratings overlays |
| `TOPPOSTERS_APIKEY` | *(not set)* | Optional Top Posters key for poster ratings overlays |
| `POSTER_URL_TEMPLATE` | *(not set)* | Custom poster URL template (e.g. Pictorium, Posters+, RPDB) |
| `LUMIERE_API_BASE` | *(not set)* | Set to a local LumiereDB base URL to fill missing IMDb IDs |

`YOMI_PUBLIC_URL` must be an `http` or `https` URL without credentials, a query
string, or a fragment. A path is kept, so a reverse-proxy prefix such as
`https://example.com/yomi` works. Without it, Yomi derives the origin from the
request's protocol and Host header (never from forwarded headers), so set it
when the public address differs from what the container sees.

The same origin is used for linked-account manifest URLs (a stored
`yomi:publicUrl` setting wins over `YOMI_PUBLIC_URL`); without either, the
copied URL falls back to `http://127.0.0.1:<PORT>`.

The Docker example already stores the database and addon datasets on the same
persistent volume. For the complete configuration list, see
[configuration defaults](src/config.js).

### Settings and admin console

`/admin` is the unified control center for Yomi:

- **Overview strip** - live storage mode (`sqlite` / `memory`), dataset count,
  ready providers, and connected accounts.
- **Unified provider cards** - connect **AniList**, **Trakt**, **Simkl (AUTH
  V2)**, **MyAnimeList (OAuth 2.0 + PKCE with automatic `/callback`)**, or
  **Kitsu (public username, no password)**, manage encrypted keys inline with
  plain-English required/optional notes, and copy individual or combined
  manifest URLs.
- **Addon manifest builder** - pick catalogs (with upstream source badges),
  select individual connected-account lists, toggle **SFW**, **Title
  language**, **Items per page**, **ID preference**, and **Season grouping**,
  and copy a ready-to-paste `y1-` manifest URL (uses `yomi:publicUrl` /
  `YOMI_PUBLIC_URL` when configured, and warns if custom external lists are
  selected with **SFW** enabled).
- **Custom external lists** - turn any HTTPS **MDBList** or public **Trakt**
  list URL into a Yomi catalog row (`POST /api/custom-lists/list`,
  `PUT /api/custom-lists`).
- **Local ID overrides** - manage `local-mappings.json` for manual Simkl or
  Anime-Planet → MAL overrides directly from the browser (applies immediately
  with no restart).
- **Instance tools** - trigger a manual **Dataset refresh** (with live
  `/health` status polling while running), inspect/prune/clear
  the **SQLite cache** (without touching settings or linked accounts), test ID
  resolution via the **ID lookup tester** (`/v4/mappings/:kind/:value?include=episodes`,
  labeling `409` as ambiguous), preview live catalog rows dynamically across
  all catalogs with optional **search**, **decade**, and **SFW** filters, and
  inspect `/health` diagnostics.

Behind a `/yomi` prefix, open `/yomi/admin`; its API calls keep the prefix, so
they only reach Yomi through a proxy that strips it. The page sets
`Referrer-Policy: no-referrer`, asks for `ADMIN_TOKEN`, keeps it in the tab's
`sessionStorage` only, and sends it as an `X-Admin-Token` header - never as a
cookie or in the URL.

The console's POST, PUT and DELETE calls carry the browser's `Origin` header
even when they target the same host. To use `/admin` from a non-local address
(a LAN IP or a proxy host), add that exact origin - scheme, host and port, with
no path - to `ALLOWED_ORIGINS`. Behind a proxy, list the public origin the
browser shows, not the internal upstream. `localhost` and `127.0.0.1` are
always allowed.

The same actions are available as a token-guarded JSON API:

| Endpoint | Result |
| --- | --- |
| `GET /api/settings` | `{data: [{name, set, source}]}` - names, whether a value is stored, and where it comes from; never the values |
| `POST /api/settings/list` | Same response as `GET /api/settings`; the console uses it so the browser sends an `Origin` under strict-origin checks |
| `PUT /api/settings/:name` | Stores `{"value": "..."}` and returns `{data: {name, set: true}}`; the stored value overrides the environment |
| `DELETE /api/settings/:name` | Returns `{data: {name, set: false}}`; the environment default applies again |
| `POST /api/refresh` | `202` with `{data: {started: true}}`, or `{data: {started: false}}` when a refresh is already running |
| `POST /api/accounts/combined-manifest-url` | Builds one `y1-` manifest URL carrying all currently linked accounts |
| `POST /api/custom-lists/list`, `PUT /api/custom-lists` | Read or replace custom HTTPS MDBList / public Trakt list definitions |
| `POST /api/local-mappings/list`, `PUT /api/local-mappings` | Read or replace manual Simkl / Anime-Planet → MAL overrides (hot-reloaded) |

The store holds provider API keys, OAuth client credentials and a few service
settings (for example `fanart:apiKey`, `tmdb:token` or `yomi:publicUrl`).
Values are encrypted with `YOMI_SECRET_KEY` (or the generated `secret.key`) and are
write-only: no endpoint returns them. A manual refresh swaps the rebuilt
datasets into the running process; `ANIME_META_REFRESH_DISABLED` only stops the
automatic daily refresh. `/health` reports `db` (`{mode, fallback}`),
`providers` (`fanart`, `lumiere`, `tmdb` and `tvdb` as configured booleans -
never keys) and `settings` (`{persistent, key}`, where `key` is `env`, `file` or
`unavailable`). Settings writes return `503` when storage is not persistent (the
database fell back to memory) or when stored values cannot be decrypted with the
current key (restore the original key, or delete stored settings). Back up the
data volume: it holds the cache, the settings key and encrypted linked-account
tokens; a restored backup needs the original key to decrypt them. If `DB_PATH`
or `ANIME_META_DATA_DIR` points outside that volume, back it up too, and keep
`YOMI_SECRET_KEY` with the backup if you set it.

### Linked tracking accounts

The console can link an AniList, Trakt, Simkl, MyAnimeList or Kitsu account;
the manifest URL it copies for one adds Watching, Plan to Watch, Completed,
On Hold and Dropped catalogs.

- **Setup:** set `ADMIN_TOKEN`, provide the provider's app credentials, and
  keep the database on disk. Credentials come from the settings store with an
  environment fallback: `anilist:clientId`/`anilist:clientSecret`
  (`ANILIST_CLIENT_ID`/`ANILIST_CLIENT_SECRET`), `trakt:clientId`
  (`TRAKT_CLIENT_ID`) with optional `trakt:clientSecret`/`trakt:redirectUri`
  (`TRAKT_CLIENT_SECRET`/`TRAKT_REDIRECT_URI`), `simkl:clientId`
  (`SIMKL_CLIENT_ID`), or `mal:clientId` (`MAL_CLIENT_ID`) with optional
  `mal:clientSecret`/`mal:redirectUri` (`MAL_CLIENT_SECRET`/`MAL_REDIRECT_URI`).
  Kitsu needs no credentials (public username/slug only — no password stored).
  Linking answers 503 when Yomi runs on its in-memory fallback.
- **AniList** uses an authorization code: approve the app, then paste the code
  from AniList's pin page into the console. Yomi reads lists and progress
  without changing watch history. AniList issues no refresh token.
- **Trakt** uses the device flow (open the verification page, enter the code).
  Its token endpoint requires a redirect URI matching your registered Trakt
  app: set `trakt:redirectUri` (or `TRAKT_REDIRECT_URI`); the default is
  `urn:ietf:wg:oauth:2.0:oob`. The Trakt client secret is optional and
  deprecated - Yomi sends one only if it is stored. Trakt renews an expired
  or rejected access token from its stored refresh token.
- **Simkl** uses Simkl's **AUTH V2** device/PIN flow (`POST /oauth2/device` and
  `/oauth2/token`, read-only `media:read` scope). Refresh tokens are stored
  encrypted and renewed automatically.
- **MyAnimeList** uses OAuth 2.0 with PKCE (`plain`): approve access, then
  paste the `code` query parameter from your registered redirect URL. Access
  and refresh tokens are stored encrypted and renewed automatically.
- **Kitsu** links by public username or profile slug only (read-only public
  anime lists; no password is ever requested or stored).
- **The copied manifest URL is a capability** for the account's lists: keep it
  private. Disconnecting deletes the local tokens and revokes the URL; revoke
  Yomi at the provider too to invalidate the tokens themselves.
- **SFW is strict here:** with the SFW filter on, an explicitly Rx-rated title
  is dropped, and so is any row whose rating cannot be verified - non-MAL IDs,
  failed title lookups, or rows past the deadline. `ACCOUNT_CATALOG_DEADLINE_MS`
  (default 7000, range 50-15000) bounds the whole request, including the
  provider list call.
- Concurrent Trakt Watching, Completed and Continue Watching rows share one
  in-flight read. Yomi retries a dropped connection once within the same
  deadline. A failed list read can return an empty catalog with an
  `X-Yomi-List` header of `timeout`, `unavailable` or `rate-limited`.
  These responses remain private and are never cached.
- **Limits:** a restart forgets an unfinished link, and AniList tokens need a
  re-link when they expire or are revoked (Trakt, Simkl and MyAnimeList refresh
  automatically). Set
  `YOMI_PUBLIC_URL` (or the `yomi:publicUrl` setting) when AIOStreams reaches
  Yomi at a non-loopback address - otherwise the copied URL points at
  127.0.0.1 and only works on the same machine.

See [running Yomi](docs/operations.md#linked-tracking-accounts) for the API,
recovery steps and log precautions.

## Run from source

For development, install Node.js 22.13 or newer (the Docker image uses Node
24). Yomi uses Node's built-in SQLite (`node:sqlite`, unflagged since 22.13),
so there is no native database module to build. Then run:

```bash
npm ci
npm start
```

Yomi listens on <http://localhost:3000> by default. While working on the code,
`npm run dev` restarts the server when files change. Run the tests with:

```bash
npm test
npm run release:check
```

Keep `compat/domutils` in the source tree for `npm ci`. With Yomi running,
use `npm run release:api -- http://127.0.0.1:3000 --catalogs` to exercise
every documented GET route and the enabled public catalogs. Substitute your
published loopback port. See [release checks](docs/release-checks.md) for
live providers, AIOStreams and Stremio acceptance tests.

## Troubleshooting

- **The page will not open:** check `docker ps` to see whether the container is
  running. If another app already uses port 3000 on your computer, change the
  left side of the port mapping to `-p 3001:3000`, then open
  <http://localhost:3001>.
- **The API says `403 Origin not allowed`:** add the browser app's exact origin
  - scheme, host and port, with no path - to `ALLOWED_ORIGINS`, separated by
  commas. This includes your own deployment origin when you use `/admin` from a
  non-local address: POST, PUT and DELETE send `Origin` even same-origin, and a
  proxy does not change what the browser sends. `localhost` and `127.0.0.1` are
  always allowed. Requests from tools such as `curl` do not normally send an
  Origin header.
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
- **Admin endpoints return 403 or 401:** with `ADMIN_TOKEN` unset they are
  disabled: `/api/stats` and the cache routes answer 403, while
  `/api/settings`, `/api/refresh` and `/metrics` answer 401. When enabled, send
  the token as `Authorization: Bearer <token>` or `X-Admin-Token`.
- **Settings or cache vanish after a restart:** the data volume is not
  writable. Yomi logs one `[db] WARNING` line and keeps running with in-memory
  storage; `/health` shows `db.mode` as `memory` with `fallback: true`. Fix the
  volume permissions (the image runs as uid/gid 1000) and restart.
- **Account linking fails:** `/api/accounts` needs `ADMIN_TOKEN`, the
  provider's client credentials, and a writable data volume - it answers 503
  when the database is in memory. An unfinished link also expires; start it
  again.
- **Linked account catalogs are empty:** the provider token expired or was
  revoked, the encryption key changed, or the manifest URL came from another
  Yomi instance. Re-link, or restore the original key.
- **You want to start fresh:** remove the `yomi-data` volume after stopping the
  container. This also deletes the cache, downloaded addon data, stored
  settings and linked accounts (their encrypted tokens); Yomi will need to
  build them again. The database is not disposable cache - if you only want to
  reclaim cache space, use the `POST /api/cache/clear` or
  `POST /api/cache/prune` admin routes instead.

## Reference

The README is the guided tour. For deeper details, browse the material already
in this repository:

- [CHANGELOG.md](CHANGELOG.md) - notable changes by version.
- [docs/ROADMAP.md](docs/ROADMAP.md) - planned and in-progress improvements.
- `/v4/openapi.json` on a running instance - the routes the API actually serves.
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
- **Cinemeta** - grouped episode details. <https://v3-cinemeta.strem.io/manifest.json>
- **TVmaze** - broadcast data and images. [TVmaze API and CC BY-SA terms](https://www.tvmaze.com/api#licensing). Yomi matches broadcasts to episodes and formats runtimes. The adapted TVmaze data remains under CC BY-SA.
- **Kitsu** - selected catalog snapshots (trending, upcoming, OVA, specials).
  <https://kitsu.app>
- **AniList** - catalog rows and ID lookups. <https://anilist.co>
- **Yuna relations API** - cross-source ID relations.
  <https://relations.yuna.moe>
- **FanArt.tv** - optional clearlogos. <https://fanart.tv>
- **LumiereDB** - optional local IMDb title index for best-effort IMDb
  matching.
