const { ApiError } = require('../errors');

// Hard ceiling for every paged endpoint: each distinct page value becomes
// its own cache row and its own upstream fetch, so walking page=1..N could
// exhaust disk. 500 is far past any real list's end; beyond it the request
// is rejected like any other invalid value instead of silently clamped.
// An explicit per-call max still wins over this default.
const MAX_PAGE = 500;

/**
 * Strict integer query parameter (Jikan v4 behaviour).
 *
 * Absent or empty returns the fallback. Anything that is not a plain
 * base-10 integer (letters, floats, exponent notation, comma-joined
 * repeats) or that falls outside [min, max] is a 400 - never silently
 * clamped or defaulted, so a client bug surfaces instead of serving the
 * wrong page. `page` is capped at MAX_PAGE unless the caller sets max.
 */
function intParam(req, name, { fallback, min, max } = {}) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return fallback;
  const text = String(raw);
  if (!/^-?\d+$/.test(text)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  const value = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(value)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  const upper = max === undefined && name === 'page' ? MAX_PAGE : max;
  if ((min !== undefined && value < min) || (upper !== undefined && value > upper)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return value;
}

/**
 * Boolean flag query parameter. A bare flag (`?sfw`), `true` and `1` are
 * true; `false` and `0` are false; anything else is a 400 (Jikan validates
 * these with Laravel's boolean rule). Absent returns the fallback.
 */
function boolParam(req, name, { fallback } = {}) {
  const raw = req.query[name];
  if (raw === undefined) return fallback;
  return parseBoolean(raw, name);
}

function parseBoolean(raw, name) {
  if (raw === '') return true;
  const text = String(raw).toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
}

/**
 * Enum query parameter (case-insensitive). Absent or empty returns the
 * fallback; a value outside the allowed list is a 400 instead of being
 * silently ignored.
 */
function enumParam(req, name, allowed, { fallback } = {}) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return fallback;
  return enumValue(raw, name, allowed);
}

function enumValue(raw, name, allowed) {
  const value = String(raw).toLowerCase();
  if (!allowed.includes(value)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return value;
}

/**
 * Strict decimal query parameter (Jikan's numeric validation): plain
 * integer or decimal notation only, optionally bounded.
 */
function floatParam(req, name, { min, max } = {}) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return undefined;
  const text = String(raw);
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  const value = Number.parseFloat(text);
  if (!Number.isFinite(value) || (min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return value;
}

module.exports = { MAX_PAGE, intParam, boolParam, parseBoolean, enumParam, enumValue, floatParam };
