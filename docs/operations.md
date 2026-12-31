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
`ANIME_META_DATA_DIR` (the database directory by default) and restart Yomi,
or edit overrides through `PUT /api/local-mappings` in `/admin` (hot-reloaded
immediately).
Use your own verified IDs in place of these illustrative values:

```json
[
  { "malId": 123, "simklId": 456, "animePlanetSlug": "example-title" }
]
```

## Tuning and monitoring

| Variable | Default | When to change it |
| --- | --- | --- |
| `REQUEST_LOG` | `false` | Use `true` for JSON request logs (route templates only - never token, handle, query or client-address values). |
| `METRICS_ENABLED` | `false` | Use `true` for Prometheus output at `/metrics`. It always requires `ADMIN_TOKEN` (or the in-process internal token); without one it answers 401. |
| `RATE_LIMIT_PER_MIN` | `180` | Per-IP request budget per minute, reported in `X-RateLimit-*` headers; `0` disables the headers. |
| `RATE_LIMIT_BURST` | `120` | Extra requests in a client's first window only (startup bursts); `0` disables the allowance. |
| `RATE_LIMIT_ENFORCE` | `true` | Set to `false` for report-only headers without 429 rejections. |
| `TRUST_PROXY` | `false` | Required before `X-Forwarded-For` is read at all; set it only behind a proxy you control. |
| `TRUST_PROXY_HOPS` | `1` | Trusted proxy hops read from the right of `X-Forwarded-For`; `0` ignores it. The proxy must set or overwrite the header. |
| `ALLOWED_ORIGINS` | `https://an0ncer.github.io` | Comma-separated exact browser origins (`scheme://host[:port]`, no path) allowed to send `Origin`. Add your deployment origin for admin writes from a non-local address; `localhost` and `127.0.0.1` are always allowed. |
| `STRICT_ORIGIN` | `false` | Reject requests that send no `Origin` header. The console then uses POST list endpoints, because same-origin GETs send no `Origin`. |
| `CACHE_PRUNE_INTERVAL_MS` | `21600000` | Time between cache cleanups. Set `0` to disable automatic pruning. |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite wait time when another writer holds the lock. |
| `ANILIST_BANNER_TIMEOUT_MS` | `1000` | Time budget for optional landscape artwork (50–1000 ms). |
| `KITSU_EPISODE_DEADLINE_MS` | `5000` | Total time budget for fetching one Kitsu episode list. |
| `KITSU_EPISODE_CONCURRENCY` | `4` | Concurrent episode page requests per list (1–8). |
| `KITSU_EPISODE_MAX_PAGES` | `250` | Maximum number of 20-episode pages per list. |
| `LAST_VIDEOS_DEADLINE_MS` | `4000` | Time budget for one Last Videos request (50–15000 ms); rows resolved before it are returned, so deep pages may be partial. |
| `LAST_VIDEOS_MAX_SCAN` | `30` | Library IDs scanned per Last Videos page (1–100). |
| `ACCOUNT_CATALOG_DEADLINE_MS` | `7000` | Total budget for one linked-account catalog request (50–15000 ms), including the provider list call and enrichment. Under SFW, unverified ratings are excluded. |
| `CINEMETA_EPISODES` | `true` | Enable grouped and separate episode metadata from Cinemeta, optional TVmaze supplement, and Metahub poster fallback for IMDb account cards without artwork. |
| `CINEMETA_TIMEOUT_MS` | `2000` | Cinemeta request timeout (100–5000 ms). |
| `TVMAZE_EPISODES` | `true` | Add broadcast runtimes and images for grouped episodes and separate runs of 100+ episodes (2500 ms timeout). |

When Kitsu cannot supply a complete list within budget, Yomi falls back to
episode numbers from the title when available. Increasing the deadline can
make a cold title page take longer. Enrichment caches are in memory, so the
first request after restarting can be slower.

For an ongoing series, compare two requests before diagnosing a missing
middle section. Yomi can fetch up to four extra episode pages in two seconds
per request. It retains up to 48 complete interior pages for 30 minutes in
memory. A repeat request can fill further gaps. Verify IDs and dates before
comparing thumbnails or summaries, which depend on provider coverage.

