// Master-key handling and authenticated encryption for user-supplied secrets.
//
// Values are encrypted with AES-256-GCM under a 32-byte master key. The
// setting name is bound as AAD, so a ciphertext moved to another setting name
// fails authentication instead of decrypting. The key comes from
// YOMI_SECRET_KEY when set (64 hex characters or base64 of 32 bytes),
// otherwise from a 32-byte secret.key file in ANIME_META_DATA_DIR, created
// with mode 0600 (best effort) on first use.
//
// Nothing here logs. Every error is fixed text: key material, file paths and
// plaintext must never reach logs or API responses.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../config');

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_FILE = 'secret.key';
const VERSION = 'v1';

class SecretError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecretError';
    this.code = code;
  }
}

function dataDir() {
  return process.env.ANIME_META_DATA_DIR || config.ANIME_META_DATA_DIR;
}

// 64 hex chars, or canonical base64/base64url encoding exactly 32 bytes.
function parseKey(raw) {
  const text = String(raw).trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]{43}$/.test(normalized)) return null;
  const key = Buffer.from(normalized, 'base64');
  if (key.length !== KEY_BYTES) return null;
  if (key.toString('base64').replace(/=+$/, '') !== normalized) return null;
  return key;
}

function envKey() {
  const raw = process.env.YOMI_SECRET_KEY;
  if (raw === undefined || raw === '') return null;
  const key = parseKey(raw);
  if (!key) {
    throw new SecretError(
      'INVALID_SECRET_KEY',
      'invalid YOMI_SECRET_KEY: expected 64 hex characters or base64 of 32 bytes'
    );
  }
  return key;
}

function keyFile() {
  return path.join(dataDir(), KEY_FILE);
}

function readKeyFile() {
  const contents = fs.readFileSync(keyFile());
  if (contents.length !== KEY_BYTES) {
    throw new SecretError('INVALID_SECRET_KEY', 'invalid secret.key: expected exactly 32 bytes');
  }
  return contents;
}

function createKeyFile() {
  try {
    fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
    const key = crypto.randomBytes(KEY_BYTES);
    try {
      fs.writeFileSync(keyFile(), key, { mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(keyFile(), 0o600); } catch {}
      return key;
    } catch (err) {
      // Lost a race with another process: use what it wrote.
      if (err && err.code === 'EEXIST') return readKeyFile();
      return null;
    }
  } catch {
    return null;
  }
}

function fileKey({ create = false } = {}) {
  try {
    return readKeyFile();
  } catch (err) {
    if (err instanceof SecretError) throw err;
    if (!err || err.code !== 'ENOENT' || !create) return null;
  }
  return createKeyFile();
}

// { key, source: 'env' | 'file' } or null when no key is available.
// Malformed key material throws INVALID_SECRET_KEY without echoing it.
function resolveKey({ create = false } = {}) {
  const fromEnv = envKey();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromFile = fileKey({ create });
  if (fromFile) return { key: fromFile, source: 'file' };
  return null;
}

// Safe to expose: never includes key material, only whether one resolves.
// Reads never provision key material: a status probe that creates a key
// would hide key loss, because old ciphertext becomes undecryptable under
// the new key. encrypt() passes create: true for genuine first use.
function keyStatus({ create = false } = {}) {
  try {
    const resolved = resolveKey({ create });
    return resolved
      ? { configured: true, source: resolved.source }
      : { configured: false, source: 'none' };
  } catch {
    return { configured: false, source: 'none' };
  }
}

function isConfigured() {
  return keyStatus().configured;
}

function keySource() {
  return keyStatus().source;
}

function encrypt(name, plaintext) {
  if (typeof name !== 'string' || name === '') {
    throw new SecretError('INVALID_NAME', 'invalid secret name');
  }
  if (typeof plaintext !== 'string') {
    throw new SecretError('INVALID_VALUE', 'secret value must be a string');
  }
  const resolved = resolveKey({ create: true });
  if (!resolved) {
    throw new SecretError('SECRETS_UNAVAILABLE', 'secret storage is unavailable: no master key');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', resolved.key, iv);
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

function decrypt(name, payload) {
  if (typeof name !== 'string' || name === '') {
    throw new SecretError('INVALID_NAME', 'invalid secret name');
  }
  if (typeof payload !== 'string') {
    throw new SecretError('INVALID_PAYLOAD', 'invalid secret payload');
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new SecretError('INVALID_PAYLOAD', 'invalid secret payload');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretError('INVALID_PAYLOAD', 'invalid secret payload');
  }
  const resolved = resolveKey({ create: false });
  if (!resolved) {
    throw new SecretError('SECRETS_UNAVAILABLE', 'secret storage is unavailable: no master key');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', resolved.key, iv);
    decipher.setAAD(Buffer.from(name, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretError('DECRYPT_FAILED', 'secret could not be decrypted');
  }
}

module.exports = { encrypt, decrypt, isConfigured, keySource, keyStatus, SecretError };
