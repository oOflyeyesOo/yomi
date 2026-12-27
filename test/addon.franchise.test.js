'use strict';

process.env.DB_PATH = ':memory:';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadCrosswalk } = require('../src/addon/crosswalk');
const { loadMeta } = require('../src/addon/meta');
const { preferredPreview, resolveTitleId } = require('../src/addon/resolution');
const { makeEpisodeLookup } = require('../src/addon/refresh');
const external = require('../src/addon/external');

const state = {
  crosswalk: loadCrosswalk(require.resolve('./fixtures/franchise-crosswalk.json')),
  episodeIndex: require('./fixtures/franchise-episodes.json'),
};
const prefs = { seasonGrouping: 'grouped' };

for (const [name, malId, pilot, imdb, boundary, last] of [
  ['Attack on Titan', 38524, 16498, 'tt2560140', '3:13', '4:30'],
  ['Demon Slayer', 47778, 38000, 'tt9335498', '2:8', '4:8'],
  ['Re:Zero', 42203, 31240, 'tt5607616', '2:14', '4:19'],
]) {
  test(name + ' grouped preview opens a show with distinct episode IDs', async (t) => {
    for (const method of ['getAirings', 'getSeriesVideos', 'findLogoByTvdbId', 'getAnilistBanner', 'tmdbFindByImdb', 'findTvdbPoster']) {
      t.mock.method(external, method, async () => null);
    }
    t.mock.method(external, 'getEpisodes', async () => [{ attributes: { number: 1, canonicalTitle: 'Pilot' } }]);
    const preview = preferredPreview(state, { id: 'mal:' + malId }, prefs);
    assert.equal(preview.id, imdb);
    assert.equal((await resolveTitleId(state, imdb)).ambiguous, true);
    const calls = [];
    const getJson = async (path) => {
      calls.push(path);
      return { data: path.endsWith('/full') ? { mal_id: pilot, title: name, type: 'TV', episodes: 25 } : [] };
    };
    assert.equal(await loadMeta(state, 'anime', imdb, {}, getJson), null);
    const meta = await loadMeta(state, 'anime', preview.id, prefs, getJson);
    assert.deepEqual(calls, ['/anime/' + pilot + '/full', '/anime/' + pilot + '/characters']);
    assert.equal(meta.id, imdb);
    const ids = new Set(meta.videos.map((v) => v.id));
    assert.equal(ids.size, meta.videos.length);
    assert.equal(meta.videos.find((v) => v.id === imdb + ':1:1').title, 'Pilot');
    assert.ok(ids.has(imdb + ':' + boundary));
    assert.ok(ids.has(imdb + ':' + last));
    assert.ok(meta.videos.every((v) => v.id === [imdb, v.season, v.episode].join(':')));
  });
}

test('ambiguous extras and contradictory show ranges retain playable MAL IDs', () => {
  for (const id of [18397, 27957, 9253]) {
    const preview = { id: 'mal:' + id };
    assert.deepEqual(preferredPreview(state, preview, prefs), preview);
  }
  const changed = structuredClone(state.episodeIndex);
  changed[25777].ranges[0].s = 1;
  const preview = { id: 'mal:25777' };
  assert.deepEqual(preferredPreview({ ...state, episodeIndex: changed }, preview, prefs), preview);
  changed[25777].ranges[0].b = 9999999;
  assert.deepEqual(preferredPreview({ ...state, episodeIndex: changed }, preview, prefs), preview);
});

test('long-running, split, special and single-season show boundaries', () => {
  for (const [mal, imdb, number, season, episode] of [
    [1, 'tt0213338', 26, 1, 26], [21, 'tt0388629', 62, 1, 62],
    [20, 'tt0409591', 53, 1, 53], [38524, 'tt2560140', 1, 3, 13],
    [51535, 'tt2560140', 2, 4, 30], [47778, 'tt9335498', 11, 2, 18],
    [39587, 'tt5607616', 13, 2, 13], [42203, 'tt5607616', 1, 2, 14],
  ]) {
    assert.deepEqual(makeEpisodeLookup(state.episodeIndex, mal, imdb)(number),
      { imdbId: imdb, imdbSeason: season, imdbEpisode: episode });
  }
  assert.equal(makeEpisodeLookup(state.episodeIndex, 42203, 'tt9999')(1), null);
});

