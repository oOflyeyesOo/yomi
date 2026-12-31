// Linked-account list fetchers. Every request goes through an injected fetch,
// so these tests never touch the network.
const assert = require('node:assert');
const { test } = require('node:test');

const providers = require('../src/linking/providers');
const { fetchAccountList, ListError } = require('../src/linking/lists');

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    const result = typeof route === 'function' ? route(options) : route;
    return {
      ok: result.ok !== false,
      status: result.status || 200,
      json: async () => result.body,
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const noNetwork = async (url) => {
  throw new Error(`no network expected: ${url}`);
};

test('anilist maps every status, resolves the viewer and normalizes entries', async () => {
  const mappings = {
    watching: 'CURRENT',
    plan: 'PLANNING',
    completed: 'COMPLETED',
    hold: 'PAUSED',
    dropped: 'DROPPED',
  };

  for (const [status, mapped] of Object.entries(mappings)) {
    const fetchImpl = fakeFetch({
      'https://graphql.anilist.co': (options) => {
        const sent = JSON.parse(options.body);
        assert.strictEqual(options.method, 'POST');
        assert.strictEqual(options.headers.authorization, 'Bearer anilist-token');
        if (sent.query.includes('Viewer')) return { body: { data: { Viewer: { id: 42 } } } };
        assert.match(sent.query, /MediaListCollection/);
        assert.deepStrictEqual(sent.variables, { status: mapped, userId: 42 });
        return {
          body: {
            data: {
              MediaListCollection: {
                lists: [
                  {
                    entries: [
                      {
                        progress: 3,
                        media: {
                          id: 21,
                          idMal: 5114,
                          title: { english: null, romaji: 'Fullmetal Alchemist', native: '鋼の錬金術師' },
                          coverImage: { large: 'https://img.example/large.jpg', medium: 'https://img.example/medium.jpg' },
                          episodes: 64,
                          seasonYear: null,
                          startDate: { year: 2009 },
                        },
                      },
                    ],
                  },
                  { entries: [{ progress: 1, media: null }] },
                ],
              },
            },
          },
        };
      },
    });

    const entries = await fetchAccountList({
      provider: 'anilist',
      accessToken: 'anilist-token',
      status,
      fetchImpl,
    });

    assert.deepStrictEqual(entries, [
      {
        anilistId: 21,
        malId: 5114,
        title: 'Fullmetal Alchemist',
        year: 2009,
        poster: 'https://img.example/large.jpg',
        progress: 3,
        total: 64,
        status,
      },
    ]);
  }
});

test('anilist prefers the english title and returns [] without lists', async () => {
  const fetchImpl = fakeFetch({
    'https://graphql.anilist.co': (options) => {
      const sent = JSON.parse(options.body);
      if (sent.query.includes('Viewer')) return { body: { data: { Viewer: { id: 42 } } } };
      return {
        body: {
          data: {
            MediaListCollection: {
              lists: [
                {
                  entries: [
                    {
                      progress: 0,
                      media: {
                        id: 1,
                        idMal: null,
                        title: { english: 'English', romaji: 'Romaji', native: 'Native' },
                        coverImage: { large: null, medium: 'https://img.example/medium.jpg' },
                        episodes: null,
                        seasonYear: 2013,
                        startDate: { year: null },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      };
    },
  });

  const entries = await fetchAccountList({
    provider: 'anilist',
    accessToken: 'anilist-token',
    status: 'completed',
    fetchImpl,
  });
  assert.deepStrictEqual(entries, [
    {
      anilistId: 1,
      title: 'English',
      year: 2013,
      poster: 'https://img.example/medium.jpg',
      progress: 0,
      status: 'completed',
    },
  ]);

  const empty = fakeFetch({
    'https://graphql.anilist.co': (options) => {
      const sent = JSON.parse(options.body);
      if (sent.query.includes('Viewer')) return { body: { data: { Viewer: { id: 42 } } } };
      return { body: { data: { MediaListCollection: null } } };
    },
  });
  assert.deepStrictEqual(
    await fetchAccountList({ provider: 'anilist', accessToken: 't', status: 'plan', fetchImpl: empty }),
    []
  );
});

test('anilist uses the stored account id without a viewer lookup', async () => {
  const fetchImpl = fakeFetch({
    'https://graphql.anilist.co': (options) => {
      const sent = JSON.parse(options.body);
      assert.ok(!sent.query.includes('Viewer'));
      assert.deepStrictEqual(sent.variables, { status: 'CURRENT', userId: 99 });
      return { body: { data: { MediaListCollection: { lists: [] } } } };
    },
  });
  assert.deepStrictEqual(
    await fetchAccountList({
      provider: 'anilist',
      accessToken: 't',
      status: 'watching',
      fetchImpl,
      accountId: '99',
    }),
    []
  );
});

test('anilist reports a provider error when the viewer cannot be resolved', async () => {
  const fetchImpl = fakeFetch({
    'https://graphql.anilist.co': () => ({ body: { data: { Viewer: null } } }),
  });
  await assert.rejects(
    () => fetchAccountList({ provider: 'anilist', accessToken: 't', status: 'watching', fetchImpl }),
    (err) => err instanceof ListError && err.code === 'provider_error'
  );
});

test('simkl maps every status, sends bearer auth and normalizes ids', async () => {
  const mappings = {
    watching: 'watching',
    plan: 'plantowatch',
    completed: 'completed',
    hold: 'hold',
    dropped: 'dropped',
  };

  for (const [status, mapped] of Object.entries(mappings)) {
    const url = `https://api.simkl.com/sync/all-items/anime/${mapped}?${providers.simklParams('simkl-client')}`;
    const fetchImpl = fakeFetch({
      [url]: (options) => {
        assert.strictEqual(options.headers.authorization, 'Bearer simkl-token');
        assert.strictEqual(options.headers['simkl-api-key'], undefined);
        assert.match(options.headers['user-agent'], /^yomi\//);
        return {
          body: {
            anime: [
              {
                watched_episodes_count: 7,
                total_episodes_count: 12,
                show: {
                  title: 'Mob Psycho 100',
                  year: 2016,
                  poster: '74/74415673dcdc9cdd',
                  ids: { simkl: 1, mal: '32106', imdb: 'tt5897304', anilist: 21507, kitsu: '1234' },
                },
              },
              { show: null },
            ],
          },
        };
      },
    });

    const entries = await fetchAccountList({
      provider: 'simkl',
      accessToken: 'simkl-token',
      status,
      fetchImpl,
      clientId: 'simkl-client',
    });

    assert.deepStrictEqual(entries, [
      {
        malId: 32106,
        imdbId: 'tt5897304',
        anilistId: 21507,
        kitsuId: 1234,
        title: 'Mob Psycho 100',
        year: 2016,
        poster: 'https://simkl.in/posters/74/74415673dcdc9cdd_m.webp',
        progress: 7,
        total: 12,
        status,
      },
    ]);
  }
});

test('simkl works without a client id and tolerates an empty body', async () => {
  const url = `https://api.simkl.com/sync/all-items/anime/plantowatch?${providers.simklParams()}`;
  const fetchImpl = fakeFetch({
    [url]: (options) => {
      assert.strictEqual(options.headers.authorization, 'Bearer simkl-token');
      return { body: {} };
    },
  });

  const entries = await fetchAccountList({
    provider: 'simkl',
    accessToken: 'simkl-token',
    status: 'plan',
    fetchImpl,
  });
  assert.deepStrictEqual(entries, []);
});

test('trakt plan reads the shows watchlist, keeps anime and normalizes entries', async () => {
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100': (options) => {
      assert.strictEqual(options.headers.authorization, 'Bearer trakt-token');
      assert.strictEqual(options.headers['trakt-api-key'], 'trakt-client');
      assert.strictEqual(options.headers['trakt-api-version'], '2');
      assert.match(options.headers['user-agent'], /^yomi\//);
      return {
        body: [
          {
            rank: 1,
            type: 'show',
            show: {
              title: 'Frieren',
              year: 2023,
              genres: ['anime', 'fantasy'],
              ids: { trakt: 1, imdb: 'tt22248376', tmdb: 2 },
              images: { poster: ['https://walter.example/poster.jpg'] },
            },
          },
          {
            rank: 2,
            type: 'show',
            show: { title: 'Not Anime', year: 2020, genres: ['drama'], ids: { imdb: 'tt9999999' }, images: { poster: [] } },
          },
          {
            rank: 3,
            type: 'show',
            // No genres: unknown, so it is kept rather than silently dropped.
            show: { title: 'Unknown Genre', year: 2019, ids: { imdb: 'tt1000003' } },
          },
        ],
      };
    },
  });

  const entries = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'plan',
    fetchImpl,
    clientId: 'trakt-client',
  });

  assert.deepStrictEqual(entries, [
    {
      imdbId: 'tt22248376',
      title: 'Frieren',
      year: 2023,
      poster: 'https://walter.example/poster.jpg',
      status: 'plan',
    },
    { imdbId: 'tt1000003', title: 'Unknown Genre', year: 2019, status: 'plan' },
  ]);
});

test('trakt derives watching and completed from watched-show progress', async () => {
  const watched = [
    {
      show: { title: 'Finished', year: 2020, genres: ['anime'], ids: { imdb: 'tt1000001' }, aired_episodes: 3 },
      seasons: [{ episodes: [{ plays: 1 }, { plays: 1 }] }, { episodes: [{ plays: 2 }] }],
    },
    {
      show: { title: 'Ongoing', year: 2021, genres: ['anime'], ids: { imdb: 'tt1000002' }, aired_episodes: 12 },
      seasons: [{ episodes: [{ plays: 1 }] }],
    },
    {
      show: { title: 'Not Anime', year: 2022, genres: ['drama'], ids: { imdb: 'tt1000004' }, aired_episodes: 1 },
      seasons: [{ episodes: [{ plays: 1 }] }],
    },
  ];
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watched/shows?extended=full&page=1&limit=100': () => ({ body: watched }),
  });

  const completed = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'completed',
    fetchImpl,
    clientId: 'trakt-client',
  });
  assert.deepStrictEqual(completed, [
    { imdbId: 'tt1000001', title: 'Finished', year: 2020, progress: 3, total: 3, status: 'completed' },
  ]);

  const watching = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'watching',
    fetchImpl,
    clientId: 'trakt-client',
  });
  assert.deepStrictEqual(watching, [
    { imdbId: 'tt1000002', title: 'Ongoing', year: 2021, progress: 1, total: 12, status: 'watching' },
  ]);

  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'trakt',
        accessToken: 'trakt-token',
        status: 'hold',
        fetchImpl,
        clientId: 'trakt-client',
      }),
    (err) => err instanceof ListError && err.code === 'unsupported_status'
  );
});

