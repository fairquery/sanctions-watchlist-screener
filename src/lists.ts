import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { parse } from 'csv-parse';
// Package export is "csv-parse/sync"; "csv-parse/sync.js" is not exported.
// eslint-disable-next-line import-x/extensions
import { parse as parseSync } from 'csv-parse/sync';
import { XMLParser } from 'fast-xml-parser';

export type ListId = 'OFAC_SDN' | 'OFAC_CONS' | 'EU' | 'UK' | 'UN';
export type EntityType = 'individual' | 'entity' | 'vessel' | 'aircraft' | 'unknown';

export interface Entry {
    list: ListId;
    id: string;
    type: EntityType;
    name: string;
    aliases: string[];
    programs: string[];
    countries: string[];
    dob: string[];
    listed_on: string | null;
    source_url: string;
}

export const LIST_META: Record<ListId, { name: string; authority: string; urls: string[]; page: string }> = {
    OFAC_SDN: {
        name: 'OFAC Specially Designated Nationals (SDN) List',
        authority: 'US Treasury, Office of Foreign Assets Control',
        urls: ['SDN.CSV', 'ALT.CSV', 'ADD.CSV'].map(
            (f) => `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/${f}`,
        ),
        page: 'https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists',
    },
    OFAC_CONS: {
        name: 'OFAC Consolidated (non-SDN) Sanctions List',
        authority: 'US Treasury, Office of Foreign Assets Control',
        urls: ['CONS_PRIM.CSV', 'CONS_ALT.CSV', 'CONS_ADD.CSV'].map(
            (f) => `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/${f}`,
        ),
        page: 'https://ofac.treasury.gov/consolidated-sanctions-list-non-sdn-lists',
    },
    EU: {
        name: 'EU Consolidated Financial Sanctions List',
        authority: 'European Commission (DG FISMA)',
        urls: [
            'https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw',
        ],
        page: 'https://data.europa.eu/data/datasets/consolidated-list-of-persons-groups-and-entities-subject-to-eu-financial-sanctions',
    },
    UK: {
        name: 'UK Sanctions List (incl. OFSI asset-freeze targets)',
        authority: 'UK FCDO / HM Treasury OFSI',
        urls: ['https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv'],
        page: 'https://www.gov.uk/government/publications/the-uk-sanctions-list',
    },
    UN: {
        name: 'UN Security Council Consolidated List',
        authority: 'United Nations Security Council',
        urls: ['https://scsanctions.un.org/resources/xml/en/consolidated.xml'],
        page: 'https://main.un.org/securitycouncil/en/content/un-sc-consolidated-list',
    },
};

const UA = 'FairqueryBot/1.0 (+https://apify.com/fairquery; sanctions screening)';

/** Publication info of a downloaded list, as stated by the source. */
export interface ListVersion {
    /** Publication/generation date stated inside the file (EU fileGenerationDate, UK Report Date, UN dateGenerated) or, for OFAC, the file's Last-Modified time. */
    published_at: string | null;
    /** HTTP Last-Modified header of the main list file (null if the server sent none). */
    source_last_modified: string | null;
}
export interface LoadedList {
    entries: Entry[];
    version: ListVersion;
}

const isoOrNull = (s: string | null | undefined): string | null => {
    if (!s) return null;
    // A date-time with no zone (EU fileGenerationDate "2026-10-15T10:00:00") is read as UTC, so the result does not
    // depend on the machine's time zone. The Apify platform runs in UTC, so platform output is unchanged.
    const t = s.trim();
    const d = new Date(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t) ? `${t.replace(' ', 'T')}Z` : t);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const lastModified = (res: Response) => isoOrNull(res.headers.get('last-modified'));

async function get(url: string, timeoutMs: number): Promise<Response> {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await fetch(url, {
                headers: { 'user-agent': UA },
                redirect: 'follow',
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (res.ok) return res;
            last = new Error(`HTTP ${res.status}`);
            await res.body?.cancel().catch(() => undefined);
            if (res.status < 500 && res.status !== 429) break;
        } catch (e) {
            last = e;
        }
        await new Promise<void>((r) => {
            setTimeout(r, 1500 * (attempt + 1));
        });
    }
    throw new Error(`${url.split('?')[0]}: ${last instanceof Error ? last.message : String(last)}`);
}

