// Local title/alias search index (roadmap P3 "Local search index").
//
// Dependency-free and side-effect free: callers feed it { malId, titles }
// records (MAL titles, synonyms, Kitsu snapshot names, ...) and search
// returns ranked MAL ids. Matching is deliberately strict — every query
// token must prefix-match a token of some indexed title, so a near miss
// yields nothing instead of a wrong anime. Persistence lives with the
// caller (refresh.js writes alias-index.json via toJSON()).
//
// Titles are normalized for matching but never for display: each entry
// keeps the first original spelling it was added with (displayTitle), and
// get() returns that spelling rather than the normalized English form.
// Query work is bounded (MAX_QUERY_LENGTH / MAX_QUERY_TOKENS) so a hostile
// or accidental giant search term cannot make matching expensive.

const DEFAULT_MAX_ENTRIES = 50000;
const INDEX_VERSION = 1;
const MAX_QUERY_LENGTH = 256;
const MAX_QUERY_TOKENS = 8;

function normalizeTitle(value) {
  return String(value == null ? '' : value)
    .normalize('NFKD')
    // Strip Latin diacritics only: Japanese dakuten (U+3099/U+309A) live
    // outside this range and must survive...
    .replace(/[\u0300-\u036f]/g, '')
    // ...and re-compose them (ガ instead of カ+゛) for stable tokens.
    .normalize('NFC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    // Keep every Unicode letter, mark and number so Japanese (and other
    // non-Latin) titles stay intact; punctuation becomes a separator.
    // Width variants fold together through NFKD (ｶﾞﾝﾀﾞﾑ === ガンダム).
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokenize(normalized) {
  return normalized ? normalized.split(' ').filter(Boolean) : [];
}

// One Latin spelling error, including a swapped pair. Short words,
// episode numbers and non-Latin text must still match exactly or by prefix.
function nearWord(a, b) {
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1 ||
      !/^[a-z]+$/.test(a) || !/^[a-z]+$/.test(b)) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) {
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  }
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function malIdOf(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number.parseInt(value, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function firstDisplayTitle(titles) {
  for (const title of titles) {
    if (typeof title !== 'string') continue;
    const trimmed = title.trim();
    if (trimmed && normalizeTitle(trimmed)) return trimmed;
  }
  return null;
}

function createAliasIndex(input) {
  const isPayload = !!input && typeof input === 'object' && Array.isArray(input.entries);
  const options = isPayload ? {} : input || {};
  const maxEntries =
    Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const byMal = new Map(); // malId -> { malId, titles: Set, displayTitle, type, year } in insertion order
  const postings = new Map(); // token -> Set<malId>
  let vocabulary;

  function indexTitle(malId, title) {
    for (const token of tokenize(title)) {
      let owners = postings.get(token);
      if (!owners) {
        postings.set(token, (owners = new Set()));
        vocabulary = null;
      }
      owners.add(malId);
    }
  }

  function evictOldest() {
    const oldest = byMal.keys().next();
    if (oldest.done) return;
    const malId = oldest.value;
    const entry = byMal.get(malId);
    byMal.delete(malId);
    for (const title of entry.titles) {
      for (const token of tokenize(title)) {
        const owners = postings.get(token);
        if (!owners) continue;
        owners.delete(malId);
        if (!owners.size) {
          postings.delete(token);
          vocabulary = null;
        }
      }
    }
  }

  const index = {
    get size() {
      return byMal.size;
    },

    /** Add/merge one record; returns true when a new title was indexed. */
    add(record) {
      const malId = malIdOf(record && record.malId);
      if (!malId) return false;
      const rawTitles = Array.isArray(record.titles) ? record.titles : [record.titles];
      const titles = rawTitles.map(normalizeTitle).filter(Boolean);
      if (!titles.length) return false;
      const hasDisplayTitle = Object.prototype.hasOwnProperty.call(record, 'displayTitle');
      const displayTitle = hasDisplayTitle
        ? typeof record.displayTitle === 'string' && record.displayTitle.trim()
          ? record.displayTitle.trim()
          : null
        : firstDisplayTitle(rawTitles);
      let entry = byMal.get(malId);
      if (!entry) {
        if (byMal.size >= maxEntries) evictOldest();
        entry = { malId, titles: new Set(), displayTitle, type: record.type || null, year: null };
        byMal.set(malId, entry);
      }
      let added = false;
      if (!entry.poster && typeof record.poster === 'string' && record.poster.length <= 2048) {
        try {
          const parsed = new URL(record.poster);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            entry.poster = parsed.href;
            added = true;
          }
        } catch { /* ignore invalid poster URL */ }
      }
      for (const title of titles) {
        if (entry.titles.has(title)) continue;
        entry.titles.add(title);
        indexTitle(malId, title);
        added = true;
      }
      if (record.type && !entry.type) entry.type = record.type;
      if (Number.isInteger(record.year) && !entry.year) entry.year = record.year;
      return added;
    },

    get(malId) {
      const entry = byMal.get(malIdOf(malId));
      return entry
        ? {
            malId: entry.malId,
            titles: [...entry.titles],
            displayTitle: entry.displayTitle || null,
            type: entry.type,
            year: entry.year,
            ...(entry.poster && { poster: entry.poster }),
          }
        : null;
    },

    /**
     * Ranked matches: exact title > title prefix > all-token prefix match.
     * Every query token must match, so unrelated titles never come back.
     * The query is capped before matching to bound the work it can cause.
     */
    search(term, searchOptions = {}) {
      const limit =
        Number.isInteger(searchOptions.limit) && searchOptions.limit > 0 ? searchOptions.limit : 25;
      const query = normalizeTitle(term).slice(0, MAX_QUERY_LENGTH);
      if (!query) return [];
      const queryTokens = tokenize(query).slice(0, MAX_QUERY_TOKENS);
      if (!queryTokens.length) return [];
      const knownTokens = vocabulary ||= [...postings.keys()].sort();
      let candidates = null;
      for (const queryToken of queryTokens) {
        const matched = new Set();
        let lo = 0, hi = knownTokens.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (knownTokens[mid] < queryToken) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < knownTokens.length; i++) {
          const token = knownTokens[i];
          if (!token.startsWith(queryToken)) break;
          for (const malId of postings.get(token)) matched.add(malId);
        }
        if (!matched.size) return [];
        candidates = candidates
          ? new Set([...candidates].filter((malId) => matched.has(malId)))
          : matched;
        if (!candidates.size) return [];
      }
      const results = [];
      for (const malId of candidates) {
        const entry = byMal.get(malId);
        if (!entry) continue;
        let best = null;
        for (const title of entry.titles) {
          const titleTokens = tokenize(title);
          let score = 0;
          if (title === query) score = 1000;
          else if (title.startsWith(query)) score = 600 + Math.round((query.length / title.length) * 100);
          else if (queryTokens.every((q) => titleTokens.some((t) => t.startsWith(q)))) score = 100;
          if (score && (!best || score > best.score)) best = { malId, title, score };
        }
        if (best) results.push(best);
      }
      results.sort((a, b) => b.score - a.score || a.malId - b.malId);
      return results.slice(0, limit);
    },

    // Opt-in, only after strict matching misses. The first 100 matches
    // bound sorting work and the index itself is capped at maxEntries.
    suggest(term, { limit = 25 } = {}) {
      const query = normalizeTitle(term);
      if (query.length < 3 || query.length > 128) return [];
      const words = tokenize(query);
      if (words.length > MAX_QUERY_TOKENS) return [];
      const hits = [];
      for (const entry of byMal.values()) {
        let best = null;
        for (const title of entry.titles) {
          const tokens = tokenize(title);
          let score = 0;
          if (title.replaceAll(' ', '') === query.replaceAll(' ', '')) score = 90;
          else if (tokens.length >= 3 && tokens.map((t) => t[0]).join('') === query) score = 80;
          else {
            const missing = words.filter((word) => !tokens.some((t) => t.startsWith(word)));
            if (missing.length === 1 && tokens.some((t) => nearWord(missing[0], t))) score = 60;
          }
          if (score && (!best || score > best.score)) best = { malId: entry.malId, title, score };
        }
        if (best) hits.push(best);
      }
      return hits.sort((a, b) => b.score - a.score || a.malId - b.malId).slice(0, limit);
    },

    toJSON() {
      return {
        version: INDEX_VERSION,
        entries: [...byMal.values()].map((entry) => ({
          malId: entry.malId,
          titles: [...entry.titles],
          displayTitle: entry.displayTitle,
          ...(entry.type ? { type: entry.type } : {}),
          ...(entry.year ? { year: entry.year } : {}),
          ...(entry.poster && { poster: entry.poster }),
        })),
      };
    },
  };

  if (isPayload) {
    for (const entry of input.entries) {
      if (!entry) continue;
      // An explicit displayTitle (even null) keeps legacy payloads from
      // showing a normalized title as if it were the original spelling.
      index.add({
        malId: entry.malId,
        titles: entry.titles,
        displayTitle: typeof entry.displayTitle === 'string' ? entry.displayTitle : null,
        type: entry.type,
        year: entry.year,
        poster: entry.poster,
      });
    }
  }
  return index;
}

function buildAliasIndex(records, options) {
  const index = createAliasIndex(options);
  for (const record of Array.isArray(records) ? records : []) {
    if (!record) continue;
    index.add(record);
  }
  return index;
}

module.exports = {
  nearWord,
  normalizeTitle,
  createAliasIndex,
  buildAliasIndex,
  DEFAULT_MAX_ENTRIES,
  MAX_QUERY_LENGTH,
  MAX_QUERY_TOKENS,
};
