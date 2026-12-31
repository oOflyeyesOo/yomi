'use strict';

// Cheerio's selector adapter still consumes the old domutils re-exports.
// Keep traversal, sorting, serialization and text extraction on patched v4.
const modern = require('domutils-modern');
const { isTag, isCDATA, isText, isComment, isDocument, hasChildren } = require('domhandler');

module.exports = {
  ...modern,
  isTag, isCDATA, isText, isComment, isDocument, hasChildren,
  findOneChild: (test, nodes) => nodes.find(test),
};