const getTextLm = async (url: string, t: number) => {
    const res = await get(url, t);
    return { text: await res.text(), lm: lastModified(res) };
};
const nul = (s: string | undefined) => (s && s.trim() !== '-0-' ? s.trim() : '');
const uniq = (a: string[]) => [...new Set(a.map((x) => x.trim()).filter(Boolean))];

function ofacType(typ: string): EntityType {
    if (typ === 'individual' || typ === 'vessel' || typ === 'aircraft') return typ;
    return 'entity';
}

function euType(code: string): EntityType {
    if (code.startsWith('person')) return 'individual';
    if (code) return 'entity';
    return 'unknown';
}

function ukType(designation: string): EntityType {
    if (designation.startsWith('individual')) return 'individual';
    if (designation.startsWith('ship')) return 'vessel';
    if (designation) return 'entity';
    return 'unknown';
}

// ---------- OFAC (SDN / Consolidated CSV, no header) ----------
async function loadOfac(list: 'OFAC_SDN' | 'OFAC_CONS', t: number): Promise<LoadedList> {
    const files = await Promise.all(LIST_META[list].urls.map(async (u) => getTextLm(u, t)));
    const [prim, alt, add] = files.map((f) => f.text);
    const { lm } = files[0];
    const opts = { relax_column_count: true, relax_quotes: true, skip_empty_lines: true } as const;
    const byId = new Map<string, Entry>();
    for (const r of parseSync(prim, opts) as string[][]) {
        const id = nul(r[0]);
        const name = nul(r[1]);
        if (!id || !name) continue;
        const typ = nul(r[2]).toLowerCase();
        const remarks = nul(r[11]);
        const dob = [...remarks.matchAll(/\bDOB ([^;.]+(?:\d{4}))/g)].map((m) => m[1].trim());
        const countries = [
            ...remarks.matchAll(/\b(?:nationality|citizen|Nationality of Registration) ([^;.()]+)/g),
        ].map((m) => m[1].trim());
        byId.set(id, {
            list,
            id,
            type: ofacType(typ),
            name,
            aliases: [],
            programs: uniq(
                nul(r[3])
                    .replace(/^\[|\]$/g, '')
                    .split(/\]\s*\[/),
            ),
            countries: uniq(countries),
            dob: uniq(dob),
            listed_on: null,
            source_url: `https://sanctionssearch.ofac.treas.gov/Details.aspx?id=${id}`,
        });
    }
    for (const r of parseSync(alt, opts) as string[][]) {
        const e = byId.get(nul(r[0]));
        const n = nul(r[3]);
        if (e && n) e.aliases.push(n);
    }
    for (const r of parseSync(add, opts) as string[][]) {
        const e = byId.get(nul(r[0]));
        const c = nul(r[4]);
        if (e && c && !e.countries.includes(c)) e.countries.push(c);
    }
    return { entries: [...byId.values()], version: { published_at: lm, source_last_modified: lm } };
}

// ---------- EU (CSV 1.1, ';' delimited, one row per name/address/birth/citizenship combination) ----------
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function headerIndex(header: string[]): Record<string, number> {
    const columns: Record<string, number> = {};
    for (let i = 0; i < header.length; i += 1) columns[key(header[i])] = i;
    return columns;
}

