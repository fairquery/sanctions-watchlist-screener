/**
 * Smoke test: initialize + tools/list + free helper without token; main tool must return APIFY_TOKEN_MISSING.
 * Optional --call runs the main tool with APIFY_TOKEN (value never printed).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverJs = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const MAIN_ARGS = { names: ['Vladimir Putin'], lists: ['UN'] };

async function withClient(env, fn) {
    const transport = new StdioClientTransport({ command: process.execPath, args: [serverJs], env, stderr: 'pipe' });
    const client = new Client({ name: 'fairquery-smoke', version: '1.0.0' });
    await client.connect(transport);
    try {
        return await fn(client);
    } finally {
        await client.close();
    }
}

const env = { ...process.env };
delete env.APIFY_TOKEN;
await withClient(env, async (client) => {
    const { tools } = await client.listTools();
    console.log('OK tools/list:', tools.map((t) => `${t.name}${t.outputSchema ? ' (outputSchema)' : ''}${t.annotations ? ' (annotations)' : ''}`).join(', '));
    for (const n of ['screen_names', 'list_sources', 'list_cache_status']) if (!tools.some((t) => t.name === n)) throw new Error(`missing tool ${n}`);
    const h = await client.callTool({ name: 'list_sources', arguments: {} });
    if (h.isError || !h.structuredContent) throw new Error(`helper failed: ${JSON.stringify(h).slice(0, 300)}`);
    console.log('OK list_sources (free, no token)');
    const r = await client.callTool({ name: 'screen_names', arguments: MAIN_ARGS });
    if (!JSON.stringify(r).includes('APIFY_TOKEN_MISSING')) throw new Error('expected APIFY_TOKEN_MISSING');
    console.log('OK screen_names without token -> APIFY_TOKEN_MISSING');
    const cs = await client.callTool({ name: 'list_cache_status', arguments: {} });
    if (!JSON.stringify(cs).includes('APIFY_TOKEN_MISSING')) throw new Error('expected APIFY_TOKEN_MISSING from list_cache_status');
    console.log('OK list_cache_status without token -> APIFY_TOKEN_MISSING');
});

// Offline: cacheStatus against a mocked Apify API (meta record, list-record fallback, missing list, missing store).
{
    const { cacheStatus } = await import(path.join(path.dirname(serverJs), 'cache-status.js'));
    const { gzipSync } = await import('node:zlib');
    const now = Date.parse('2026-10-18T12:00:00Z');
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    const routes = (storeExists) => async (url) => {
        const u = String(url);
        if (u.endsWith('/users/me')) return json({ data: { username: 'tester' } });
        if (u.includes('tester~fairquery-sanctions-list-cache')) return storeExists ? json({ data: { id: 'STORE1' } }) : json({ error: {} }, 404);
        if (u.endsWith('/records/meta-OFAC_SDN-v1')) return json({ format: 1, list: 'OFAC_SDN', fetched_at: '2026-10-18T10:00:00Z', version: { published_at: '2026-10-15', source_last_modified: null }, entries: 100, bytes: 5 });
        if (u.endsWith('/records/list-EU-v1')) return new Response(gzipSync(Buffer.from(JSON.stringify({ format: 1, list: 'EU', fetched_at: '2026-10-17T12:00:00Z', version: { published_at: '2026-10-16', source_last_modified: null }, entries: [{}, {}] }))), { status: 200 });
        return json({ error: {} }, 404);
    };
    const a = await cacheStatus('t', 6, routes(true), now);
    const by = Object.fromEntries(a.lists.map((l) => [l.list, l]));
    if (!(by.OFAC_SDN.fresh && by.OFAC_SDN.read_from === 'meta_record' && by.OFAC_SDN.age_hours === 2)) throw new Error(`meta path: ${JSON.stringify(by.OFAC_SDN)}`);
    if (!(by.EU.cached && !by.EU.fresh && by.EU.read_from === 'list_record' && by.EU.entries === 2)) throw new Error(`fallback path: ${JSON.stringify(by.EU)}`);
    if (!(by.UN.cached === false && a.missing.includes('UN') && a.stale.join() === 'EU' && a.fresh.join() === 'OFAC_SDN')) throw new Error(`summary: ${JSON.stringify(a)}`);
    const b = await cacheStatus('t', 6, routes(false), now);
    if (b.store_found !== false || b.missing.length !== 5) throw new Error(`no store: ${JSON.stringify(b)}`);
    console.log('OK cacheStatus offline (meta record, list-record fallback, missing list, missing store)');
}

if (process.argv.includes('--call')) {
    if (!process.env.APIFY_TOKEN) throw new Error('APIFY_TOKEN not set for --call');
    await withClient({ ...process.env }, async (client) => {
        const r = await client.callTool({ name: 'screen_names', arguments: MAIN_ARGS });
        if (r.isError) throw new Error(`call failed: ${JSON.stringify(r).slice(0, 500)}`);
        console.log('OK screen_names call, items:', r.structuredContent?.count);
        const cs = await client.callTool({ name: 'list_cache_status', arguments: {} });
        if (cs.isError || cs.structuredContent.lists.length !== 5) throw new Error(`list_cache_status failed: ${JSON.stringify(cs).slice(0, 500)}`);
        const sc = cs.structuredContent;
        console.log('OK list_cache_status live: fresh', sc.fresh.join(',') || '-', '| stale', sc.stale.join(',') || '-', '| missing', sc.missing.join(',') || '-');
    });
}
