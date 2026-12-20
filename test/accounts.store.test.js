// Linked-account store: opaque handles, encrypted OAuth tokens at rest, and
// safe public records that never expose token material.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { test, after } = require('node:test');

// Unique per run so parallel agents and repeated runs never share a database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-accounts-'));
process['env'].DB_PATH = path.join(tmpDir, 'cache.db');
process['env'].ANIME_META_DATA_DIR = tmpDir;
delete process['env'].YOMI_SECRET_KEY;

const db = require('../src/db');
const accounts = require('../src/accounts');

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function accountsError(code, status) {
  return (err) => err instanceof accounts.AccountsError && err.code === code && err.status === status;
}

test('createPending returns an opaque handle and a safe pending record', () => {
  const pending = accounts.createPending({ provider: 'anilist' });
  assert.match(pending.handle, /^ya_[A-Za-z0-9_-]{20,}$/);
  assert.deepStrictEqual(
    { provider: pending.provider, status: pending.status },
    { provider: 'anilist', status: 'pending' }
  );
  assert.ok(Number.isSafeInteger(pending.createdAt));

  const record = accounts.get(pending.handle);
  assert.strictEqual(record.handle, pending.handle);
  assert.strictEqual(record.provider, 'anilist');
  assert.strictEqual(record.status, 'pending');
  assert.ok(!('accessToken' in record) && !('refreshToken' in record));
  assert.ok(!('access_token' in record) && !('refresh_token' in record));
  assert.strictEqual(accounts.get(`ya_${'A'.repeat(24)}`), null, 'unknown handle reads as null');
  assert.ok(accounts.list().some((entry) => entry.handle === pending.handle));
});

test('invalid handles and providers fail with fixed 400 codes', () => {
  for (const bad of ['', 'ya_short', `xx_${'a'.repeat(30)}`, `ya_${'a'.repeat(19)}`, 42, null, undefined]) {
    assert.throws(() => accounts.get(bad), accountsError('INVALID_HANDLE', 400));
  }
  for (const bad of ['', 'not-a-provider', 'AniList', 42, undefined, null]) {
    assert.throws(() => accounts.createPending({ provider: bad }), accountsError('INVALID_PROVIDER', 400));
  }
  assert.throws(() => accounts.createPending(), accountsError('INVALID_PROVIDER', 400));
});

test('pending -> linked encrypts tokens at rest and getSecrets decrypts them', () => {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  const accessToken = 'SENTINEL-access-4b91';
  const refreshToken = 'SENTINEL-refresh-77aa';
  const linked = accounts.upsertLinked(handle, {
    provider: 'trakt',
    accountId: '12345',
    label: 'my trakt',
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
    scope: 'users:read',
    expiresAt: 1800000000000,
    refreshExpiresAt: 1900000000000,
    meta: { via: 'pin' },
  });
  assert.strictEqual(linked.status, 'linked');
  assert.strictEqual(linked.accountId, '12345');
  assert.deepStrictEqual(linked.meta, { via: 'pin' });

  const publicText = JSON.stringify([linked, accounts.get(handle), accounts.list()]);
  assert.ok(!publicText.includes(accessToken), 'no access token in public records');
  assert.ok(!publicText.includes(refreshToken), 'no refresh token in public records');
  assert.ok(!publicText.includes('access_token'), 'no token columns in public records');

  const row = db.prepare('SELECT * FROM linked_accounts WHERE handle = ?').get(handle);
  assert.ok(row.access_token !== accessToken && !row.access_token.includes(accessToken));
  assert.ok(row.refresh_token !== refreshToken && !row.refresh_token.includes(refreshToken));
  assert.match(row.access_token, /^v1:/, 'AES-GCM payload, not plaintext');

  assert.deepStrictEqual(accounts.getSecrets(handle), {
    handle,
    provider: 'trakt',
    accountId: '12345',
    status: 'linked',
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
    scope: 'users:read',
    expiresAt: 1800000000000,
    refreshExpiresAt: 1900000000000,
  });
});

