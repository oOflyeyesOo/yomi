// Shared pre-encryption guard for the two encrypted stores (settings and
// linked tracking accounts).
//
// A missing or rotated master key must never silently re-key a store: a write
// encrypted under a new key leaves every existing row undecryptable while the
// store still reports success. Before either store encrypts anything it asks
// this guard whether the current key can still read what is stored.
//
// Rules:
// - no encrypted value exists: pass (genuine first use may provision a key);
// - at least one stored value decrypts: pass (an isolated corrupt row is not
//   evidence of key loss);
// - stored ciphertext exists and none of it decrypts: throw StoreGuardError.
//
// The guard scans both tables on purpose: settings may be empty while account
// tokens exist, or the other way round. Nothing here logs, and the error text
// never includes a setting name, handle, ciphertext, path or key material.
const db = require('../db');
const secrets = require('./secrets');

class StoreGuardError extends Error {
  constructor() {
    super('stored secrets cannot be decrypted: restore the master key or delete them');
    this.name = 'StoreGuardError';
    this.code = 'STORE_LOCKED';
  }
}

// Every encrypted value with the AAD name it was sealed under.
function storedSecrets() {
  const items = [];
  for (const row of db.prepare('SELECT name, value FROM settings').all()) {
    items.push({ name: row.name, payload: row.value });
  }
  for (const row of db.prepare('SELECT provider, handle, access_token, refresh_token FROM linked_accounts').all()) {
    if (row.access_token) items.push({ name: `${row.provider}:${row.handle}:access`, payload: row.access_token });
    if (row.refresh_token) items.push({ name: `${row.provider}:${row.handle}:refresh`, payload: row.refresh_token });
  }
  return items;
}

function assertStoredSecretsReadable() {
  const items = storedSecrets();
  if (items.length === 0) return;
  for (const item of items) {
    try {
      secrets.decrypt(item.name, item.payload);
      return;
    } catch (err) {
      // A malformed key is a configuration error, not a corrupt row.
      if (err && err.code === 'INVALID_SECRET_KEY') throw err;
      // One corrupt row must not hide a readable one; try the next.
    }
  }
  throw new StoreGuardError();
}

module.exports = { assertStoredSecretsReadable, StoreGuardError };
