# Changelog (MCP server)

## 1.1.1 - 2026-10-18
- Tool text only: new server `instructions` (screen_names is the only screening and only paid tool; what list_sources and list_cache_status are each for; a screen_names run is the refresh path, there is no separate refresh tool). list_sources WHEN NOT TO USE now names list_cache_status for freshness. No tool names, schemas, limits or prices changed.
- Docs: SECURITY.md describes the free list_cache_status reader (read-only Apify API calls with your own token); support and security contact is info@getfairquery.com; Dependabot config.

## 1.1.0 - 2026-10-18
- New free tool `list_cache_status`: per list, whether a parsed copy is cached in your Apify account (store `fairquery-sanctions-list-cache`), when it was downloaded, the source publication date, entry count, and whether the next screen_names run reuses or re-downloads it. GET-only Apify API reads; needs APIFY_TOKEN, starts no run, charges no event.
- Reads small `meta-<LIST>-v1` records when present, otherwise the cached list record itself (fallback for caches written by older Actor builds).
- Actor: `writeCache` now also writes the small `meta-<LIST>-v1` JSON record (format, list, fetched_at, version, entries, bytes) after each cached list; unit test added. Deployed in Actor build 0.1.13 on 2026-10-18; lists cached before that are read through the fallback until they are re-downloaded.
- screen_names WHEN NOT TO USE points to list_cache_status. Smoke test covers the new tool offline against a mocked Apify API; CI runs the offline MCP smoke test.

## 1.0.5 - 2026-10-18
- Tool text only (Glama conciseness pass): screen_names RETURNS shortened to what `outputSchema` does not say; prices appear only under COST (PARAMETERS and schema text say "billed per name/entry").
- sanctions_list_sources: COST/RETURNS/PARAMETERS no longer overlap; RETURNS says what sources[].id and score_scale are for.
- No tool names, input or output schemas, limits, behavior or prices changed.
- Version 1.0.4 was used only as a Glama release label; the package skips it.
