import { afterEach, describe, expect, it, vi } from 'vitest';

import { countryMatches, countryTerms } from '../src/countries.js';
import { CACHE_FORMAT, decode, encode, isFresh, metaKeyOf, metaOf } from '../src/cache.js';
import { euDate, loadList, loadListWithVersion, ukDate } from '../src/lists.js';
import { NameIndex, nameScore, tokens, yearsOf } from '../src/match.js';

const s = (a: string, b: string) => nameScore(tokens(a), tokens(b));

describe('matching', () => {
    it('scores true matches high and different people low', () => {
        expect(s('Vladimir Putin', 'PUTIN, Vladimir Vladimirovich')).toBeGreaterThanOrEqual(95);
        expect(s('Vladimir Poutine', 'Vladimir PUTIN')).toBeGreaterThanOrEqual(90);
        expect(s('Osama bin Laden', 'Usama BIN LADIN')).toBeGreaterThanOrEqual(88);
        expect(s('Vladimir Putin', 'TYURIN, Vladimir Anatolyevich')).toBeLessThan(80);
        expect(s('Kim Jong Un', 'KIM, Jong Man')).toBeLessThan(85);
        expect(s('Rosneft', 'PJSC Rosneft Oil Company')).toBeGreaterThanOrEqual(85);
        expect(s('Müller GmbH', 'MULLER')).toBe(100);
    });
    it('index finds candidates despite typos', () => {
        const ix = new NameIndex();
        ix.add('PUTIN, Vladimir Vladimirovich', 0, false);
        ix.add('ACME TRADING LLC', 1, false);
        expect([...ix.candidates(tokens('Vladimir Poutin'))].map((i) => ix.names[i].entry)).toEqual([0]);
    });
    it('years and countries', () => {
        expect(yearsOf('DOB 07 Oct 1952; alt. DOB 1953')).toEqual([1952, 1953]);
        expect(countryMatches(countryTerms('RU'), ['Russian Federation'])).toBe(true);
        expect(countryMatches(countryTerms('KP'), ['Korea, North'])).toBe(true);
        expect(countryMatches(countryTerms('Iran'), ['Iran (Islamic Republic of)'])).toBe(true);
        expect(countryMatches(countryTerms('DE'), ['Russia'])).toBe(false);
    });
});