test('invalid input is rejected with fixed error codes', async () => {
  await assert.rejects(
    () => fetchAccountList({ provider: 'myanimelist', accessToken: 't', status: 'watching', fetchImpl: noNetwork }),
    (err) => err instanceof ListError && err.code === 'unsupported_provider'
  );
  await assert.rejects(
    () => fetchAccountList({ provider: 'anilist', accessToken: 't', status: 'rewatching', fetchImpl: noNetwork }),
    (err) => err instanceof ListError && err.code === 'unsupported_status'
  );
  await assert.rejects(
    () => fetchAccountList({ provider: 'anilist', accessToken: '  ', status: 'watching', fetchImpl: noNetwork }),
    (err) => err instanceof ListError && err.code === 'missing_token'
  );
  await assert.rejects(
    () => fetchAccountList({ provider: 'trakt', accessToken: 't', status: 'plan', fetchImpl: noNetwork }),
    (err) => err instanceof ListError && err.code === 'missing_client_id'
  );
});

test('provider failures never leak the token or raw error details', async () => {
  const unauthorized = fakeFetch({
    'https://graphql.anilist.co': () => ({
      ok: false,
      status: 401,
      body: { error: 'invalid_token', access_token: 'anilist-token' },
    }),
  });
  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'anilist',
        accessToken: 'anilist-token',
        status: 'watching',
        fetchImpl: unauthorized,
        accountId: 42,
      }),
    (err) => err instanceof ListError && err.code === 'unauthorized' && !err.message.includes('anilist-token')
  );

  const forbidden = fakeFetch({
    'https://graphql.anilist.co': () => ({ ok: false, status: 403, body: { error: 'Forbidden' } }),
  });
  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'anilist',
        accessToken: 'anilist-token',
        status: 'watching',
        fetchImpl: forbidden,
        accountId: 42,
      }),
    (err) => err instanceof ListError && err.code === 'provider_error'
  );

  const graphqlError = fakeFetch({
    'https://graphql.anilist.co': () => ({ body: { errors: [{ message: 'bad token anilist-token' }] } }),
  });
  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'anilist',
        accessToken: 'anilist-token',
        status: 'watching',
        fetchImpl: graphqlError,
        accountId: 42,
      }),
    (err) =>
      err instanceof ListError &&
      err.code === 'provider_error' &&
      !err.message.includes('anilist-token')
  );

  const offline = async () => {
    throw new Error('socket hang up at https://graphql.anilist.co');
  };
  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'anilist',
        accessToken: 'anilist-token',
        status: 'watching',
        fetchImpl: offline,
        accountId: 42,
      }),
    (err) =>
      err instanceof ListError &&
      err.code === 'network_error' &&
      err.message === 'could not reach anilist'
  );
});

