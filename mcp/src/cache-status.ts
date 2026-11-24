/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Read-only status of the sanctions list cache the Actor keeps in the caller's Apify account
 * (named key-value store "fairquery-sanctions-list-cache"). Uses small meta-<LIST>-v1 records when the
 * Actor wrote them, otherwise reads the cached list record itself. Only GET requests; never writes.
 */
import { gunzipSync } from 'node:zlib';

import { APIFY_BASE } from './common.js';

export const CACHE_STORE = 'fairquery-sanctions-list-cache';
export const CACHE_FORMAT = 1;
export const CACHE_LISTS = ['OFAC_SDN', 'OFAC_CONS', 'EU', 'UK', 'UN'] as const;

export class CacheStatusError extends Error {
    constructor(public code: string, message: string) {
        super(message);
    }
}

type Fetch = typeof fetch;

export function freshness(fetchedAt: string | null, format: number, maxAgeMs: number, now: number): { fresh: boolean; age_hours: number | null } {
    if (!fetchedAt) return { fresh: false, age_hours: null };
    const t = Date.parse(fetchedAt);
    if (Number.isNaN(t)) return { fresh: false, age_hours: null };
    const age = now - t;
    const fresh = format === CACHE_FORMAT && maxAgeMs > 0 && age >= -60_000 && age <= maxAgeMs;
    return { fresh, age_hours: Math.round((age / 3600_000) * 100) / 100 };
}

export async function cacheStatus(token: string, maxAgeHours: number, doFetch: Fetch = fetch, now = Date.now()) {
    const get = async (path: string) =>
        doFetch(`${APIFY_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    const me = await get('/users/me');
    if (me.status === 401) throw new CacheStatusError('APIFY_TOKEN_INVALID', 'Apify rejected the token (HTTP 401)');
    if (!me.ok) throw new CacheStatusError('APIFY_API_FAILED', `GET /users/me -> HTTP ${me.status} (retryable)`);
    const username = String(((await me.json()) as any).data.username);
    const storeRes = await get(`/key-value-stores/${encodeURIComponent(`${username}~${CACHE_STORE}`)}`);
    const maxAgeMs = maxAgeHours * 3600_000;
    if (storeRes.status === 404) {
        const lists = CACHE_LISTS.map((list) => ({ list, cached: false, fresh: false, fetched_at: null, age_hours: null, published_at: null, source_last_modified: null, entries: null, bytes: null, read_from: null }));
        return summarize(false, null, maxAgeHours, lists);
    }
    if (!storeRes.ok) throw new CacheStatusError('APIFY_API_FAILED', `GET key-value store -> HTTP ${storeRes.status} (retryable)`);
    const storeId = String(((await storeRes.json()) as any).data.id);
    const lists = await Promise.all(
        CACHE_LISTS.map(async (list) => {
            const metaRes = await get(`/key-value-stores/${storeId}/records/meta-${list}-v${CACHE_FORMAT}`);
            let m: { format: number; fetched_at: string; version?: any; entries: number; bytes: number | null } | null = null;
            let readFrom: 'meta_record' | 'list_record' | null = null;
            if (metaRes.ok) {
                const j = (await metaRes.json()) as any;
                m = { format: Number(j.format), fetched_at: String(j.fetched_at), version: j.version, entries: Number(j.entries), bytes: j.bytes ?? null };
                readFrom = 'meta_record';
            } else if (metaRes.status === 404) {
                const recRes = await get(`/key-value-stores/${storeId}/records/list-${list}-v${CACHE_FORMAT}`);
                if (recRes.ok) {
                    const buf = Buffer.from(await recRes.arrayBuffer());
                    let j: any;
                    try {
                        j = JSON.parse(gunzipSync(buf).toString('utf8'));
                    } catch {
                        j = JSON.parse(buf.toString('utf8')); // body already decoded by the HTTP layer
                    }
                    m = { format: Number(j.format), fetched_at: String(j.fetched_at), version: j.version, entries: Array.isArray(j.entries) ? j.entries.length : 0, bytes: buf.length };
                    readFrom = 'list_record';
                } else if (recRes.status !== 404) {
                    throw new CacheStatusError('APIFY_API_FAILED', `GET cache record ${list} -> HTTP ${recRes.status} (retryable)`);
                }
            } else {
                throw new CacheStatusError('APIFY_API_FAILED', `GET cache meta ${list} -> HTTP ${metaRes.status} (retryable)`);
            }
            if (!m) return { list, cached: false, fresh: false, fetched_at: null, age_hours: null, published_at: null, source_last_modified: null, entries: null, bytes: null, read_from: null };
            const f = freshness(m.fetched_at, m.format, maxAgeMs, now);
            return {
                list,
                cached: true,
                fresh: f.fresh && m.entries > 0,
                fetched_at: m.fetched_at,
                age_hours: f.age_hours,
                published_at: m.version?.published_at ?? null,
                source_last_modified: m.version?.source_last_modified ?? null,
                entries: m.entries,
                bytes: m.bytes,
                read_from: readFrom,
            };
        }),
    );
    return summarize(true, storeId, maxAgeHours, lists);
}

function summarize(found: boolean, storeId: string | null, maxAgeHours: number, lists: { list: string; cached: boolean; fresh: boolean }[]) {
    const fresh = lists.filter((l) => l.fresh).map((l) => l.list);
    const stale = lists.filter((l) => l.cached && !l.fresh).map((l) => l.list);
    const missing = lists.filter((l) => !l.cached).map((l) => l.list);
    const redownload = [...stale, ...missing];
    return {
        store_found: found,
        store_id: storeId,
        cache_max_age_hours: maxAgeHours,
        lists,
        fresh,
        stale,
        missing,
        next_run: redownload.length
            ? `${redownload.join(', ')} would be re-downloaded from the official source on the next screen_names run (~10-40 s, up to ~60 s)`
            : 'all lists would load from the cache on the next screen_names run (~2-5 s)',
    };
}