describe('list parsers (mocked downloads)', () => {
    afterEach(() => vi.unstubAllGlobals());
    const stub = (body: string) =>
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(body, { status: 200 })),
        );

    it('parses EU CSV 1.1 (grouped by Entity_LogicalId)', async () => {
        const h =
            'fileGenerationDate;Entity_LogicalId;Entity_EU_ReferenceNumber;Entity_DesignationDate;Entity_SubjectType_ClassificationCode;Entity_Regulation_Programme;NameAlias_WholeName;BirthDate_BirthDate;Citizenship_CountryDescription;Address_CountryDescription';
        stub(
            `${h}\n2026-10-15;13;EU.27.28;2001-10-12;person;AFG;Saddam Hussein Al-Tikriti;1937-04-28;IRAQ;\n2026-10-15;13;EU.27.28;2001-10-12;person;AFG;Abu Ali;1937-04-28;IRAQ;\n2026-10-15;20;EU.1.2;;enterprise;RUS;Acme Defence JSC;;;RUSSIAN FEDERATION\n`,
        );
        const e = await loadList('EU', 5000);
        expect(e).toHaveLength(2);
        expect(e[0]).toMatchObject({
            list: 'EU',
            id: 'EU.27.28',
            type: 'individual',
            name: 'Saddam Hussein Al-Tikriti',
            aliases: ['Abu Ali'],
            countries: ['IRAQ'],
            dob: ['1937-04-28'],
        });
        expect(e[1].type).toBe('entity');
    });
    it('parses UK Sanctions List CSV', async () => {
        stub(
            'Report Date: 16-Oct-2026\nLast Updated,Unique ID,Name 6,Name 1,Name 2,Name type,Regime Name,Designation Type,D.O.B,Nationality(/ies),Address Country\n01/01/2026,RUS0001,PUTIN,Vladimir,Vladimirovich,Primary Name,Russia,Individual,07/10/1952,Russia,\n01/01/2026,RUS0001,POUTINE,Vladimir,,Alias,Russia,Individual,07/10/1952,Russia,\n',
        );
        const e = await loadList('UK', 5000);
        expect(e).toEqual([
            expect.objectContaining({
                id: 'RUS0001',
                type: 'individual',
                name: 'Vladimir Vladimirovich PUTIN',
                aliases: ['Vladimir POUTINE'],
                programs: ['Russia'],
            }),
        ]);
    });
    it('parses UN XML', async () => {
        stub(
            '<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>1</DATAID><FIRST_NAME>ABDUL</FIRST_NAME><SECOND_NAME>BAQI</SECOND_NAME><UN_LIST_TYPE>Taliban</UN_LIST_TYPE><REFERENCE_NUMBER>TAi.024</REFERENCE_NUMBER><NATIONALITY><VALUE>Afghanistan</VALUE></NATIONALITY><INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Abdul Baqi Basir</ALIAS_NAME></INDIVIDUAL_ALIAS><INDIVIDUAL_DATE_OF_BIRTH><YEAR>1962</YEAR></INDIVIDUAL_DATE_OF_BIRTH></INDIVIDUAL></INDIVIDUALS><ENTITIES><ENTITY><FIRST_NAME>AL-QAIDA</FIRST_NAME><UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>QDe.004</REFERENCE_NUMBER></ENTITY></ENTITIES></CONSOLIDATED_LIST>',
        );
        const e = await loadList('UN', 5000);
        expect(e[0]).toMatchObject({
            id: 'TAi.024',
            name: 'ABDUL BAQI',
            aliases: ['Abdul Baqi Basir'],
            countries: ['Afghanistan'],
            dob: ['1962'],
        });
        expect(e[1]).toMatchObject({ id: 'QDe.004', type: 'entity' });
    });
    it('parses OFAC CSVs (primary + alt + address)', async () => {
        const files: Record<string, string> = {
            'SDN.CSV':
                '306,"BANCO NACIONAL DE CUBA",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"a.k.a. \'BNC\'."\n7,"DOE, John",individual,"SDGT] [IRGC",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"DOB 01 Jan 1970; nationality Iran."\n',
            'ALT.CSV': '306,1,"aka","BNC",-0-\n',
            'ADD.CSV': '306,1,"Calle 1","Havana","Cuba",-0-\n',
        };
        vi.stubGlobal(
            'fetch',
            vi.fn(async (u: string) => new Response(files[String(u).split('/').pop()!] ?? '', { status: 200 })),
        );
        const e = await loadList('OFAC_SDN', 5000);
        expect(e[0]).toMatchObject({
            id: '306',
            type: 'entity',
            aliases: ['BNC'],
            countries: ['Cuba'],
            programs: ['CUBA'],
        });
        expect(e[1]).toMatchObject({
            type: 'individual',
            programs: ['SDGT', 'IRGC'],
            dob: ['01 Jan 1970'],
            countries: ['Iran'],
        });
    });
});