const { franchise, groupedVideos } = require('../src/addon/franchise');

test('series details fill gaps without replacing primary Kitsu titles or episode identity', async (t) => {
  external.__test.resetCaches();
  const id = 'tt5607616';
  const row = (episode) => ({
    id: id + ':2:' + episode, number: episode, episode, season: 2,
    name: 'Secondary ' + episode, overview: 'Summary', released: '2021-01-06',
    thumbnail: 'https://example.org/episode.jpg',
  });
  const videos = [
    { ...row(1), id: id + ':1:1', season: 1, name: 'Alternate pilot' },
    row(14), row(15), row(15), { ...row(16), number: 17 },
    { ...row(17), released: '2021-02-30', thumbnail: 'https://user:password@example.org/image' },
    { ...row(18), id: 'tt123:2:18' },
  ];
  const request = t.mock.method(global, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://v3-cinemeta.strem.io/meta/series/' + id + '.json');
    assert.equal(opts.redirect, 'error');
    return Response.json({ meta: { id, type: 'series', videos } });
  });
  const [details] = await Promise.all([external.getSeriesVideos(id), external.getSeriesVideos(id)]);
  assert.equal(request.mock.callCount(), 1);
  const pilot = { id: id + ':1:1', title: 'Kitsu pilot', episode: 1, season: 1 };
  const group = franchise(state, id, prefs);
  const list = groupedVideos(group, id, [pilot], details);
  const find = (suffix) => list.find((video) => video.id === id + ':' + suffix);
  assert.equal(find('1:1').title, 'Kitsu pilot');
  assert.equal(find('1:1').overview, 'Summary');
  assert.equal(pilot.overview, undefined);
  assert.equal(find('2:14').title, 'Secondary 14');
  assert.equal(find('2:14').released, '2021-01-06T00:00:00.000Z');
  assert.equal(find('2:14').thumbnail, 'https://example.org/episode.jpg');
  assert.equal(find('2:17').released, undefined);
  assert.equal(find('2:17').thumbnail, undefined);
  for (const n of [15, 16, 18]) assert.equal(find('2:' + n).title, 'Episode ' + n);
  assert.deepEqual(list.map((v) => v.id), groupedVideos(group, id, []).map((v) => v.id));
});

test('wrong series and outages fail closed, cache briefly and respect opt-out', async (t) => {
  external.__test.resetCaches();
  const request = t.mock.method(global, 'fetch', async () =>
    Response.json({ meta: { id: 'tt123', type: 'series', videos: [{ id: 'tt456:1:1', season: 1, episode: 1 }] } }));
  assert.equal(await external.getSeriesVideos('tt456'), null);
  request.mock.mockImplementation(async () => { throw new Error('timeout'); });
  assert.equal(await external.getSeriesVideos('tt789'), null);
  assert.equal(await external.getSeriesVideos('tt789'), null);
  assert.equal(await external.getSeriesVideos('tt789:1:2'), null);
  const before = process.env.CINEMETA_EPISODES;
  try {
    process.env.CINEMETA_EPISODES = 'false';
    assert.equal(await external.getSeriesVideos('tt999'), null);
  } finally {
    if (before === undefined) delete process.env.CINEMETA_EPISODES;
    else process.env.CINEMETA_EPISODES = before;
  }
  assert.equal(request.mock.callCount(), 2);
});

test('Demon Slayer supports both season layouts and rejects ambiguous partial arcs', () => {
  const id = 'tt9335498';
  const group = franchise(state, id, prefs);
  const run = (counts) => {
    const details = new Map();
    counts.forEach((count, i) => {
      for (let n = 1; n <= count; n++) {
        const name = (i + 2) + ':' + n;
        details.set(id + ':' + name, { title: name });
      }
    });
    const rows = groupedVideos(group, id, [], details);
    return ['2:8', '3:1', '4:1'].map((key) => rows.find((row) => row.id === id + ':' + key).title);
  };
  assert.deepEqual(run([7, 11, 11, 8]), ['3:1', '4:1', '5:1']);
  assert.deepEqual(run([18, 11, 8]), ['2:8', '3:1', '4:1']);
  assert.deepEqual(run([7, 11, 11]), ['Episode 8', 'Episode 1', 'Episode 1']);
});

