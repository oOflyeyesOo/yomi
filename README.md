# Yomi

## Your anime API and Stremio addon, together

Yomi is a small anime service you run on your own machine or server. It speaks
the Jikan v4 API format, fetches MyAnimeList information when needed, and keeps
a local SQLite cache. It also includes a Stremio anime addon, so the same
container can power both your anime tools and your TV browsing.

Think of it as your own little anime hub: familiar API access for apps that
already speak Jikan, plus browsable catalogs and richer title pages in Stremio.
No separate addon service to install, and no MongoDB or Typesense sidecars to
look after.

### What Yomi makes possible

- **Keep using the tools you already like.** If an app can use Jikan, point it
  at your Yomi `/v4` address instead and let your own server handle the requests.
- **Bring anime discovery into Stremio.** Add Yomi's built-in addon to see
  catalogs such as Top Airing, Most Popular, Highest Rated, movies, search,
  trending, and upcoming anime.
- **Open a richer title page.** Artwork and title details can be joined with
  episode lists, IMDb information, and a logo when matching data is available.
- **Keep IDs connected.** Yomi's addon can resolve MAL, Kitsu, AniList, and
  AniDB IDs, helping titles from different sources point to the same anime.
- **Keep useful matching data nearby.** A nightly refresh updates crosswalks,
  episode mappings, and catalog snapshots on your data volume. Those local
  datasets reduce repeated lookups; live anime information and first-time
  downloads still need an internet connection.
- **Choose where your anime service lives.** Run one Node + SQLite container,
  keep its data in a persistent volume, and use it from the apps you choose.

### One service, two ways in

The Jikan-compatible API lives under `/v4`. The Stremio addon is served from the
same address at `/manifest.json`, `/catalog/...`, and `/meta/...`. Both are
handled by one process on one port, with one data volume to keep safe.

**Jump to:** [Quick start](#quick-start) · [Try it](#try-it) ·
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

If you prefer Compose, the same setup looks like this:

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

The AIOStreams stack uses this published Yomi image too; it pulls the image
rather than building a second copy locally.

## Try it

A few requests are enough to see the two sides of Yomi:

```bash
# Is the service running?
curl -s http://localhost:3000/health

# Search anime through the Jikan-compatible API
curl -s "http://localhost:3000/v4/anime?q=frieren"

# Get a full anime record
curl -s http://localhost:3000/v4/anime/1/full

# Get the Stremio addon description
curl -s http://localhost:3000/manifest.json
```

The first time Yomi needs an anime record, it fetches it from MyAnimeList and
stores a local copy. Later requests can use the cache; when an upstream request
cannot refresh an entry, Yomi can still serve the saved copy.

In Stremio, the built-in addon offers several ways to explore: seasonal and
popular lists, search, and catalogs from Kitsu snapshots. Open a title and its
page can include the details Yomi knows how to match—such as alternate IDs,
episodes, IMDb episode links, or a logo—without installing a separate
anime-meta service.

This experience draws on ideas from projects credited below: the familiar
Jikan-shaped API inherited from Kagami, the catalog and title-page experience
that inspired anime-kitsu, and anime-meta's cross-source metadata approach.
Those are examples of where the ideas came from; Yomi serves the integrated
experience itself.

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
persistent volume. For the complete list of configuration options, see the
server source and changelog linked under [Reference](#reference).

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
- **The addon's episode details or logos are missing:** these enrichments depend
  on matching data being available. A title can still have its regular Yomi
  details even when an optional match is unavailable.
- **Admin endpoints return 403:** they are disabled until you set `ADMIN_TOKEN`.
  When enabled, send it as `Authorization: Bearer <token>`.
- **You want to start fresh:** remove the `yomi-data` volume after stopping the
  container. This also deletes the cache and downloaded addon data; Yomi will
  need to build them again.

## Reference

The README is the quick tour. For deeper details, start with the material that
already lives in this repository:

- [CHANGELOG.md](CHANGELOG.md) — notable changes by version.
- [jikan-rest-slim/README.md](jikan-rest-slim/README.md) — the separate,
  experimental PHP-based full-Jikan track; it is not required for the Node
  Yomi service described here.
- [LICENSE](LICENSE) — MIT license text.
- [README.ru.md](README.ru.md) — Russian translation; it may not yet describe
  the newer built-in addon.

For implementation details, browse the [API routes](src/api/),
[Stremio addon](src/addon/), [configuration defaults](src/config.js), and
[service wiring](src/server.js).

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