describe('list publication dates', () => {
    afterEach(() => vi.unstubAllGlobals());
    const stub = (body: string, lm?: string) =>
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(body, { status: 200, headers: lm ? { 'last-modified': lm } : undefined })),
        );
    it('EU: fileGenerationDate + Last-Modified', async () => {
        stub(
            'fileGenerationDate;Entity_LogicalId;NameAlias_WholeName;Entity_SubjectType_ClassificationCode\n2026-10-15T10:00:00;13;Foo Bar;person\n',
            'Thu, 15 Oct 2026 10:20:14 GMT',
        );
        const r = await loadListWithVersion('EU', 5000);
        expect(r.version).toEqual({
            published_at: '2026-10-15T10:00:00.000Z',
            source_last_modified: '2026-10-15T10:20:14.000Z',
        });
    });
    it('EU: zoneless fileGenerationDate is UTC whatever the host time zone', async () => {
        const saved = process.env.TZ;
        try {
            for (const tz of ['America/New_York', 'Asia/Tokyo', 'UTC']) {
                process.env.TZ = tz;
                expect(euDate('2026-10-15T10:00:00')).toBe('2026-10-15T10:00:00.000Z');
                expect(euDate('2026-10-15 10:00')).toBe('2026-10-15T10:00:00.000Z');
                expect(euDate('2026-10-15T10:00:00+02:00')).toBe('2026-10-15T08:00:00.000Z');
            }
        } finally {
            if (saved === undefined) delete process.env.TZ;
            else process.env.TZ = saved;
        }
    });
    it('UK: Report Date', async () => {
        stub(
            'Report Date: 16-Oct-2026\nLast Updated,Unique ID,Name 6,Name type,Designation Type\n01/01/2026,X1,ACME,Primary Name,Entity\n',
        );
        const r = await loadListWithVersion('UK', 5000);
        expect(r.version.published_at).toBe('2026-10-16');
        expect(ukDate('6-Oct-2026')).toBe('2026-10-06');
        expect(euDate('15/10/2026')).toBe('2026-10-15');
    });
    it('UN: dateGenerated', async () => {
        stub(
            '<?xml version="1.0"?><CONSOLIDATED_LIST dateGenerated="2026-10-16T23:00:03.331Z"><ENTITIES><ENTITY><FIRST_NAME>ACME</FIRST_NAME></ENTITY></ENTITIES></CONSOLIDATED_LIST>',
            'Fri, 16 Oct 2026 23:02:08 GMT',
        );
        const r = await loadListWithVersion('UN', 5000);
        expect(r.version.published_at).toBe('2026-10-16T23:00:03.331Z');
        expect(r.entries).toHaveLength(1);
    });
    it('OFAC: Last-Modified', async () => {
        stub('306,"BANCO NACIONAL DE CUBA",-0- ,"CUBA"\n', 'Thu, 15 Oct 2026 16:34:34 GMT');
        const r = await loadListWithVersion('OFAC_SDN', 5000);
        expect(r.version.published_at).toBe('2026-10-15T16:34:34.000Z');
    });
});

describe('list cache freshness', () => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    const h = 3600_000;
    it('accepts lists younger than the window only', () => {
        const c = (at: string) => ({ format: CACHE_FORMAT, fetched_at: at });
        expect(isFresh(c('2026-10-17T07:00:00Z'), 6 * h, now)).toBe(true);
        expect(isFresh(c('2026-10-17T05:59:59Z'), 6 * h, now)).toBe(false);
        expect(isFresh(c('2026-10-17T11:59:00Z'), 0, now)).toBe(false);
        expect(isFresh(c('2026-10-17T14:00:00Z'), 6 * h, now)).toBe(false); // from the future
        expect(isFresh(c('garbage'), 6 * h, now)).toBe(false);
        expect(isFresh({ format: CACHE_FORMAT + 1, fetched_at: '2026-10-17T11:00:00Z' }, 6 * h, now)).toBe(false);
    });
    it('round-trips through gzip', () => {
        const c = {
            format: CACHE_FORMAT,
            list: 'UN' as const,
            fetched_at: '2026-10-17T11:00:00Z',
            version: { published_at: '2026-10-16', source_last_modified: null },
            entries: [
                {
                    list: 'UN' as const,
                    id: '1',
                    type: 'entity' as const,
                    name: 'ACME',
                    aliases: [],
                    programs: [],
                    countries: [],
                    dob: [],
                    listed_on: null,
                    source_url: 'x',
                },
            ],
        };
        expect(decode(encode(c))).toEqual(c);
    });
    it('meta record summarises a cached list without its entries', () => {
        const c = {
            format: CACHE_FORMAT,
            list: 'EU' as const,
            fetched_at: '2026-10-17T11:00:00Z',
            version: { published_at: '2026-10-16T08:00:00Z', source_last_modified: 'Fri, 16 Oct 2026 08:00:00 GMT' },
            entries: [],
        };
        expect(metaKeyOf('EU')).toBe(`meta-EU-v${CACHE_FORMAT}`);
        expect(metaOf(c, 1234)).toEqual({ format: CACHE_FORMAT, list: 'EU', fetched_at: '2026-10-17T11:00:00Z', version: c.version, entries: 0, bytes: 1234 });
    });
});
