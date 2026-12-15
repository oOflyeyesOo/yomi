# Yomi

Yomi is a small anime server you run yourself. It gets anime information
from [MyAnimeList](https://myanimelist.net), saves a copy locally, and serves
it in the same format as the well-known Jikan API - so apps that talk to
Jikan can talk to Yomi instead.

One container does two jobs:

- an anime **API** at `/v4` (search, details, pictures, characters, seasons,
  top lists, genres), and
- a built-in **Stremio addon** for anime catalogs and title pages
  (`/manifest.json`, `/catalog/...`, `/meta/...`), with `kitsu:`, `mal:`,
  `anilist:` and `anidb:` IDs.

No database server to install. One Node process, one data folder.

## Quick start

The fastest way is the published Docker image:

```bash
docker run -d --name yomi \
  -p 3000:3000 \
  -v yomi-data:/app/data \
  ghcr.io/ooflyeyesoo/yomi-api:latest
```

Then open <http://localhost:3000> in your browser. You should see the Yomi
homepage.

Or with Docker Compose:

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

Your data (the cache and the addon's matching files) lives in the
`yomi-data` volume at `/app/data`, so it survives container restarts.
Backing up that volume backs up everything.

> In the AIOStreams stack, Yomi is used as this published image - it is
> pulled, not built locally.

## Try it

```bash
curl -s localhost:3000/health
curl -s "localhost:3000/v4/anime?q=frieren"
curl -s localhost:3000/manifest.json
```

The first request for any title fetches it from MyAnimeList and caches it;
after that, answers are instant. If MyAnimeList is unreachable, Yomi serves
the last saved copy instead of an error.

The addon refreshes its ID-matching data automatically (about once a day,
and when missing or stale at startup). You do not need to do anything for
this, but a fresh install needs internet access for the first download.

## Settings

Most people can ignore all settings - the defaults just work. The ones you
might ever touch:

| Setting | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port the server listens on inside the container |
| `DB_PATH` | `/app/data/cache.db` in Docker | Where the cache database file lives |
| `ADMIN_TOKEN` | *(not set)* | Set this to enable the admin endpoints (`/api/stats` and cache controls); without it they answer 403 |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | Comma-separated list of websites allowed to call the API. `localhost` is always allowed |
| `ANIME_META_DATA_DIR` | same folder as `DB_PATH` | Where the addon's data files live |
| `ANIME_META_REFRESH_DISABLED` | `false` | Set to `true` to turn off the addon's automatic data refresh |

## Run from source

Needs Node.js 18 or newer.

```bash
npm install
npm start    # http://localhost:3000
npm test     # runs the test suite
```

## Troubleshooting

- **The page will not open.** Check the container is running
  (`docker ps`) and that nothing else uses port 3000. To use a different
  port on your machine, publish it differently, for example `-p 3001:3000`,
  then open <http://localhost:3001>.
- **`403 Origin not allowed`.** The website calling Yomi is not in
  `ALLOWED_ORIGINS`. Add its address to that setting (comma-separated).
- **Addon catalogs are empty on a fresh install.** The addon downloads its
  matching data when it starts (it needs internet for this). Give it a few
  minutes, then check `crosswalkEntries` at `/health` - it should be
  greater than 0 once the download has finished.
- **Admin endpoints answer 403.** Set `ADMIN_TOKEN` and send it as
  `Authorization: Bearer <token>`.
- **Start over.** Stop the container and delete the `yomi-data` volume.
  Yomi will rebuild everything on the next start. This also deletes your
  cache, so only do it if you meant to.

## Reference

- [CHANGELOG.md](CHANGELOG.md) - what changed in each version.
- [jikan-rest-slim/README.md](jikan-rest-slim/README.md) - separate,
  experimental full-Jikan PHP images kept in this repo. The Node server
  described above is the normal one.
- [LICENSE](LICENSE) - MIT license text.
- Source layout: `src/api/` holds the `/v4` endpoints (one file each),
  `src/addon/` is the Stremio addon, and `src/server.js` wires everything
  together.
- Russian translation: [README.ru.md](README.ru.md) (an older translation; this
  English version is the current one).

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
