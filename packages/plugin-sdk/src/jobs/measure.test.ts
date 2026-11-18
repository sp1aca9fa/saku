import type { RawBar } from '@saku/core';
import { Sessions } from '@saku/data';
import { schema, seedSourceRoles, storeRawBars, symbolId, upsertSymbols } from '@saku/db';
import { testDb } from '@saku/db/testing';
import { describe, expect, it } from 'vitest';
import { measureOpens, measurePair, measureText } from './measure';

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2026-01-01',
  validTo: '2026-12-31',
  holidays: ['2026-01-19'],
});
const bar = (date: string, close: number, o: Partial<RawBar> = {}): RawBar => ({
  date,
  open: close,
  high: close,
  low: close,
  close,
  closeIsSplitAdjusted: false,
  volume: 1000,
  divCash: 0,
  splitFactor: 1,
  ...o,
});

describe('measurePair', () => {
  it('counts compared days, days beyond the close tolerance and the largest difference', () => {
    const primary = [bar('2026-01-05', 100), bar('2026-01-06', 100), bar('2026-01-07', 100)];
    const other = [
      bar('2026-01-05', 100, { open: 100.04 }), // 0.04%: within 0.05%
      bar('2026-01-06', 100, { open: 100.2, high: 99.9 }), // 0.2% and 0.1%: beyond
      bar('2026-01-07', 100, { low: 100.05 }), // exactly 0.05%: not beyond (as layer B's <=)
    ];
    const m = measurePair(primary, other, 'beta');
    expect(m.noBar).toBe(0);
    const [open, high, low] = m.fields;
    expect(open).toMatchObject({ field: 'open', compared: 3, beyond: 1, notCompared: 0 });
    expect(open!.largest).toMatchObject({ date: '2026-01-06', primary: 100, source: 100.2 });
    expect(open!.largest!.deviation).toBeCloseTo(0.002, 12);
    expect(high).toMatchObject({ compared: 3, beyond: 1 });
    expect(high!.largest!.date).toBe('2026-01-06');
    expect(low!.beyond).toBe(0);
    expect(low!.largest!.date).toBe('2026-01-07');
  });

  it('never compares a missing, zero, negative or non-finite value; a missing bar apart', () => {
    const primary = [
      bar('2026-01-05', 100, { open: undefined }),
      bar('2026-01-06', 100, { high: 0 }),
      bar('2026-01-07', 100, { low: Number.NaN }),
      bar('2026-01-08', 100),
    ];
    const other = [
      bar('2026-01-05', 100),
      bar('2026-01-06', 100),
      bar('2026-01-07', 100, { open: -1 }),
    ];
    const m = measurePair(primary, other, 'beta');
    expect(m.noBar).toBe(1);
    expect(m.fields.map((f) => [f.field, f.compared, f.notCompared])).toEqual([
      ['open', 1, 2],
      ['high', 2, 1],
      ['low', 2, 1],
    ]);
  });

  it('counts dates before the source has history as neither compared nor missing', () => {
    const primary = [bar('2026-01-05', 100), bar('2026-01-06', 100), bar('2026-01-07', 100)];
    const m = measurePair(primary, [bar('2026-01-07', 100)], 'beta');
    expect(m.noBar).toBe(0);
    expect(m.fields[0]!.compared).toBe(1);
  });

  it('empty sides give zero counts and no largest difference', () => {
    const m = measurePair([], [], 'beta');
    expect(m.noBar).toBe(0);
    for (const f of m.fields) {
      expect(f).toEqual({ field: f.field, compared: 0, beyond: 0, notCompared: 0 });
    }
    expect(measurePair([bar('2026-01-05', 1)], [], 'beta').fields[0]!.compared).toBe(0);
  });
});

describe('measureText', () => {
  it('shows primary dates without the source bar and the days not compared', () => {
    const primary = [
      bar('2026-01-05', 100, { open: undefined }),
      bar('2026-01-06', 100),
      bar('2026-01-07', 100),
    ];
    const pair = measurePair(primary, [bar('2026-01-05', 100), bar('2026-01-07', 100)], 'beta');
    const text = measureText({
      primary: 'alpha',
      sources: ['beta'],
      tolerance: 0.0005,
      symbols: [{ ticker: 'AAA', primaryBars: 3, pairs: [pair], noBars: [] }],
    });
    expect(text).toContain(
      'Symbol AAA\n  beta (primary dates without a beta bar: 1)\n' +
        '    open compared 1, beyond 0, largest 0.0000% on 2026-01-07 (alpha 100, beta 100); ' +
        'not compared 1\n' +
        '    high compared 2, beyond 0, largest 0.0000% on 2026-01-05 (alpha 100, beta 100)\n',
    );
  });
});

