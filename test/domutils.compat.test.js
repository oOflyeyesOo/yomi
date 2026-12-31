'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

test('every HTML parser and selector resolves the patched traversal implementation', () => {
  const modern = require('domutils-modern');
  for (const name of ['cheerio', 'cheerio-select', 'css-select', 'htmlparser2']) {
    const adapter = createRequire(require.resolve(name))('domutils');
    for (const method of ['find', 'findAll', 'findOne', 'removeSubsets', 'textContent', 'getFeed']) {
      assert.equal(typeof modern[method], 'function');
      assert.equal(adapter[method], modern[method], name + ' ' + method);
    }
  }
  const $ = require('cheerio').load('<section><p>one</p><!-- gap --><p><b>two</b></p></section>');
  assert.equal($('section > p + p:has(b)').text(), 'two');
  assert.equal($('section, section > p').find('b').length, 1);
});
