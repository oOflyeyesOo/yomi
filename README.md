# Yomi

## Your anime API and Stremio addon, together

Yomi is a small anime service you run on your own machine or server. It speaks
the Jikan v4 API format, fetches MyAnimeList information when needed, and keeps
a local SQLite cache. It also includes a Stremio anime addon, so the same
container can power both your anime tools and your TV browsing.

Think of it as your own anime hub: familiar API access for apps that already
speak Jikan, plus browsable catalogs and richer title pages in Stremio. No
separate addon service to install, and no MongoDB or Typesense sidecars to
look after.

### What Yomi makes possible

- **Keep using Jikan-based tools.** Point an app that already supports Jikan at
  your Yomi `/v4` address. Yomi fetches and caches MyAnimeList data for your
  instance instead of making every tool use a shared endpoint.
- **Browse anime in Stremio.** Add the built-in addon for seasonal picks,
  popular and highly rated shows, movies, search, trends, and upcoming titles.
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

The Jikan-compatible API lives under `/v4`. The Stremio addon is at the root:
`/manifest.json`, `/catalog/...`, and `/meta/...`. Both use one process, one
port, and the same persistent data folder.

**Jump to:** [Quick start](#quick-start) · [What the API does](#what-the-api-does) ·
[Stremio features](#the-stremio-addon) · [How Yomi compares](#how-yomi-compares) ·
[Settings](#settings) · [Reference](#reference)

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

The AIOStreams stack uses this published image too: it pulls Yomi rather than
building a second copy locally.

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

## The Stremio addon

Yomi includes its own Stremio addon. Install the addon from the same host and
port as the API; there is no second anime service to configure or keep running.
The addon offers catalog browsing and a title page for anime and movies.

### Catalogs for different kinds of browsing

| Looking for… | Yomi offers… |
| --- | --- |
| What's airing now | **Top Airing**, based on the current MAL season |
| Popular or highly rated picks | **Most Popular** and **Highest Rated** |
| Films | **Top Movies** |
| Something specific | **Anime Search** inside Stremio |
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
- **Upstream Kagami API:** Kagami is the API foundation Yomi forked. Yomi keeps
  the Jikan-compatible API and adds the built-in Stremio addon and cross-source
  metadata experience described here.

Yomi's tradeoff is straightforward: more control and a combined API-plus-addon
setup in exchange for looking after one self-hosted service. It is a fit if you
want to own the endpoint and local cache; a hosted API may suit you better if
you do not want to run a server at all.

## Try both sides

Check the service and addon description with `curl -s http://localhost:3000/health`
and `curl -s http://localhost:3000/manifest.json`. In Stremio, add the addon
using that `/manifest.json` URL, then browse a catalog or open a title. It uses
the same host and calls Yomi's own `/v4` API behind the scenes.

## Settings

Defaults are enough for most installations. These are the few settings you may
want to change:

| Setting | Default | When to change it |
| --- | --- | --- |
| `PORT` | `3000` | If Yomi should listen on a different container port |
| `DB_PATH` | `/app/data/cache.db` in Docker | If the cache database should live somewhere else |
| `ADMIN_TOKEN` | *(not set)* | Set a private token to enable the admin endpoints |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | If a browser-based app on another site needs API access |
| `ANIME_META_DATA_DIR` | Folder containing `DB_PATH` | If addon datasets should live in a different folder |
| `ANIME_META_REFRESH_DISABLED` | `false` | Set to `true` to pause automatic addon dataset refreshes |

The Docker example already stores the database and addon datasets on the same
persistent volume. For the complete configuration list, see
[configuration defaults](src/config.js).

## Run from source

For development, install Node.js 18 or newer, then run:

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
- **Stremio catalogs are empty after first start:** Yomi needs internet access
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
- [README.ru.md](README.ru.md) — Russian translation; it may not yet describe
  the newer built-in addon.
- [API routes](src/api/), [Stremio addon](src/addon/),
  [configuration defaults](src/config.js), and [service wiring](src/server.js).

## License

MIT, inherited from [`AN0NCER/kagami-api`](https://github.com/AN0NCER/kagami-api).
See [LICENSE](LICENSE).

## Credits

- **AN0NCER/kagami-api** - upstream fork base this project descends from: the scrapers,
  cache design and endpoint layout (MIT; see License above).
- **anime-kitsu** - Stremio addon whose catalog/meta features were absorbed into the
  sibling anime-meta addon; an idea and feature source for this stack's anime
  metadata work.
- **anime-meta** - the internal adapter design the sibling service is built on.
- **Nightly-refresh dataset sources** - Fribb anime-lists crosswalk data,
  Otaku-Mappings, and AniBridge.
