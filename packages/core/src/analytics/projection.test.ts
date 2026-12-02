// Monte Carlo goal projection (docs/analytics.md "Statistics", "Monte Carlo goal projection").
// Wilson intervals: the formula in Python, and 0 of 10 against the known 0.2775.
import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import type { EquitySample } from './metrics';
import {
  type GoalProjectionInput,
  type ProjectionBar,
  type ProjectionPoint,
  type ProjectionResult,
  type ProjectionSeries,
  goalProjection,
  wilson95,
} from './projection';
import { createRng, stationaryBootstrap } from './random';

const v = (s: ProjectionResult) => {
  if (!s.ok) throw new Error(`no value: ${s.reason}`);
  return s.value;
};
const reason = (s: { ok: boolean; reason?: string }) => (s.ok ? 'value' : s.reason);
const DAY = 86_400_000;
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const days = (start: string, count: number) =>
  Array.from({ length: count }, (_, i) => addDays(start, i));
const bar = (date: string, close: number, extra: Partial<ProjectionBar> = {}): ProjectionBar => ({
  date,
  close,
  open: close,
  high: close,
  low: close,
  closeIsSplitAdjusted: false,
  divCash: 0,
  splitFactor: 1,
  health: 'green',
  ...extra,
});
/** Bars ending on `end`, closes from day ratios. */
const series = (end: string, ratios: readonly number[], start = 100): ProjectionBar[] => {
  const ds = days(addDays(end, -ratios.length), ratios.length + 1);
  let c = start;
  return ds.map((d, i) => {
    if (i > 0) c *= ratios[i - 1]!;
    return bar(d, c);
  });
};
/** Buy and hold of `ticker`: total return (dividends, splits) from its first bar. */
const hold =
  (ticker: string) =>
  (bars: Record<string, RawBar[]>): EquitySample[] => {
    const b = bars[ticker]!;
    let e = 1;
    return b.map((x, i) => {
      if (i > 0) {
        const k = x.closeIsSplitAdjusted ? 1 : x.splitFactor;
        e *= ((x.close + x.divCash) * k) / b[i - 1]!.close;
      }
      return { date: x.date, equity: e };
    });
  };
/** A series in `currency` whose calendar is its bars' dates (no missing session). */
const ser = (currency: string, bars: readonly ProjectionBar[]): ProjectionSeries => ({
  currency,
  bars,
  sessions: bars.map((b) => b.date),
});
/** Every series in XYZ (the made-up base currency of these tests). */
const xyz = (h: Record<string, readonly ProjectionBar[]>, currency = 'XYZ') =>
  Object.fromEntries(Object.entries(h).map(([k, bars]) => [k, ser(currency, bars)]));
const varied = (count: number) =>
  Array.from({ length: count }, (_, i) => 1 + 0.001 * (((i * 7) % 11) - 5));
/** A green `CASH_USD` reader from a value function (undefined: unknown). */
const usdRate = (f: (d: string) => unknown) => (d: string) => {
  const value = f(d);
  return value === undefined ? undefined : { value: value as number, health: 'green' as const };
};
/** A `CASH_BASE` reader (never graded) from a value function. */
const baseRate = (f: (d: string) => number) => (d: string) => ({
  value: f(d),
  health: 'notGraded' as const,
});

const base = (over: Partial<GoalProjectionInput> = {}): GoalProjectionInput => ({
  history: xyz({
    X: series(
      '2024-01-31',
      Array.from({ length: 300 }, () => 1.001),
    ),
  }),
  future: days('2024-02-01', 30),
  run: hold('X'),
  initial: 1000,
  monthly: 0,
  goal: 1000,
  afterTax: false,
  currency: 'XYZ',
  rates: {},
  seed: 1,
  paths: 50,
  startHealth: 'green',
  strategyRed: [],
  ...over,
});

describe('Wilson interval', () => {
  it('matches the formula', () => {
    expect(wilson95(2, 4).low).toBeCloseTo(0.15003898915214953, 14);
    expect(wilson95(2, 4).high).toBeCloseTo(0.8499610108478505, 14);
    expect(wilson95(0, 10).low).toBe(0);
    for (const n of [1, 7, 50, 10_000]) {
      expect(wilson95(0, n).low).toBe(0);
      expect(wilson95(n, n).high).toBe(1);
    }
    expect(wilson95(0, 10).high).toBeCloseTo(0.2775327998628892, 14);
    expect(wilson95(50, 50)).toEqual({ low: expect.closeTo(0.9286524008666414, 14), high: 1 });
    expect(() => wilson95(5, 4)).toThrow();
    expect(() => wilson95(0, 0)).toThrow();
  });
});

