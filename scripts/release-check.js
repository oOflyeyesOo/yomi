'use strict';

// Offline by default. --live uses MAL as the upstream for the local API.
// --aio validates real HTTP responses with the installed AIOStreams image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const live = ['--live', '--franchises'].some((flag) => process.argv.includes(flag));
const fixtures = path.resolve(__dirname, '../test/fixtures');
const read = (name) => fs.readFileSync(path.join(fixtures, name));
const servers = [];
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-release-'));

async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

async function main() {
  const flags = ['--live', '--franchises', '--schema', '--player', '--episodes', '--aio'];
  for (const flag of process.argv.slice(2)) assert.ok(flags.includes(flag), 'Unknown release check ' + flag);
  let hits = 0;
  let offline = false;
  const mal = await listen((req, res) => {
    hits++;
    if (offline) return res.writeHead(503).end();
    const pages = {
      '/anime/31240': 'anime_31240.html',
      '/anime/31240/_/characters': 'anime_31240_characters.html',
      '/anime/season': 'season_2026_summer.html',
    };
    const page = pages[req.url.split('?')[0]];
    const section = req.url.split('?')[0].split('/').at(-1);
    const link = '<a href="/profile/demo">demo</a>';
    const stub = {
      forum: '<table><tr><td id="topicrow1"></td><td><a href="/forum/?topicid=42">Discussion</a><span class="forum_postusername">' + link + '</span></td><td>1</td><td></td></tr></table>',
      reviews: '<div class="review-element"><div class="username">' + link + '</div><div class="text">Review</div><a href="/reviews.php?id=10">Open</a></div>',
      stats: '<table class="table-recently-updated"><tr><td>' + link + '</td><td>9</td><td>Watching</td><td>4 / 25</td><td>5 minutes ago</td></tr></table>',
    };
    if (stub[section]) return res.end('<meta property="og:url" content="https://myanimelist.net/anime/31240/_/' + section + '">' + stub[section]);
    if (!page) return res.writeHead(404).end();
    if (section === 'characters') return res.end(read(page).toString().replace('</body>',
      '<div class="border_solid"><h2>Staff</h2></div><table><tr><td></td><td><a href="/people/123/Demo">Demo</a><small>Director</small></td></tr></table></body>'));
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(read(page));
  });
  let app;
  const base = await listen((req, res) => app(req, res));
  Object.assign(process.env, {
    DB_PATH: ':memory:', ANIME_META_DATA_DIR: dataDir, ANIME_META_REFRESH_DISABLED: 'true',
    ANIME_META_CROSSWALK_PATH: path.join(fixtures, 'franchise-crosswalk.json'),
    MAL_BASE_URL: live ? 'https://myanimelist.net' : mal,
    YOMI_BASE_URL: base + '/v4', CACHE_STALE_GRACE_MS: '0', RATE_LIMIT_PER_MIN: '0',
    RATE_LIMIT_ENFORCE: 'false', STRICT_ORIGIN: 'false', YOMI_PUBLIC_URL: '',
  });
  app = require('../src/server');
  const { state } = require('../src/addon/state');
  state.episodeIndex = require('../test/fixtures/franchise-episodes.json');
  const external = require('../src/addon/external');
  // Artwork stays isolated. Live episode providers require --episodes.
  for (const key of ['getAnilistBanner', 'findLogoByTvdbId', 'tmdbFindByImdb', 'findTvdbPoster']) {
    external[key] = async () => null;
  }
  const episodes = process.argv.includes('--episodes');
  if (!episodes) {
    external.getEpisodes = async () => [];
    external.getSeriesVideos = async () => null;
    external.getAirings = async () => null;
  }
  const { encodePreferences } = require('../src/addon/preferences');
  const token = encodePreferences({
    catalogs: ['yomi-top-airing'], pageSize: 10, sfw: false, language: 'english',
    idPreference: 'mal', seasonGrouping: 'grouped',
  });
  async function get(route, status = 200) {
    const start = performance.now();
    const res = await fetch(base + route, { signal: AbortSignal.timeout(25000) });
    const body = await res.json();
    assert.equal(res.status, status, route + ' returned HTTP ' + res.status);
    return { ...body, cache: res.headers.get('x-cache'), ms: performance.now() - start };
  }

  const title = '/v4/anime/31240/full';
  const cold = await get(title);
  assert.equal(cold.data.mal_id, 31240);
  assert.equal(cold.cache, 'MISS');
  const warm = [];
  for (let i = 0; i < 100; i++) {
    const result = await get(title);
    assert.equal(result.cache, 'HIT');
    warm.push(result.ms);
  }
  warm.sort((a, b) => a - b);
  console.log({ source: live ? 'MAL' : 'fixture', coldMs: cold.ms, warmMedianMs: warm[49], warmP95Ms: warm[94] });
  if (live) await delay(1500);
  const staff = await get('/v4/anime/31240/staff');
  const cast = await get('/v4/anime/31240/characters');
  assert.equal(cast.cache, 'HIT');
  assert.ok(cast.data.length);
  if (live) assert.ok(staff.data.some((person) => person.positions.includes('Director')));
  console.log({ characters: cast.data.length, staff: staff.data.length });
  if (live) await delay(1500);
  const manifest = await get('/' + token + '/manifest.json');
  const { metas } = await get('/' + token + '/catalog/anime/yomi-top-airing.json');
  assert.equal(manifest.catalogs[0].id, 'yomi-top-airing');
  assert.ok(metas.length > 0 && metas.length <= 10);
  const { meta } = await get('/' + token + '/meta/anime/tt5607616.json');
  assert.ok(meta.videos.some((video) => video.id === 'tt5607616:2:14'));
  assert.equal(new Set(meta.videos.map((v) => v.id)).size, meta.videos.length);
  if (episodes) {
    const { franchise, groupedVideos } = require('../src/addon/franchise');
    for (const [id, expected] of [['tt5607616', 85], ['tt2560140', 89], ['tt9335498', 63]]) {
      const group = franchise(state, id, { seasonGrouping: 'grouped' });
      let videos;
      if (id === meta.id) videos = meta.videos;
      else if (live) {
        await delay(1500);
        const result = await get('/' + token + '/meta/anime/' + id + '.json');
        assert.equal(result.meta.id, id);
        videos = result.meta.videos;
      } else {
        const [series, airings] = await Promise.all([external.getSeriesVideos(id), external.getAirings(id)]);
        videos = groupedVideos(group, id, [], series, airings);
      }
      assert.equal(new Set(videos.map((v) => v.id)).size, videos.length);
      const regular = videos.filter((v) => v.season > 0);
      const rich = regular.filter((v) => v.title && !/^Episode \d+$/.test(v.title) && v.thumbnail && v.overview && v.released);
      console.log(id, rich.length, '/', regular.length, 'episodes with title, thumbnail, overview and release date');
      console.log(id, regular.filter((v) => v.runtime).length, 'with runtime');
      assert.equal(regular.length, expected);
      assert.equal(rich.length, expected);
      assert.ok(regular.every((v) => v.runtime), id + ' missing runtime');
      const dates = {
        tt5607616: [['2:14', '2021-01-06']],
        tt2560140: [['3:13', '2019-04'], ['4:30', '2023-11']],
        tt9335498: [['2:8', '2021-12-05'], ['3:1', '2023-04-09'], ['4:1', '2024-05-12']],
      };
      for (const [coordinate, date] of dates[id]) {
        const video = regular.find((v) => v.id === id + ':' + coordinate);
        assert.ok(video.released.startsWith(date), id + ':' + coordinate + ' date mismatch');
        if (!/^https:\/\/(static\.tvmaze\.com|episodes\.metahub\.space)\//.test(video.thumbnail)) {
          throw new Error('Unexpected thumbnail host for ' + video.id);
        }
        const image = await fetch(video.thumbnail, { redirect: 'error', signal: AbortSignal.timeout(10000) });
        assert.ok(image.ok && image.headers.get('content-type')?.startsWith('image/'), video.id + ' image ' + image.status);
        await image.body.cancel();
      }
    }
  }
  delete manifest.ms;
  delete manifest.cache;
  for (const payload of [manifest, await get('/manifest.json')]) {
    const result = require('stremio-addon-linter').lintManifest(payload);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
  }
  console.log('Stremio linter accepted both plain and configured manifests.');
  if (process.argv.includes('--aio')) {
    const tag = process.env.YOMI_AIO_TEST_TAG || 'v2.39.1';
    assert.match(tag, /^v\d+\.\d+\.\d+$/, 'Use a released AIOStreams version such as v2.39.2');
    const check = spawnSync('docker', [
      'run', '--rm', '-i', '--network', 'none', '--read-only', '--pull=never',
      'ghcr.io/viren070/aiostreams:' + tag, '-e', fs.readFileSync(path.join(__dirname, 'validate-aio.cjs'), 'utf8'),
    ], { input: JSON.stringify({ manifest, metas, meta }), encoding: 'utf8', timeout: 60000 });
    console.log(tag, check.stdout);
    if (check.error) throw check.error;
    assert.equal(check.status, 0, check.stderr);
  }
  if (process.argv.includes('--player')) {
    // A disposable loopback stream fixture exercises the requested episode
    // ID without installing an addon or touching a player's watch history.
    const clip = spawnSync(process.env.FFMPEG_BIN || 'ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12',
      '-t', '1', '-c:v', 'mpeg2video', '-f', 'mpegts', 'pipe:1',
    ], { timeout: 10000, windowsHide: true });
    if (clip.error) throw clip.error;
    assert.equal(clip.status, 0, clip.stderr.toString());
    const selected = meta.videos.find((v) => v.season === 2 && v.episode === 14);
    let opened = false;
    const origin = await listen((req, res) => {
      if (req.url !== '/tt5607616:2:14.ts') return res.writeHead(404).end();
      opened = true;
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': clip.stdout.length });
      res.end(clip.stdout);
    });
    const args = [
      '--no-config', '--load-scripts=no', '--ytdl=no', '--vo=null', '--ao=null',
      '--no-resume-playback', '--no-save-position-on-quit', '--frames=8',
      origin + '/' + selected.id + '.ts',
    ];
    const output = await require('node:util').promisify(require('node:child_process').execFile)(
      process.env.MPV_BIN || 'mpv', args, { timeout: 15000, windowsHide: true }
    );
    assert.ok(opened);
    assert.match(output.stdout + output.stderr, /VO: \[null\]/);
    console.log('mpv decoded a local test clip for', selected.id);
  }
  if (!live || process.argv.includes('--schema')) {
    const samples = { full: cold.data, characters: cast.data, staff: staff.data };
    for (const section of ['forum', 'reviews', 'userupdates']) {
      if (live) await delay(1500);
      samples[section] = (await get('/v4/anime/31240/' + section)).data;
    }
    require('./local-contract').checkLocalContract(await get('/v4/openapi.json'), samples);
  }
  if (!live) {
    const { clearCache } = require('../src/cache');
    clearCache();
    hits = 0;
    await Promise.all(Array.from({ length: 32 }, () => get(title)));
    assert.equal(hits, 1);
    require('../src/db').prepare('UPDATE cache SET cached_at = 0').run();
    offline = true;
    const stale = await get(title);
    assert.equal(stale.cache, 'STALE');
    assert.equal(stale.data.mal_id, 31240);
    console.log('32 concurrent misses shared one fetch. Upstream outage served stale data.');
  }
  if (process.argv.includes('--franchises')) {
    const { makeEpisodeLookup } = require('../src/addon/refresh');
    const { preferredPreview } = require('../src/addon/resolution');
    const cases = require('../test/fixtures/franchise-cases.json');
    for (const [id, name, type, count, expectedId, size] of cases) {
      await delay(1500);
      const { data } = await get('/v4/anime/' + id + '/full');
      assert.equal(data.mal_id, id);
      assert.equal(data.type, type, name);
      if (count !== null) assert.equal(data.episodes, count, name);
      const preview = preferredPreview(state, { id: 'mal:' + id }, { seasonGrouping: 'grouped' });
      assert.equal(preview.id, expectedId, name);
      if (count === null) {
        const { meta } = await get('/' + token + '/meta/anime/' + expectedId + '.json');
        assert.ok(meta.videos.length >= size, name + ' truncated');
        assert.equal(new Set(meta.videos.map((v) => v.id)).size, meta.videos.length);
        for (const [i, v] of meta.videos.entries()) {
          const prefix = expectedId.startsWith('tt') ? expectedId + ':1:' : expectedId + ':';
          assert.equal(v.id, prefix + (i + 1), name + ' episode out of order');
          assert.equal(v.episode, i + 1);
        }
        console.log(name, 'through episode', meta.videos.at(-1).episode);
      }
    }
    console.log('Local API verified', cases.length, 'franchise cases.');
    // Verify live MAL counts and compare mapped episode IDs with reviewed
    // IMDb boundaries. Ongoing titles may have an unknown final count.
    for (const [id, count, episode, expected] of [
      [38524, 10, 1, 'tt2560140:3:13'], [51535, 2, 2, 'tt2560140:4:30'],
      [47778, 11, 1, 'tt9335498:2:8'], [42203, 12, 1, 'tt5607616:2:14'],
      [61316, 19, 19, 'tt5607616:4:19'], [1, 26, 26, 'tt0213338:1:26'],
      [20, 220, 53, 'tt0409591:1:53'], [21, null, 62, 'tt0388629:1:62'],
    ]) {
      await delay(1500);
      const { data } = await get('/v4/anime/' + id + '/full');
      assert.equal(data.mal_id, id);
      if (count !== null) assert.equal(data.episodes, count, data.title);
      const { imdbId } = state.crosswalk.byMalId(id);
      const mapped = makeEpisodeLookup(state.episodeIndex, id, imdbId)(episode);
      assert.equal([mapped.imdbId, mapped.imdbSeason, mapped.imdbEpisode].join(':'), expected);
      console.log(id, data.title, data.episodes, 'episodes, mapped', episode, 'to', expected);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