For a reverse proxy, or any non-loopback address clients use, set
`YOMI_PUBLIC_URL` (or the stored `yomi:publicUrl` setting) to the address
clients use, and add that same origin to `ALLOWED_ORIGINS`. The browser sends
`Origin` on every POST, PUT and DELETE - including same-origin admin calls -
and Yomi checks it against `ALLOWED_ORIGINS` whether or not a proxy is in
front.
Leave `YOMI_BASE_URL` unset for same-process requests: the built-in addon
authenticates to the default loopback API when `STRICT_ORIGIN=true`.
An explicit upstream override does not receive the process secret.

## Admin console and stored settings

Open `/admin` to manage stored provider settings and linked accounts, start a
dataset refresh, and read the public `/health` diagnostics. Behind a `/yomi`
prefix, open `/yomi/admin`; its API calls keep the prefix, so they only reach
Yomi through a proxy that strips it.
The page asks for `ADMIN_TOKEN`, keeps it in the tab's `sessionStorage` only,
and sends it as an `X-Admin-Token` header on every call. It is never written to
disk, sent as a cookie, or put in the URL.

Non-GET console requests carry the browser's `Origin` even when they target the
same host, so a non-local admin origin must be listed in `ALLOWED_ORIGINS` as
`scheme://host[:port]` with no path; `localhost` and `127.0.0.1` are exempt.
Behind a proxy, list the public origin the browser shows, not the internal
upstream.

The console drives the same JSON API you can call directly:

| Request | Response |
| --- | --- |
| `GET /api/settings` | `{data: [{name, set, source}]}` - `source` is `stored` or `default`; values are never returned |
| `POST /api/settings/list` | Same response as `GET /api/settings`; the console uses it so the browser sends an `Origin` under strict-origin checks |
| `PUT /api/settings/:name` with `{"value": "..."}` | `{data: {name, set: true}}`; the value is encrypted at rest |
| `DELETE /api/settings/:name` | `{data: {name, set: false}}` |
| `POST /api/refresh` | `202` with `{data: {started: true}}`, or `{data: {started: false}}` if a refresh is already running |

Yomi resolves a setting by preferring a stored value over the environment
fallback; deleting the stored value reverts to the environment (or the code
default). Names look like `fanart:apiKey`, `tmdb:token` or `yomi:publicUrl`,
and a `PUT` with an invalid name or an empty value answers 400. Settings writes
answer `503` when storage is not persistent (the database fell back to memory) or
when stored values cannot be decrypted with the current key; restore the
original key, or delete stored settings.

The store holds provider API keys and OAuth client credentials; linked
tracking accounts are covered in the next section. A manual refresh swaps the
rebuilt datasets into the running process; `ANIME_META_REFRESH_DISABLED` only
stops the automatic daily refresh.

Authentication differs by route: with `ADMIN_TOKEN` unset, `/api/settings` and
`/api/refresh` answer 401, `/api/stats`, `/api/cache/clear` and
`/api/cache/prune` answer 403, and `/metrics` answers 401. A wrong token is 401
everywhere.

`/health` also reports:

- `db`: `{mode: "sqlite"|"memory", fallback}` - `memory` means the database
  path was not writable and nothing persists across restarts.
- `providers`: booleans for `fanart`, `lumiere`, `tmdb` and `tvdb` (configured
  or not; never the values).
- `settings`: `{persistent, key}` - whether the settings store persists, and
  where the master key comes from (`env`, `file`, or `unavailable`).

The first write provisions `secret.key`; status probes (`/health`, the settings
list) never do, so a lost key shows as `unavailable` instead of being silently
replaced. When restoring a backup, restore the original key too - a different
key cannot decrypt the stored settings.

Back up every location that holds state. The SQLite database at `DB_PATH`
(`/app/data/cache.db` in Docker) also contains the `settings` and
`linked_accounts` tables, and `ANIME_META_DATA_DIR` (default: the database's
directory) holds the addon datasets and `secret.key`. If either path points
outside `/app/data`, mount and back it up separately. With `YOMI_SECRET_KEY`
set, the key is not on disk at all - keep it with the backup. Without it, or
the original `secret.key`, stored settings and linked accounts cannot be
decrypted. The container runs as uid/gid 1000, so the volume must be writable
by that user.