describe('goal projection', () => {
  it('a constant growth reaches the same value on every path', () => {
    const want = 1000 * 1.001 ** 30;
    const p = v(goalProjection(base({ goal: want * (1 - 1e-9) })));
    expect(p).toMatchObject({ reached: 50, paths: 50, probability: 1, high: 1, currency: 'XYZ' });
    expect(p.low).toBeCloseTo(1 / (1 + 1.959963984540054 ** 2 / 50), 14);
    expect(p.endValues.p5).toBeCloseTo(want, 9);
    expect(p.endValues.p95).toBeCloseTo(want, 9);
    expect(p).toMatchObject({ sampleDays: 300, meanBlock: 20, seed: 1 });
    expect(p.sampleStart).toBe(addDays('2024-01-31', -299));
    expect(p.sampleEnd).toBe('2024-01-31');
    // Just above the end value: no path reaches it.
    expect(v(goalProjection(base({ goal: want * (1 + 1e-9) }))).reached).toBe(0);
  });

  it('adds the contribution on the first session of each new month', () => {
    // h = 2024-01-31; sessions Feb 1 (new month: + 100), Feb 2, Mar 1 (new month: + 100).
    const p = v(
      goalProjection(
        base({ future: ['2024-02-01', '2024-02-02', '2024-03-01'], monthly: 100, paths: 3 }),
      ),
    );
    const w1 = 1000 * 1.001 + 100;
    const w3 = w1 * 1.001 * 1.001 + 100;
    expect(p.endValues.p50).toBeCloseTo(w3, 9);
  });

  it('resamples the same days for every series, in the specified draw order', () => {
    const r = varied(400);
    const history = xyz({
      X: series('2024-01-31', r),
      Y: series('2024-01-31', r, 200),
    });
    const seen: Record<string, RawBar[]>[] = [];
    const run = (bars: Record<string, RawBar[]>) => {
      seen.push(bars);
      return hold('X')(bars);
    };
    goalProjection(base({ history, run, paths: 3, seed: 77, meanBlock: 5 }));
    expect(seen).toHaveLength(3);
    seen.forEach((bars, p) => {
      const draw = stationaryBootstrap(createRng(77, p), 400, 30, 5);
      const x = bars.X!.slice(401);
      const y = bars.Y!.slice(401);
      expect(x.map((b) => b.date)).toEqual(days('2024-02-01', 30));
      x.forEach((b, t) => {
        const prev = t === 0 ? bars.X![400]!.close : x[t - 1]!.close;
        // Sample day i is history day i + 1, its ratio r[i].
        expect(b.close / prev).toBeCloseTo(r[draw[t]!]!, 12);
        expect(y[t]!.close).toBeCloseTo(2 * b.close, 9);
        expect(b).toMatchObject({ splitFactor: 1, closeIsSplitAdjusted: false, divCash: 0 });
      });
    });
  });

  it('keeps dividends and splits in the sampled total return, and missing fields missing', () => {
    // Day 1: a 2-for-1 split (close halves, no loss); day 2: a dividend of 1; day 3: no open.
    const ds = days('2023-06-01', 300);
    const history: RawBar[] = ds.map((d, i) => {
      if (i === 1) return bar(d, 50, { splitFactor: 2 });
      if (i === 2) return bar(d, 49.5, { divCash: 1 });
      const b = bar(d, i === 0 ? 100 : 49.5);
      if (i === 3) delete b.open;
      return b;
    });
    const seen: Record<string, RawBar[]>[] = [];
    const run = (bars: Record<string, RawBar[]>) => {
      seen.push(bars);
      return hold('X')(bars);
    };
    goalProjection(
      base({
        history: xyz({ X: history }),
        future: days(addDays(ds.at(-1)!, 1), 400),
        run,
        paths: 2,
      }),
    );
    for (const bars of seen) {
      const synthetic = bars.X!.slice(300);
      let prev = history.at(-1)!.close;
      for (const b of synthetic) {
        const total = (b.close + b.divCash) / prev;
        // Every sampled day is 1 (split day: 50 x 2 / 100; dividend day: (49.5 + 1) / 50 =
        // 1.01; no-open day and others: 1).
        expect([1, 1.01].some((want) => Math.abs(total - want) < 1e-12)).toBe(true);
        if (b.divCash > 0) expect(total).toBeCloseTo(1.01, 12);
        prev = b.close;
      }
      expect(synthetic.some((b) => b.open === undefined)).toBe(true);
    }
  });

  it('a day after a bar one series lacks is not a sample day', () => {
    const x = series('2024-01-31', varied(300));
    const y = series('2024-01-31', varied(300)).filter((_, i) => i !== 100);
    // Common dates: 300 (x's 301 less day 100); day 101's previous x bar is day 100, not the
    // previous common date, so it is left out: 299 - 1 = 298 sample days.
    const p = v(goalProjection(base({ history: xyz({ X: x, Y: y }) })));
    expect(p.sampleDays).toBe(298);
  });

  it('needs a year of sample days', () => {
    const short = (n: number) => base({ history: xyz({ X: series('2024-01-31', varied(n)) }) });
    expect(reason(goalProjection(short(251)))).toBe('tooShort');
    expect(reason(goalProjection(short(252)))).toBe('value');
    expect(reason(goalProjection({ ...short(400), sampleFrom: addDays('2024-01-31', -250) }))).toBe(
      'tooShort',
    );
  });

  it('a wiped-out path is lost; a start at or below zero is no value', () => {
    const second = addDays('2024-02-01', 1);
    const wipe = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((e) => (e.date >= second ? { ...e, equity: -0.5 } : e));
    const p = v(goalProjection(base({ run: wipe, monthly: 100, goal: 1 })));
    expect(p.reached).toBe(0);
    expect(p.endValues.p95).toBe(0);
    const dead = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((e) => ({ ...e, equity: 0 }));
    expect(reason(goalProjection(base({ run: dead })))).toBe('equityNotPositive');
  });

  it('nearest-rank percentiles and the share reaching the goal', () => {
    let path = 0;
    // Path p's strategy multiplies the money by p + 1 over the period.
    const run = (bars: Record<string, RawBar[]>) => {
      const k = ++path;
      return bars.X!.map((b) => ({ date: b.date, equity: b.date > '2024-01-31' ? k : 1 }));
    };
    const p = v(goalProjection(base({ run, paths: 4, goal: 2500 })));
    // Ends 1000, 2000, 3000, 4000: ranks ceil(q x 4 / 100) = 1, 1, 2, 3, 4.
    expect(p.endValues).toEqual({ p5: 1000, p25: 1000, p50: 2000, p75: 3000, p95: 4000 });
    expect(p).toMatchObject({ reached: 2, probability: 0.5 });
    expect(p.low).toBeCloseTo(0.15003898915214953, 14);
  });

  it('the same seed gives the same result; another seed other paths', () => {
    const history = xyz({ X: series('2024-01-31', varied(400)) });
    const a = v(goalProjection(base({ history, seed: 3, goal: 1010 })));
    const b = v(goalProjection(base({ history, seed: 3, goal: 1010 })));
    const c = v(goalProjection(base({ history, seed: 4, goal: 1010 })));
    expect(a).toEqual(b);
    expect(c.endValues).not.toEqual(a.endValues);
  });

  it('fault: a run whose equity on or before the start changes with the simulated future is refused', () => {
    // The equity on the start date h depends on the last simulated close (a long look-ahead).
    const peeking = (bars: Record<string, RawBar[]>) => {
      const last = bars.X!.at(-1)!.close;
      return hold('X')(bars).map((e) =>
        e.date <= '2024-01-31' ? { ...e, equity: e.equity * (1 + last * 1e-9) } : e,
      );
    };
    const history = xyz({ X: series('2024-01-31', varied(400)) });
    expect(() => goalProjection(base({ history, run: peeking }))).toThrow('reads simulated bars');
    // A run whose history dates differ between paths is refused too.
    let calls = 0;
    const shifting = (bars: Record<string, RawBar[]>) => {
      const out = hold('X')(bars);
      return ++calls === 1 ? out : out.slice(1);
    };
    expect(() => goalProjection(base({ history, run: shifting }))).toThrow('reads simulated bars');
    // An honest run passes the guard.
    expect(goalProjection(base({ history })).ok).toBe(true);
  });

  it('fault: a one-day look-ahead is refused through the decisions; equity alone misses it', () => {
    // A next-open strategy whose decision at each date's close reads the NEXT bar: in X when
    // tomorrow's close is up. With next-day execution, the decision at h changes equity only
    // from h + 1, so the equity up to h is the same on every path.
    const history = xyz({ X: series('2024-01-31', varied(400)) });
    const leaky =
      (withDecision: boolean) =>
      (bars: Record<string, RawBar[]>): ProjectionPoint[] => {
        const x = bars.X!;
        const decide = (i: number) => (i + 1 < x.length && x[i + 1]!.close > x[i]!.close ? 1 : 0);
        let e = 1;
        return x.map((b, i) => {
          // Held during day i: the decision of day i - 1 (traded at day i's open; opens = closes here).
          if (i > 0 && decide(i - 1) === 1) e *= b.close / x[i - 1]!.close;
          const inX = decide(i);
          return {
            date: b.date,
            equity: e,
            ...(withDecision && {
              decision: (inX ? { X: 1 } : { CASH_USD: 1 }) as Record<string, number>,
            }),
          };
        });
      };
    expect(() => goalProjection(base({ history, run: leaky(true), goal: 1 }))).toThrow(
      'reads simulated bars',
    );
    // Without decisions the guard sees equity only and cannot tell (the contract says so).
    expect(goalProjection(base({ history, run: leaky(false), goal: 1 })).ok).toBe(true);
    // Weights that differ on a history date are refused too (same-close execution).
    let n = 0;
    const weights = (bars: Record<string, RawBar[]>): ProjectionPoint[] =>
      hold('X')(bars).map((e) =>
        e.date === '2024-01-31'
          ? {
              ...e,
              weights: (n++ === 0 ? { X: 1 } : { X: 0.5, CASH_USD: 0.5 }) as Record<string, number>,
            }
          : e,
      );
    expect(() => goalProjection(base({ history, run: weights }))).toThrow('reads simulated bars');
  });

  it('needs at least as many sample days as future sessions', () => {
    // 300 sample days: a 300-session horizon is enough, 301 is not.
    expect(reason(goalProjection(base({ future: days('2024-02-01', 300), paths: 2 })))).toBe(
      'value',
    );
    expect(reason(goalProjection(base({ future: days('2024-02-01', 301), paths: 2 })))).toBe(
      'tooShort',
    );
  });

  it('every rate is checked on every sample day before any path; unknown is no value', () => {
    let runs = 0;
    const counted = (bars: Record<string, RawBar[]>) => {
      runs++;
      return hold('X')(bars);
    };
    const gap = addDays('2024-01-31', -200);
    const rates = {
      CASH_USD: usdRate((d: string) => (d === gap ? undefined : 0.0001)),
      CASH_BASE: baseRate(() => 0.00005),
    };
    for (const seed of [1, 2, 3, 4294967295]) {
      expect(reason(goalProjection(base({ run: counted, rates, seed })))).toBe('cashRateMissing');
    }
    expect(runs).toBe(0);
    for (const bad of [Number.NaN, Infinity, '0.01']) {
      const r = goalProjection(base({ rates: { CASH_USD: usdRate(() => bad) } }));
      expect(reason(r)).toBe('cashRateMissing');
    }
    // A gap on a day that is not a sample day (before sampleFrom) is read for its grade but is not
    // cashRateMissing.
    const old = addDays('2024-01-31', -400);
    const history = xyz({ X: series('2024-01-31', varied(500)) });
    const oldGap = { CASH_USD: usdRate((d: string) => (d === old ? undefined : 0.0001)) };
    expect(reason(goalProjection(base({ history, rates: oldGap })))).toBe('cashRateMissing');
    expect(
      reason(goalProjection(base({ history, rates: oldGap, sampleFrom: addDays(old, 1) }))),
    ).toBe('value');
    // A short sample is tooShort first; a dead start comes after the rate check, whatever the seed.
    const short = xyz({ X: series('2024-01-31', varied(251)) });
    expect(reason(goalProjection(base({ history: short, rates })))).toBe('tooShort');
    const dead = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((e) => ({ ...e, equity: 0 }));
    expect(reason(goalProjection(base({ run: dead, rates })))).toBe('cashRateMissing');
    expect(reason(goalProjection(base({ run: dead, rates: { CASH_USD: usdRate(() => 0) } })))).toBe(
      'equityNotPositive',
    );
  });

  it('the run is told which past day each future session was drawn from', () => {
    const history = xyz({ X: series('2024-01-31', varied(400)) });
    const seen: (readonly string[])[] = [];
    const run = (bars: Record<string, RawBar[]>, sampled: readonly string[]) => {
      seen.push(sampled);
      return hold('X')(bars);
    };
    goalProjection(base({ history, run, paths: 3, seed: 21, meanBlock: 4 }));
    // Sample day i is history day i + 1 (the first bar has no previous bar).
    const sampleDays = days(addDays('2024-01-31', -399), 400);
    seen.forEach((sampled, p) => {
      const draw = stationaryBootstrap(createRng(21, p), 400, 30, 4);
      expect(sampled).toEqual(draw.map((i) => sampleDays[i]));
    });
  });

  it("a run reading the sampled day's cash rate earns that rate, never the latest", () => {
    // History flat; the cash rate is 0.001 on even days of the month, 0 on odd ones.
    const history = xyz({
      X: series(
        '2024-01-31',
        Array.from({ length: 300 }, () => 1),
      ),
    });
    const cash = (d: string) => (Number(d.slice(8)) % 2 === 0 ? 0.001 : 0);
    const run = (bars: Record<string, RawBar[]>, sampled: readonly string[]) => {
      let e = 1;
      return bars.X!.map((b) => {
        const t = days('2024-02-01', 30).indexOf(b.date);
        if (t >= 0) e *= 1 + cash(sampled[t]!);
        return { date: b.date, equity: e };
      });
    };
    const p = v(
      goalProjection(base({ history, run, rates: { CASH_USD: usdRate(cash) }, paths: 5, seed: 8 })),
    );
    expect(p.endValues.p95).toBeGreaterThan(1000);
    // The latest day (2024-01-31, odd) has rate 0: a run using it would end at exactly 1000.
    expect(p.endValues.p95).not.toBe(1000);
  });

  it('FX-shaped series: a missing FX bar is not a sample day; synthetic bars keep the shape', () => {
    // An FX rate as a series: divCash 0, splitFactor 1, closeIsSplitAdjusted true.
    const fx = series('2024-01-31', varied(300)).map((b) => ({ ...b, closeIsSplitAdjusted: true }));
    const gapped = fx.filter((_, i) => i !== 50);
    const x = series('2024-01-31', varied(300));
    const seen: Record<string, RawBar[]>[] = [];
    const run = (bars: Record<string, RawBar[]>) => {
      seen.push(bars);
      return hold('X')(bars);
    };
    expect(
      v(goalProjection(base({ history: xyz({ X: x, FX: gapped }), run, paths: 2 }))).sampleDays,
    ).toBe(298);
    for (const bars of seen) {
      for (const b of bars.FX!.slice(-30)) {
        expect(b).toMatchObject({ divCash: 0, splitFactor: 1, closeIsSplitAdjusted: true });
      }
    }
  });

  it('carries the afterTax label; it is required', () => {
    expect(v(goalProjection(base({ afterTax: false }))).afterTax).toBe(false);
    expect(v(goalProjection(base({ afterTax: true }))).afterTax).toBe(true);
    for (const afterTax of [undefined, 0, 'false']) {
      expect(() => goalProjection(base({ afterTax: afterTax as never }))).toThrow('afterTax');
    }
  });

  it('refuses malformed input', () => {
    const throws = (over: Partial<GoalProjectionInput>, message: string) =>
      expect(() => goalProjection(base(over))).toThrow(message);
    throws({ history: xyz({}) }, 'no series');
    throws(
      {
        history: xyz({
          X: series('2024-01-31', varied(300)),
          Y: series('2024-01-30', varied(300)),
        }),
      },
      'same date',
    );
    throws({ future: [] }, 'no future');
    throws({ future: ['2024-01-31'] }, 'strictly ascending');
    throws({ future: ['2024-02-02', '2024-02-01'] }, 'strictly ascending');
    throws({ initial: -1 }, 'initial');
    throws({ monthly: NaN }, 'monthly');
    throws({ goal: 0 }, 'goal');
    throws({ currency: '' }, 'currency');
    throws({ seed: -1 }, 'seed');
    throws({ paths: 0 }, 'paths');
    throws({ meanBlock: 0.5 }, 'meanBlock');
    throws({ sampleFrom: '2024-13-01' }, 'sampleFrom');
    throws({ rates: { CASH_USD: 0.01 as never } }, 'rate');
    throws({ rates: null as never }, 'rates');
    const bad = series('2024-01-31', varied(300));
    bad[5] = { ...bad[5]!, close: 0 };
    throws({ history: xyz({ X: bad }) }, 'not positive');
    throws({ run: (bars) => hold('X')(bars).slice(0, -1) }, 'no finite equity');
    throws({ paths: 4_294_967_297 }, 'paths');
  });
});

