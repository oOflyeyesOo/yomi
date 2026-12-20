'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { normalizeTemplate, buildPosterUrl, resolvePosterTemplate } = require('../src/addon/posterTemplate');

test('normalizeTemplate accepts valid http(s) templates and rejects invalid ones', () => {
  assert.equal(
    normalizeTemplate('  https://pictorium.local/p/clean/{type}/{imdb_id}.jpg  '),
    'https://pictorium.local/p/clean/{type}/{imdb_id}.jpg'
  );
  assert.equal(normalizeTemplate('ftp://bad.example/{imdb_id}.jpg'), null);
  assert.equal(normalizeTemplate(''), null);
  assert.equal(normalizeTemplate(null), null);
});

test('buildPosterUrl substitutes Pictorium, Posters+, and RPDB templates', () => {
  assert.equal(
    buildPosterUrl('https://pictorium.local/p/clean/{type}/{imdb_id}.jpg', { imdbId: 'TT1355642' }, 'series'),
    'https://pictorium.local/p/clean/series/tt1355642.jpg'
  );
  assert.equal(
    buildPosterUrl(
      'https://posters.example/poster?imdb_id={imdb_id}&tmdb_id={tmdb_id}&type={type}',
      { imdbId: 'tt1355642', tmdbId: 31911 },
      'movie'
    ),
    'https://posters.example/poster?imdb_id=tt1355642&tmdb_id=31911&type=movie'
  );
  assert.equal(
    buildPosterUrl('https://api.ratingposterdb.com/key/imdb/poster-default/{imdb_id}.jpg', { imdbId: 'tt0213338' }, 'series'),
    'https://api.ratingposterdb.com/key/imdb/poster-default/tt0213338.jpg'
  );
});

test('buildPosterUrl returns null when any referenced placeholder is missing', () => {
  assert.equal(
    buildPosterUrl('https://pictorium.local/p/clean/{type}/{imdb_id}.jpg', { malId: 5114 }, 'series'),
    null
  );
  assert.equal(
    buildPosterUrl('https://pictorium.local/poster?tmdb_id={tmdb_id}', { imdbId: 'tt1355642' }, 'series'),
    null
  );
});

test('resolvePosterTemplate applies template > rpdb:apiKey > topposters:apiKey precedence', () => {
  const makeStore = (map) => ({
    resolve: (name) => ({ value: map[name] || '' }),
  });

  assert.equal(
    resolvePosterTemplate(makeStore({
      'yomi:posterUrlTemplate': 'https://pictorium.local/p/{imdb_id}.jpg',
      'rpdb:apiKey': 'rpdb-key',
      'topposters:apiKey': 'tp-key',
    })),
    'https://pictorium.local/p/{imdb_id}.jpg'
  );

  assert.equal(
    resolvePosterTemplate(makeStore({
      'rpdb:apiKey': 't0-free-rpdb',
      'topposters:apiKey': 'tp-key',
    })),
    'https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/{imdb_id}.jpg'
  );

  assert.equal(
    resolvePosterTemplate(makeStore({
      'topposters:apiKey': 'tp key/1',
    })),
    'https://top-posters.com/tp%20key%2F1/imdb/poster/{imdb_id}.jpg'
  );

  assert.equal(resolvePosterTemplate(makeStore({})), null);
});
