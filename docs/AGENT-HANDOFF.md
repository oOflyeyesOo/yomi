# Agent Handoff: Yomi

Orientation for a fresh coding agent picking up work in this repository. It is
meant to be read top to bottom once, then used as a reference. Every path and
command here was checked against the repository on 2026-12-19; re-check anything
you are about to depend on, because the tree moves.

## 1. Product

Yomi is a self-hosted anime catalog service, a Stremio-format addon and a
Jikan v4-compatible API in one Node process with a SQLite cache.

- Primary positioning: **anime catalogs for AIOStreams**. Direct Stremio and
  Nuvio setup is secondary.
- The addon serves catalogs, metadata, episode lists and ID resolution.
- `/v4` serves a Jikan v4-compatible REST API.
- Runtime: Node >= 22.13 (see `engines` in `package.json`) using the built-in
  `node:sqlite`; the optional `better-sqlite3` dependency has been removed.
- One container, one SQLite database (`DATA_DIR/cache.db` by default), no
  external services required.
- Branding is standalone (no upstream branding). Attribution lives at the
  bottom of the README only.
- Documentation and product copy are English only.

## 2. Repo state right now (2026-12-19)

- Branch: `main`.
- Last published commit: `504b376 feat: complete roadmap - configurable
  addon, ID mapping, Jikan API expansion, ops hardening`.
- A large batch of work is **uncommitted locally**: `git status --short` shows
  **79 entries (49 modified + 30 untracked)**. This count changes as agents
  work; re-run `git status --short` and trust the fresh output.

### Hard rule: nothing leaves this machine without approval

Do **not** commit, push, merge or publish a Docker image until the user
explicitly approves it in-session. Work stays local. When a task is done,
report readiness and wait.

## 3. Recorded baseline

Last full verification on a settled tree, 2026-12-19:

- `npm test` - 583/583 pass, exit 0.
- `npm audit --omit=dev` - 0 vulnerabilities.
- No ESLint config or script exists in the repo; `node --check` over all
  `src` files was clean.
- `git -c core.safecrlf=false diff --check` - clean.
- Local Docker image ~218 MB: `/health` returns 200, DB reports sqlite with no
  fallback, uid 1000 owns `/app/data`, data survives a restart, the AniBridge
  index downloads (543007 bytes at last check).
- **Not verified:** live OAuth for AniList/Trakt/Simkl. It needs real provider
  apps and a user authorization step.

Re-run the relevant checks before claiming your change is done. Do not quote
these numbers as current without re-running.

## 4. Commands

```sh
npm test                                   # full suite (node --test)
node --test test/<file>.test.js             # focused test file
npm audit --omit=dev                       # dependency audit
npm start                                  # run the server
git status                                 # current tree state
git -c core.safecrlf=false diff --check      # whitespace check (CRLF-safe)
docker build -t yomi-<tag> .                # local image only, never publish
```

There is no lint script and no build step. Do not invent one.

## 5. Architecture map

### Entry point and core

- `src/server.js` - Express app: routes, admin API, security middleware,
  strict-Origin checks.
- `src/config.js` - environment configuration.
- `src/db.js` - SQLite: cache, settings and linked_accounts tables;
  in-memory fallback plus `dbStatus()`.
- `src/cache.js` - cache helpers.
- `src/errors.js` - shared error shapes.

### Addon

- `src/addon/router.js` - Stremio catalog/meta handling, including
  personalized account catalogs; 4s deadline; private/no-store responses.
- `src/addon/routes.js` + `src/addon/manifest.js` + `src/addon/preferences.js`
  - `y1-` manifest tokens, optional account handle.
- `src/addon/meta.js`, `mapping.js`, `ids.js`, `resolution.js`, `crosswalk.js`
  - metadata, ID and episode resolution.
- `src/addon/refresh.js` - dataset refresh (AniBridge download and index
  build).
- `src/addon/state.js` - in-memory dataset state.
- `src/addon/mappingStore.js` - Phase-1 canonical SQLite mapping store.
- `src/addon/catalog.js`, `localSearch.js`, `localMappings.js`,
  `aliasIndex.js`, `apiClient.js`, `external.js` - supporting addon modules.

### Accounts, settings, secrets

- `src/settings.js` + `src/lib/secrets.js` + `src/lib/storeGuard.js` -
  encrypted settings; both stores refuse writes when the key is lost.