test('ciphertext is bound to its account and purpose', () => {
  const first = accounts.createPending({ provider: 'simkl' });
  const second = accounts.createPending({ provider: 'simkl' });
  accounts.upsertLinked(first.handle, { provider: 'simkl', accessToken: 'token-first' });
  accounts.upsertLinked(second.handle, { provider: 'simkl', accessToken: 'token-second' });
  db.prepare(
    'UPDATE linked_accounts SET access_token = (SELECT access_token FROM linked_accounts WHERE handle = ?) WHERE handle = ?'
  ).run(second.handle, first.handle);
  assert.throws(() => accounts.getSecrets(first.handle), (err) => err.code === 'DECRYPT_FAILED');
});

test('wrong provider and non-pending handles are rejected', () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  assert.throws(
    () => accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'x' }),
    accountsError('PROVIDER_MISMATCH', 400)
  );
  const unknown = `ya_${'B'.repeat(24)}`;
  assert.throws(
    () => accounts.upsertLinked(unknown, { provider: 'anilist', accessToken: 'x' }),
    accountsError('ACCOUNT_NOT_FOUND', 404)
  );
  assert.throws(() => accounts.getSecrets(unknown), accountsError('ACCOUNT_NOT_FOUND', 404));

  accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'first' });
  assert.throws(
    () => accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'second' }),
    accountsError('ACCOUNT_NOT_PENDING', 400)
  );
});

test('invalid account fields are rejected before anything is stored', () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  const base = { provider: 'anilist' };
  assert.throws(() => accounts.upsertLinked(handle, base), accountsError('INVALID_ACCOUNT_FIELD', 400));
  assert.throws(
    () => accounts.upsertLinked(handle, { ...base, accessToken: 42 }),
    accountsError('INVALID_ACCOUNT_FIELD', 400)
  );
  assert.throws(
    () => accounts.upsertLinked(handle, { ...base, accessToken: 'x', expiresAt: 'soon' }),
    accountsError('INVALID_ACCOUNT_FIELD', 400)
  );
  assert.throws(
    () => accounts.upsertLinked(handle, { ...base, accessToken: 'x', meta: 'nope' }),
    accountsError('INVALID_ACCOUNT_FIELD', 400)
  );
  assert.strictEqual(accounts.get(handle).status, 'pending', 'a rejected upsert leaves the row pending');
});

test('markError stores a safe error code and keeps the tokens', () => {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'keep-me', meta: { via: 'pin' } });
  const record = accounts.markError(handle, 'PROVIDER_AUTH_FAILED');
  assert.strictEqual(record.status, 'error');
  assert.deepStrictEqual(record.meta, { via: 'pin', error: 'PROVIDER_AUTH_FAILED' });
  assert.ok(!JSON.stringify(record).includes('keep-me'));
  assert.strictEqual(accounts.getSecrets(handle).accessToken, 'keep-me');
  assert.throws(
    () => accounts.markError(handle, 'raw token keep-me'),
    accountsError('INVALID_ERROR_CODE', 400)
  );
  assert.throws(
    () => accounts.markError(`ya_${'C'.repeat(24)}`, 'SOME_CODE'),
    accountsError('ACCOUNT_NOT_FOUND', 404)
  );
});

