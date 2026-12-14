const { ApiError } = require('../errors');

/**
 * Strict integer query parameter (Jikan v4 behaviour).
 *
 * Absent or empty returns the fallback. Anything that is not a plain
 * base-10 integer (letters, floats, exponent notation, comma-joined
 * repeats) or that falls outside [min, max] is a 400 — never silently
 * clamped or defaulted, so a client bug surfaces instead of serving the
 * wrong page.
 */
function intParam(req, name, { fallback, min, max } = {}) {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return fallback;
  const text = String(raw);
  if (!/^-?\d+$/.test(text)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  const value = Number.parseInt(text, 10);
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw new ApiError(400, 'BadRequestException', `Invalid ${name}: ${raw}`);
  }
  return value;
}

module.exports = { intParam };
