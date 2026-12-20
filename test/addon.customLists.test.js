'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  normalizeCustomListUrl,
  readCustomLists,
  writeCustomLists,
  customListCatalogs,
  parseCustomListItem,
  fetchCustomListItems,
} = require('../src/addon/customLists');

test('normalizeCustomListUrl enforces HTTPS host allowlist and appends /json for mdblist', () => {
  assert.equal(
    normalizeCustomListUrl('https://mdblist.com/lists/user/anime'),
    'https://mdblist.com/lists/user/anime/json'
  );
  assert.equal(
    normalizeCustomListUrl('https://trakt.tv/users/alice/lists/favorites'),
    'https://trakt.tv/users/alice/lists/favorites'
  );
  assert.equal(normalizeCustomListUrl('http://mdblist.com/lists/user/anime'), null);
  assert.equal(normalizeCustomListUrl('https://evil.example/list.json'), null);
  assert.equal(normalizeCustomListUrl('https://user:pass@mdblist.com/lists/a'), null);
});

test('writeCustomLists validates strictly and round-trips cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-cl-'));
  try {
    const saved = writeCustomLists(dir, [
      { slug: 'cozy', name: 'Cozy Fantasy', url: 'https://mdblist.com/lists/u/cozy' },
    ]);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].source, 'mdblist');
    assert.equal(saved[0].url, 'https://mdblist.com/lists/u/cozy/json');
    assert.deepEqual(readCustomLists(dir), saved);
    assert.deepEqual(
      customListCatalogs(saved).map((c) => c.id),
      ['yomi-list-cozy']
    );
    assert.throws(() => writeCustomLists(dir, [{ slug: 'BAD_SLUG', name: 'X', url: 'https://mdblist.com/lists/u/a' }]));
    assert.throws(() => writeCustomLists(dir, [{ slug: 'evil', name: 'X', url: 'https://evil.example/x' }]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCustomListItem and fetchCustomListItems support MDBList and Trakt shapes', async () => {
  assert.deepEqual(
    parseCustomListItem({ title: 'Frieren', imdb_id: 'tt22248376', release_year: 2023, mediatype: 'show' }),
    { id: 'tt22248376', type: 'series', name: 'Frieren', releaseInfo: '2023' }
  );
  assert.deepEqual(
    parseCustomListItem({ show: { title: 'Cowboy Bebop', year: 1998, ids: { imdb: 'tt0213338' } } }),
    { id: 'tt0213338', type: 'series', name: 'Cowboy Bebop', releaseInfo: '1998' }
  );
  assert.equal(parseCustomListItem({ title: 'No ID' }), null);

  let seenUrl = '';
  let seenRedirect = '';
  const items = await fetchCustomListItems(
    { slug: 'favs', source: 'trakt', url: 'https://trakt.tv/users/alice/lists/favs' },
    {
      traktClientId: 'test-key',
      fetchImpl: async (url, opts) => {
        seenUrl = url;
        seenRedirect = opts.redirect;
        return {
          ok: true,
          json: async () => [
            { show: { title: 'Cowboy Bebop', year: 1998, ids: { imdb: 'tt0213338' } } },
            { show: { title: 'Cowboy Bebop', year: 1998, ids: { imdb: 'tt0213338' } } },
          ],
        };
      },
    }
  );
  assert.equal(seenUrl, 'https://api.trakt.tv/users/alice/lists/favs/items');
  assert.equal(seenRedirect, 'error');
  assert.equal(items.length, 1);
});
