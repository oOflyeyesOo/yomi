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
  (Addons → Add by URL) for seasonal picks, popular and highly rated shows,
  movies, search, trends, and upcoming titles. The same manifest works in
  Stremio or Nuvio if you connect those apps directly.
- **Keep using Jikan-based tools.** Point an app that already supports Jikan at
  your Yomi `/v4` address. Yomi fetches and caches MyAnimeList data for your
  instance instead of making every tool use a shared endpoint.
- **Open richer title pages.** Alongside the title and artwork, pages can show
  a synopsis, genres, year, cast, trailer, and episode list. IMDb references
  and a logo appear when matching information is available.
- **Connect IDs from different places.** A title may be known by a MAL, Kitsu,
  AniList, or AniDB ID. Yomi's crosswalks help the addon recognize when those
  IDs refer to the same anime.
- **Keep matching data on your own volume.** Nightly refreshes update ID links,
  episode mappings, and selected catalog snapshots. They help avoid repeating
  the same discovery work, while uncached anime details and initial downloads
  still rely on internet access.
- **Keep the setup in your hands.** One Node + SQLite container serves both
  experiences, with one persistent data volume to back up and manage.

### One service, two ways in

The addon manifest is at the root: `/manifest.json`, with `/catalog/...` and
`/meta/...` behind it. The Jikan-compatible API lives under `/v4`. Both use one
process, one port, and the same persistent data folder.

