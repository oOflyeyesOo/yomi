// Static wiring checks for the admin console page. The page is dependency-free
// inline JavaScript, so these assertions pin the behaviour that matters for
// strict-Origin deployments and capability URL handling without a DOM harness.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

test('reads use POST aliases so STRICT_ORIGIN deployments accept them', () => {
  assert.match(html, /api\('\/api\/accounts\/list', \{ method: 'POST' \}\)/);
  assert.match(html, /'\/manifest-url', \{ method: 'POST' \}\)/);
  assert.ok(!/api\('\/api\/accounts'\)/.test(html), 'no Origin-less GET list read');
});

test('the manifest URL is only offered for linked accounts', () => {
  assert.match(html, /if \(statusText === 'linked'\) \{/);
  assert.match(html, /Disconnect this entry, then connect again to relink\./);
  assert.match(html, /e\.status !== 'pending'/);
});

test('clipboard failures fall back to a manual copy field', () => {
  assert.match(html, /navigator\.clipboard/);
  assert.match(html, /const showManualCopy = /);
  assert.match(html, /Clipboard unavailable/);
  assert.ok(!/showStatus\(url/.test(html), 'the capability URL never goes into the status line');
});

test('cancelling a flow removes the pending account on the server', () => {
  assert.match(html, /const cancelFlow = async \(state, trigger\) => \{/);
  assert.match(html, /encodeURIComponent\(state\.handle\), \{ method: 'DELETE' \}/);
});

test('settings source badges map env to its own class', () => {
  assert.match(html, /source === 'env' \? 'env' : 'default'/);
});

test('the admin token stays in sessionStorage only', () => {
  assert.match(html, /window\.sessionStorage/);
  assert.ok(!/localStorage/.test(html));
  assert.ok(!/document\.cookie/.test(html));
});
