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
    ).toBe('notCovered');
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
    // The benchmark is wiped out (equity 0) from 2022-06-01: fold 2 (from 2021-12-31) has no
    // benchmark Sharpe; folds 0 and 1 still compare.
    const benchmark = daily('2020-01-01', '2023-01-01', wiggle(0.0001, 0.01)).map((p) =>
      p.date >= '2022-06-01' ? { date: p.date, equity: 0 } : p,
    );
    const w = v(
      walkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(benchmark),
        cashReturn: cr(() => 0),
      }),
    );
    expect(w.folds.map((f) => f.beat)).toEqual([true, true, undefined]);
    expect(reason(w.folds[2]!.benchmark)).toBe('equityNotPositive');
    expect(w).toMatchObject({ won: 2, measured: 2 });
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
    // The benchmark is never positive: every fold's benchmark has no value, the strategy's has,
    // so the reason is the first fold's benchmark's.
    const benchmark = points.map((p) => ({ date: p.date, equity: -1 }));
    expect(
      reason(
        walkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(benchmark),
          cashReturn: cr(() => 0),
        }),
      ),
    ).toBe('equityNotPositive');
  });
});

describe('walk-forward folds: dates (the common range)', () => {
  const run = (points: EquitySample[], benchmark: EquitySample[], cash = cr(() => 0)) =>
    walkForward({
      currency: 'XYZ',
      points: cs(points),
      benchmark: cs(benchmark),
      cashReturn: cash,
    });
  const points = daily('2020-01-01', '2024-01-01', wiggle(0.001, 0.01));
  const bench = daily('2020-01-01', '2024-01-01', wiggle(0.0005, 0.012));
  const between = (s: EquitySample[], from: string, to: string) =>
    s.filter((p) => p.date >= from && p.date <= to);

  it('a benchmark starting later cuts the strategy too: t_0 and K come from the common range', () => {
    // Alone, the strategy spans 2020-01-01 .. 2024-01-01 (D = 1,461, K = 4). With a benchmark from
    // 2021-01-01, the common range is 2021-01-01 .. 2024-01-01: D = 1,095 days, K = 3,
    // boundaries +0, +365, +730 days: 2021-01-01, 2022-01-01, 2023-01-01.
    const late = between(bench, '2021-01-01', '2024-01-01');
    const w = v(run(points, late));
    expect(w.firstDate).toBe('2021-01-01');
    expect(w.lastDate).toBe('2024-01-01');
    expect(w.folds.map((f) => f.start)).toEqual(['2021-01-01', '2022-01-01', '2023-01-01']);
    expect(w.folds.map((f) => f.end)).toEqual(['2021-12-31', '2022-12-31', '2024-01-01']);
    // Fold 0 of the strategy holds only its own points from 2021-01-01 (the cut): no return from
    // 2020 enters it.
    const fold0 = between(points, '2021-01-01', '2021-12-31');
    const s0 = metrics({ currency: 'XYZ', points: fold0, cashReturn: () => 0 }).sharpe;
    expect(w.folds[0]!.strategy).toEqual(s0);
    // The same as passing the strategy already cut.
    expect(run(points, late)).toEqual(run(between(points, '2021-01-01', '2024-01-01'), late));
    // Symmetric: a strategy starting later cuts the benchmark.
    const w2 = v(run(between(points, '2021-01-01', '2024-01-01'), bench));
    expect([w2.firstDate, w2.lastDate]).toEqual(['2021-01-01', '2024-01-01']);
    expect(w2.folds).toHaveLength(3);
  });

  it('dates outside the common range are only cut (either series, either end)', () => {
    const inner = between(points, '2020-06-01', '2023-06-01');
    const w = v(run(inner, bench));
    expect([w.firstDate, w.lastDate]).toEqual(['2020-06-01', '2023-06-01']);
    expect(run(inner, bench)).toEqual(run(inner, between(bench, '2020-06-01', '2023-06-01')));
    // The strategy ends after the benchmark: its tail is cut.
    const short = between(bench, '2020-01-01', '2023-06-01');
    const t = v(run(points, short));
    expect(t.lastDate).toBe('2023-06-01');
    expect(t.folds.at(-1)!.end).toBe('2023-06-01');
  });

  it('a date of either series missing from the other inside the range is datesDiffer', () => {
    const missing = bench.filter((p) => p.date !== '2022-03-15');
    expect(reason(run(points, missing))).toBe('datesDiffer');
    expect(reason(run(missing, bench))).toBe('datesDiffer');
    // A benchmark point between two of the strategy's (an extra session) too.
    const sparse = points.filter((_, i) => i % 2 === 0);
    expect(reason(run(sparse, bench))).toBe('datesDiffer');
    // Inside the range but before the first common date: the strategy starts on 2020-01-02, a
    // date the benchmark lacks (it has 2020-01-01, then 2020-01-03 on), so the strategy's first
    // step would have no partner (stricter than "Trials", which would only cut it). The same at
    // the end.
    const noSecond = bench.filter((p) => p.date !== '2020-01-02');
    expect(reason(run(between(points, '2020-01-02', '2024-01-01'), noSecond))).toBe('datesDiffer');
    const noLastButOne = bench.filter((p) => p.date !== '2023-12-31');
    expect(reason(run(between(points, '2020-01-01', '2023-12-31'), noLastButOne))).toBe(
      'datesDiffer',
    );
    // No common date at all inside a long overlap.
    const odd = bench.filter((_, i) => i % 2 === 0);
    const evens = points.filter((_, i) => i % 2 === 1);
    expect(reason(run(evens, odd))).toBe('datesDiffer');
  });

  it('an empty or one-date common range is notCovered', () => {
    const early = between(points, '2020-01-01', '2021-01-01');
    const late = between(bench, '2021-01-02', '2024-01-01');
    expect(reason(run(early, late))).toBe('notCovered');
    expect(reason(run(late, early))).toBe('notCovered');
    // Touching on one date.
    const touch = between(bench, '2021-01-01', '2024-01-01');
    expect(reason(run(early, touch))).toBe('notCovered');
    expect(reason(run([], bench))).toBe('notCovered');
    expect(reason(run(points, []))).toBe('notCovered');
    expect(reason(run(points.slice(0, 1), points.slice(0, 1)))).toBe('notCovered');
    // Two common dates: covered, then too short (D = 1 day).
    expect(reason(run(points.slice(0, 2), bench.slice(0, 2)))).toBe('tooShort');
  });

  it('the order of reasons: caller errors, notCovered, datesDiffer, tooShort, the folds', () => {
    const early = between(points, '2020-01-01', '2020-12-31');
    const late = between(bench, '2022-01-01', '2024-01-01');
    // A caller error throws even when the series do not overlap.
    expect(() =>
      walkForward({
        currency: 'XYZ',
        points: cs(early),
        benchmark: cs(late, 'ABC'),
        cashReturn: cr(() => 0),
      }),
    ).toThrow('benchmark is in ABC, not XYZ');
    expect(() =>
      walkForward({
        currency: 'XYZ',
        points: cs(early),
        benchmark: cs(late),
        cashReturn: cr(() => 0),
        folds: 1,
      }),
    ).toThrow('folds');
    // notCovered before datesDiffer: disjoint series whose dates differ.
    expect(
      reason(
        run(
          early,
          late.filter((_, i) => i % 2 === 0),
        ),
      ),
    ).toBe('notCovered');
    // datesDiffer before tooShort: a 100-day overlap (K = 0) with a missing date.
    const brief = between(points, '2020-01-01', '2020-04-10');
    const briefHole = between(bench, '2020-01-01', '2020-04-10').filter(
      (p) => p.date !== '2020-02-01',
    );
    expect(reason(run(brief, between(bench, '2020-01-01', '2020-04-10')))).toBe('tooShort');
    expect(reason(run(brief, briefHole))).toBe('datesDiffer');
    // datesDiffer before every fold reason (unknown cash, equity <= 0).
    const missing = bench.filter((p) => p.date !== '2022-03-15');
    expect(
      reason(
        run(
          points,
          missing,
          cr(() => undefined),
        ),
      ),
    ).toBe('datesDiffer');
    const wiped = points.map((p) => ({ date: p.date, equity: -1 }));
    expect(reason(run(wiped, missing))).toBe('datesDiffer');
    expect(reason(run(wiped, bench))).toBe('equityNotPositive');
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
  /** Both series and the input in XYZ. */
  const xyz = (points: EquitySample[], benchmark: EquitySample[], windows: CrisisWindow[]) => ({
    currency: 'XYZ',
    points: cs(points),
    benchmark: cs(benchmark),
    windows,
  });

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
    const r = v(crisisReplays(xyz(points, benchmark, template)));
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
    expect(v(crisisReplays(xyz(a, a, w))).windows[0]!.shallower).toBe(false);
    const wiped = at([
      ['2020-01-02', 100],
      ['2020-01-06', 0],
      ['2020-01-10', 1],
    ]);
    expect(reason(crisisReplays(xyz(wiped, a, w)))).toBe('equityNotPositive');
    // A series ending on the window's end date covers it; one ending a day earlier does not.
    const early = at([
      ['2020-01-02', 100],
      ['2020-01-09', 100],
    ]);
    expect(reason(crisisReplays(xyz(early, a, w)))).toBe('notCovered');
    expect(reason(crisisReplays(xyz(a, early, w)))).toBe('notCovered');
    expect(reason(crisisReplays(xyz(a, a, [])))).toBe('notCovered');
  });

  it('refuses malformed windows; core has no built-in list', () => {
    const a = at([['2020-01-02', 1]]);
    const bad = (windows: CrisisWindow[]) => () => crisisReplays(xyz(a, a, windows));
    expect(bad([{ id: 'x', start: '2020-02-30', end: '2020-03-01', source: '' }])).toThrow('YYYY');
    expect(bad([{ id: 'x', start: '2020-03-01', end: '2020-03-01', source: '' }])).toThrow(
      'before',
    );
    const ok = { id: 'x', start: '2020-01-01', end: '2020-02-01', source: '' };
    expect(bad([ok, ok])).toThrow('twice');
    expect(bad([{ ...ok, id: '' }])).toThrow('id and a source');
    expect(() =>
      crisisReplays({ currency: 'XYZ', points: cs(a), benchmark: cs(a) } as unknown as Parameters<
        typeof crisisReplays
      >[0]),
    ).toThrow('windows are required');
    expect(Object.keys(core)).not.toContain('DEFAULT_CRISES');
  });

  it('one currency: a series in another currency, or a missing or malformed one, throws', () => {
    const w = [{ id: 'x', start: '2020-01-02', end: '2020-01-10', source: 'test' }];
    const a = at([
      ['2020-01-02', 100],
      ['2020-01-06', 90],
      ['2020-01-10', 95],
    ]);
    const cases: [string, unknown, unknown, unknown][] = [
      ['strategy in another currency', 'XYZ', cs(a, 'ABC'), cs(a)],
      ['benchmark in another currency', 'XYZ', cs(a), cs(a, 'ABC')],
      ['malformed strategy currency', 'XYZ', cs(a, 'xyz'), cs(a)],
      ['benchmark without a currency', 'XYZ', cs(a), a],
      ['a bare strategy series', 'XYZ', a, cs(a)],
      ['no input currency', undefined, cs(a), cs(a)],
      ['malformed input currency', 'XY', cs(a), cs(a)],
      // A caller error throws before any no-value reason: nothing covered here.
      ['empty benchmark in another currency', 'XYZ', cs(a), cs([], 'ABC')],
    ];
    for (const [label, currency, points, benchmark] of cases) {
      const input = { currency, points, benchmark, windows: w } as never;
      expect(() => crisisReplays(input), label).toThrow();
    }
    expect(() => crisisReplays({ ...xyz(a, a, w), benchmark: cs(a, 'ABC') })).toThrow(
      'benchmark is in ABC, not XYZ',
    );
    // The same currency computes as before: the figures of the series alone.
    const r = v(crisisReplays(xyz(a, a, w)));
    expect(v(r.windows[0]!.strategy)).toEqual({ maxDrawdown: 90 / 100 - 1, return: 95 / 100 - 1 });
    // Any matching code works (nothing is particular to one currency).
    const abc = v(
      crisisReplays({ currency: 'ABC', points: cs(a, 'ABC'), benchmark: cs(a, 'ABC'), windows: w }),
    );
    expect(abc).toEqual(r);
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
    expect(crisisReplays(xyz([], [], template)).ok).toBe(false);
  });
});