async function loadEu(t: number): Promise<LoadedList> {
    let res: Response | null = null;
    const errors: string[] = [];
    for (const u of LIST_META.EU.urls) {
        try {
            res = await get(u, t);
            break;
        } catch (e) {
            errors.push(e instanceof Error ? e.message : String(e));
        }
    }
    if (!res) throw new Error(errors.join(' | '));
    const lm = lastModified(res);
    let generated: string | null = null;
    const parser = Readable.fromWeb(res.body as unknown as WebReadableStream).pipe(
        parse({ delimiter: ';', relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true }),
    );
    let idx: Record<string, number> | null = null;
    const col = (r: string[], ...names: string[]) => {
        for (const n of names) {
            const i = idx![key(n)];
            if (i !== undefined && r[i]) return r[i].trim();
        }
        return '';
    };
    const byId = new Map<string, Entry>();
    for await (const r of parser as AsyncIterable<string[]>) {
        if (!idx) {
            idx = headerIndex(r);
            if (idx[key('Entity_LogicalId')] === undefined) throw new Error('EU CSV: unexpected header');
            continue;
        }
        const id = col(r, 'Entity_LogicalId');
        if (!id) continue;
        if (!generated) generated = col(r, 'fileGenerationDate') || null;
        let e = byId.get(id);
        if (!e) {
            const code = col(r, 'Entity_SubjectType_ClassificationCode', 'Entity_SubjectType').toLowerCase();
            e = {
                list: 'EU',
                id: col(r, 'Entity_EU_ReferenceNumber') || id,
                type: euType(code),
                name: '',
                aliases: [],
                programs: [],
                countries: [],
                dob: [],
                listed_on: col(r, 'Entity_DesignationDate') || null,
                source_url: LIST_META.EU.page,
            };
            byId.set(id, e);
        }
        const whole = col(r, 'NameAlias_WholeName');
        if (whole) {
            if (!e.name) e.name = whole;
            else if (whole !== e.name && !e.aliases.includes(whole)) e.aliases.push(whole);
        }
        const prog = col(r, 'Entity_Regulation_Programme');
        if (prog && !e.programs.includes(prog)) e.programs.push(prog);
        for (const c of [col(r, 'Citizenship_CountryDescription'), col(r, 'Address_CountryDescription')])
            if (c && c !== 'UNKNOWN' && !e.countries.includes(c)) e.countries.push(c);
        const bd = col(r, 'BirthDate_BirthDate') || col(r, 'BirthDate_Year');
        if (bd && !e.dob.includes(bd)) e.dob.push(bd);
    }
    return {
        entries: [...byId.values()].filter((e) => e.name),
        version: { published_at: euDate(generated), source_last_modified: lm },
    };
}

// ---------- UK Sanctions List (CSV, first line "Report Date", one row per name variation) ----------
async function loadUk(t: number): Promise<LoadedList> {
    const res = await get(LIST_META.UK.urls[0], t);
    const lm = lastModified(res);
    let reportDate: string | null = null;
    const parser = Readable.fromWeb(res.body as unknown as WebReadableStream).pipe(
        parse({ relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true }),
    );
    let idx: Record<string, number> | null = null;
    const col = (r: string[], n: string) => {
        const i = idx![key(n)];
        return i !== undefined && r[i] ? r[i].trim() : '';
    };
    const byId = new Map<string, Entry>();
    for await (const r of parser as AsyncIterable<string[]>) {
        if (!idx) {
            if (!reportDate) {
                const m = r.join(',').match(/Report Date:\s*([^,]+)/i);
                if (m) reportDate = m[1].trim();
            }
            if (!r.some((c) => key(c) === 'uniqueid')) continue; // skip "Report Date" preamble
            idx = headerIndex(r);
            continue;
        }
        const id = col(r, 'Unique ID');
        if (!id) continue;
        const name = [
            col(r, 'Name 1'),
            col(r, 'Name 2'),
            col(r, 'Name 3'),
            col(r, 'Name 4'),
            col(r, 'Name 5'),
            col(r, 'Name 6'),
        ]
            .filter(Boolean)
            .join(' ');
        const nonLatin = col(r, 'Name non-latin script');
        let e = byId.get(id);
        if (!e) {
            const dt = col(r, 'Designation Type').toLowerCase();
            e = {
                list: 'UK',
                id,
                type: ukType(dt),
                name: '',
                aliases: [],
                programs: [],
                countries: [],
                dob: [],
                listed_on: col(r, 'Date Designated') || null,
                source_url: LIST_META.UK.page,
            };
            byId.set(id, e);
        }
        const primary = /^primary name$/i.test(col(r, 'Name type'));
        if (name) {
            if (primary && !e.name) e.name = name;
            else if (!e.aliases.includes(name) && name !== e.name) e.aliases.push(name);
        }
        if (nonLatin && !e.aliases.includes(nonLatin)) e.aliases.push(nonLatin);
        const reg = col(r, 'Regime Name');
        if (reg && !e.programs.includes(reg)) e.programs.push(reg);
        for (const c of [col(r, 'Nationality(/ies)'), col(r, 'Address Country'), col(r, 'Country of birth')].flatMap(
            (x) => x.split(/[,;]|\(\d+\)/),
        )) {
            const cc = c.trim();
            if (cc && !e.countries.includes(cc)) e.countries.push(cc);
        }
        for (const d of col(r, 'D.O.B')
            .split(/[,;]|\(\d+\)/)
            .map((x) => x.trim())
            .filter(Boolean))
            if (!e.dob.includes(d)) e.dob.push(d);
    }
    for (const e of byId.values()) if (!e.name && e.aliases.length) e.name = e.aliases.shift()!;
    return {
        entries: [...byId.values()].filter((e) => e.name),
        version: { published_at: ukDate(reportDate), source_last_modified: lm },
    };
}

