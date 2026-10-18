# Changelog (MCP server)

## 1.1.0 - 2026-10-18
- New free tool `list_cache_status`: per list, whether a parsed copy is cached in your Apify account (store `fairquery-sanctions-list-cache`), when it was downloaded, the source publication date, entry count, and whether the next screen_names run reuses or re-downloads it. GET-only Apify API reads; needs APIFY_TOKEN, starts no run, charges no event.
- Reads small `meta-<LIST>-v1` records when present, otherwise the cached list record itself. The current Actor build writes no meta records, so this fallback is what runs today.
- screen_names WHEN NOT TO USE points to list_cache_status. Smoke test covers the new tool offline against a mocked Apify API; CI runs the offline MCP smoke test.

## 1.0.5 - 2026-10-18
- Tool text only (Glama conciseness pass): screen_names RETURNS shortened to what `outputSchema` does not say; prices appear only under COST (PARAMETERS and schema text say "billed per name/entry").
- sanctions_list_sources: COST/RETURNS/PARAMETERS no longer overlap; RETURNS says what sources[].id and score_scale are for.
- No tool names, input or output schemas, limits, behavior or prices changed.
- Version 1.0.4 was used only as a Glama release label; the package skips it.