test('broadcast dates match unique overnight shifts and reject competing dates', () => {
  const id = 'tt2560140';
  const group = franchise(state, id, prefs);
  const details = new Map([[id + ':4:30', { released: '2023-11-04T15:30:00Z' }]]);
  const alternate = { thumbnail: 'https://example.org/finale.jpg', runtime: '90 min' };
  const dates = new Map([['2023-11-05', alternate]]);
  const finale = () => groupedVideos(group, id, [], details, { dates }).find((v) => v.id === id + ':4:30');
  assert.equal(finale().runtime, '90 min');
  assert.equal(finale().thumbnail, alternate.thumbnail);
  dates.set('2023-11-03', alternate);
  assert.equal(finale().runtime, undefined);
  dates.delete('2023-11-03');
  details.set(id + ':4:29', { released: '2023-11-06' });
  assert.equal(finale().runtime, undefined);
  details.set(id + ':4:29', { released: '2023-11-04' });
  dates.set('2023-11-04', alternate);
  assert.equal(finale().runtime, undefined);
  const coordinates = new Map([['4:30', { ...alternate, day: '2023-11-05' }]]);
  const rows = groupedVideos(group, id, [], details, { dates, coordinates });
  assert.equal(rows.find((v) => v.id === id + ':4:30').runtime, '90 min');
  assert.equal(rows.find((v) => v.id === id + ':4:29').runtime, undefined);
});

test('TVmaze validates lookup host, series, image origin and duplicate broadcasts', async (t) => {
  external.__test.resetCaches();
  const location = 'https://api.tvmaze.com/shows/919';
  let target = location;
  const request = t.mock.method(global, 'fetch', async (url, options) => {
    if (url.startsWith('https://api.tvmaze.com/lookup/')) {
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 301, headers: { location: target } });
    }
    assert.equal(options.redirect, 'error');
    assert.equal(url, location + '?embed=episodeswithspecials');
    const row = { airstamp: '2023-11-05T15:10:00Z', runtime: 90, image: { medium: 'https://static.tvmaze.com/uploads/images/1.jpg' } };
    return Response.json({ externals: { imdb: 'tt2560140' }, _embedded: { episodeswithspecials: [
      row, { ...row, airstamp: '2023-11-06', image: { medium: 'https://other.example/image' } },
      { ...row, airstamp: '2023-11-07' }, { ...row, airstamp: '2023-11-07' },
    ] } });
  });
  const data = await external.getAirings('tt2560140');
  assert.equal(data.url, 'https://www.tvmaze.com/shows/919');
  assert.equal(data.dates.get('2023-11-05').runtime, '90 min');
  assert.equal(data.dates.get('2023-11-06').thumbnail, null);
  assert.equal(data.dates.get('2023-11-07'), null);
  assert.equal(await external.getAirings('tt999'), null);
  target = 'https://other.example/shows/919';
  assert.equal(await external.getAirings('tt998'), null);
  assert.equal(request.mock.callCount(), 5);
});

const cases = require('./fixtures/franchise-cases.json');

