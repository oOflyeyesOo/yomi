# Yomi Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make both Yomi entry points easy to discover and reliable to use.

**Architecture:** Validate upstream data before cache writes. Keep the homepage static and read existing JSON endpoints.

**Tech Stack:** Node 24, Express, SQLite, HTML/CSS/JS, GitHub Markdown.

**Spec:** [Approved direction](../specs/2026-12-16-yomi-discovery-design.md)

## Global Constraints

One service, no new runtime dependencies, preserve response shapes and attribution.
Use free subagents and local fixtures. Commit by task on `improve/yomi-discovery`.

## Review Focus

- Search pages straddling result 50 must be contiguous.
- A short final page must stop pagination.
- A challenge page must not replace a good anime record.
- Missing dates must not invent a release year.
- Health failures and blocked clipboard access must leave usable links.

---

### Task 1: Search correctness

- [ ] In `test/paginationStrict.test.js`, serve 57 ordered results. Assert page 2 at limit 10 starts at 11, page 2 at limit 30 returns 31–57 with `has_next_page === false`, and mixed include/exclude genres return 400 rather than silently dropping exclusions.
- [ ] Run `node --test test/paginationStrict.test.js` to reproduce failures.
- [ ] In `src/api/animeSearch.js`, validate before fetching, translate client offsets to cached 50-row chunks, slice across boundaries, preserve SFW filtering and derive client pagination from known bounds.
- [ ] Rerun the focused tests and commit passing changes.

### Task 2: Metadata reliability

- [ ] Add failing cases in `test/shortRoutes.test.js` for invalid or mismatched anime HTML (502 cold, last good data on refresh) and `test/addon.mapping.test.js` for a parsed 2009 date and absent year.
- [ ] Run `node --test test/shortRoutes.test.js test/addon.mapping.test.js` before and after changes.
- [ ] In `src/api/anime.js`, check title and requested ID inside `loadAnimeFull(id)` before caching. In `src/addon/mapping.js`, read `aired.prop.from.year` in `yearOf(entry)` while retaining existing fallbacks.
- [ ] Commit once both suites pass.

### Task 3: First run and README

- [ ] Replace Tunime branding in `public/index.html` with two equal actions: `/v4/anime/5114` and copy `/manifest.json` resolved against the current instance. Provide selectable text if copying fails.
- [ ] Read `/health` for status and individual dataset indicators. Check healthy, degraded, offline and empty states, keyboard use and mobile layout in a browser.
- [ ] Give `README.md` a matching original banner, Docker quick start, both actions, studio discovery, metadata limits, indexer and optional settings. Align Node requirements in `package.json` and `package-lock.json` with unflagged SQLite support.
- [ ] Check README links and examples, run `npm test`, `npm audit --omit=dev` and `git diff --check`, review remaining advisories and commit verified changes.