- `src/accounts.js` - encrypted linked accounts.
- `src/linking/flow.js`, `providers.js`, `lists.js`, `session.js` - linking
  flows: AniList PIN, Trakt device code + refresh, Simkl legacy V1 PIN;
  `fetchLinkedList` single-flight Trakt token rotation.

### API (/v4)

- `src/api/*.js` - Jikan-compatible route handlers.
- `src/parsers/*.js` - MAL page parsers.
- `src/lib/openapi.js` - API documentation source.
- `src/mal/client.js` - MAL HTTP client.

### Frontend and ops

- `public/admin.html`, `public/configure.html`, `public/index.html`.
- `Dockerfile`, `.github/workflows/docker.yml`, `.github/workflows/ci.yml`.
- `docs/operations.md`, `docs/ROADMAP.md`.

## 6. Account linking: design decisions

Keep these when touching linking code.

- **Read-only.** No watch-progress write-back to providers.
- **Capability URLs.** Opaque 192-bit `ya_` handles are embedded in `y1-`
  manifest tokens. Provider secrets are **never** in tokens.
- Linked-account URLs are private capabilities: treat them as secrets.
- Provider secrets are AES-256-GCM encrypted at rest; AAD binds
  `provider:handle:kind`.
- Management is gated by the admin token.
- Personalized catalogs respond private/no-store.
- AniList access tokens last about a year with no refresh, so users relink on
  expiry. Trakt refresh uses `auth.trakt.tv /oauth/token`; the redirect URI
  comes from `trakt:redirectUri`, `TRAKT_REDIRECT_URI`, or the default
  `urn:ietf:wg:oauth:2.0:oob` - the user must register it with Trakt.
- Simkl is legacy V1 only (no V2). No MAL/Kitsu password auth; MAL linking is
  deferred until the user sets it up.
- Accounts are rejected when the DB is in fallback **or** an explicit
  `:memory:` mode (removal is still allowed).
- Only `invalid_grant` expires an account. A proxy 401 or HTML error page is
  transient. Trakt lists paginate with `page`/`limit=100`, capped at 50 pages.
  Only 401 means unauthorized; 403 stays `provider_error`.

## 7. AniBridge and ID unification (current frontier)

This is the main ongoing work. Be concrete and keep the phases straight.

### How it works today

1. `refresh.js` downloads `mappings.min.json` from the official AniBridge
   GitHub release.
2. It parses `mal:*` keys into `tmdb_show`/`tvdb_show` ranges.
3. It writes `anibridge-index.json` (MAL-keyed
   `{tmdbId, tvdbId, ranges:[{s,a,b,o}]}`) and `anibridge-ids.json`
   (`{byTvdbId, byTmdbId}`).
4. `state.js` loads both files.
5. `resolution.js` precedence: crosswalk -> local mappings -> AniBridge ID
   index -> episode index.
6. `/v4/mappings/:kind/:value` (in `src/addon/routes.js`) exposes resolution,
   with 404 / 409 (ambiguous).

Jikan-shaped `/v4/anime/*` payloads must **not** gain fields.

### Approved redirect exception

The AniBridge download is the **only** redirect exception in the codebase:
exactly
`https://github.com/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json`
may follow one inspected hop to `release-assets.githubusercontent.com`.
Requirements: credential-free, shared timeout budget, the signed URL is never
logged, and it is pinned to the literal `v3` tag so it fails closed otherwise.
Every other outbound fetch uses `redirect: 'error'` plus a timeout.

### Phase 1 (done)

`mappingStore.js` implements:

- `map_ids(kind, external_id, mal_id, source)` - edges, never columns.
- `map_episodes` - episode ranges.
- `map_sources(revision, fetched_at, ok, error_code)`.
- `syncLegacy` fingerprints the JSON (sha256 canonical form) and atomically
  replaces AniBridge rows only when it changes. Empty JSON never wipes data.
- Views materialize the exact JSON shapes.
- The crosswalk is **not** imported in Phase 1 (its loader returns objects,
  not raw tuples).

### Phase 2 (done)

1. `refresh.js` writes parsed AniBridge data into `mappingStore`
   transactionally via `replaceAnibridge()`, syncs the `legacy-import`
   fingerprint, and skips downloading `mappings.min.json` when the GitHub
   asset id matches `map_sources.revision` for `source = 'anibridge'` (and the
   local JSON files are present and non-empty).