test('fetchAccountList forwards the caller signal and reports cancellation', async () => {
  const controller = new AbortController();
  const fetchImpl = fakeFetch({
    'https://graphql.anilist.co': (options) => {
      assert.ok(options.signal instanceof AbortSignal);
      assert.notStrictEqual(options.signal, controller.signal);
      controller.abort();
      assert.strictEqual(options.signal.aborted, true);
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });

  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'anilist',
        accessToken: 't',
        status: 'watching',
        fetchImpl,
        accountId: 42,
        signal: controller.signal,
      }),
    (err) => err instanceof ListError && err.code === 'aborted'
  );
});
// ---- Trakt pagination ------------------------------------------------------

function watchlistRows(count, start = 0) {
  return Array.from({ length: count }, (_, i) => ({
    type: 'show',
    show: {
      title: `Watchlist ${start + i}`,
      year: 2000,
      genres: ['anime'],
      ids: { imdb: `tt${String(start + i).padStart(7, '0')}` },
    },
  }));
}

function watchedRows(count, start = 0) {
  return Array.from({ length: count }, (_, i) => ({
    show: {
      title: `Watched ${start + i}`,
      year: 2000,
      genres: ['anime'],
      ids: { imdb: `tt${String(start + i).padStart(7, '0')}` },
      aired_episodes: 1,
    },
    seasons: [{ episodes: [{ plays: 1 }] }],
  }));
}