Do not treat the database as disposable cache. `POST /api/cache/clear` and
`POST /api/cache/prune` only remove cache rows; deleting the database or the
volume also destroys stored settings, linked accounts and their encrypted
tokens, which then have to be linked again.

## Linked tracking accounts

Yomi can link an AniList, Trakt, Simkl, MyAnimeList or Kitsu account from
`/admin` and serve that account's lists as addon catalogs. Yomi reads progress from these
lists. Your tracking app manages watch history and synchronization.

### Setup

1. Set `ADMIN_TOKEN` and open `/admin` (or `/yomi/admin` through a
   prefix-stripping proxy).
2. Register an app with each provider you want to use and make its
   credentials available. Yomi reads them from the settings store first, then
   the environment:

   | Provider | Settings | Environment |
   | --- | --- | --- |
   | AniList | `anilist:clientId`, `anilist:clientSecret` | `ANILIST_CLIENT_ID`, `ANILIST_CLIENT_SECRET` |
   | Trakt | `trakt:clientId`, `trakt:clientSecret` (optional), `trakt:redirectUri` | `TRAKT_CLIENT_ID`, `TRAKT_CLIENT_SECRET`, `TRAKT_REDIRECT_URI` |
   | Simkl | `simkl:clientId` | `SIMKL_CLIENT_ID` |
   | MyAnimeList | `mal:clientId`, `mal:clientSecret` (optional), `mal:redirectUri` (optional) | `MAL_CLIENT_ID`, `MAL_CLIENT_SECRET`, `MAL_REDIRECT_URI` |
   | Kitsu | *(none — public username/slug only)* | *(none)* |

   AniList redirects to its pin page (`https://anilist.co/api/v2/oauth/pin`),
   where it shows the code to paste. The Trakt token endpoint requires a
   `redirect_uri` matching the URI registered on your Trakt app: set
   `trakt:redirectUri` (or `TRAKT_REDIRECT_URI`), which defaults to
   `urn:ietf:wg:oauth:2.0:oob`. The Trakt client secret is optional and
   deprecated: the device flow works with only the client ID, and Yomi sends a
   secret only if one is stored.
3. Keep the database on disk. Linking answers 503 when Yomi is in the
   in-memory fallback, and a deliberate `DB_PATH=:memory:` keeps links only
   for the process lifetime.
4. Set the public URL when clients use a non-loopback address. The console's
   manifest URL is built from the stored `yomi:publicUrl` setting, then
   `YOMI_PUBLIC_URL`; without either it falls back to
   `http://127.0.0.1:<PORT>` (never the request's Host header). A URL copied
   while browsing on localhost only works for AIOStreams on the same machine.

### Linking

- **AniList** - authorization code: open the authorization page, approve
  access, then paste the code shown on the pin page.
- **Trakt** - device flow: open the verification page and enter the code;
  Yomi polls until it is approved.
- **Simkl** - device/PIN flow using Simkl's **AUTH V2** API (`/oauth2/device`
  and `/oauth2/token`, read-only `media:read` scope). Refresh tokens are stored
  encrypted and renewed automatically.
- **MyAnimeList** - OAuth 2.0 with PKCE (`plain`); completes automatically via
  `GET /callback` or manually by pasting the authorization code.
- **Kitsu** - public username or profile slug only (no password or token stored).

Pending requests live in process memory only, so a restart forgets an
unfinished link. A handle expires with the provider's code (HTTP 410 after
that).

### API

Every route requires `ADMIN_TOKEN` and answers `Cache-Control: no-store`:

