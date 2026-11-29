// The default universe template (`templates/universe/us-etf-tier0.json`) holds Tier 0 as the
// requirements list it (03-assets): every ticker, its leverage and underlying (layer C pairs) and
// SPY's index series (layer C index check).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRepoRoot } from './env';
import { eq, sql } from 'drizzle-orm';
import {
  ASSET_CLASSES,
  activeSymbols,
  parseSymbolFile,
  parseSymbolList,
  symbolRevisionsOf,
  upsertSymbols,
} from './market';
import { symbolRevisions, symbols } from './schema';
import { testDb } from './testing';

describe('Tier 0 universe template', () => {
  it('imports every Tier 0 ticker with its leverage, underlying and index', async () => {
    const file = join(findRepoRoot(), 'templates', 'universe', 'us-etf-tier0.json');
    const db = await testDb();
    await upsertSymbols(db, parseSymbolList(JSON.parse(readFileSync(file, 'utf8'))));
    const symbols = await activeSymbols(db);
    const ticker = (id: number | null) => symbols.find((s) => s.id === id)?.ticker ?? null;
    expect(
      symbols.map((s) => [s.ticker, s.tier, s.leverageFactor, ticker(s.underlyingSymbolId)]),
    ).toEqual([
      ['SPY', 0, 1, null],
      ['SSO', 0, 2, 'SPY'],
      ['UPRO', 0, 3, 'SPY'],
      ['SPXL', 0, 3, 'SPY'],
      ['QQQ', 0, 1, null],
      ['QLD', 0, 2, 'QQQ'],
      ['TQQQ', 0, 3, 'QQQ'],
      ['IEF', 0, 1, null],
      ['TLT', 0, 1, null],
      ['GLD', 0, 1, null],
    ]);
    expect(symbols.find((s) => s.ticker === 'SPY')?.indexSeries).toBe('SP500');
    expect(symbols.every((s) => s.domicile === 'US')).toBe(true);
  });

  it('the Tier 1 template (03-assets, C2) imports unleveraged US funds with no underlying', async () => {
    const file = join(findRepoRoot(), 'templates', 'universe', 'us-etf-tier1.json');
    const db = await testDb();
    await upsertSymbols(db, parseSymbolList(JSON.parse(readFileSync(file, 'utf8'))));
    const symbols = await activeSymbols(db);
    expect(symbols.map((s) => s.ticker)).toEqual(
      ['VT', 'VTI', 'IWM', 'EFA', 'VWO', 'SHY', 'AGG', 'TIP', 'VNQ', 'DBC'].concat([
        'XLB',
        'XLC',
        'XLE',
        'XLF',
        'XLI',
        'XLK',
        'XLP',
        'XLRE',
        'XLU',
        'XLV',
        'XLY',
      ]),
    );
    expect(
      symbols.every(
        (s) =>
          s.tier === 1 && s.leverageFactor === 1 && s.domicile === 'US' && !s.underlyingSymbolId,
      ),
    ).toBe(true);
  });

  it('refuses a universe file whose symbols do not state their leverage, or are malformed', () => {
    const ok = { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 };
    expect(
      parseSymbolList([ok, { ...ok, ticker: 'BBB', leverageFactor: -1, domicile: 'QX' }]),
    ).toHaveLength(2);
    const { leverageFactor: _, ...unstated } = ok;
    expect(() => parseSymbolList([unstated])).toThrow(/AAA: leverageFactor must be stated/);
    for (const bad of [0, '2', Number.NaN, null]) {
      expect(() => parseSymbolList([{ ...ok, leverageFactor: bad }])).toThrow(/leverageFactor/);
    }
    expect(() => parseSymbolList([{ ...ok, domicile: 'USA' }])).toThrow(/domicile/);
    expect(() => parseSymbolList([{ ...ok, leverage: 2 }])).toThrow(/unknown field "leverage"/);
    expect(() => parseSymbolList([{ ...ok, currency: 'usd' }])).toThrow(/currency/);
    expect(() => parseSymbolList({})).toThrow(/list/);
  });

  it('accepts only the listed asset classes (03-assets), written exactly', () => {
    const ok = { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 };
    expect(ASSET_CLASSES).toEqual(['equity', 'bond', 'commodity', 'real_estate']);
    for (const assetClass of ASSET_CLASSES) {
      expect(parseSymbolList([{ ...ok, assetClass }])).toHaveLength(1);
    }
    for (const bad of ['Equity', 'bonds', 'cash', '', ' equity', 'REAL_ESTATE']) {
      expect(() => parseSymbolList([{ ...ok, assetClass: bad }])).toThrow(
        `AAA: assetClass "${bad}" is not one of equity, bond, commodity, real_estate (an asset none of them fits is not imported, never under the nearest one; requirements 03)`,
      );
    }
    for (const bad of [undefined, null, 1]) {
      expect(() => parseSymbolList([{ ...ok, assetClass: bad }])).toThrow(
        'AAA: assetClass missing (one of equity, bond, commodity, real_estate)',
      );
    }
    // A refused class is listed with every other problem, in one message.
    let message = '';
    try {
      parseSymbolList([
        { ...ok, assetClass: 'Equity' },
        { ...ok, ticker: 'BBB', currency: 'usd' },
        { ...ok, ticker: 'CCC', assetClass: 'bonds', leverageFactor: 0 },
      ]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^Symbols refused: /);
    for (const part of [
      'AAA: assetClass "Equity"',
      'BBB: currency must be an ISO 4217 code',
      'CCC: assetClass "bonds"',
      'CCC: leverageFactor must be stated',
    ]) {
      expect(message).toContain(part);
    }
  });

  it('every universe template uses only listed asset classes and imports', async () => {
    const dir = join(findRepoRoot(), 'templates', 'universe');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const db = await testDb();
      const list = parseSymbolFile(readFileSync(join(dir, f), 'utf8'));
      await upsertSymbols(db, list);
      expect((await activeSymbols(db)).length).toBe(list.length);
    }
  });

  it('upsertSymbols checks the list whole and keeps what a re-import leaves out', async () => {
    const db = await testDb();
    const spy = {
      ticker: 'SPY',
      tier: 0,
      assetClass: 'equity',
      currency: 'USD',
      leverageFactor: 1,
    };
    await upsertSymbols(db, [{ ...spy, issuer: 'Fund Co', indexSeries: 'IDX', domicile: 'US' }]);
    await upsertSymbols(db, [{ ...spy, ticker: 'SSO', leverageFactor: 2, underlying: 'SPY' }]);
    // Left out: kept; the stated fields are updated (with a reason: C38).
    await upsertSymbols(db, [{ ...spy, tier: 1 }], { reason: 'tier review' });
    const row = async (t: string) => (await activeSymbols(db)).find((s) => s.ticker === t)!;
    expect(await row('SPY')).toMatchObject({
      tier: 1,
      issuer: 'Fund Co',
      indexSeries: 'IDX',
      domicile: 'US',
    });
    await upsertSymbols(db, [{ ...spy, ticker: 'SSO', leverageFactor: 2 }]);
    expect((await row('SSO')).underlyingSymbolId).toBe((await row('SPY')).id);
    // null clears.
    await upsertSymbols(db, [{ ...spy, issuer: null, domicile: null }], { reason: 'unknown' });
    expect(await row('SPY')).toMatchObject({ issuer: null, indexSeries: 'IDX', domicile: null });
    // A refused symbol stops the whole list before anything is written.
    await expect(
      upsertSymbols(db, [
        { ...spy, ticker: 'NEW' },
        { ...spy, ticker: 'BAD', leverageFactor: undefined as unknown as number },
      ]),
    ).rejects.toThrow(/BAD: leverageFactor must be stated/);
    expect((await activeSymbols(db)).map((s) => s.ticker)).toEqual(['SPY', 'SSO']);
    // An unlisted class, on a new symbol or a stored one, writes nothing and changes nothing.
    const before = await db.select().from(symbols);
    const revisions = await db.select().from(symbolRevisions);
    await expect(
      upsertSymbols(db, [
        { ...spy, ticker: 'NEW' },
        { ...spy, assetClass: 'Equity' },
      ]),
    ).rejects.toThrow(/SPY: assetClass "Equity" is not one of/);
    expect(await db.select().from(symbols)).toEqual(before);
    expect(await db.select().from(symbolRevisions)).toEqual(revisions);
  });
});