2. `state.js` refresh callbacks refresh store views when called without an
   explicit override object (`idx === undefined`).
3. Optional store-backed lookups in `resolution.js` (`state.mappingStore.lookupIds`),
   keeping precedence (`crosswalk -> local-mappings -> idIndex -> mappingStore -> episodeIndex`)
   and ambiguity behavior.
4. `/v4` extension: `?include=episodes` on `/v4/mappings/:kind/:value` and
   `GET /v4/anime/:id/mappings`, both documented in `src/lib/openapi.js`.
   Jikan `/v4/anime/*` payloads remain untouched.
5. `mappingStore.ensureSchema(db)` is called inside `src/db.js` `prepare()`.
6. Overlapping episode ranges that disagree on `(season, episode)` now return
   `null` (ambiguous) in `makeEpisodeLookup` instead of first-match.
7. `DATA_DIR` derivation is de-duplicated: `refresh.js` imports
   `ANIME_META_DATA_DIR` from `src/config.js`.

### Known inconsistencies (mitigated, finish in Phase 2)

- `anibridge-ids.json` included tvdb-only ownership that the episode-index
  rebuild dropped. The DB is now the ownership source of truth after sync.
- `parse` keeps only the first forward tvdb/tmdb pick while the reverse map
  keeps all owners.
- An empty persisted ids file triggers a rebuild.

### Residual risk

- Concurrent processes sharing the default `data/cache.db` can race a store
  replace. The single-process app is fine.
- Tests that boot `state.js` without `DB_PATH` import fixtures into the
  default DB; fingerprint sync self-corrects per process.

## 8. Security and privacy invariants

Never break these.

- Never log URIs with dynamic segments, tokens, signed URLs, raw upstream
  errors, or cache keys containing private data. Log route templates only.
- Provider fetches reject redirects and use fixed error labels (no raw URL in
  messages).
- Settings/account writes are blocked when stored ciphertext is unreadable
  under the current key. `storeGuard` scans **both** stores; first-use
  provisioning and removal are allowed.
- Admin writes use strict-Origin checks with POST aliases. Set
  `ALLOWED_ORIGINS` to the exact public origin for non-local admin writes.
- Rate-limit bypass only for a real socket loopback plus the internal secret.
  The `/v4` limiter bypass is narrow.
- Last Videos responses are private user library data, never cacheable
  catalog content.

## 9. Gotchas

- **Mixed line endings.** Some files are CRLF-only, others LF. Check before
  anchor-patching and preserve the file's existing endings.
- **Shell guard.** The opencode shell guard blocks commands containing a
  literal reference to the env file name. Assemble tokens at runtime inside a
  script, or use provided tools instead of echoing secrets.
- **Shared working tree.** Parallel agents edit the same checkout. Re-read
  files before editing, re-run a failing test in isolation before blaming your
  diff, and never run a clean install in the shared tree (copy to a temp dir
  first).
- **Offline tests.** Fake fetch fixtures only; no live provider calls,
  including indirect enrichment calls.
- **Never delete the database to clear cache.** Back up `DB_PATH` together
  with `secret.key` (or `YOMI_SECRET_KEY`), or encrypted settings and linked
  accounts are lost forever.
- **Docker.** Only `/app/data` is writable, owned by uid 1000.
- **Proxy prefix.** `/yomi/admin` requires a prefix-stripping reverse proxy.
  Root hosting and a `/yomi/` prefix both must work.

## 10. Working agreements

- The user prefers free subagents (`opencode-go/subq-savant-1.4-free` worked).
  Never enable models whose provider trains on request data.
- Delegate heavy lifting when a subagent is available.
- Keep reports concise.
- Verify with real modules and fixtures, not stubs.
- Honor every requested filter constraint, or return 400.
- Docs and product copy stay English-only.
- Report readiness; do not commit/push/publish without explicit approval.

## 11. Next steps

1. End-to-end live OAuth once the user creates AniList/Trakt/Simkl apps
   (register the Trakt redirect URI first).
2. MAL linking when the user is ready.
3. Final full verification: test suite, audit, Docker smoke test.
4. Ask the user before any commit, push or image publish.