for (const [id, name, type, count, expectedId, size, boundary] of cases) {
  test(name + ' retains identity and playable coverage from catalog to metadata', async (t) => {
    for (const method of ['getAirings', 'getSeriesVideos', 'findImdbIdByTitle', 'findLogoByTvdbId',
      'getAnilistBanner', 'tmdbFindByImdb', 'findTvdbPoster', 'findKitsuIdByMalId']) {
      t.mock.method(external, method, async () => null);
    }
    const kitsu = t.mock.method(external, 'getEpisodes', async () => count === null
      ? Array.from({ length: size + 250 }, (_, i) => ({ attributes: {
        number: i + 1, seasonNumber: i >= 35 && i < 701 ? 16 : 1,
        canonicalTitle: i === 648 ? 'Episode 649 title' : null,
      } })) : []);
    const preview = preferredPreview(state, { id: 'mal:' + id }, prefs);
    assert.equal(preview.id, expectedId);
    const calls = [];
    const getJson = async (path) => {
      calls.push(path);
      const mal = Number(path.split('/')[2]);
      if (path.includes('/episodes?')) {
        const last = Math.ceil(size / 100);
        const page = Number(path.split('=')[1]);
        const start = (page - 1) * 100;
        return {
          pagination: { last_visible_page: last, has_next_page: page < last },
          data: Array.from({ length: Math.min(size - start, 100) }, (_, i) => ({
            mal_id: start + i + 1, title: 'Confirmed ' + (start + i + 1), aired: '2026-09-27',
          })),
        };
      }
      if (!path.endsWith('/full')) return { data: [] };
      const pilot = cases.find((item) => item[0] === mal);
      return { data: { mal_id: mal, title: name, type: pilot?.[2] || 'TV',
        airing: count === null, episodes: mal === id ? count : pilot?.[3] || 24 } };
    };
    const meta = await loadMeta(state, type === 'Movie' ? 'movie' : 'series', preview.id, prefs, getJson);
    assert.equal(meta.id, expectedId);
    if (type === 'Movie') {
      assert.equal(meta.type, 'movie');
      assert.equal(meta.videos, undefined);
      assert.equal(kitsu.mock.callCount(), 0);
      return;
    }
    assert.equal(meta.type, 'series');
    assert.equal(meta.videos.length, size);
    assert.equal(new Set(meta.videos.map((v) => v.id)).size, size);
    assert.ok(meta.videos.some((v) => v.season + ':' + v.episode === boundary));
    if (count === null) {
      assert.equal(meta.videos.at(-1).title, 'Confirmed ' + size);
      assert.equal(meta.videos[648].title, 'Episode 649 title');
      for (const [index, video] of meta.videos.entries()) {
        assert.equal(video.episode, index + 1);
        assert.equal(video.season, 1);
        assert.equal(video.id, expectedId + (id === 21 ? ':1:' : ':') + (index + 1));
      }
      assert.equal(calls.filter((path) => path.includes('/episodes?')).length, 2);
    }
    for (const video of meta.videos) {
      assert.equal(video.id, expectedId + ':' + (expectedId.startsWith('tt')
        ? video.season + ':' + video.episode : video.absoluteEpisode));
    }
  });
}

test('account-only IMDb fallback preserves a shared show without claiming a MAL owner', async (t) => {
  const id = 'tt5607616';
  const account = { accounts: ['test-account'] };
  const getJson = async () => assert.fail('must not choose an arbitrary MAL season');
  const record = {
    id, name: 'Test show', poster: 'https://example.org/poster.jpg',
    videos: new Map([
      [id + ':2:14', { title: 'Later', released: '2021-01-06' }],
      [id + ':1:1', { title: 'Pilot' }],
      [id + ':1:2', null],
    ]),
  };
  const lookup = t.mock.method(external, 'getSeriesRecord', async () => record);
  assert.equal(await loadMeta(state, 'anime', id, {}, getJson), null);
  assert.equal(await loadMeta(state, 'anime', id, { ...account, sfw: true }, getJson), null);
  assert.equal(await loadMeta(state, 'movie', id, account, getJson), null);
  assert.equal(lookup.mock.callCount(), 0);
  const meta = await loadMeta(state, 'anime', id, account, getJson);
  assert.equal(meta.id, id);
  assert.equal(meta.poster, record.poster);
  assert.deepEqual(meta.videos.map((v) => v.id), [id + ':1:1', id + ':2:14']);
  assert.equal(meta.videos[1].released, '2021-01-06T00:00:00.000Z');
  record.videos.delete(id + ':1:1');
  assert.equal(await loadMeta(state, 'anime', id, account, getJson), null);
});