describe('goal projection: rates, currency, FX', () => {
  const throws = (over: Partial<GoalProjectionInput>, message: string) =>
    expect(() => goalProjection(base(over))).toThrow(message);

  it('rates is required; {} gives a value and an empty rateValues', () => {
    throws({ rates: undefined as never }, 'rates is required');
    throws({ rates: null as never }, 'rates is required');
    throws({ rates: 'cash' as never }, 'rates is required');
    const seen: unknown[] = [];
    const run = (bars: Record<string, RawBar[]>, _: readonly string[], rv: object) => {
      seen.push(rv);
      return hold('X')(bars);
    };
    expect(goalProjection(base({ run, rates: {}, paths: 3 })).ok).toBe(true);
    expect(seen).toEqual([{}, {}, {}]);
  });

  it("the run receives each rate's value for each drawn sample day, and nothing else", () => {
    const history = xyz({ X: series('2024-01-31', varied(400)) });
    // Distinct values per day, so a wrong day or a wrong rate shows.
    const cash = (d: string) => Date.parse(d) / 1e15;
    const deposit = (d: string) => -Date.parse(d) / 1e16;
    const calls: { sampled: readonly string[]; rv: Readonly<Record<string, readonly number[]>> }[] =
      [];
    const run = (
      bars: Record<string, RawBar[]>,
      sampled: readonly string[],
      rv: Readonly<Record<string, readonly number[]>>,
    ) => {
      calls.push({ sampled, rv });
      return hold('X')(bars);
    };
    const rates = { CASH_USD: usdRate(cash), CASH_BASE: baseRate(deposit) };
    v(goalProjection(base({ history, run, rates, paths: 4, seed: 12 })));
    expect(calls).toHaveLength(4);
    for (const { sampled, rv } of calls) {
      // Plain numbers (the readers' values), without their health.
      expect(Object.keys(rv).sort()).toEqual(['CASH_BASE', 'CASH_USD']);
      expect(rv.CASH_USD).toEqual(sampled.map(cash));
      expect(rv.CASH_BASE).toEqual(sampled.map(deposit));
      expect(rv.CASH_USD).toHaveLength(30);
    }
  });

  it('the currency is one ISO 4217 code', () => {
    for (const currency of [undefined, '', 'abc', 'AB', 'ABCD', 'AB1']) {
      throws({ currency: currency as never }, 'currency');
    }
  });

  it('equity <= 0 at h is no value only after every path ran: a later caller error throws', () => {
    let calls = 0;
    const dead = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((e) => ({ ...e, equity: 0 }));
    // Path 1 changes a past point: the look-ahead guard throws.
    const breaking = (bars: Record<string, RawBar[]>) => {
      calls++;
      const out = dead(bars);
      return calls === 2 ? out.map((e, i) => (i === 3 ? { ...e, equity: 0.5 } : e)) : out;
    };
    expect(() => goalProjection(base({ run: breaking, paths: 3 }))).toThrow('reads simulated bars');
    // A session missing on a later path throws too.
    calls = 0;
    const missing = (bars: Record<string, RawBar[]>) => {
      calls++;
      return calls === 3 ? dead(bars).slice(0, -1) : dead(bars);
    };
    expect(() => goalProjection(base({ run: missing, paths: 3 }))).toThrow('no finite equity');
    expect(reason(goalProjection(base({ run: dead, paths: 3 })))).toBe('equityNotPositive');
  });

  describe('FX', () => {
    const x = series('2024-01-31', varied(300));
    const rate = (b: RawBar): RawBar => ({ ...b, closeIsSplitAdjusted: true });
    const fxBars = series('2024-01-31', varied(300), 150).map(rate);
    const usd = { X: ser('USD', x), FX: ser('XYZ', fxBars) };

    it('a series in another currency with its FX series gives the same result as in the base', () => {
      const run = hold('X');
      const converted = v(goalProjection(base({ history: usd, fx: { USD: 'FX' }, run })));
      const plain = v(goalProjection(base({ history: xyz({ X: x, FX: fxBars }), run })));
      expect(converted).toEqual(plain);
      // Every series in the base: no fx is needed.
      expect(goalProjection(base({ history: xyz({ X: x }) })).ok).toBe(true);
    });

    it('a moving FX rate: converting each future session with its own FX bar equals a pre-converted series', () => {
      // X in USD, close split-adjusted, a dividend every 40th bar; the FX rate (XYZ per USD)
      // moves on its own pattern, on the same dates.
      const xd = series('2024-01-31', varied(300)).map((b, i) => ({
        ...b,
        closeIsSplitAdjusted: true,
        divCash: i > 0 && i % 40 === 0 ? 0.35 : 0,
      }));
      const moving = series(
        '2024-01-31',
        Array.from({ length: 300 }, (_, i) => 1 + 0.003 * (((i * 5) % 13) - 6)),
        1.3,
      ).map(rate);
      // The same series priced in XYZ: every amount times that date's FX close.
      const conv = xd.map((b, i) => {
        const f = moving[i]!.close;
        return {
          ...b,
          close: b.close * f,
          open: b.open! * f,
          high: b.high! * f,
          low: b.low! * f,
          divCash: b.divCash * f,
        };
      });
      const atH = moving.at(-1)!;
      /**
       * Hold X's total return, in XYZ when `fxName` is given: e_t = e_(t-1) x (X_t close +
       * X_t dividend) / X_(t-1) close x F_t / F_(t-1). `stale` converts every future session
       * with the FX close at h instead (the error the FX rule forbids).
       */
      const holdIn =
        (fxName?: string, stale = false) =>
        (bars: Record<string, RawBar[]>): EquitySample[] => {
          const b = bars.X!;
          const F = fxName === undefined ? undefined : bars[fxName]!;
          if (F !== undefined) expect(F.map((x) => x.date)).toEqual(b.map((x) => x.date));
          const f = (i: number) =>
            F === undefined ? 1 : stale && F[i]!.date > atH.date ? atH.close : F[i]!.close;
          let e = 1;
          return b.map((x, i) => {
            if (i > 0) e *= ((x.close + x.divCash) / b[i - 1]!.close) * (f(i) / f(i - 1));
            return { date: x.date, equity: e };
          });
        };
      const history = {
        X: ser('USD', xd),
        FX: ser('XYZ', moving),
      };
      const common = { paths: 200, seed: 7, monthly: 50 };
      const converting = v(
        goalProjection(base({ ...common, history, fx: { USD: 'FX' }, run: holdIn('FX') })),
      );
      const pre = v(goalProjection(base({ ...common, history: xyz({ X: conv }), run: holdIn() })));
      expect(converting.sampleDays).toBe(pre.sampleDays);
      for (const q of ['p5', 'p25', 'p50', 'p75', 'p95'] as const) {
        const a = converting.endValues[q];
        const b = pre.endValues[q];
        expect(Math.abs(a - b)).toBeLessThanOrEqual(1e-9 * Math.abs(b));
      }
      // Control: the FX close at h for every future session gives another answer.
      const stale = v(
        goalProjection(base({ ...common, history, fx: { USD: 'FX' }, run: holdIn('FX', true) })),
      );
      expect(Math.abs(stale.endValues.p50 - pre.endValues.p50)).toBeGreaterThan(
        1e-6 * pre.endValues.p50,
      );
    });

    it('refuses what the FX rules do not allow', () => {
      const cases: [Partial<GoalProjectionInput>, string][] = [
        [{ history: { X: ser('usd', x) } }, 'currency'],
        [{ history: { X: x as never } }, 'currency, bars'],
        [{ history: usd }, 'fx names no series'],
        // Only an omitted fx means none: null is refused, even when every series is in the base.
        [{ fx: null as never }, 'fx is an object'],
        [{ history: usd, fx: null as never }, 'fx is an object'],
        [{ history: usd, fx: { USD: 'FX', usd: 'FX' } }, 'currency'],
        [{ history: usd, fx: { USD: 'FX', XYZ: 'X' } }, 'base currency'],
        [{ history: usd, fx: { USD: 'NOPE' } }, 'not in history'],
        [
          {
            history: { ...usd, FX: ser('USD', fxBars) },
            fx: { USD: 'FX' },
          },
          'is in USD, not XYZ',
        ],
        [
          {
            history: { ...usd, Y: ser('ABC', x) },
            fx: { USD: 'FX', ABC: 'FX' },
          },
          'two currencies',
        ],
      ];
      for (const [over, message] of cases) throws(over, message);
      const broken = (f: (b: RawBar) => RawBar) => ({
        history: {
          ...usd,
          FX: ser(
            'XYZ',
            fxBars.map((b, i) => (i === 7 ? f(b) : b)),
          ),
        },
        fx: { USD: 'FX' },
      });
      throws(
        broken((b) => ({ ...b, divCash: 0.1 })),
        'dividend, a split',
      );
      throws(
        broken((b) => ({ ...b, splitFactor: 2 })),
        'dividend, a split',
      );
      throws(
        broken((b) => ({ ...b, closeIsSplitAdjusted: false })),
        'dividend, a split',
      );
    });
  });
});

