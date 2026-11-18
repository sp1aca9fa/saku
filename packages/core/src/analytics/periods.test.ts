// Walk-forward folds and crisis replays (docs/analytics.md "Statistics"); expected values worked
// out in the comments.
import { describe, expect, it } from 'vitest';
import { type EquitySample, metrics } from './metrics';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../index';
import { type CrisisWindow, crisisReplays, walkForward } from './periods';
import type { Statistic } from './statistic';

const v = <T>(s: Statistic<T>): T => {
  if (!s.ok) throw new Error(`no value: ${s.reason}`);
  return s.value;
};
const reason = (s: { ok: boolean; reason?: string }) => (s.ok ? 'value' : s.reason);
/** A series in XYZ (the made-up currency of these tests). */
const cs = (equity: readonly EquitySample[], currency = 'XYZ') => ({ currency, equity });
/** The cash return in XYZ. */
const cr = (at: (date: string) => number | undefined, currency = 'XYZ') => ({ currency, at });
const DAY = 86_400_000;
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** One point per calendar day from `start`, each day's return from `r(date)`. */
const daily = (start: string, end: string, r: (date: string, i: number) => number) => {
  const out: EquitySample[] = [];
  let e = 1;
  for (let d = start, i = 0; d <= end; d = addDays(d, 1), i++) {
    if (i > 0) e *= 1 + r(d, i);
    out.push({ date: d, equity: e });
  }
  return out;
};
const wiggle = (mean: number, s: number) => (_: string, i: number) =>
  i % 2 === 0 ? mean + s : mean - s;