**Jump to:** [Quick start](#quick-start) · [Add to AIOStreams](#add-yomi-to-aiostreams) ·
[What the API does](#what-the-api-does) · [The addon](#the-addon) ·
[How Yomi compares](#how-yomi-compares) · [Settings](#settings) · [Reference](#reference)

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

The API also covers pictures, characters, seasons, top lists, genres, and
recommendations. The result is a practical local source for an app, script, or
media setup that already knows how to talk to Jikan. Yomi is not a new anime
database you have to fill in by hand: it reads from MyAnimeList and builds up
its local cache as requests come in.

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
anime service to configure or keep running. The addon offers catalog browsing
and a title page for anime and movies.

### Catalogs for different kinds of browsing

| Looking for… | Yomi offers… |
| --- | --- |
| What's airing now | **Top Airing**, based on the current MAL season |
| Popular or highly rated picks | **Most Popular** and **Highest Rated** |
| Films | **Top Movies** |
| Something specific | **Anime Search** in the addon |
| What's catching on or coming soon | **Yomi Trending**, **Yomi Upcoming**, and **AniList Trending** / **AniList Most Popular** |
| Shorter or special releases | **Yomi OVAs** and **Yomi Specials** |
| Continue browsing from recent activity | **Last videos**, a resume-style catalog based on the IDs Stremio provides |

Several Yomi catalogs also accept a genre filter. The exact rows shown depend
on the catalog and on the data returned by its source.

### One title, several ID systems

Anime services do not all identify the same show the same way. One library
might hold a Kitsu ID, while another app starts with a MAL ID. Yomi accepts
`kitsu:`, `mal:`, `anilist:`, and `anidb:` IDs and uses crosswalk data to find
the corresponding MyAnimeList record when a match is available.

For example, a Stremio request can arrive as `kitsu:123`; Yomi can resolve it
to the matching MAL record, use that record for the details, and keep the
requested ID on the returned title. The crosswalk connects the records—it does
not guarantee that every title in every catalog has a known match.

### Episode lists that line up with IMDb

For series, Yomi can provide episode entries from Kitsu when it can identify a
matching Kitsu record. Otherwise it builds a basic episode list from the
MyAnimeList episode count. For movies, an episode list is not applicable.

When mapping data is available, Yomi can also attach an IMDb title ID and map
an episode to its IMDb season and episode numbers. That helps services agree
on which episode is meant even when their numbering systems differ. It depends
on a match being present; it is enrichment, not a guarantee for every series.

### Artwork and title details

Yomi builds Stremio pages from the anime details it fetches, including the
poster, description, genres, year, available cast and trailer information. It
can add a logo when the episode mapping leads to a TVDB match and a logo is
available. IMDb links and other optional fields appear when Yomi can resolve them;
ratings come from the anime source data.

A missing logo or episode match does not prevent the main anime details from
being shown. The addon is designed to add useful context where sources line up,
not to hide a title when an optional enrichment is missing.

### Metadata only

The addon declares only the `catalog` and `meta` resources; it does not serve
streams or subtitles. Subtitles are left to a dedicated add-on such as
BttrSubs. Episode entries are built from Kitsu data when a match exists, or
synthesized from the MyAnimeList episode count, so they are metadata rather
than playable links.

Some enrichment is optional and off unless you configure it:

- A logo is added only when the episode mapping reaches a TVDB ID and
  `FANART_APIKEY` is set.
- An IMDb ID gap can be filled from a local Lumiere-style index only when
  `LUMIERE_API_BASE` is set. Matching requires an exact normalized title; the
  year only breaks ties between several exact matches, and a near miss is left
  blank rather than guessed.

### Local datasets and refreshes

Yomi refreshes its addon datasets when they are missing or stale at startup,
then checks again about once a day. The refresh brings together:

- **Fribb anime-lists** crosswalk data as the main set of title links.
- **Otaku-Mappings** to fill gaps in those cross-source links.
- **AniBridge** episode mappings used for season/episode matching.
- Selected **Kitsu catalog snapshots** for trending, upcoming, OVA, and special
  browsing.

The downloaded files live beside Yomi's database by default, on the same
volume shown in Quick start. The saved Kitsu lists let those catalog rows reuse
a local snapshot instead of fetching the list again for every browse; saved ID
and episode mappings also let Yomi reuse known relationships. If a refresh step
fails, it keeps the previous good dataset where possible. This reduces repeated
lookups, but does not make the whole service offline: new anime details and
some optional metadata still come from external sources.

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
  works directly in Stremio or Nuvio. The addon runs on the same host and
  calls Yomi's own `/v4` API behind the scenes.
- **API:** open <http://localhost:3000/v4/anime/5114> (Fullmetal Alchemist:
  Brotherhood) to see the Jikan v4 shape, or check from a shell with
  `curl -s http://localhost:3000/v4/anime/5114`.

Check service status with `curl -s http://localhost:3000/health`.

## Settings

Defaults are enough for most installations. These are the few settings you may
want to change:

| Setting | Default | When to change it |
| --- | --- | --- |
| `PORT` | `3000` | If Yomi should listen on a different container port |
| `DB_PATH` | `/app/data/cache.db` in Docker | If the cache database should live somewhere else |
| `CACHE_TTL_MS` | `604800000` (7 days) | How long a cached item stays fresh before it is refreshed |
| `CACHE_STALE_GRACE_MS` | `3600000` (1 hour) | How long a stale copy is still served while a refresh runs or fails |
| `ADMIN_TOKEN` | *(not set)* | Set a private token to enable the admin endpoints |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | If a browser-based app on another site needs API access |
| `STRICT_ORIGIN` | `false` | Set to `true` to reject API requests that send no `Origin` header |
| `RATE_LIMIT_PER_MIN` | `180` | Per-IP request budget reported in `X-RateLimit-*` headers; `0` turns the headers off |
| `RATE_LIMIT_ENFORCE` | `false` | Set to `true` to return HTTP 429 when the budget is exceeded |
| `TRUST_PROXY` | `false` | Set to `true` only behind a proxy you control, so `X-Forwarded-For` sets the client address |
| `YOMI_BASE_URL` | `http://127.0.0.1:<PORT>/v4` | Override the `/v4` base the addon calls, for example behind a reverse proxy |
| `ANIME_META_DATA_DIR` | Folder containing `DB_PATH` | If addon datasets should live in a different folder |
| `ANIME_META_REFRESH_DISABLED` | `false` | Set to `true` to pause automatic addon dataset refreshes |
| `INDEXER_ENABLED` | `true` | Set to `false` to stop the background studio crawl |
| `INDEX_DELAY_MS` | `2000` | Pause between studio requests to MyAnimeList |
| `INDEX_CYCLE_MS` | `21600000` (6 hours) | How often the studio queue is rebuilt |
| `INDEX_MIN_TITLES` | `10` | Studios with fewer titles stay out of the catalog |
| `FANART_APIKEY` | *(not set)* | Set to enable logo lookups on FanArt.tv |
| `LUMIERE_API_BASE` | *(not set)* | Set to a local LumiereDB base URL to fill missing IMDb IDs |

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
- **Addon catalogs are empty after first start:** Yomi needs internet access
  to download its initial matching datasets. Give the refresh some time, then
  check `crosswalkEntries` in `/health` for progress.
- **An episode list, IMDb match, or logo is missing:** these enrichments depend
  on the title being matched in the source data. A title can still have its
  regular Yomi details when an optional match is unavailable.
- **Admin endpoints return 403:** they are disabled until you set `ADMIN_TOKEN`.
  When enabled, send it as `Authorization: Bearer <token>`.
- **You want to start fresh:** remove the `yomi-data` volume after stopping the
  container. This also deletes the cache and downloaded addon data; Yomi will
  need to build them again.

## Reference

The README is the guided tour. For deeper details, browse the material already
in this repository:

- [CHANGELOG.md](CHANGELOG.md) — notable changes by version.
- [jikan-rest-slim/README.md](jikan-rest-slim/README.md) — the separate,
  experimental PHP-based full-Jikan track; it is not required for the Node
  Yomi service described here.
- [LICENSE](LICENSE) — MIT license text.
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