test('trakt watchlist follows pages until a short page', async () => {
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100': () => ({ body: watchlistRows(100) }),
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=2&limit=100': () => ({ body: watchlistRows(2, 100) }),
  });

  const entries = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'plan',
    fetchImpl,
    clientId: 'trakt-client',
  });

  assert.strictEqual(entries.length, 102);
  assert.strictEqual(entries[100].title, 'Watchlist 100');
  assert.strictEqual(fetchImpl.calls.length, 2, 'a short page ends pagination');
});

test('trakt watched shows follows pages until a short page', async () => {
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watched/shows?extended=full&page=1&limit=100': () => ({ body: watchedRows(100) }),
    'https://api.trakt.tv/sync/watched/shows?extended=full&page=2&limit=100': () => ({ body: watchedRows(1, 100) }),
  });

  const entries = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'completed',
    fetchImpl,
    clientId: 'trakt-client',
  });

  assert.strictEqual(entries.length, 101);
  assert.strictEqual(entries[100].title, 'Watched 100');
  assert.strictEqual(fetchImpl.calls.length, 2, 'a short page ends pagination');
});

test('trakt pagination stops at the defensive page cap', async () => {
  const routes = {};
  for (let page = 1; page <= 50; page += 1) {
    routes[`https://api.trakt.tv/sync/watchlist/shows?extended=full&page=${page}&limit=100`] = () => ({
      body: watchlistRows(100, (page - 1) * 100),
    });
  }
  const fetchImpl = fakeFetch(routes);

  const entries = await fetchAccountList({
    provider: 'trakt',
    accessToken: 'trakt-token',
    status: 'plan',
    fetchImpl,
    clientId: 'trakt-client',
  });

  assert.strictEqual(entries.length, 5000);
  assert.strictEqual(fetchImpl.calls.length, 50, 'the cap stops a provider that never returns a short page');
});

