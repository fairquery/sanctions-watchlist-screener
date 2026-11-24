import { gunzipSync, gzipSync } from 'node:zlib';

import { Actor, log } from 'apify';

import type { Entry, ListId, ListVersion } from './lists.js';

/**
 * Cache of parsed sanctions lists in a named key-value store in the account that runs the Actor.
 * A cached list is used only while it is younger than the freshness window (measured from the time
 * it was downloaded from the official source); otherwise it is downloaded again. Stale lists are never used.
 */
export const CACHE_STORE = 'fairquery-sanctions-list-cache';
export const CACHE_FORMAT = 1;
export const MAX_CACHE_HOURS = 12;

export interface CachedList {
    format: number;
    list: ListId;
    fetched_at: string;
    version: ListVersion;
    entries: Entry[];
}

type Store = Awaited<ReturnType<typeof Actor.openKeyValueStore>>;
let store: Store | null | undefined;

async function openStore(): Promise<Store | null> {
    if (store !== undefined) return store;
    try {
        store = await Actor.openKeyValueStore(CACHE_STORE);
    } catch (e) {
        log.warning(`List cache unavailable: ${e instanceof Error ? e.message : String(e)}`);
        store = null;
    }
    return store;
}

const keyOf = (list: ListId) => `list-${list}-v${CACHE_FORMAT}`;
/** Small JSON record written next to each cached list so status tools can read freshness without the list itself. */
export const metaKeyOf = (list: ListId) => `meta-${list}-v${CACHE_FORMAT}`;

export interface CacheMeta {
    format: number;
    list: ListId;
    fetched_at: string;
    version: ListVersion;
    entries: number;
    bytes: number;
}

export function metaOf(c: CachedList, bytes: number): CacheMeta {
    return { format: c.format, list: c.list, fetched_at: c.fetched_at, version: c.version, entries: c.entries.length, bytes };
}

/** Pure freshness check, exported for tests. */
export function isFresh(c: Pick<CachedList, 'format' | 'fetched_at'>, maxAgeMs: number, now = Date.now()): boolean {
    if (c.format !== CACHE_FORMAT || maxAgeMs <= 0) return false;
    const t = Date.parse(c.fetched_at);
    if (Number.isNaN(t)) return false;
    const age = now - t;
    return age >= -60_000 && age <= maxAgeMs; // small allowance for clock skew; never older than the window
}

export const encode = (c: CachedList): Buffer => gzipSync(Buffer.from(JSON.stringify(c)));
export const decode = (b: Buffer): CachedList => JSON.parse(gunzipSync(b).toString('utf8')) as CachedList;

export async function readCache(list: ListId, maxAgeMs: number): Promise<CachedList | null> {
    if (maxAgeMs <= 0) return null;
    const s = await openStore();
    if (!s) return null;
    try {
        const raw = await s.getValue<Buffer>(keyOf(list));
        if (!raw || !Buffer.isBuffer(raw)) return null;
        const c = decode(raw);
        if (c.list !== list || !Array.isArray(c.entries) || !c.entries.length || !isFresh(c, maxAgeMs)) return null;
        return c;
    } catch (e) {
        log.warning(`List cache read failed for ${list}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
    }
}

export async function writeCache(c: CachedList): Promise<void> {
    const s = await openStore();
    if (!s) return;
    try {
        const buf = encode(c);
        await s.setValue(keyOf(c.list), buf, { contentType: 'application/gzip' });
        // Written after the list, so a meta record never announces a list that is not stored yet.
        await s.setValue(metaKeyOf(c.list), metaOf(c, buf.length));
    } catch (e) {
        log.warning(`List cache write failed for ${c.list}: ${e instanceof Error ? e.message : String(e)}`);
    }
}