async function setup(roles: { key: string; suggestedRole: 'primary' | 'secondary' | 'check' }[]) {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
  ]);
  await seedSourceRoles(
    db,
    roles.map((r) => ({ ...r, dataKind: 'bars' })),
  );
  const store = async (ticker: string, source: string, bars: RawBar[]) =>
    storeRawBars(db, {
      symbolId: (await symbolId(db, ticker))!,
      source,
      bars,
      runId: null,
      fetchedAt: 't',
    });
  return { db, store };
}

describe('measureOpens', () => {
  it('measures each secondary and check source against the primary, un-split, reading only', async () => {
    const { db, store } = await setup([
      { key: 'alpha', suggestedRole: 'primary' },
      { key: 'beta', suggestedRole: 'secondary' },
      { key: 'gamma', suggestedRole: 'check' },
    ]);
    // alpha raw; beta split-adjusted (a 2-for-1 split on 2026-01-07): its 2026-01-06 open 50.5
    // is 101 as traded, 1% above alpha's 100. 2026-01-19 is a holiday: left out.
    await store('AAA', 'alpha', [
      bar('2026-01-05', 100),
      bar('2026-01-06', 100),
      bar('2026-01-07', 50, { splitFactor: 2 }),
      bar('2026-01-19', 60, { open: 1 }),
    ]);
    await store('AAA', 'beta', [
      bar('2026-01-05', 50, { closeIsSplitAdjusted: true }),
      bar('2026-01-06', 50, { open: 50.5, closeIsSplitAdjusted: true }),
      bar('2026-01-07', 50, { splitFactor: 2, closeIsSplitAdjusted: true }),
      bar('2026-01-19', 60),
    ]);
    // BBB: no bars from gamma or beta.
    await store('BBB', 'alpha', [bar('2026-01-05', 10)]);
    const before = await db.select().from(schema.barsRaw);
    const m = await measureOpens(db, { sessions });
    expect(await db.select().from(schema.barsRaw)).toEqual(before);
    expect(m.primary).toBe('alpha');
    expect(m.sources).toEqual(['beta', 'gamma']);
    const aaa = m.symbols.find((s) => s.ticker === 'AAA')!;
    expect(aaa.primaryBars).toBe(3);
    expect(aaa.noBars).toEqual(['gamma']);
    const open = aaa.pairs[0]!.fields[0]!;
    expect(open).toMatchObject({ compared: 3, beyond: 1 });
    expect(open.largest).toMatchObject({ date: '2026-01-06', primary: 100, source: 101 });
    expect(m.symbols.find((s) => s.ticker === 'BBB')!.noBars).toEqual(['beta', 'gamma']);

    const text = measureText(m);
    expect(text).toContain('against the primary (alpha)');
    expect(text).toContain('beyond 0.0500%, the layer B');
    expect(text).toMatch(
      /Symbol AAA\n {2}beta \(primary dates without a beta bar: 0\)\n {4}open compared 3, beyond 1, largest 1\.0000% on 2026-01-06 \(alpha 100, beta 101\)/,
    );
    expect(text).toContain('    high compared 3, beyond 0, largest 0.0000% on 2026-01-05');
    expect(text).toContain('  gamma: no stored bars.');
    expect(text).toContain('Symbol BBB\n  beta: no stored bars.\n  gamma: no stored bars.');
  });

  it('a primary only (single source): nothing to compare', async () => {
    const { db, store } = await setup([{ key: 'alpha', suggestedRole: 'primary' }]);
    await store('AAA', 'alpha', [bar('2026-01-05', 100)]);
    const m = await measureOpens(db, { sessions });
    expect(m.sources).toEqual([]);
    expect(measureText(m)).toContain('No secondary or check bar source is set');
  });

  it('no stored bars at all: each symbol says it has no primary bars', async () => {
    const { db } = await setup([
      { key: 'alpha', suggestedRole: 'primary' },
      { key: 'beta', suggestedRole: 'secondary' },
    ]);
    const text = measureText(await measureOpens(db, { sessions }));
    expect(text).toContain('Symbol AAA\n  no primary bars: nothing to compare against.');
  });

  it('refuses without a primary bar source', async () => {
    const { db } = await setup([]);
    await expect(measureOpens(db, { sessions })).rejects.toThrow(/No primary bar source/);
  });

  it('no active symbols', async () => {
    const db = await testDb();
    await seedSourceRoles(db, [
      { key: 'alpha', dataKind: 'bars', suggestedRole: 'primary' },
      { key: 'beta', dataKind: 'bars', suggestedRole: 'secondary' },
    ]);
    expect(measureText(await measureOpens(db, { sessions }))).toContain('No active symbols.');
  });
});
