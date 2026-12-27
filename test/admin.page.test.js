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

test('the manifest builder reports oversized selections without silently dropping lists', () => {
  assert.match(html, /if \(catalogs.length > 64\)/);
  assert.doesNotMatch(html, /catalogs\.slice\(0, 64\)/);
});

test('locking clears manual URLs and ignores a late account response', async () => {
  const vm = require('node:vm');
  const elements = new Map();
  const element = () => ({
    dataset: {}, value: '', handlers: {}, classList: { toggle() {} },
    append() {}, setAttribute() {},
    addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); },
    click() { return this.handlers.click[0](); },
  });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const tab = element();
  const document = {
    createElement: element, getElementById: get, querySelector: () => null,
    querySelectorAll: (query) => query === '.tab-btn' ? [tab] : [],
    addEventListener() {},
  };
  const accounts = Promise.withResolvers();
  const fetch = async (url) => ({
    ok: true,
    json: async () => url === '/api/accounts/list' ? accounts.promise : { pruned: 7, data: [] },
  });
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    window: {}, location: { pathname: '/admin' }, document, fetch,
  });
  get('token').value = 'test-token';
  get('token-save').click();
  await get('cache-prune').click();
  assert.match(get('status').textContent, /Pruned 7/);
  get('combined-copy-host').textContent = get('b-manual-host').textContent = 'private link';
  get('token-lock').click();
  accounts.resolve({ data: [{ handle: 'test', provider: 'mal', status: 'linked' }] });
  await new Promise(setImmediate);
  assert.equal(get('combined-copy-host').textContent, '');
  assert.equal(get('b-manual-host').textContent, '');
  assert.equal(get('b-acct-picker-wrap').hidden, true);
  assert.equal(get('combined-manifest-btn').hidden, true);
  assert.equal(tab.handlers.click.length, 1);
});