const base = { tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 };
const tickers = async (db: Awaited<ReturnType<typeof testDb>>) =>
  (await db.select({ t: symbols.ticker }).from(symbols)).map((r) => r.t).sort();

describe('symbol import in one transaction (catch-up 12)', () => {
  it('resolves an underlying listed later in the same file', async () => {
    const db = await testDb();
    const { added } = await upsertSymbols(db, [
      { ...base, ticker: 'BBB3', leverageFactor: 3, underlying: 'BBB' },
      { ...base, ticker: 'BBB' },
    ]);
    expect(added).toEqual(['BBB3', 'BBB']);
    const rows = await db.select().from(symbols);
    const id = (t: string) => rows.find((r) => r.ticker === t)!.id;
    expect(rows.find((r) => r.ticker === 'BBB3')!.underlyingSymbolId).toBe(id('BBB'));
    expect(await db.select().from(symbolRevisions)).toEqual([]);
  });

  it('a refusal after earlier symbols were checked leaves nothing changed', async () => {
    const db = await testDb();
    await upsertSymbols(db, [{ ...base, ticker: 'AAA', domicile: 'US' }]);
    const before = await db.select().from(symbols);
    // An unknown underlying, after a valid new symbol and a valid change.
    await expect(
      upsertSymbols(
        db,
        [
          { ...base, ticker: 'NEW' },
          { ...base, ticker: 'AAA', domicile: 'IE' },
          { ...base, ticker: 'AAA2', leverageFactor: 2, underlying: 'NOPE' },
        ],
        { reason: 'moved' },
      ),
    ).rejects.toThrow('AAA2: underlying NOPE is neither in the file nor stored');
    expect(await db.select().from(symbols)).toEqual(before);
    expect(await db.select().from(symbolRevisions)).toEqual([]);
    // Its own underlying, and a loop through the file and the stored symbols.
    await expect(
      upsertSymbols(db, [{ ...base, ticker: 'SELF', underlying: 'SELF' }]),
    ).rejects.toThrow('SELF: its own underlying');
    await upsertSymbols(db, [{ ...base, ticker: 'CCC', underlying: 'AAA' }]);
    await expect(
      upsertSymbols(db, [{ ...base, ticker: 'AAA', underlying: 'CCC' }], { reason: 'r' }),
    ).rejects.toThrow('AAA: its underlyings loop back to AAA');
    // A ticker listed twice is refused, not read as its last entry.
    expect(() =>
      parseSymbolList([
        { ...base, ticker: 'DUP' },
        { ...base, ticker: 'DUP' },
      ]),
    ).toThrow('DUP: listed twice');
    expect(await tickers(db)).toEqual(['AAA', 'CCC']);
  });

  it('a write that fails inside the transaction rolls back the symbols written before it', async () => {
    const db = await testDb();
    // Fault: the second insert is refused by the database (a trigger standing in for any write
    // failure); the first, already written in the same transaction, must not remain.
    await db.run(
      sql.raw(
        "CREATE TRIGGER fail_zzz BEFORE INSERT ON symbols WHEN NEW.ticker = 'ZZZ' BEGIN SELECT RAISE(ABORT, 'injected'); END",
      ),
    );
    await expect(
      upsertSymbols(db, [
        { ...base, ticker: 'AAA' },
        { ...base, ticker: 'ZZZ' },
      ]),
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining('injected') } });
    expect(await tickers(db)).toEqual([]);
  });
});

