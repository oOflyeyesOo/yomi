// Small TTL + LRU cache with single-flight loading.
//
// One cache per upstream surface keeps repeated addon meta work cheap:
// entries expire lazily on read, least-recently-used entries are evicted when
// the cache is full, and concurrent loads of the same key share one in-flight
// promise (single-flight). Negative results (null / empty) get their own,
// shorter TTL so a transient upstream miss cannot poison results until
// restart, and failed loads are never cached.

'use strict';

function createTtlCache(options = {}) {
  const maxSize = Number.isInteger(options.maxSize) && options.maxSize > 0 ? options.maxSize : 500;
  const defaultTtlMs = Number.isFinite(options.defaultTtlMs) ? options.defaultTtlMs : 60_000;
  const negativeTtlMs = Number.isFinite(options.negativeTtlMs) ? options.negativeTtlMs : defaultTtlMs;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const entries = new Map();
  const inflight = new Map();

  function lookup(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return null;
    }
    // Refresh recency: Map iteration order is the LRU order.
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function get(key) {
    const entry = lookup(key);
    return entry ? entry.value : undefined;
  }

  function has(key) {
    return lookup(key) !== null;
  }

  function set(key, value, ttlMs) {
    inflight.delete(key);
    const ttl = Number.isFinite(ttlMs) ? ttlMs : value == null ? negativeTtlMs : defaultTtlMs;
    entries.delete(key);
    if (ttl <= 0) return value; // caching disabled for this entry
    entries.set(key, { value: value === undefined ? null : value, expiresAt: now() + ttl });
    while (entries.size > maxSize) {
      entries.delete(entries.keys().next().value);
    }
    return value;
  }

  function ttlFor(value, ttlOption) {
    if (typeof ttlOption === 'function') return ttlOption(value);
    if (Number.isFinite(ttlOption)) return ttlOption;
    return value == null ? negativeTtlMs : defaultTtlMs;
  }

  /**
   * Cached load with single-flight. A rejected loader is not cached: the
   * in-flight entry is dropped so the next call retries.
   */
  function getOrLoad(key, loader, opts = {}) {
    const entry = lookup(key);
    if (entry) return Promise.resolve(entry.value);
    const pending = inflight.get(key);
    if (pending) return pending;
    // Defer the loader to a microtask: a synchronous throw must not reject
    // the promise before it is registered below, which would leave a
    // permanently rejected in-flight entry behind.
    const promise = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        // A clear, delete or explicit write may have superseded this load.
        if (inflight.get(key) === promise) set(key, value, ttlFor(value, opts.ttlMs));
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  }

  function remove(key) {
    inflight.delete(key);
    entries.delete(key);
  }

  function clear() {
    inflight.clear();
    entries.clear();
  }

  function prune() {
    const at = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(key);
    }
  }

  return {
    get,
    has,
    set,
    getOrLoad,
    delete: remove,
    clear,
    prune,
    size: () => entries.size,
    pendingSize: () => inflight.size,
  };
}

module.exports = { createTtlCache };
