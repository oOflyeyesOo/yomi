# Release checks

Use Node 24 and install development dependencies with `npm ci`. Run these
from the source checkout. The production image excludes fixtures and test tools.

```sh
npm test
npm run release:check
```

Before tagging, also run `npm audit --omit=dev` with registry access.
The parse5 override in package.json pins the patched parser used by Cheerio.
Recheck the parser fixtures and live pages when changing that override.
Cheerio's selector stack expects the domutils 3 interface. The private
`compat/domutils` adapter delegates traversal to upstream `domutils@4.1.2`
under the npm alias `domutils-modern` and restores the legacy node predicates
from domhandler. Run `npm ls domutils domutils-modern` after a clean install
and check that every consumer uses the adapter. Remove it when all consumers
accept the patched API directly. The HTML size and nesting limits remain in
place independently.

CI runs both commands offline. Yomi serves its own /v4 API. No release check or runtime feature requires a hosted Jikan instance. The release script starts a loopback HTTP
server with in-memory SQLite, a small crosswalk and fixture pages. It checks
the plain and configured manifests with the [Stremio linter](https://github.com/Stremio/stremio-addon-linter),
opens grouped Re:Zero metadata, checks unique video IDs, and requires 32
simultaneous cold requests for the same resource to share one upstream fetch.
An injected 503 must serve the expired cached title with `X-Cache: STALE`.

## Running instance

Run from the source checkout against a local Yomi with the addon enabled.
Use the port published on the host. The check accepts a loopback HTTP origin
and refuses redirects. Cache misses can contact MAL and enrichment providers.

```bash
npm run release:api -- http://127.0.0.1:3000 --catalogs
```

The script compares its test cases with every GET in `/v4/openapi.json`.
It checks response envelopes, selected IDs and populated lists, a matching
ETag (304), disjoint ranking pages, combined credits, episode mappings and
six invalid requests. Add a case whenever the route inventory changes.
The mapping extensions have their own error envelope. A fresh studio index
may give no similar studios until another studio has been indexed.

Omit `--catalogs` to skip the addon pass. It supplies search terms, a studio
ID and sample Last Videos IDs, checks the returned cards for required fields
and duplicate IDs, and reports empty rows for review. This pass uses the
plain manifest. Personal rows need the separate client checks below.

## Optional integrations

| Command | What it checks |
| --- | --- |
| `npm run release:check -- --live` | Live MyAnimeList details, shared cast and staff page, catalog and grouped metadata |
| `npm run release:check -- --franchises` | Check 29 entries through local Yomi against MAL, then verify eight mapping boundaries. Includes the latest episode pages for One Piece and Detective Conan. |
| `npm run release:check -- --schema` | Verify the local OpenAPI document and six response types against [the checked-in contract](../scripts/local-contract.js). Runs by default offline. Add `--live` to test local parsing of current MAL pages. |
| `npm run release:check -- --live --episodes` | Fetch grouped series through Yomi for Re:Zero, Attack on Titan and Demon Slayer. Check 237 regular episodes for titles, release dates, summaries, thumbnail URLs and runtimes. Fetch six boundary images and verify their response types. |
| `npm run release:check -- --player` | Generate a one-second test clip with FFmpeg and decode it through mpv over loopback using the selected episode ID. Set `FFMPEG_BIN` and `MPV_BIN` to local executable paths if needed. |
| `npm run release:check -- --aio` | Parse the configured manifest, catalog previews and full metadata with the schemas in the locally installed `ghcr.io/viren070/aiostreams:v2.39.1` Docker image. The read-only container runs without networking. |

Set `YOMI_AIO_TEST_TAG=v2.39.2` to check a different locally installed
AIOStreams release with `--aio`. The check never pulls an image. It validates
schemas only. A running AIOStreams instance and player are checked separately.

Combine flags to reuse live requests. The schema check covers field presence
for full details, characters, staff, forum, reviews and recent user updates.
Values, ordering, nullability and pagination can differ across providers.
Optional artwork is stubbed. Episode providers run only with `--episodes`. The reported median and
p95 measure 100 serial loopback cache hits for one title. Record cold timing
separately because network latency and MAL throttling affect it.

## Episode numbering

The compact fixtures in `test/fixtures/franchise-*.json` are extracts from the
local crosswalk and AniBridge episode index. AniBridge seasons can differ from
IMDb. The addon applies corrections in `src/addon/franchise.js` to specific
MAL and IMDb ID pairs. The mapping API keeps its raw ranges and reports
ambiguous matches. Review the linked listings before updating any correction.

| MAL title ID | Expected IMDb result |
| --- | --- |
| 38524 | [Attack on Titan S3](https://www.imdb.com/title/tt2560140/episodes?season=3) part two begins at E13 |
| 51535 | Final Chapters [special one](https://www.imdb.com/title/tt21357640/) and [special two](https://www.imdb.com/title/tt27048168/) map to S4E29 and S4E30 |
| 47778, 51019, 55701 | [Demon Slayer S2](https://www.imdb.com/title/tt9335498/episodes/?season=2) continues at E8 after Mugen Train. Swordsmith Village and Hashira Training start [S3](https://www.imdb.com/title/tt9335498/episodes?season=3) and [S4](https://www.imdb.com/title/tt9335498/episodes?season=4) |
| 39587, 42203, 54857, 61316 | [Re:Zero S2](https://www.imdb.com/title/tt5607616/episodes/?year=2021) splits at E13/E14, followed by [S3](https://www.imdb.com/title/tt5607616/episodes/?year=2024) and [S4](https://www.imdb.com/title/tt5607616/episodes?season=4) |
| 20, 21 | [Naruto](https://www.imdb.com/title/tt0409591/episodes) E53 and [One Piece](https://www.imdb.com/title/tt0388629/episodes/) E62 retain absolute numbering in season one |
| 1 | Cowboy Bebop ends at S1E26 |

The [expanded cases](../test/fixtures/franchise-cases.json) cover long
runs, split seasons, OVAs, ONAs, TV specials and movies. Their counts for
ongoing series are recorded lower bounds. The offline tests exercise catalog
selection and metadata generation for every case. Use these references to
review changes to the local corrections.

- [Naruto Shippuden](https://www.imdb.com/title/tt6636106/),
  [Hunter x Hunter](https://www.imdb.com/title/tt2098220/episodes/) and
  [Dragon Ball Z](https://www.imdb.com/title/tt0121220/episodes/?year=1996)
  retain absolute episode numbers.
- [Bleach](https://www.imdb.com/title/tt0434665/episodes/) has 366 episodes.
  [Thousand-Year Blood War](https://www.imdb.com/title/tt14986406/episodes/?year=2024)
  has its own IMDb ID. The addon separates the two even if the local source
  crosswalk lists them under one series.
- [Jujutsu Kaisen](https://www.imdb.com/title/tt12343534/episodes?season=3)
  and [My Dress-Up Darling](https://www.imdb.com/title/tt15765670/episodes/?season=2)
  each have conflicting source entries for the same MAL season.
- [Fairy Tail S4](https://www.imdb.com/title/tt1528406/episodes/?season=4)
  keeps absolute numbers. The final series uses season eight.
- [Trust and Betrayal](https://www.imdb.com/title/tt0203082/) and
  [Reflection](https://www.imdb.com/title/tt0294885/) are independent OVAs.
  Entries mapped exclusively to season zero stay separate from the parent show.

For ongoing titles without a final count, Yomi reads the first and last
episode pages of its own API with a shared deadline. This avoids using
undated placeholder rows as a final count. A local episode listing can
lag a provider or include scheduled broadcasts.

For a split season, compare the MAL episode ordinal with the displayed
coordinate. Attack on Titan MAL 38524 starts at S3E13. The first MAL video
still ends in `:1`. Repairing a shifted page requires consecutive IDs and
ordinals, two distinct matching air dates and no date conflicts. For a
double broadcast in separate mode, check that Cinemeta details require a
unique matching title. Test a long series twice to allow incremental fills.

Shared show IDs require one pilot and non-overlapping episode slots on the
same TMDB series. The pilot supplies the main metadata. Cinemeta supplies details across seasons in a single request. Its Demon Slayer
layout can split Mugen Train and Entertainment District. Yomi requires a
complete recognized layout before using those arc titles. Season zero retains
numbered labels when providers disagree.

TVmaze supplies broadcast runtimes and images. Both providers must agree on
the IMDb show ID. Broadcast days can differ by one day. A unique episode
coordinate and nearby date can resolve a double broadcast. Otherwise the
date match must be unambiguous in both sources. Yomi preserves Kitsu fields
and never changes playable IDs based on a presentation provider.

Grouped MAL, AniList and Kitsu catalog windows count distinct displayed IDs.
Each request can scan up to eight provider pages through page 500. Sequential
scrolling reuses up to 64 recent offsets for 30 minutes. A deep jump after
eviction or restart can return an empty page. Start from the first page to
rebuild the offsets. Rankings that change during scrolling may shift results.

## Client acceptance

Before tagging, use a disposable linked account and a refreshed mapping index.

1. Install the configured manifest in Stremio and through AIOStreams. Scroll
   several pages of a grouped catalog. Open a sequel and verify the selected
   episode ID reaches the intended stream provider.
2. Compare the same title with separate seasons enabled. Try a short alias
   and a misspelling with and without SFW enabled.
3. Check progress, upcoming air dates and recommendations against the linked
   provider. Disconnect the account and confirm the old manifest loses access.
   Keep capability URLs out of screenshots and logs.
4. Restart only the test Yomi container, keeping its data volume. Open a fresh
   Stremio guest through AIOStreams. Scroll the entire board so offscreen rows
   load. Compare the first and second loads against provider counts, including
   empty lists. Check for missing posters, progress notes and duplicate cards
   on page two of recommendations. Open a Trakt card and verify the season
   picker. Never record private URLs or watch history in the test report.

5. Use an authorized test film and a stream provider compatible with its
   ID. Confirm a stream appears, media time advances and the player decodes
   frames. Record any proxy or format limitations. Remove the temporary
   profile and test streams when finished.

Automated account tests use simulated responses. The optional player check
uses a synthetic clip. Yomi reads provider progress and leaves playback
history to the client or a separate tracker.