describe('goal projection: data health (docs/analytics.md item 11)', () => {
  const H = '2024-01-31';
  /** X with `n` daily bars after its first, ending on h (n candidate days). */
  const xBars = (n = 300) =>
    series(
      H,
      Array.from({ length: n }, () => 1.001),
    );
  const D = xBars().map((b) => b.date);
  /** X's bars with some re-graded ('none': health removed). */
  const graded = (marks: Record<string, ProjectionBar['health'] | 'none'>, n = 300) =>
    xBars(n).map((b): ProjectionBar => {
      const m = marks[b.date];
      if (m === undefined) return b;
      if (m === 'none') {
        const { health: _health, ...rest } = b;
        return rest;
      }
      return { ...b, health: m };
    });
  const withX = (bars: readonly ProjectionBar[], sessions = bars.map((b) => b.date)) => ({
    history: { X: { currency: 'XYZ', bars, sessions } },
  });
  const health = (r: ProjectionResult) => {
    const p = v(r);
    return { redDays: p.redDays, yellowDays: p.yellowDays, start: p.startHealth, n: p.sampleDays };
  };
  const refused = (redDays: number, startHealth: string, failed: string) => ({
    ok: false,
    reason: 'dataHealth',
    yellowDays: 0,
    redDays,
    startHealth,
    failed,
  });
  const allGreen = { redDays: 0, yellowDays: 0, start: 'green', n: 300 };

  it('all green: no yellow or red days, a green start', () => {
    expect(health(goalProjection(base()))).toEqual(allGreen);
  });

  it('exactly 0.5% red candidate days gives a value; just over is no value (redShare)', () => {
    const E = xBars(400).map((b) => b.date);
    const two = goalProjection(base(withX(graded({ [E[100]!]: 'red', [E[200]!]: 'red' }, 400))));
    // Each red day and the day after it leave the sample: 400 - 4.
    expect(health(two)).toEqual({ redDays: 2, yellowDays: 0, start: 'green', n: 396 });
    const marks = { [E[100]!]: 'red', [E[200]!]: 'red', [E[300]!]: 'red' } as const;
    expect(goalProjection(base(withX(graded(marks, 400))))).toStrictEqual(
      refused(3, 'green', 'redShare'),
    );
    // 1 of 300 is under the limit, 2 of 300 over it; yellow days never count toward it.
    const yellow = Object.fromEntries(D.slice(1, 200).map((d) => [d, 'yellow' as const]));
    expect(health(goalProjection(base(withX(graded({ ...yellow, [D[250]!]: 'red' })))))).toEqual({
      redDays: 1,
      yellowDays: 199,
      start: 'green',
      n: 298,
    });
    expect(
      goalProjection(base(withX(graded({ [D[100]!]: 'red', [D[250]!]: 'red' })))),
    ).toStrictEqual(refused(2, 'green', 'redShare'));
  });

  it('a red at h is a red start whatever startHealth says: bar, rate or strategyRed', () => {
    expect(goalProjection(base(withX(graded({ [H]: 'red' }))))).toStrictEqual(
      refused(1, 'red', 'start'),
    );
    const rate = (d: string) => ({
      value: 0,
      health: d === H ? ('red' as const) : ('green' as const),
    });
    expect(goalProjection(base({ rates: { CASH_USD: rate } }))).toStrictEqual(
      refused(1, 'red', 'start'),
    );
    expect(goalProjection(base({ strategyRed: [H] }))).toStrictEqual(refused(1, 'red', 'start'));
    expect(goalProjection(base({ startHealth: 'red' }))).toStrictEqual(refused(0, 'red', 'start'));
    // Both fail: redShare is checked first.
    const both = base({ ...withX(graded({ [D[100]!]: 'red' })), strategyRed: [H] });
    expect(goalProjection(both)).toStrictEqual(refused(2, 'red', 'redShare'));
  });

  it("the start is the worse of startHealth and h's grade; yellow is shown, not refused", () => {
    const yellowAtH = withX(graded({ [H]: 'yellow' }));
    expect(health(goalProjection(base(yellowAtH)))).toEqual({
      ...allGreen,
      yellowDays: 1,
      start: 'yellow',
    });
    expect(health(goalProjection(base({ startHealth: 'yellow' })))).toEqual({
      ...allGreen,
      start: 'yellow',
    });
    expect(goalProjection(base({ ...yellowAtH, startHealth: 'red' }))).toMatchObject({
      reason: 'dataHealth',
      startHealth: 'red',
      failed: 'start',
    });
  });

  it('a red day and the common date after it are left out of the sample', () => {
    const seen = new Set<string>();
    const run: GoalProjectionInput['run'] = (bars, sampled) => {
      for (const d of sampled) seen.add(d);
      return hold('X')(bars);
    };
    const r = goalProjection(base({ ...withX(graded({ [D[150]!]: 'red' })), run, paths: 500 }));
    expect(health(r)).toEqual({ redDays: 1, yellowDays: 0, start: 'green', n: 298 });
    expect([D[149], D[150], D[151], D[152]].map((d) => seen.has(d!))).toEqual([
      true,
      false,
      false,
      true,
    ]);
  });

  it('a session without a bar is red on the next common date', () => {
    const bars = xBars().filter((b) => b.date !== D[150]);
    // Without the session nothing is missing: D[150] is simply not a trading date.
    expect(health(goalProjection(base(withX(bars))))).toMatchObject({ redDays: 0, n: 299 });
    // With it: D[151] is red, so D[152] leaves the sample too.
    expect(health(goalProjection(base(withX(bars, D))))).toMatchObject({ redDays: 1, n: 297 });
  });

  it('a non-common bar or strategyRed date counts on the next common date', () => {
    const x = xBars().filter((b) => b.date !== D[150]);
    const two = (g: 'yellow' | 'red') => ({
      history: {
        X: { currency: 'XYZ', bars: x, sessions: x.map((b) => b.date) },
        Y: { currency: 'XYZ', bars: graded({ [D[150]!]: g }), sessions: D },
      },
    });
    // D[151] is unusable either way (Y's bar before it is not common); a red also drops D[152].
    expect(health(goalProjection(base(two('yellow'))))).toEqual({
      ...allGreen,
      yellowDays: 1,
      n: 298,
    });
    expect(health(goalProjection(base(two('red'))))).toMatchObject({ redDays: 1, n: 297 });
    expect(health(goalProjection(base({ ...withX(x), strategyRed: [D[150]!] })))).toMatchObject({
      redDays: 1,
      n: 297,
    });
  });

  it('reds before the first common date are not counted (warm-up)', () => {
    const x = graded({ [D[3]!]: 'red', [D[4]!]: 'none' }).filter((b) => b.date !== D[5]);
    const r = goalProjection(
      base({
        history: {
          X: { currency: 'XYZ', bars: x, sessions: D },
          Y: { currency: 'XYZ', bars: xBars().slice(10), sessions: D.slice(10) },
        },
        strategyRed: [D[2]!, D[7]!],
      }),
    );
    expect(health(r)).toEqual({ ...allGreen, n: 290 });
  });

  it('a bar without health is red', () => {
    expect(health(goalProjection(base(withX(graded({ [D[150]!]: 'none' })))))).toMatchObject({
      redDays: 1,
      n: 298,
    });
    const undef = graded({}).map((b) =>
      b.date === D[150] ? ({ ...b, health: undefined } as unknown as ProjectionBar) : b,
    );
    expect(health(goalProjection(base(withX(undef))))).toMatchObject({ redDays: 1, n: 298 });
  });

  it('CASH_BASE is not graded; a CASH_USD grade counts; an unknown rate grades nothing', () => {
    const notGraded = goalProjection(base({ rates: { CASH_BASE: baseRate(() => 0) } }));
    expect(health(notGraded)).toEqual(allGreen);
    const usd = (at150: unknown) => (d: string) =>
      d === D[150]
        ? (at150 as { value: number; health: 'red' } | undefined)
        : { value: 0, health: d === D[60] ? ('yellow' as const) : ('green' as const) };
    const red150 = usd({ value: 0, health: 'red' });
    const known = goalProjection(base({ rates: { CASH_USD: red150 } }));
    expect(health(known)).toEqual({ redDays: 1, yellowDays: 1, start: 'green', n: 298 });
    // D[149] red keeps D[150] out of the sample, so its unknown rate is never needed; a known red
    // there would be a second red day (over the limit).
    const x = withX(graded({ [D[149]!]: 'red' }));
    expect(goalProjection(base({ ...x, rates: { CASH_USD: red150 } }))).toMatchObject({
      failed: 'redShare',
    });
    for (const unknown of [undefined, { value: Number.NaN, health: 'red' }]) {
      const r = goalProjection(base({ ...x, rates: { CASH_USD: usd(unknown) } }));
      expect(health(r)).toEqual({ redDays: 1, yellowDays: 1, start: 'green', n: 298 });
    }
  });

  it("each synthesized bar carries its sampled day's grade", () => {
    const yellow = new Set(D.filter((_, i) => i > 0 && i % 10 === 0));
    const marks = Object.fromEntries([...yellow].map((d) => [d, 'yellow' as const]));
    let hits = 0;
    const run: GoalProjectionInput['run'] = (bars, sampled) => {
      sampled.forEach((d, t) => {
        const want = yellow.has(d) ? 'yellow' : 'green';
        expect((bars.X![301 + t] as ProjectionBar).health).toBe(want);
        if (want === 'yellow') hits++;
      });
      return hold('X')(bars);
    };
    const r = goalProjection(base({ ...withX(graded(marks)), run }));
    expect(health(r)).toMatchObject({ yellowDays: 30, start: 'yellow' });
    expect(hits).toBeGreaterThan(0);
  });

  describe('unknown equity', () => {
    type Unknown = { date: string; reason: string };
    const u = (date: string, reason: string): Unknown => ({ date, reason });
    /** hold('X') with one point made unknown on the paths `pick` names (paths run in order). */
    const nulled = (
      pick: (path: number) => { date: string; unknown: Unknown } | undefined,
      edit = (e: ProjectionPoint) => e,
    ): GoalProjectionInput['run'] => {
      let path = -1;
      return (bars) => {
        const k = pick(++path);
        return hold('X')(bars).map((e): ProjectionPoint => {
          const p = edit(e);
          return k !== undefined && p.date === k.date
            ? { date: p.date, equity: null, unknown: k.unknown }
            : p;
        });
      };
    };
    const F = days('2024-02-01', 30);

    it("at h or on a future session is no value, with the point's own unknown", () => {
      for (const date of [H, F[5]!, F[29]!]) {
        const unknown = u(D[200]!, 'no price');
        const r = goalProjection(base({ run: nulled(() => ({ date, unknown })) }));
        expect(r).toStrictEqual({ ok: false, reason: 'equityUnknown', unknown });
        expect(!r.ok && r.reason === 'equityUnknown' && r.unknown).toBe(unknown);
      }
    });

    it('the earliest by date wins, then the lowest path', () => {
      const plan: Record<number, { date: string; unknown: Unknown }> = {
        1: { date: F[10]!, unknown: u(F[10]!, 'p1') },
        2: { date: F[3]!, unknown: u(F[3]!, 'p2') },
        3: { date: F[3]!, unknown: u(F[3]!, 'p3') },
        4: { date: F[20]!, unknown: u(F[20]!, 'p4') },
      };
      const r = goalProjection(base({ run: nulled((p) => plan[p]) }));
      expect(r).toStrictEqual({ ok: false, reason: 'equityUnknown', unknown: u(F[3]!, 'p2') });
    });

    it('an unknown point before h is allowed (the money starts at h)', () => {
      const unknown = u(D[100]!, 'warm-up');
      const r = goalProjection(base({ run: nulled(() => ({ date: D[100]!, unknown })) }));
      expect(v(r)).toEqual(v(goalProjection(base())));
    });

    it('comes after cashRateMissing and before equityNotPositive', () => {
      const atH = nulled(() => ({ date: H, unknown: u(H, 'x') }));
      const hole = usdRate((d) => (d === D[150] ? undefined : 0));
      const both = base({ run: atH, rates: { CASH_USD: hole } });
      expect(reason(goalProjection(both))).toBe('cashRateMissing');
      // Equity 0 at h on every path, and unknown later on path 2 only.
      const zeroAtH = (e: ProjectionPoint) => (e.date === H ? { ...e, equity: 0 } : e);
      const later = nulled(
        (p) => (p === 2 ? { date: F[3]!, unknown: u(F[3]!, 'y') } : undefined),
        zeroAtH,
      );
      expect(reason(goalProjection(base({ run: later })))).toBe('equityUnknown');
      const none = nulled(() => undefined, zeroAtH);
      expect(reason(goalProjection(base({ run: none })))).toBe('equityNotPositive');
    });
  });

  it('refuses malformed health input (caller errors throw)', () => {
    const x = xBars();
    const fault = (over: Partial<GoalProjectionInput>) => () => goalProjection(base(over));
    const rate = (r: unknown) => ({ CASH_USD: (() => r) as never });
    const without150 = D.filter((d) => d !== D[150]);
    const greenBase = { CASH_BASE: (() => ({ value: 0, health: 'green' })) as never };
    const cases: [string, Partial<GoalProjectionInput>][] = [
      ['startHealth missing', { startHealth: undefined as never }],
      ['startHealth not a grade', { startHealth: 'blue' as never }],
      ['strategyRed missing', { strategyRed: undefined as never }],
      ['strategyRed not an array', { strategyRed: D[5] as never }],
      ['strategyRed not a date', { strategyRed: ['2024-1-5'] }],
      ['strategyRed repeated', { strategyRed: [D[5]!, D[5]!] }],
      ['strategyRed descending', { strategyRed: [D[6]!, D[5]!] }],
      ['strategyRed after h', { strategyRed: ['2024-02-01'] }],
      ['sessions missing', { history: { X: { currency: 'XYZ', bars: x } as never } }],
      ['sessions not an array', withX(x, 'x' as never)],
      ['a session not a date', withX(x, [...D.slice(0, -1), '2024-1-31'])],
      ['sessions not ascending', withX(x, [D[0]!, D[2]!, D[1]!, ...D.slice(3)])],
      ['a session repeated', withX(x, [D[0]!, ...D])],
      // The same faults on sessions with no bar, so the bar-date check cannot throw first.
      [
        'a session not a date, no bar on it',
        withX(
          x.filter((b) => b.date !== D[150]),
          [...D.slice(0, 150), `${D[150]!}x`, ...D.slice(151)],
        ),
      ],
      [
        'sessions not ascending, no bars on them',
        withX(
          x.filter((b) => b.date !== D[150] && b.date !== D[151]),
          [...D.slice(0, 150), D[151]!, D[150]!, ...D.slice(152)],
        ),
      ],
      ['a session before the first bar', withX(x, [addDays(D[0]!, -1), ...D])],
      ['a session after h', withX(x, [...D, '2024-02-01'])],
      ["sessions lacking a bar's date", withX(x, without150)],
      ['a bar health not a grade', withX(graded({ [D[150]!]: 'blue' as never }))],
      ['another rate key', { rates: { cash: usdRate(() => 0) } as never }],
      ['a reader returning a number', { rates: rate(0.01) }],
      ['a reader returning null', { rates: rate(null) }],
      ['a reader returning no health', { rates: rate({ value: 0 }) }],
      ['a CASH_USD health notGraded', { rates: rate({ value: 0, health: 'notGraded' }) }],
      ['a CASH_USD health not a grade', { rates: rate({ value: 0, health: 'blue' }) }],
      ['a CASH_USD health undefined', { rates: rate({ value: 0, health: undefined }) }],
      ['a NaN value with a bad health', { rates: rate({ value: Number.NaN, health: 'blue' }) }],
      ['a CASH_BASE health green', { rates: greenBase }],
    ];
    for (const [name, over] of cases) expect(fault(over), name).toThrow();

    const at100 =
      (f: (e: ProjectionPoint) => unknown): GoalProjectionInput['run'] =>
      (bars) =>
        hold('X')(bars).map((e) => (e.date === D[100] ? (f(e) as ProjectionPoint) : e));
    const runs: [string, (e: ProjectionPoint) => unknown][] = [
      ['equity NaN', (e) => ({ ...e, equity: Number.NaN })],
      ['equity Infinity', (e) => ({ ...e, equity: Number.POSITIVE_INFINITY })],
      ['equity missing', (e) => ({ date: e.date })],
      ['equity a string', (e) => ({ ...e, equity: '1' })],
      ['null without unknown', (e) => ({ ...e, equity: null })],
      ['unknown without a date', (e) => ({ ...e, equity: null, unknown: { reason: 'r' } })],
      ['unknown with a bad date', (e) => ({ ...e, equity: null, unknown: u2('2024-1-1') })],
      ['unknown without a reason', (e) => ({ ...e, equity: null, unknown: { date: D[100] } })],
      ['unknown not an object', (e) => ({ ...e, equity: null, unknown: 'x' })],
      ['a finite equity with unknown', (e) => ({ ...e, unknown: u2(D[100]!) })],
    ];
    function u2(date: string) {
      return { date, reason: 'r' };
    }
    for (const [name, f] of runs) expect(fault({ run: at100(f) }), name).toThrow();
    // The look-ahead guard compares unknown too: a reason before h that changes with the path.
    let path = 0;
    const drifting = at100((e) => ({
      date: e.date,
      equity: null,
      unknown: { date: e.date, reason: `r${path++}` },
    }));
    expect(fault({ run: drifting })).toThrow();
    // The same run with a fixed reason passes the guard.
    const fixed = at100((e) => ({ date: e.date, equity: null, unknown: u2(e.date) }));
    expect(reason(goalProjection(base({ run: fixed })))).toBe('value');
  });
});