test('list is sorted by most recently updated first', async () => {
  const first = accounts.createPending({ provider: 'anilist' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = accounts.createPending({ provider: 'trakt' });
  let handles = accounts.list().map((entry) => entry.handle);
  assert.ok(handles.indexOf(second.handle) < handles.indexOf(first.handle));

  await new Promise((resolve) => setTimeout(resolve, 5));
  accounts.markError(first.handle, 'TIMEOUT');
  handles = accounts.list().map((entry) => entry.handle);
  assert.ok(handles.indexOf(first.handle) < handles.indexOf(second.handle), 'an update moves a row to the top');
});

test('remove deletes by handle and reports whether a row existed', () => {
  const { handle } = accounts.createPending({ provider: 'simkl' });
  assert.strictEqual(accounts.remove(handle), true);
  assert.strictEqual(accounts.get(handle), null);
  assert.strictEqual(accounts.remove(handle), false);
  assert.throws(() => accounts.remove('not-a-handle'), accountsError('INVALID_HANDLE', 400));
});
test('updateTokens rotates or preserves tokens and keeps public records safe', () => {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, {
    provider: 'trakt',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    tokenType: 'bearer',
    scope: 'public',
    expiresAt: 1800000000000,
    refreshExpiresAt: 1900000000000,
  });
  const before = db.prepare('SELECT access_token, refresh_token FROM linked_accounts WHERE handle = ?').get(handle);

  const updated = accounts.updateTokens(handle, {
    accessToken: 'access-2',
    refreshToken: 'refresh-2',
    expiresAt: 1800000001000,
  });
  assert.strictEqual(updated.status, 'linked');
  const publicText = JSON.stringify(updated);
  assert.ok(!publicText.includes('access-2') && !publicText.includes('refresh-2'));

  let stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.accessToken, 'access-2');
  assert.strictEqual(stored.refreshToken, 'refresh-2');
  assert.strictEqual(stored.expiresAt, 1800000001000);
  assert.strictEqual(stored.refreshExpiresAt, 1900000000000, 'omitted fields are preserved');
  assert.strictEqual(stored.tokenType, 'bearer');

  const after = db.prepare('SELECT access_token, refresh_token FROM linked_accounts WHERE handle = ?').get(handle);
  assert.notStrictEqual(after.access_token, before.access_token);
  assert.ok(!after.access_token.includes('access-2'));
  assert.match(after.access_token, /^v1:/);

  accounts.updateTokens(handle, { accessToken: 'access-3' });
  stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.refreshToken, 'refresh-2', 'an omitted refresh token is preserved');
  assert.strictEqual(stored.accessToken, 'access-3');

  accounts.updateTokens(handle, { refreshToken: null });
  stored = accounts.getSecrets(handle);
  assert.strictEqual(stored.refreshToken, null, 'an explicit null clears it');
  assert.strictEqual(stored.accessToken, 'access-3');
});

test('updateTokens rejects pending accounts and token-less updates', () => {
  const { handle } = accounts.createPending({ provider: 'anilist' });
  assert.throws(() => accounts.updateTokens(handle, { accessToken: 'x' }), accountsError('ACCOUNT_NOT_LINKED', 400));
  accounts.upsertLinked(handle, { provider: 'anilist', accessToken: 'a', refreshToken: 'r' });
  assert.throws(
    () => accounts.updateTokens(handle, { accessToken: null, refreshToken: null }),
    accountsError('INVALID_ACCOUNT_FIELD', 400)
  );
  assert.strictEqual(accounts.getSecrets(handle).accessToken, 'a', 'a rejected update changes nothing');
});

test('writes are rejected when the database fell back to memory', () => {
  const { spawnSync } = require('node:child_process');
  const dbPath = path.resolve(__dirname, '../src/db.js');
  const accountsPath = path.resolve(__dirname, '../src/accounts.js');
  const script = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-accounts-fallback-'));
    process['env'].DB_PATH = path.join(tmp, 'cache.db');
    process['env'].ANIME_META_DATA_DIR = tmp;
    delete process['env'].YOMI_SECRET_KEY;
    const original = fs.mkdirSync;
    fs.mkdirSync = () => { const err = new Error('EACCES'); err.code = 'EACCES'; throw err; };
    let db;
    try { db = require(${JSON.stringify(dbPath)}); } finally { fs.mkdirSync = original; }
    const accounts = require(${JSON.stringify(accountsPath)});
    const handle = 'ya_' + 'a'.repeat(24);
    db.prepare("INSERT INTO linked_accounts (handle, provider, status, created_at, updated_at) VALUES (?, 'trakt', 'linked', 1, 1)").run(handle);
    const results = {};
    for (const [name, fn] of Object.entries({
      createPending: () => accounts.createPending({ provider: 'trakt' }),
      updateTokens: () => accounts.updateTokens(handle, { accessToken: 'x' }),
      markError: () => accounts.markError(handle, 'TIMEOUT'),
    })) {
      try { fn(); results[name] = 'ok'; } catch (err) { results[name] = err.code; }
    }
    console.log(JSON.stringify({ status: db.dbStatus(), results }));
    try { db.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.deepStrictEqual(payload.status, { mode: 'memory', fallback: true });
  assert.deepStrictEqual(payload.results, {
    createPending: 'ACCOUNTS_NOT_PERSISTENT',
    updateTokens: 'ACCOUNTS_NOT_PERSISTENT',
    markError: 'ACCOUNTS_NOT_PERSISTENT',
  });
});

test('a missing master key fails closed without provisioning a new one', () => {
  const keyPath = path.join(tmpDir, 'secret.key');
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'key-safety-token' });
  const saved = fs.readFileSync(keyPath);
  fs.rmSync(keyPath);
  try {
    assert.throws(() => accounts.getSecrets(handle), (err) => err.code === 'SECRETS_UNAVAILABLE');
    assert.strictEqual(fs.existsSync(keyPath), false, 'a read never creates key material');
  } finally {
    fs.writeFileSync(keyPath, saved, { mode: 0o600 });
  }
  assert.strictEqual(accounts.getSecrets(handle).accessToken, 'key-safety-token', 'the original key still decrypts');
});

