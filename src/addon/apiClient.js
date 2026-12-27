// Client for the addon's calls to Yomi's own /v4 API.
//
// Extracted from router.js getJson. When YOMI_BASE_URL is unset the target is
// this same process over loopback, and only that implicit target is trusted
// with the per-process x-yomi-internal token. A configured base may be remote
// (or a proxy in front of this process), so it never receives the token and
// keeps normal redirect handling.

const { PORT, YOMI_BASE_URL, INTERNAL_TOKEN } = require('../config');

// Same upstream budget as the rest of the addon's provider calls.
const UPSTREAM_TIMEOUT_MS = 10000;

const IS_INTERNAL = !YOMI_BASE_URL;
const BASE_URL = (YOMI_BASE_URL || `http://127.0.0.1:${PORT}/v4`).replace(/\/+$/, '');

// Errors leaving this client stay safe for logs and health output: no target
// path or query, no raw upstream error text, and no cause chain carrying either.
function isTimeout(err) {
  return err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError';
}

/**
 * GET `pathname` from the Yomi API and parse the JSON body.
 * @param {string} pathname
 * @param {{signal?: AbortSignal}} [options] Optional caller signal (e.g. a
 *   request deadline), combined with the fixed upstream timeout.
 */
async function getJson(pathname, { signal, includeStaff } = {}) {
  if (includeStaff && IS_INTERNAL && /^\/anime\/\d+\/characters$/.test(pathname)) pathname += '?include=staff';
  // A caller deadline that already fired means no request can still be useful:
  // fail like a timeout instead of opening a connection only to abort it.
  if (signal && signal.aborted) throw new Error('Yomi request timed out');
  const headers = { accept: 'application/json' };
  if (IS_INTERNAL) headers['x-yomi-internal'] = INTERNAL_TOKEN;
  // The caller's abort cancels work that can no longer be used; it never
  // extends or replaces the fixed upstream budget.
  const timeout = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let res;
  try {
    res = await fetch(`${BASE_URL}${pathname}`, {
      signal: bounded,
      headers,
      // Redirects on the trusted loopback call could carry the token to a
      // different origin, so they are an error there; a configured base is an
      // ordinary HTTP client and follows them.
      ...(IS_INTERNAL ? { redirect: 'error' } : {}),
    });
  } catch (err) {
    // fetch errors embed the target URL in their cause chain, so they are
    // replaced instead of forwarded. A caller abort (deadline) reads as a
    // timeout: that is why the caller stopped waiting.
    const timedOut = isTimeout(err) || Boolean(signal && signal.aborted);
    throw new Error(timedOut ? 'Yomi request timed out' : 'Yomi request failed');
  }
  if (!res.ok) {
    const err = new Error(`Yomi request failed -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
  try {
    return await res.json();
  } catch {
    // JSON.parse errors quote the offending body, which may be an upstream
    // error page.
    const err = new Error(`Yomi request returned invalid JSON -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
}

module.exports = { getJson };