| Request | Result |
| --- | --- |
| `GET /api/accounts` | `{data: [record], publicBase?}` - handle, provider, accountId, label, status and timestamps; never tokens. `publicBase` is included only when `yomi:publicUrl` / `YOMI_PUBLIC_URL` is configured |
| `POST /api/accounts/list` | Same response as `GET /api/accounts`; use it when `STRICT_ORIGIN` rejects a GET that carries no `Origin` |
| `POST /api/accounts/:provider/start` | `{data: {handle, provider, status: "pending", auth}}` - `auth` carries the code URL, device code or PIN |
| `POST /api/accounts/:provider/poll` with `{"handle": "..."}` | `{data: {handle, provider, status: "pending", intervalSeconds}}`, or the linked result |
| `POST /api/accounts/:provider/complete` with `{"handle": "...", "code" or "username": "..."}` | Completes `anilist`, `mal`, or `kitsu` linking |
| `GET /callback` | Public OAuth redirect callback used by MyAnimeList PKCE apps |
| `DELETE /api/accounts/:handle` | `{data: {handle, removed}}` - idempotent |
| `GET` or `POST /api/accounts/:handle/manifest-url` | `{data: {handle, url}}` - the capability URL |
| `POST /api/accounts/combined-manifest-url` | `{data: {url, count}}` - combined capability URL across linked providers |
| `POST /api/local-mappings/list` / `PUT /api/local-mappings` | Read or replace hot-reloaded `local-mappings.json` overrides |
| `POST /api/custom-lists/list` / `PUT /api/custom-lists` | Read or replace MDBList/Trakt custom list catalog rows |

Fixed errors: 400 for an unsupported provider, missing credentials or an
invalid code; 404 for an unknown handle; 410 for an expired request; 409 for a
provider mismatch or a non-pending account; 503 for a provider failure or
unavailable encryption.

### Limits and recovery

- Tokens are encrypted with the settings master key (AES-256-GCM, bound to
  the provider and handle). If the key is lost or rotated, the account rows
  remain but list reads fail and catalogs come back empty. Restore the
  original key, or disconnect and link again.
- Trakt, Simkl and MyAnimeList access tokens are renewed on demand from their
  stored refresh tokens (single-flight per account). A definitively rejected
  grant marks the account expired. AniList issues no refresh token, so it
  needs a re-link when expired or revoked - until then its catalogs stay empty.
- Trakt has no per-status anime lists: `hold` and `dropped` return nothing,
  `plan` reads the watchlist, and `watching`/`completed` are derived from
  watched episode progress.
- Under SFW, account catalogs are strict: an Rx rating is dropped, and any row
  whose rating cannot be verified (non-MAL IDs, failed lookups, or rows past
  the deadline) is excluded. `ACCOUNT_CATALOG_DEADLINE_MS` bounds the provider
  list call and enrichment together.
- Account catalogs answer with `private, no-store`.
- For an unexpectedly empty row, check the response directly from Yomi.
  `X-Yomi-List: timeout` means the list missed its deadline.
  `rate-limited` means the provider throttled the read. Wait before retrying.
  For `unavailable`, check provider availability and the account's link status.
  An absent header alone cannot prove the upstream list was empty. SFW
  filtering and title resolution can also remove entries.
- Trakt Watching, Completed and Continue Watching share a pending read per
  handle. Once the read finishes, the next request fetches fresh progress.
  Only network failures are retried, once within the original deadline.
- A handle belongs to the Yomi instance that created it; a manifest URL from
  another instance returns empty catalogs.

### Revocation and privacy

- **Disconnect** in the console (or `DELETE /api/accounts/:handle`) deletes the
  encrypted tokens locally and invalidates the manifest URL. To invalidate the
  tokens themselves, also revoke Yomi's access in the provider's
  connected-apps settings.
- **Rotate `ADMIN_TOKEN`** to log out consoles. The page keeps it in
  `sessionStorage` and sends it only as an `X-Admin-Token` header - never in a
  cookie or URL.
- **The manifest URL is a secret.** Its token is readable base64url JSON with
  the account handle, and anyone who has it can read the account's lists
  through your Yomi. Do not paste it into issues, chats or screenshots.
- **Logs.** Yomi's request log records Express route templates only - never
  token values, handles, query strings or client addresses. Reverse proxies,
  CDNs and browser history can still record full URLs: redact `/<token>/`
  paths in their logs and clear the URL from shared screenshots.