test('trakt pagination keeps error mapping on later pages', async () => {
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100': () => ({ body: watchlistRows(100) }),
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=2&limit=100': () => ({
      ok: false,
      status: 429,
      body: {},
    }),
  });

  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'trakt',
        accessToken: 'trakt-token',
        status: 'plan',
        fetchImpl,
        clientId: 'trakt-client',
      }),
    (err) => err instanceof ListError && err.code === 'rate_limited'
  );
});

test('trakt pagination fails fast when the caller aborts', async () => {
  const controller = new AbortController();
  const fetchImpl = fakeFetch({
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=1&limit=100': () => ({ body: watchlistRows(100) }),
    'https://api.trakt.tv/sync/watchlist/shows?extended=full&page=2&limit=100': () => {
      controller.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });

  await assert.rejects(
    () =>
      fetchAccountList({
        provider: 'trakt',
        accessToken: 'trakt-token',
        status: 'plan',
        fetchImpl,
        clientId: 'trakt-client',
        signal: controller.signal,
      }),
    (err) => err instanceof ListError && err.code === 'aborted'
  );
});
test('Trakt stops fetching progress as soon as all anime have a match', async () => {
  const calls = [];
  const fetchImpl = async url => {
    const query = new URL(url).searchParams;
    calls.push(query.get('extended'));
    const show = { ids: { trakt: 123 }, title: 'Show', genres: ['anime'], aired_episodes: 1 };
    if (query.get('extended') === 'full') return Response.json([{ show }]);
    return Response.json([{ show, seasons: [{ number: 1, episodes: [{ plays: 1 }] }] }],
      { headers: { 'x-pagination-page-count': '10' } });
  };
  const rows = await fetchAccountList({ provider: 'trakt', accessToken: 'test', clientId: 'test',
    status: 'watching', allWatched: true, fetchImpl });
  assert.deepEqual(calls, ['full', 'progress']);
  assert.equal(rows[0].status, 'completed');
});

test('Trakt joins separate short progress pages by show ID without importing unrelated shows', async () => {
  const row = (trakt, genre) => ({
    show: { title: 'Series ' + trakt, ids: { trakt, imdb: 'tt' + trakt }, genres: [genre], aired_episodes: 2 },
  });
  const progress = (trakt, n) => ({
    show: { ids: { trakt } },
    seasons: [{ number: 0, episodes: [{ plays: 1 }] },
      { number: 1, episodes: Array.from({ length: n }, () => ({ plays: 2 })) }],
  });
  const fetchImpl = async (url) => {
    const params = new URL(url).searchParams;
    const extended = params.get('extended');
    const data = extended === 'full' ? [row(1, 'anime'), row(2, 'anime'), row(3, 'drama')]
      : params.get('page') === '1' ? [progress(3, 1), progress(2, 2)] : [progress(1, 1)];
    return Response.json(data, { headers: { 'x-pagination-page-count': extended === 'full' ? '1' : '2' } });
  };
  const read = (status) => fetchAccountList({ provider: 'trakt', accessToken: 'test', clientId: 'test', status, fetchImpl });
  assert.deepStrictEqual((await read('watching')).map((x) => [x.imdbId, x.progress]), [['tt1', 1]]);
  assert.deepStrictEqual((await read('completed')).map((x) => [x.imdbId, x.progress]), [['tt2', 2]]);
});