describe('walk-forward folds', () => {
  it('cuts equal calendar spans of at least a year and compares Sharpe ratios', () => {
    // 2020-01-01 .. 2023-01-01: D = 1,096 days, K = min(10, floor(1096 / 365)) = 3.
    // Boundaries: +0, +floor(1096/3) = 365, +floor(2192/3) = 730, +1096 days.
    const strategyMean = (d: string) => (d >= '2020-12-31' && d < '2021-12-31' ? 0.0001 : 0.001);
    const points = daily('2020-01-01', '2023-01-01', (d, i) => wiggle(strategyMean(d), 0.01)(d, i));
    const benchmark = daily('2020-01-01', '2023-01-01', wiggle(0.0005, 0.01));
    const w = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(benchmark),
        cashReturn: cr(() => 0),
      }),
    );
    expect(w.folds.map((f) => f.start)).toEqual(['2020-01-01', '2020-12-31', '2021-12-31']);
    expect(w.folds.map((f) => f.end)).toEqual(['2020-12-30', '2021-12-30', '2023-01-01']);
    expect(w.folds.map((f) => f.beat)).toEqual([true, false, true]);
    expect(w).toMatchObject({ won: 2, measured: 3 });
    // Fold 1's series starts at the last point before its boundary (2020-12-30), so it holds
    // the returns ending 2020-12-31 .. 2021-12-30.
    const fold1 = points.filter((p) => p.date >= '2020-12-30' && p.date < '2021-12-31');
    const s = metrics({ currency: 'XYZ', points: fold1, cashReturn: () => 0 }).sharpe;
    expect(w.folds[1]!.strategy).toEqual(s);
  });

  it('at most `folds` folds; fewer than two is no value', () => {
    const long = daily('2000-01-01', '2015-01-01', wiggle(0.0003, 0.01));
    expect(
      v(
        walkForward({
          currency: 'XYZ',
          points: cs(long),
          benchmark: cs(long),
          cashReturn: cr(() => 0),
        }),
      ).folds,
    ).toHaveLength(10);
    expect(
      v(
        walkForward({
          currency: 'XYZ',
          points: cs(long),
          benchmark: cs(long),
          cashReturn: cr(() => 0),
          folds: 4,
        }),
      ).folds,
    ).toHaveLength(4);
    // Identical series: tied, so never beaten.
    expect(
      v(
        walkForward({
          currency: 'XYZ',
          points: cs(long),
          benchmark: cs(long),
          cashReturn: cr(() => 0),
        }),
      ).won,
    ).toBe(0);
    const short = daily('2020-01-01', '2021-12-30', wiggle(0.0003, 0.01)); // 729 days: K = 1
    expect(
      reason(
        walkForward({
          currency: 'XYZ',
          points: cs(short),
          benchmark: cs(short),
          cashReturn: cr(() => 0),
        }),
      ),
    ).toBe('tooShort');
    expect(
      reason(
        walkForward({
          currency: 'XYZ',
          points: cs([]),
          benchmark: cs(short),
          cashReturn: cr(() => 0),
        }),
      ),
    ).toBe('tooShort');
    expect(() =>
      walkForward({
        currency: 'XYZ',
        points: cs(long),
        benchmark: cs(long),
        cashReturn: cr(() => 0),
        folds: 1,
      }),
    ).toThrow('folds');
  });

  it('one currency: missing or malformed throws, even when nothing could be measured', () => {
    const long = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    for (const currency of [undefined, '', 'xyz', 'XY', 'XYZW']) {
      const input = { currency, points: long, benchmark: long, cashReturn: () => 0 } as never;
      expect(() => walkForward(input)).toThrow('currency');
    }
    expect(() =>
      walkForward({ points: cs([]), benchmark: cs([]), cashReturn: cr(() => 0) } as never),
    ).toThrow('currency');
  });

  it('each series and the cash in the input currency, else it throws', () => {
    const long = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    const cases: [string, unknown, unknown, unknown][] = [
      ['strategy in another currency', cs(long, 'ABC'), cs(long), cr(() => 0)],
      ['malformed strategy currency', cs(long, 'xyz'), cs(long), cr(() => 0)],
      ['benchmark in another currency', cs(long), cs(long, 'ABC'), cr(() => 0)],
      ['benchmark without a currency', cs(long), long, cr(() => 0)],
      ['cash in another currency', cs(long), cs(long), cr(() => 0, 'ABC')],
      ['malformed cash currency', cs(long), cs(long), cr(() => 0, 'X1Z')],
      ['no cash return', cs(long), cs(long), undefined],
      ['a bare cash function', cs(long), cs(long), () => 0],
      ['an empty benchmark in another currency', cs(long), cs([], 'ABC'), cr(() => 0)],
    ];
    for (const [label, points, benchmark, cashReturn] of cases) {
      const input = { currency: 'XYZ', points, benchmark, cashReturn } as never;
      expect(() => walkForward(input), label).toThrow();
    }
    expect(() =>
      walkForward({
        currency: 'XYZ',
        points: cs(long),
        benchmark: cs(long, 'ABC'),
        cashReturn: cr(() => 0),
      }),
    ).toThrow('benchmark is in ABC, not XYZ');
  });

  it('a cash-only fold has Sharpe 0 (as PBO step 2), so it is compared', () => {
    // Folds start 2020-01-01, 2020-12-31, 2021-12-31. The strategy is in cash (return 0, cash 0)
    // in fold 0 only.
    const points = daily('2020-01-01', '2023-01-01', (d, i) =>
      d < '2020-12-31' ? 0 : wiggle(0.001, 0.01)(d, i),
    );
    const falling = daily('2020-01-01', '2023-01-01', wiggle(-0.001, 0.01));
    const w = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(falling),
        cashReturn: cr(() => 0),
      }),
    );
    expect(w.folds[0]!.strategy).toEqual({ ok: true, value: 0 });
    expect(w.folds[0]!.beat).toBe(true);
    expect(w).toMatchObject({ won: 3, measured: 3 });
    // Against a benchmark in cash there too, fold 0 is a tie: not a win, still measured.
    const flat = daily('2020-01-01', '2023-01-01', () => 0);
    const t = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(flat),
        cashReturn: cr(() => 0),
      }),
    );
    expect(t.folds[0]!.benchmark).toEqual({ ok: true, value: 0 });
    expect(t.folds[0]!.beat).toBe(false);
    expect(t.measured).toBe(3);
    // Earning exactly the cash rate is cash only too; a constant return above it is not (no
    // dispersion stays, so the fold is not measured).
    const atCash = daily('2020-01-01', '2023-01-01', () => 0.0001);
    const c = v(
      walkForward({
        currency: 'XYZ',
        points: cs(atCash),
        benchmark: cs(falling),
        cashReturn: cr(() => 0.0001),
      }),
    );
    expect(c.folds.map((f) => f.strategy)).toEqual([0, 0, 0].map((value) => ({ ok: true, value })));
    const constant = daily('2020-01-01', '2023-01-01', () => 0.0003);
    const k = walkForward({
      currency: 'XYZ',
      points: cs(constant),
      benchmark: cs(falling),
      cashReturn: cr(() => 0.0001),
    });
    expect(reason(k)).toBe('noDispersion');
  });

  it('a fold without a value is not measured, never a win or a loss', () => {
    const points = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    // The benchmark starts in 2022: folds 0 and 1 have no benchmark Sharpe.
    const benchmark = daily('2022-01-01', '2023-01-01', wiggle(0.0001, 0.01));
    const w = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(benchmark),
        cashReturn: cr(() => 0),
      }),
    );
    expect(w.folds.map((f) => f.beat)).toEqual([undefined, undefined, true]);
    expect(reason(w.folds[0]!.benchmark)).toBe('tooShort');
    expect(w).toMatchObject({ won: 1, measured: 1 });
    // An unknown cash rate is no value, not 0.
    const cash = (d: string) => (d === '2021-06-01' ? undefined : 0);
    const c = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(points),
        cashReturn: cr(cash),
      }),
    );
    expect(reason(c.folds[1]!.strategy)).toBe('cashRateMissing');
    expect(c.measured).toBe(2);
  });

  it("reads the cash return per step, at the date the step ends (also each fold's first step)", () => {
    const points = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    const seen = new Set<string>();
    walkForward({
      currency: 'XYZ',
      points: cs(points),
      benchmark: cs(points),
      cashReturn: cr((d) => {
        seen.add(d);
        return 0;
      }),
    });
    // Every point but the first ends a step; the first ends none.
    expect([...seen].sort()).toEqual(points.slice(1).map((p) => p.date));
    // Fold 1's first step runs from 2020-12-30 (fold 0's last point) to 2020-12-31: an unknown
    // or non-finite cash return there is cashRateMissing in fold 1 only, never 0.
    for (const bad of [undefined, Number.NaN, Infinity]) {
      const c = v(
        walkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(points),
          cashReturn: cr((d) => (d === '2020-12-31' ? bad : 0)),
        }),
      );
      expect(c.folds.map((f) => reason(f.strategy))).toEqual(['value', 'cashRateMissing', 'value']);
      expect(c.measured).toBe(2);
    }
  });

  it('an unknown equity (a backtest point without a value) throws, never a number', () => {
    const points = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    const withNull = points.map((p, i) =>
      i === 400 ? { date: p.date, equity: null as unknown as number } : p,
    );
    const input = { currency: 'XYZ', cashReturn: cr(() => 0) };
    expect(() => walkForward({ ...input, points: cs(withNull), benchmark: cs(points) })).toThrow(
      `equity on ${points[400]!.date} is not a finite number`,
    );
    expect(() => walkForward({ ...input, points: cs(points), benchmark: cs(withNull) })).toThrow(
      `equity on ${points[400]!.date} is not a finite number`,
    );
  });

  it('a class-based cash reader keeps its `this` (called as a method, never unbound)', () => {
    class Cash {
      readonly currency = 'XYZ';
      private readonly early = 0.0001;
      private readonly late = 0.00005;
      at(d: string): number | undefined {
        return d < '2021-06-01' ? this.early : this.late;
      }
    }
    const points = daily('2020-01-01', '2023-01-01', wiggle(0.0006, 0.01));
    const benchmark = daily('2020-01-01', '2023-01-01', wiggle(0.0004, 0.012));
    const input = { currency: 'XYZ', points: cs(points), benchmark: cs(benchmark) };
    const byClass = v(walkForward({ ...input, cashReturn: new Cash() }));
    const byFunction = v(
      walkForward({
        ...input,
        cashReturn: cr((d) => (d < '2021-06-01' ? 0.0001 : 0.00005)),
      }),
    );
    expect(byClass).toEqual(byFunction);
    expect(byClass.measured).toBe(3);
  });

  it("no fold measured is no value, with the first fold's reason", () => {
    const points = daily('2020-01-01', '2023-01-01', wiggle(0.001, 0.01));
    expect(
      reason(
        walkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(points),
          cashReturn: cr(() => undefined),
        }),
      ),
    ).toBe('cashRateMissing');
    // The benchmark has a single point: every fold's benchmark is too short.
    const benchmark = points.slice(0, 1);
    expect(
      reason(
        walkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(benchmark),
          cashReturn: cr(() => 0),
        }),
      ),
    ).toBe('tooShort');
  });
});

