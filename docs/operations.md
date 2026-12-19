# Running Yomi

## Check a new install in AIOStreams

1. Open `/configure`, select **Top Airing**, **Top Movies** and **Anime Search**,
   and set the page size to 10. Copy the manifest URL into AIOStreams
   under **Addons → Add by URL** and save.
2. Check that only the selected browsing rows appear. Pick **Action** in
   Top Movies, scroll past ten results and check that the next page still
   contains movies and does not repeat the first page.
3. Search for a series with several seasons. Open its title page, play an
   episode through a configured stream provider, then resume it from the
   library. Check the title, season and episode number.
4. If a catalog is missing, open the copied manifest URL in a browser.
   Compare its `catalogs` list with the selection. For a proxy installation,
   also check that `logo` and `background` open from the client device.

## Troubleshooting a missing title in AIOStreams

1. Open `/health`. Check `datasetUpdatedAt`, `datasetAgeSeconds` and the
   individual `refresh.steps`. A healthy HTTP process can still be waiting
   for its first dataset or serving a previous snapshot.
2. Inspect `idPrefixes` on the **installed** manifest. Optional namespaces
   depend on indexed data. Reload the manifest in AIOStreams after the first
   refresh if it was installed before the data arrived.
3. Request `/v4/mappings/imdb/tt1355642` (Fullmetal Alchemist: Brotherhood)
   or substitute the title ID you're investigating. Omit season and episode
   suffixes. The result depends on your local dataset.

With `STRICT_ORIGIN=true`, the mapping endpoint follows the same rules as
the other `/v4` endpoints. Include an `Origin` listed in `ALLOWED_ORIGINS`:

```sh
curl -H 'Origin: https://your-client.example' https://your-yomi.example/v4/mappings/mal/5114
```

`GET /v4/mappings/{kind}/{value}` accepts `mal`, `kitsu`, `anilist`, `anidb`,
`imdb`, `tvdb`, `tmdb`, `simkl` and `animeplanet`. IMDb values start with `tt`,
Anime-Planet uses a slug, and other namespaces use positive integers.
The response includes `data.malId`, `data.kitsuId`, `data.provenance`,
`data.ambiguous` and `data.candidates`. A direct MAL ID identifies the input;
it does not prove a title exists. Check `/v4/anime/{id}` for that.
Invalid identifiers return 400, unknown mappings 404, and multiple possible
titles 409 with candidate MAL IDs. Use the specific MAL ID to disambiguate.

Simkl and Anime-Planet are opt-in. Put `local-mappings.json` in
`ANIME_META_DATA_DIR` (the database directory by default) and restart Yomi.
Use your own verified IDs in place of these illustrative values:

```json
[
  { "malId": 123, "simklId": 456, "animePlanetSlug": "example-title" }
]
```

## Tuning and monitoring

| Variable | Default | When to change it |
| --- | --- | --- |
| `REQUEST_LOG` | `false` | Use `true` for JSON request logs with route patterns instead of search and library values. |
| `METRICS_ENABLED` | `false` | Use `true` for Prometheus output at `/metrics`. If `ADMIN_TOKEN` is set, the scraper needs it. Otherwise the metrics endpoint is public. |
| `CACHE_PRUNE_INTERVAL_MS` | `21600000` | Time between cache cleanups. Set `0` to disable automatic pruning. |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite wait time when another writer holds the lock. |
| `ANILIST_BANNER_TIMEOUT_MS` | `1000` | Time budget for optional landscape artwork (50–1000 ms). |
| `KITSU_EPISODE_DEADLINE_MS` | `5000` | Total time budget for fetching one Kitsu episode list. |
| `KITSU_EPISODE_CONCURRENCY` | `4` | Concurrent episode page requests per list (1–8). |
| `KITSU_EPISODE_MAX_PAGES` | `250` | Maximum number of 20-episode pages per list. |

When Kitsu cannot supply a complete list within budget, Yomi falls back to
episode numbers from the title when available. Increasing the deadline can
make a cold title page take longer. Enrichment caches are in memory, so the
first request after restarting can be slower.

For a reverse proxy, set `YOMI_PUBLIC_URL` to the address clients use.
Leave `YOMI_BASE_URL` unset for same-process requests: the built-in addon
authenticates to the default loopback API when `STRICT_ORIGIN=true`.
An explicit upstream override does not receive the process secret.
