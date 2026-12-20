'use strict';

// Operator-provided local ID mappings (P3).
//
// <dataDir>/local-mappings.json is an optional JSON array of rows:
//   [
//     { "malId": 1, "simklId": 12 },
//     { "malId": 2, "animePlanetSlug": "cowboy-bebop" },
//     { "malId": 3, "simklId": 12 }
//   ]
//
// Every row must carry a positive, safe malId; simklId and animePlanetSlug
// are optional. Invalid rows/fields are ignored instead of trusted: ids must
// be positive safe integers, slugs must be canonical Anime-Planet slugs
// ([a-z0-9-], 1-128 chars, hyphens preserved). When several MAL entries claim
// the same key the value is an array - resolution reports that as ambiguous
// instead of picking one.
//
// The returned maps are Map instances so operator-supplied keys such as
// "__proto__" stay ordinary keys. Resolution also accepts the plain-object
// form, which is what tests and hand-built state use.

const fs = require('node:fs');
const path = require('node:path');
const { isAnimePlanetSlug } = require('./ids');

const LOCAL_MAPPINGS_FILE = 'local-mappings.json';

function positiveSafeInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number.parseInt(value, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function addOwner(map, key, malId) {
  const owners = map.get(key);
  if (!owners) map.set(key, [malId]);
  else if (!owners.includes(malId)) owners.push(malId);
}

function emptyLocalMappings() {
  return { bySimklId: new Map(), byAnimePlanetSlug: new Map() };
}

/**
 * Load and validate <dataDir>/local-mappings.json.
 * A missing, unreadable or malformed file yields empty maps.
 * @param {string} dataDir
 * @returns {{bySimklId: Map<string, number[]>, byAnimePlanetSlug: Map<string, number[]>}}
 */
function loadLocalMappings(dataDir) {
  const result = emptyLocalMappings();
  if (typeof dataDir !== 'string' || !dataDir.trim()) return result;

  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(path.join(dataDir, LOCAL_MAPPINGS_FILE), 'utf8'));
  } catch {
    return result;
  }
  if (!Array.isArray(rows)) return result;

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const malId = positiveSafeInt(row.malId);
    if (!malId) continue;
    const simklId = positiveSafeInt(row.simklId);
    if (simklId) addOwner(result.bySimklId, String(simklId), malId);
    if (isAnimePlanetSlug(row.animePlanetSlug)) {
      addOwner(result.byAnimePlanetSlug, row.animePlanetSlug, malId);
    }
  }
  return result;
}

const MAX_LOCAL_MAPPINGS = 5000;

/**
 * Read the raw validated rows from <dataDir>/local-mappings.json for editing.
 */
function readLocalMappingsFile(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return [];
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(path.join(dataDir, LOCAL_MAPPINGS_FILE), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const malId = positiveSafeInt(row.malId);
    if (!malId) continue;
    const entry = { malId };
    const simklId = positiveSafeInt(row.simklId);
    if (simklId) entry.simklId = simklId;
    if (isAnimePlanetSlug(row.animePlanetSlug)) entry.animePlanetSlug = row.animePlanetSlug;
    if (entry.simklId || entry.animePlanetSlug) out.push(entry);
  }
  return out;
}

/**
 * Strictly validate and atomically write <dataDir>/local-mappings.json.
 * Throws an Error with code INVALID_LOCAL_MAPPINGS on bad input.
 */
function writeLocalMappingsFile(dataDir, rows) {
  if (!Array.isArray(rows) || rows.length > MAX_LOCAL_MAPPINGS) {
    const err = new Error('local mappings must be an array of at most 5000 rows');
    err.code = 'INVALID_LOCAL_MAPPINGS';
    throw err;
  }
  const clean = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      const err = new Error('each mapping row must be an object');
      err.code = 'INVALID_LOCAL_MAPPINGS';
      throw err;
    }
    const malId = positiveSafeInt(row.malId);
    if (!malId) {
      const err = new Error('each mapping row requires a positive integer malId');
      err.code = 'INVALID_LOCAL_MAPPINGS';
      throw err;
    }
    const entry = { malId };
    if (row.simklId !== undefined && row.simklId !== null && row.simklId !== '') {
      const simklId = positiveSafeInt(row.simklId);
      if (!simklId) {
        const err = new Error('simklId must be a positive integer');
        err.code = 'INVALID_LOCAL_MAPPINGS';
        throw err;
      }
      entry.simklId = simklId;
    }
    if (row.animePlanetSlug !== undefined && row.animePlanetSlug !== null && row.animePlanetSlug !== '') {
      const slug = typeof row.animePlanetSlug === 'string' ? row.animePlanetSlug.trim().toLowerCase() : '';
      if (!isAnimePlanetSlug(slug)) {
        const err = new Error('animePlanetSlug must match [a-z0-9-]');
        err.code = 'INVALID_LOCAL_MAPPINGS';
        throw err;
      }
      entry.animePlanetSlug = slug;
    }
    if (!entry.simklId && !entry.animePlanetSlug) {
      const err = new Error('each mapping row needs simklId or animePlanetSlug');
      err.code = 'INVALID_LOCAL_MAPPINGS';
      throw err;
    }
    clean.push(entry);
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, LOCAL_MAPPINGS_FILE);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, target);
  return clean;
}

module.exports = { loadLocalMappings, readLocalMappingsFile, writeLocalMappingsFile, LOCAL_MAPPINGS_FILE };
