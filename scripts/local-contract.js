'use strict';

const assert = require('node:assert/strict');

const sections = [
  '', 'full', 'characters', 'staff', 'episodes', 'episodes/{episode}', 'news',
  'forum', 'videos', 'videos/episodes', 'pictures', 'statistics', 'moreinfo',
  'recommendations', 'userupdates', 'reviews', 'relations', 'themes', 'external', 'streaming',
];

const required = {
  full: 'mal_id url images trailer approved titles title title_english title_japanese title_synonyms type source episodes status airing aired duration rating score scored_by rank popularity members favorites synopsis background season year broadcast producers licensors studios genres explicit_genres themes demographics relations theme external streaming',
  characters: 'character role favorites voice_actors',
  staff: 'person positions',
  person: 'mal_id name url images',
  forum: 'mal_id url title date author_username author_url comments last_comment',
  reviews: 'user mal_id url type reactions date review score tags is_spoiler is_preliminary episodes_watched',
  userupdates: 'user score status episodes_seen episodes_total date',
  user: 'username url images',
};

function fields(section, value) {
  for (const key of required[section].split(' ')) {
    assert.ok(value && Object.hasOwn(value, key), section + ' missing ' + key);
  }
}

function checkLocalContract(spec, samples) {
  for (const section of sections) {
    const path = '/v4/anime/{id}' + (section ? '/' + section : '');
    assert.ok(spec.paths[path]?.get, 'Missing local GET ' + path);
  }
  fields('full', samples.full);
  for (const section of ['characters', 'staff', 'forum', 'reviews', 'userupdates']) {
    const rows = samples[section];
    assert.ok(Array.isArray(rows) && rows.length, 'Empty ' + section);
    for (const row of rows) {
      fields(section, row);
      if (section === 'staff') fields('person', row.person);
      if (section === 'reviews' || section === 'userupdates') fields('user', row.user);
    }
  }
  console.log('Local API contract passed for', sections.length, 'GET routes and six response samples.');
}

module.exports = { checkLocalContract };
