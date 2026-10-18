#!/usr/bin/env node
/**
 * Fairquery stdio MCP server for Apify Actor fairquery/sanctions-watchlist-screener.
 * Tools: screen_names (runs the Actor, needs APIFY_TOKEN), list_sources (free, local) and
 * list_cache_status (free, read-only Apify API reads of the list cache in the caller's account).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { CacheStatusError, cacheStatus } from './cache-status.js';
import { callActorTool, fail, getToken, ok, READ_ONLY_LOCAL, READ_ONLY_REMOTE, TOKEN_MISSING } from './common.js';

const ACTOR_ID = 'fairquery~sanctions-watchlist-screener';
const DISCLAIMER =
    'Not a certified screening service. Automated fuzzy matching against public lists downloaded at run time; results can contain false positives and miss matches. Review every potential match manually and consult official sources and legal counsel before acting.';
const LISTS = ['OFAC_SDN', 'OFAC_CONS', 'EU', 'UK', 'UN'] as const;

const SOURCES = [
    { id: 'OFAC_SDN', name: 'OFAC Specially Designated Nationals (SDN) List', authority: 'US Treasury OFAC', url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV' },
    { id: 'OFAC_CONS', name: 'OFAC Consolidated (non-SDN) Sanctions List', authority: 'US Treasury OFAC', url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV' },
    { id: 'EU', name: 'EU Consolidated Financial Sanctions List', authority: 'European Commission (DG FISMA)', url: 'https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content' },
    { id: 'UK', name: 'UK Sanctions List (incl. OFSI asset-freeze targets)', authority: 'UK FCDO / HM Treasury OFSI', url: 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv' },
    { id: 'UN', name: 'UN Security Council Consolidated List', authority: 'United Nations Security Council', url: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml' },
];

const INSTRUCTIONS = [
    'Fairquery Sanctions Screener: fuzzy name screening against OFAC SDN, OFAC Consolidated, EU, UK and UN lists. Not a certified compliance decision.',
    'screen_names is the only tool that screens and the only paid one (Apify Actor run with your APIFY_TOKEN; put all names in one call). list_sources (free, local) says which lists and authorities are covered. list_cache_status (free, read-only, needs APIFY_TOKEN) says how fresh the lists cached in your Apify account are, and so whether the next screen_names run reuses them (~2-5 s) or downloads them again (~10-40 s). There is no separate refresh tool: the next screen_names run downloads again any list cached more than 6 hours ago.',
].join(' ');

const server = new McpServer({ name: 'fairquery-sanctions-screener', version: '1.1.1' }, { instructions: INSTRUCTIONS });

server.registerTool(
    'screen_names',
    {
        title: 'Screen names against sanctions lists',
        description: [
            'WHAT: Fuzzy-match people or organisation names against the OFAC SDN, OFAC Consolidated (non-SDN), EU, UK and UN sanctions lists, from the official sources (cached in your Apify account for at most 6 h, otherwise re-downloaded; each row reports list publication dates). Order-, case- and diacritics-insensitive; optional country and date-of-birth filters per name.',
            'WHEN TO USE: KYC/KYB onboarding, vendor or counterparty checks, bulk re-screening of customer lists. Put all names into one call (lists are downloaded once per run).',
            'WHEN NOT TO USE: to see which lists/authorities are covered or to cite sources, call list_sources (free); to see how fresh the cached lists are, list_cache_status (free). Not a PEP or adverse-media check (see LIMITS).',
            'COST: paid. Runs Apify Actor fairquery/sanctions-watchlist-screener with your APIFY_TOKEN; pay-per-event "name-screened": $0.003 per name that gets a screening row, match or no match, plus a $0.007 start fee per call (one run); nothing is charged per name if no list could be loaded, and error rows are free. 200 names in one call ~ $0.61. Lists load in ~2-5 s from a cache in your Apify account (at most 6 h old) or ~10-40 s when re-downloaded, then hundreds of names/s.',
            'RETURNS: one type="screening" row per name (status potential_match | no_match; matches[] best first, each with list, entry id, score, country_match and dob_match) or free type="error" rows (code, message).',
            'EXAMPLE: {"queries":[{"name":"Banco Nacional de Cuba","entityType":"entity"}],"minScore":90} -> one screening row, status potential_match with OFAC_SDN matches.',
            'PARAMETERS: names and/or queries: at least one is required although the schema marks both optional (neither -> a free INPUT_EMPTY error row); both may be combined and every entry is billed once, so send all names in ONE call (one start fee and one list load per run). Use names for bare strings and queries when you have per-name country / dateOfBirth / entityType or want your own id echoed. Per query, dateOfBirth drops listed individuals whose recorded birth year differs by more than 1 year (entries without a DOB are kept); country only sets country_match (true/false/null) unless excludeNonMatchingCountry=true, which then drops matches whose listed countries exclude it (entries without country data are kept). entityType: a query\'s own value wins over the top-level one; "entity" means anything that is not an individual (organisations, vessels, aircraft), and list entries of unknown type always pass. lists: omit for all five; a list whose download fails is reported in lists_unavailable rather than failing the run. minScore: a candidate is returned only if its 0-100 name similarity is >= minScore; it does not change the price - 85 default, 90-95 for large batches with fewer false positives, 75-80 for transliterated names. maxMatchesPerName trims matches[] (best first) but match_count still counts all.',
            'LIMITS: ' + DISCLAIMER,
        ].join('\n'),
        inputSchema: {
            names: z
                .array(z.string().min(1))
                .optional()
                .describe('Optional if queries is given (at least one of the two is required). Plain person or organisation names (non-empty strings, any order/case/diacritics); billed per name like queries. Example: ["Vladimir Putin","Acme Trading LLC"]'),
            queries: z
                .array(
                    z.object({
                        name: z.string().min(1).describe('Required. Person or organisation name to screen (non-empty), e.g. "Ali Khamenei"'),
                        id: z.string().optional().describe('Optional. Your own reference echoed in the output row, e.g. "cust-42"'),
                        country: z.string().optional().describe('Optional. ISO 3166-1 alpha-2 code ("IR") or English country name ("Iran"); adds country_match to each match (filters only with excludeNonMatchingCountry=true)'),
                        dateOfBirth: z.string().optional().describe('Optional. Format YYYY or YYYY-MM-DD, e.g. "1939" or "1939-04-19"; drops listed individuals whose birth year differs by more than 1 year'),
                        entityType: z.enum(['individual', 'entity', 'any']).optional().describe('Optional, one of "individual" | "entity" | "any"; default = top-level entityType. "entity" = organisations, vessels, aircraft'),
                    }),
                )
                .optional()
                .describe('Optional if names is given. {name, id?, country?, dateOfBirth?, entityType?} objects with per-name filters; billed per entry like names. Example: [{"name":"Ali Khamenei","id":"cust-42","country":"IR","dateOfBirth":"1939","entityType":"individual"}]'),
            lists: z
                .array(z.enum(LISTS))
                .optional()
                .describe('Optional, default all five. Any subset of "OFAC_SDN" | "OFAC_CONS" | "EU" | "UK" | "UN" (ids from list_sources). Example: ["OFAC_SDN","EU"]'),
            minScore: z
                .number()
                .int()
                .min(60)
                .max(100)
                .optional()
                .describe('Optional integer 60-100, default 85. Minimum 0-100 fuzzy name-similarity score for a match. Use 90+ for fewer false positives, ~80 for more recall. Example: 90'),
            maxMatchesPerName: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe('Optional integer 1-100, default 10. Top matches returned per name (best first); match_count still reports the total. Example: 3'),
            entityType: z
                .enum(['individual', 'entity', 'any'])
                .optional()
                .describe('Optional, one of "any" | "individual" | "entity", default "any". Entity filter for all names; a query\'s own entityType wins. Example: "entity"'),
            excludeNonMatchingCountry: z
                .boolean()
                .optional()
                .describe('Optional boolean, default false. true removes matches whose listed countries do not include the query country (entries without country data are kept). No effect without queries[].country.'),
        },
        outputSchema: {
            items: z.array(z.record(z.unknown())).describe('Dataset rows: type=screening or type=error'),
            count: z.number().describe('Number of rows in items'),
        },
        annotations: { title: 'Screen names', ...READ_ONLY_REMOTE },
    },
    async (args) => callActorTool(ACTOR_ID, args),
);

server.registerTool(
    'list_sources',
    {
        title: 'List covered sanctions sources (free)',
        description: [
            'WHAT: Static list of the official sanctions lists screen_names checks (id, name, issuing authority, download URL), the 0-100 score scale and the legal disclaimer.',
            'WHEN TO USE: to choose the lists parameter for screen_names, cite sources in a report, or explain coverage.',
            'WHEN NOT TO USE: to screen a name - use screen_names. For how fresh the cached lists are, list_cache_status (free). Does not download lists.',
            'COST: free; local, no network, no APIFY_TOKEN. (screen_names is paid per name.)',
            'RETURNS: sources[].id is the value for screen_names lists; score_scale explains minScore.',
            'PARAMETERS: None; the result is static and cannot be filtered.',
            'EXAMPLE: call with {}, then pass the ids you need to screen_names, e.g. {"names":["Acme Trading LLC"],"lists":["OFAC_SDN","UN"]} to screen only the US SDN and UN lists.',
        ].join('\n'),
        inputSchema: {},
        outputSchema: {
            sources: z.array(z.object({ id: z.string(), name: z.string(), authority: z.string(), url: z.string() })).describe('Covered lists; id is the value for screen_names.lists'),
            score_scale: z.string().describe('How best_score is computed'),
            disclaimer: z.string().describe('Legal disclaimer to show with results'),
        },
        annotations: { title: 'List sources', ...READ_ONLY_LOCAL },
    },
    async () => ok({ sources: SOURCES, score_scale: '0-100 fuzzy name similarity (Jaro-Winkler token coverage, order- and diacritics-insensitive); default threshold 85', disclaimer: DISCLAIMER }),
);

server.registerTool(
    'list_cache_status',
    {
        title: 'Show sanctions list cache freshness (free)',
        description: [
            'WHAT: Show, per list (OFAC_SDN, OFAC_CONS, EU, UK, UN), whether a parsed copy is cached in your Apify account, when it was downloaded from the official source, the source publication date, entry count, and whether the next screen_names run will reuse it or re-download it.',
            'WHEN TO USE: before a large or time-critical screen_names batch (to know whether lists load in ~2-5 s or 10-40 s), or to state in a report how current the screened lists were.',
            'WHEN NOT TO USE: to screen names (screen_names, paid) or to list covered sources and their URLs (list_sources, free, no token). Does not refresh the cache; the next screen_names run does that.',
            'BEHAVIOR: GET requests to the Apify API only (your user, the key-value store "fairquery-sanctions-list-cache", one small record per list); never writes. Typically <1 s; up to ~3 s when the Actor has not yet written per-list meta records and the cached lists themselves (~1.6 MB gzip in total) are read instead.',
            'COST: free; needs your APIFY_TOKEN (the cache lives in your account) but starts no Actor run and charges no event.',
            'RETURNS: one status object; lists[] in the order above plus fresh / stale / missing summaries and a next_run sentence; Errors: APIFY_TOKEN_MISSING, APIFY_TOKEN_INVALID, APIFY_API_FAILED (retryable).',
            'PARAMETERS: maxAgeHours sets the freshness window used for fresh (default 6, the window screen_names runs use; the Actor never accepts more than 12). A list is fresh only if it was downloaded at most maxAgeHours ago and is non-empty; stale lists are never used for screening, they are re-downloaded. store_found=false means no screen_names run has cached anything in this account yet, so all five lists are missing. read_from says whether a small meta record or the cached list itself was read.',
            'EXAMPLE: {} -> {"store_found":true,"lists":[{"list":"OFAC_SDN","cached":true,"fresh":false,"fetched_at":"2026-10-17T19:15:36Z","age_hours":21.27,"published_at":"2026-10-15T16:34:34Z","entries":19457,...},...],"stale":["OFAC_SDN","OFAC_CONS","EU","UK","UN"],"next_run":"OFAC_SDN, ... would be re-downloaded ..."}',
        ].join('\n'),
        inputSchema: {
            maxAgeHours: z.number().min(0).max(12).optional().describe('Optional number 0-12, default 6 (the freshness window screen_names uses). 0 reports every cached list as stale. Example: 6'),
        },
        outputSchema: {
            store_found: z.boolean().describe('false = no cache in this Apify account yet'),
            store_id: z.string().nullable(),
            cache_max_age_hours: z.number(),
            lists: z.array(z.record(z.unknown())).describe('Per list: list, cached, fresh, fetched_at, age_hours, published_at, source_last_modified, entries, bytes, read_from'),
            fresh: z.array(z.string()),
            stale: z.array(z.string()),
            missing: z.array(z.string()),
            next_run: z.string().describe('What the next screen_names run will do with each list'),
        },
        annotations: { title: 'Show sanctions list cache freshness (free)', ...READ_ONLY_REMOTE },
    },
    async ({ maxAgeHours }) => {
        const token = getToken();
        if (!token) return TOKEN_MISSING();
        try {
            return ok(await cacheStatus(token, maxAgeHours ?? 6));
        } catch (e) {
            if (e instanceof CacheStatusError) return fail(e.code, e.message);
            return fail('APIFY_API_FAILED', `${e instanceof Error ? e.message : String(e)} (retryable)`);
        }
    },
);

server.connect(new StdioServerTransport()).catch((err: unknown) => {
    console.error('fairquery-sanctions-screener MCP server failed to start:', err instanceof Error ? err.message : err);
    process.exit(1);
});