test('writes are rejected on an explicit :memory: database, removal stays allowed', () => {
  const { spawnSync } = require('node:child_process');
  const dbPath = path.resolve(__dirname, '../src/db.js');
  const accountsPath = path.resolve(__dirname, '../src/accounts.js');
  const script = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    process['env'].DB_PATH = ':memory:';
    process['env'].ANIME_META_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'yomi-accounts-memory-'));
    delete process['env'].YOMI_SECRET_KEY;
    const db = require(${JSON.stringify(dbPath)});
    const accounts = require(${JSON.stringify(accountsPath)});
    const handle = 'ya_' + 'a'.repeat(24);
    db.prepare("INSERT INTO linked_accounts (handle, provider, status, created_at, updated_at) VALUES (?, 'trakt', 'linked', 1, 1)").run(handle);
    const results = {};
    for (const [name, fn] of Object.entries({
      createPending: () => accounts.createPending({ provider: 'trakt' }),
      updateTokens: () => accounts.updateTokens(handle, { accessToken: 'x' }),
      markError: () => accounts.markError(handle, 'TIMEOUT'),
      remove: () => accounts.remove(handle),
    })) {
      try { results[name] = fn(); } catch (err) { results[name] = err.code; }
    }
    console.log(JSON.stringify({ status: db.dbStatus(), results }));
    try { db.close(); } catch {}
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.deepStrictEqual(payload.status, { mode: 'memory', fallback: false });
  assert.deepStrictEqual(payload.results, {
    createPending: 'ACCOUNTS_NOT_PERSISTENT',
    updateTokens: 'ACCOUNTS_NOT_PERSISTENT',
    markError: 'ACCOUNTS_NOT_PERSISTENT',
    remove: true,
  });
});

test('updateTokens clears a stale meta.error and preserves other meta keys', () => {
  const { handle } = accounts.createPending({ provider: 'trakt' });
  accounts.upsertLinked(handle, { provider: 'trakt', accessToken: 'access-1', meta: { via: 'pin' } });
  accounts.markError(handle, 'expired');
  assert.deepStrictEqual(accounts.get(handle).meta, { via: 'pin', error: 'expired' });

  const updated = accounts.updateTokens(handle, { accessToken: 'access-2' });
  assert.strictEqual(updated.status, 'linked');
  assert.deepStrictEqual(updated.meta, { via: 'pin' }, 'the stale error is cleared, other keys stay');

  const explicit = accounts.updateTokens(handle, {
    accessToken: 'access-3',
    meta: { error: 'kept-on-purpose', note: 'x' },
  });
  assert.deepStrictEqual(explicit.meta, { error: 'kept-on-purpose', note: 'x' }, 'an explicit meta is respected');

  const only = accounts.createPending({ provider: 'simkl' });
  accounts.upsertLinked(only.handle, { provider: 'simkl', accessToken: 'simkl-access' });
  accounts.markError(only.handle, 'TIMEOUT');
  assert.deepStrictEqual(accounts.get(only.handle).meta, { error: 'TIMEOUT' });
  assert.strictEqual(accounts.updateTokens(only.handle, { accessToken: 'simkl-next' }).meta, null);
});