/** EU fileGenerationDate is "dd/mm/yyyy" (sometimes ISO); returns "yyyy-mm-dd" or the ISO timestamp. */
export function euDate(s: string | null): string | null {
    if (!s) return null;
    const m = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return isoOrNull(s) ?? s;
}

const MONTHS: Record<string, string> = {
    jan: '01',
    feb: '02',
    mar: '03',
    apr: '04',
    may: '05',
    jun: '06',
    jul: '07',
    aug: '08',
    sep: '09',
    oct: '10',
    nov: '11',
    dec: '12',
};
/** "16-Oct-2026" -> "2026-10-16" (date only, as published). */
export function ukDate(s: string | null): string | null {
    if (!s) return null;
    const m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s](\d{4})$/);
    if (!m || !MONTHS[m[2].toLowerCase()]) return s;
    return `${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
}

// ---------- UN (XML) ----------
function arr<T>(x: T | T[] | undefined): T[] {
    if (x === undefined || x === null) return [];
    if (Array.isArray(x)) return x;
    return [x];
}
type Obj = Record<string, unknown>;
const str = (x: unknown) => (x === undefined || x === null ? '' : String(x).trim());

async function loadUn(t: number): Promise<LoadedList> {
    const { text: xml, lm } = await getTextLm(LIST_META.UN.urls[0], t);
    const gen = xml.slice(0, 4000).match(/dateGenerated="([^"]+)"/);
    const doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false }).parse(xml) as Obj;
    const root = (doc.CONSOLIDATED_LIST ?? {}) as Obj;
    const out: Entry[] = [];
    const conv = (n: Obj, kind: 'individual' | 'entity') => {
        const name = [n.FIRST_NAME, n.SECOND_NAME, n.THIRD_NAME, n.FOURTH_NAME].map(str).filter(Boolean).join(' ');
        if (!name) return;
        const aliases = arr((kind === 'individual' ? n.INDIVIDUAL_ALIAS : n.ENTITY_ALIAS) as Obj[])
            .map((a) => str(a.ALIAS_NAME))
            .filter(Boolean);
        const orig = str(n.NAME_ORIGINAL_SCRIPT);
        if (orig) aliases.push(orig);
        const countries = [
            ...arr((n.NATIONALITY as Obj | undefined)?.VALUE as string[]).map(str),
            ...arr((kind === 'individual' ? n.INDIVIDUAL_ADDRESS : n.ENTITY_ADDRESS) as Obj[]).map((a) =>
                str(a.COUNTRY),
            ),
        ];
        const dob = arr(n.INDIVIDUAL_DATE_OF_BIRTH as Obj[]).map(
            (d) => str(d.DATE) || str(d.YEAR) || [str(d.FROM_YEAR), str(d.TO_YEAR)].filter(Boolean).join('-'),
        );
        const ref = str(n.REFERENCE_NUMBER);
        out.push({
            list: 'UN',
            id: ref || str(n.DATAID),
            type: kind,
            name,
            aliases: uniq(aliases),
            programs: uniq([str(n.UN_LIST_TYPE)]),
            countries: uniq(countries),
            dob: uniq(dob),
            listed_on: str(n.LISTED_ON) || null,
            source_url: LIST_META.UN.page,
        });
    };
    for (const n of arr(((root.INDIVIDUALS ?? {}) as Obj).INDIVIDUAL as Obj[])) conv(n, 'individual');
    for (const n of arr(((root.ENTITIES ?? {}) as Obj).ENTITY as Obj[])) conv(n, 'entity');
    return {
        entries: out,
        version: { published_at: isoOrNull(gen?.[1]) ?? gen?.[1] ?? null, source_last_modified: lm },
    };
}

export async function loadList(id: ListId, timeoutMs: number): Promise<Entry[]> {
    return (await loadListWithVersion(id, timeoutMs)).entries;
}

export async function loadListWithVersion(id: ListId, timeoutMs: number): Promise<LoadedList> {
    switch (id) {
        case 'OFAC_SDN':
        case 'OFAC_CONS':
            return loadOfac(id, timeoutMs);
        case 'EU':
            return loadEu(timeoutMs);
        case 'UK':
            return loadUk(timeoutMs);
        case 'UN':
            return loadUn(timeoutMs);
        default:
            throw new Error(`Unknown list ${String(id)}`);
    }
}