describe('symbol re-import through the revision log (C38)', () => {
  it('refuses a change without a reason, naming every change, and changes nothing', async () => {
    const db = await testDb();
    await upsertSymbols(db, [
      { ...base, ticker: 'AAA', domicile: 'US', issuer: 'Fund Co' },
      { ...base, ticker: 'AAA2', leverageFactor: 2, underlying: 'AAA' },
    ]);
    const before = await db.select().from(symbols);
    for (const reason of [undefined, '', '   ']) {
      await expect(
        upsertSymbols(
          db,
          [
            { ...base, ticker: 'AAA', domicile: 'IE', issuer: 'Fund Co' },
            { ...base, ticker: 'AAA2', leverageFactor: 3 },
            { ...base, ticker: 'NEW' },
          ],
          { reason },
        ),
      ).rejects.toThrow(
        'The import changes stored symbol fields; give the reason with --reason "..." (C38): AAA domicile US -> IE; AAA2 leverageFactor 2 -> 3. Nothing was imported.',
      );
    }
    expect(await db.select().from(symbols)).toEqual(before);
    expect(await db.select().from(symbolRevisions)).toEqual([]);
    // The same values again change nothing: no reason needed, no revision.
    await upsertSymbols(db, [{ ...base, ticker: 'AAA', domicile: 'US' }]);
    expect(await db.select().from(symbolRevisions)).toEqual([]);
  });

  it('writes one revision per changed field with its reason, cleared fields included', async () => {
    const db = await testDb();
    await upsertSymbols(db, [
      { ...base, ticker: 'AAA', domicile: 'US', indexSeries: 'IDX' },
      { ...base, ticker: 'BBB' },
      { ...base, ticker: 'AAA2', leverageFactor: 2, underlying: 'AAA' },
    ]);
    const { added, changes } = await upsertSymbols(
      db,
      [
        // Left out (indexSeries): kept, no revision.
        { ...base, ticker: 'AAA', tier: 1, domicile: null },
        { ...base, ticker: 'AAA2', leverageFactor: -2, underlying: 'BBB', currency: 'EUR' },
      ],
      { reason: 'issuer prospectus 2026', actor: 'admin1' },
    );
    expect(added).toEqual([]);
    expect(changes).toEqual([
      { ticker: 'AAA', field: 'tier', oldValue: '0', newValue: '1' },
      { ticker: 'AAA', field: 'domicile', oldValue: 'US', newValue: null },
      { ticker: 'AAA2', field: 'currency', oldValue: 'USD', newValue: 'EUR' },
      { ticker: 'AAA2', field: 'leverageFactor', oldValue: '2', newValue: '-2' },
      { ticker: 'AAA2', field: 'underlying', oldValue: 'AAA', newValue: 'BBB' },
    ]);
    const log = await symbolRevisionsOf(db);
    expect(log.map(({ createdAt: _, ...r }) => r)).toEqual(
      changes.map((c) => ({ ...c, reason: 'issuer prospectus 2026', actor: 'admin1' })),
    );
    const rows = await db.select().from(symbols);
    const row = (t: string) => rows.find((r) => r.ticker === t)!;
    expect(row('AAA')).toMatchObject({ tier: 1, domicile: null, indexSeries: 'IDX' });
    expect(row('AAA2')).toMatchObject({
      leverageFactor: -2,
      currency: 'EUR',
      underlyingSymbolId: row('BBB').id,
    });
  });

  it('keeps the revision log append-only and every row with a reason', async () => {
    const db = await testDb();
    await upsertSymbols(db, [{ ...base, ticker: 'AAA', domicile: 'US' }]);
    await upsertSymbols(db, [{ ...base, ticker: 'AAA', domicile: 'IE' }], { reason: 'moved' });
    await expect(db.update(symbolRevisions).set({ reason: 'other' })).rejects.toThrow();
    await expect(db.delete(symbolRevisions)).rejects.toThrow();
    const [aaa] = await db
      .select({ id: symbols.id })
      .from(symbols)
      .where(eq(symbols.ticker, 'AAA'));
    const row = { symbolId: aaa!.id, field: 'domicile' as const, actor: 'cli' };
    await expect(
      db.insert(symbolRevisions).values({ ...row, oldValue: 'IE', newValue: 'LU', reason: ' ' }),
    ).rejects.toThrow();
    await expect(
      db.insert(symbolRevisions).values({ ...row, oldValue: 'IE', newValue: 'IE', reason: 'x' }),
    ).rejects.toThrow();
    expect(await db.select().from(symbolRevisions)).toHaveLength(1);
  });

  it('a write that fails after a revision row is written rolls back the row and the change', async () => {
    const db = await testDb();
    await upsertSymbols(db, [
      { ...base, ticker: 'AAA', domicile: 'US' },
      { ...base, ticker: 'BBB' },
    ]);
    const before = await db.select().from(symbols);
    // Fault: BBB's tier update is refused by the database after AAA's revision row and domicile
    // change are already written in the same transaction; neither may remain.
    await db.run(
      sql.raw(
        "CREATE TRIGGER fail_bbb_tier BEFORE UPDATE OF tier ON symbols WHEN NEW.ticker = 'BBB' BEGIN SELECT RAISE(ABORT, 'injected'); END",
      ),
    );
    await expect(
      upsertSymbols(
        db,
        [
          { ...base, ticker: 'AAA', domicile: 'IE' },
          { ...base, ticker: 'BBB', tier: 1 },
        ],
        { reason: 'moved' },
      ),
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining('injected') } });
    expect(await db.select().from(symbolRevisions)).toEqual([]);
    expect(await db.select().from(symbols)).toEqual(before);
  });
});

describe('universe file text (pnpm symbols import)', () => {
  it('refuses a key given twice in one symbol, naming it, and stores nothing', async () => {
    const db = await testDb();
    // `JSON.parse` would read the last value and import a 2x fund as 1x without a word.
    const text =
      '[{"ticker":"AAA","tier":0,"assetClass":"equity","currency":"USD","leverageFactor":2,"leverageFactor":1}]';
    expect(() => parseSymbolFile(text)).toThrow(
      'Universe file refused: "leverageFactor" is given twice in one object.',
    );
    expect(() => parseSymbolFile('[{"ticker":')).toThrow(/Universe file refused: not valid JSON/);
    expect(await tickers(db)).toEqual([]);
    // The same file without the repeat is read and checked whole.
    expect(parseSymbolFile(text.replace(',"leverageFactor":1', ''))).toEqual([
      { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 2 },
    ]);
    expect(() => parseSymbolFile('{}')).toThrow(/list/);
  });
});