const TEMPLATE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../templates/crises/us-equity.json',
);
const template = JSON.parse(readFileSync(TEMPLATE, 'utf8')) as CrisisWindow[];

describe('crisis replays', () => {
  const at = (pairs: [string, number][]): EquitySample[] =>
    pairs.map(([date, equity]) => ({ date, equity }));

  it('drawdown and return inside each covered window', () => {
    const points = at([
      ['2007-10-01', 100],
      ['2007-10-09', 110],
      ['2008-06-02', 80],
      ['2009-03-09', 90],
      ['2009-12-31', 120],
    ]);
    const benchmark = at([
      ['2007-10-09', 100],
      ['2008-11-20', 50],
      ['2009-03-06', 45],
      ['2009-03-10', 47],
    ]);
    const r = v(crisisReplays({ points, benchmark, windows: template }));
    expect(r.windows.map((w) => w.id)).toEqual(template.map((c) => c.id));
    const gfc = r.windows[1]!;
    // Strategy: from 2007-10-09 (110) to 2009-03-09 (90); deepest 80 / 110 - 1.
    expect(v(gfc.strategy).maxDrawdown).toBeCloseTo(80 / 110 - 1, 15);
    expect(v(gfc.strategy).return).toBeCloseTo(90 / 110 - 1, 15);
    // Benchmark: from 2007-10-09 (100) to the last point on or before 2009-03-09 (45).
    expect(v(gfc.benchmark)).toEqual({ maxDrawdown: 45 / 100 - 1, return: 45 / 100 - 1 });
    expect(gfc.shallower).toBe(true);
    // The data starts after 2000 and ends before 2020.
    expect(reason(r.windows[0]!.strategy)).toBe('notCovered');
    expect(reason(r.windows[2]!.strategy)).toBe('notCovered');
    expect(r.windows[0]!.shallower).toBeUndefined();
    expect(r).toMatchObject({ covered: 1, shallower: 1 });
  });

  it('ties are not shallower; no window covered is no value with the first reason', () => {
    const w = [{ id: 'x', start: '2020-01-02', end: '2020-01-10', source: 'test' }];
    const a = at([
      ['2020-01-02', 100],
      ['2020-01-06', 90],
      ['2020-01-10', 95],
    ]);
    expect(v(crisisReplays({ points: a, benchmark: a, windows: w })).windows[0]!.shallower).toBe(
      false,
    );
    const wiped = at([
      ['2020-01-02', 100],
      ['2020-01-06', 0],
      ['2020-01-10', 1],
    ]);
    expect(reason(crisisReplays({ points: wiped, benchmark: a, windows: w }))).toBe(
      'equityNotPositive',
    );
    // A series ending on the window's end date covers it; one ending a day earlier does not.
    const early = at([
      ['2020-01-02', 100],
      ['2020-01-09', 100],
    ]);
    expect(reason(crisisReplays({ points: early, benchmark: a, windows: w }))).toBe('notCovered');
    expect(reason(crisisReplays({ points: a, benchmark: early, windows: w }))).toBe('notCovered');
    expect(reason(crisisReplays({ points: a, benchmark: a, windows: [] }))).toBe('notCovered');
  });

  it('refuses malformed windows; core has no built-in list', () => {
    const a = at([['2020-01-02', 1]]);
    const bad = (windows: CrisisWindow[]) => () =>
      crisisReplays({ points: a, benchmark: a, windows });
    expect(bad([{ id: 'x', start: '2020-02-30', end: '2020-03-01', source: '' }])).toThrow('YYYY');
    expect(bad([{ id: 'x', start: '2020-03-01', end: '2020-03-01', source: '' }])).toThrow(
      'before',
    );
    const ok = { id: 'x', start: '2020-01-01', end: '2020-02-01', source: '' };
    expect(bad([ok, ok])).toThrow('twice');
    expect(bad([{ ...ok, id: '' }])).toThrow('id and a source');
    expect(() =>
      crisisReplays({ points: a, benchmark: a } as unknown as Parameters<typeof crisisReplays>[0]),
    ).toThrow('windows are required');
    expect(Object.keys(core)).not.toContain('DEFAULT_CRISES');
  });

  it('the US equity template holds the stated peak-to-trough dates, each with its source', () => {
    expect(template.map((c) => [c.id, c.start, c.end])).toEqual([
      ['dotCom', '2000-03-24', '2002-10-09'],
      ['financialCrisis', '2007-10-09', '2009-03-09'],
      ['covid', '2020-02-19', '2020-03-23'],
      ['rates2022', '2022-01-03', '2022-10-12'],
    ]);
    for (const c of template) expect(c.source).toContain(c.start);
    // Valid windows for core.
    expect(crisisReplays({ points: [], benchmark: [], windows: template }).ok).toBe(false);
  });
});
