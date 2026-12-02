// Overfitting statistics (docs/analytics.md "Statistics"). The deflated Sharpe ratio is checked
// against the worked example of Bailey and Lopez de Prado (2014); the other values are worked out
// by hand in the comments.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HealthStatus } from '../domain';
import type { EquitySample } from './metrics';
import {
  type Overfitting,
  type TrialCashReturn,
  type TrialPoint,
  alignTrials,
  backtestOverfitting,
  commonDateHealth,
  dailySharpe,
  deflatedSharpe,
  deflatedSharpeFromMoments,
  effectiveTrials,
  expectedMaxSharpe,
  moments,
  overfitting,
} from './overfitting';
import { createRng } from './random';
import { type Statistic, type UnknownEquity, noValue } from './statistic';

const v = <T>(s: Statistic<T>): T => {
  if (!s.ok) throw new Error(`no value: ${s.reason}`);
  return s.value;
};
const reason = (s: { ok: boolean; reason?: string }) => (s.ok ? 'value' : s.reason);
/** Every trial in XYZ (the made-up currency of these tests), every point green. */
const tr = (ts: readonly (readonly EquitySample[])[], currency = 'XYZ') =>
  ts.map((equity) => ({
    currency,
    equity: equity.map((p) => ({ ...p, health: 'green' as const })),
  }));
/** The cash return in XYZ, not graded (`CASH_BASE`). */
const cr = (at: (date: string) => number | undefined, currency = 'XYZ') => ({
  currency,
  at,
  rate: 'CASH_BASE' as const,
  health: 'notGraded' as const,
});

const DAY = 86_400_000;
const dates = (count: number, start = '2024-01-01') =>
  Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(`${start}T00:00:00Z`) + i * DAY).toISOString().slice(0, 10),
  );
const curve = (returns: readonly number[], start = '2024-01-01'): EquitySample[] => {
  let e = 1;
  return dates(returns.length + 1, start).map((date, i) => {
    if (i > 0) e *= 1 + returns[i - 1]!;
    return { date, equity: e };
  });
};
/** `rows` returns alternating mean + s, mean - s. */
const block = (mean: number, rows: number, s = 0.01) =>
  Array.from({ length: rows }, (_, i) => (i % 2 === 0 ? mean + s : mean - s));
/** Normal draws (Box-Muller) from the seeded generator. */
const normals = (seed: number, count: number, mean: number, sd: number) => {
  const r = createRng(seed);
  return Array.from({ length: count }, () => {
    const u = 1 - r.float();
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r.float());
  });
};

describe('trials', () => {
  it('aligns on the common dates and subtracts the cash return', () => {
    const a = curve(Array.from({ length: 25 }, (_, i) => 0.01 * ((i % 3) - 1)));
    const b = curve(
      Array.from({ length: 22 }, (_, i) => 0.02 * ((i % 2) - 0.5)),
      '2024-01-04',
    );
    const t = v(alignTrials({ currency: 'XYZ', trials: tr([a, b]), cashReturn: cr(() => 0.001) }));
    // Common dates: 2024-01-04 .. 2024-01-26 (23 dates), so 22 returns ending 2024-01-05 .. 26.
    expect(t.dates).toHaveLength(22);
    expect(t.dates[0]).toBe('2024-01-05');
    // a's return on 2024-01-05 is its 4th: 0.01 x ((3 % 3) - 1) = -0.01; less cash 0.001.
    expect(t.excess[0]![0]).toBeCloseTo(-0.011, 15);
    expect(t.excess[1]![0]).toBeCloseTo(-0.01 - 0.001, 15);
  });

  it('no value when a trial has a date between two common dates', () => {
    const a = curve(block(0.001, 30));
    // b lacks 2024-01-10, so a's 2024-01-10 falls between the common dates 01-09 and 01-11.
    const b = a.filter((p) => p.date !== '2024-01-10');
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([a, b]), cashReturn: cr(() => 0) })),
    ).toBe('datesDiffer');
    // Dates before the first or after the last common date are only cut.
    const later = a.slice(3);
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([a, later]), cashReturn: cr(() => 0) })),
    ).toBe('value');
    // Before the length check: a wiped-out trial is still reported first.
    const wiped = curve([...block(0.001, 29), -1]);
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([wiped, b]), cashReturn: cr(() => 0) })),
    ).toBe('equityNotPositive');
  });

  it('gives no value with a reason, in the stated order', () => {
    const ok = curve(block(0.001, 30));
    const cash = () => 0;
    expect(reason(alignTrials({ currency: 'XYZ', trials: tr([]), cashReturn: cr(cash) }))).toBe(
      'tooFewTrials',
    );
    const wiped = curve([...block(0.001, 29), -1]);
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([ok, wiped]), cashReturn: cr(cash) })),
    ).toBe('equityNotPositive');
    expect(
      reason(
        alignTrials({
          currency: 'XYZ',
          trials: tr([curve(block(0.001, 19))]),
          cashReturn: cr(cash),
        }),
      ),
    ).toBe('tooShort');
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([ok]), cashReturn: cr(() => undefined) })),
    ).toBe('cashRateMissing');
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([ok]), cashReturn: cr(() => NaN) })),
    ).toBe('cashRateMissing');
    // A constant return above the cash has no spread: no Sharpe, no value.
    const steady = curve(Array.from({ length: 30 }, () => 0.001));
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([ok, steady]), cashReturn: cr(cash) })),
    ).toBe('noDispersion');
    // Earning exactly the cash (here 0) is cash only: kept, not noDispersion.
    const flat = curve(Array.from({ length: 30 }, () => 0));
    expect(
      reason(alignTrials({ currency: 'XYZ', trials: tr([ok, flat]), cashReturn: cr(cash) })),
    ).toBe('value');
    expect(() =>
      alignTrials({ currency: 'XYZ', trials: tr([[ok[1]!, ok[0]!]]), cashReturn: cr(cash) }),
    ).toThrow('ascending');
  });
});

describe('effective number of trials', () => {
  it('copies count once, uncorrelated trials each, negative correlation never more than M', () => {
    const x = [1, -1, 1, -1];
    const y = [1, 1, -1, -1]; // centered dot product with x: 1 - 1 - 1 + 1 = 0
    expect(v(effectiveTrials([x, x, x])).effective).toBeCloseTo(1, 15);
    expect(v(effectiveTrials([x, y])).effective).toBeCloseTo(2, 15);
    expect(v(effectiveTrials([x, x.map((a) => -a)]))).toMatchObject({
      effective: 2,
      averageCorrelation: 0,
    });
    // Pairs (x, x) = 1, (x, y) = 0, (x, y) = 0: rho = 1/3; N = 1/3 + 2/3 x 3 = 7/3.
    expect(v(effectiveTrials([x, x, y])).effective).toBeCloseTo(7 / 3, 14);
    expect(v(effectiveTrials([x]))).toEqual({
      effective: 1,
      trials: 1,
      averageCorrelation: undefined,
      returns: 4,
      fewRows: false,
    });
    expect(reason(effectiveTrials([]))).toBe('tooFewTrials');
    // A trial without swings has no correlation: no value, not a guess.
    expect(reason(effectiveTrials([x, [0.01, 0.01, 0.01, 0.01]]))).toBe('noDispersion');
    expect(reason(effectiveTrials([[0.01], [0.02]]))).toBe('noDispersion');
    expect(() => effectiveTrials([x, [1, 2]])).toThrow('same number');
  });

  it('stays within [1, M]', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 1000 }), (M, seed) => {
        const trials = Array.from({ length: M }, (_, j) => normals(seed * 10 + j, 30, 0, 0.01));
        const n = v(effectiveTrials(trials)).effective;
        return n >= 1 - 1e-12 && n <= M + 1e-12;
      }),
    );
  });
});

describe('deflated Sharpe ratio', () => {
  it("reproduces the paper's worked example", () => {
    // Bailey and Lopez de Prado (2014): yearly SR 2.5, T 1,250, N 100, yearly V 0.5, skew -3,
    // kurtosis 10, 250 days a year: SR0 = 0.1132 and DSR = 0.9004 (the values below are the
    // same formula in Python with statistics.NormalDist, unrounded).
    const d = v(
      deflatedSharpeFromMoments({
        sharpe: 2.5 / Math.sqrt(250),
        returns: 1250,
        skewness: -3,
        kurtosis: 10,
        trialSharpeVariance: 0.5 / 250,
        effectiveTrials: 100,
      }),
    );
    expect(d.expectedMaxSharpe).toBeCloseTo(0.1132, 4);
    expect(d.probability).toBeCloseTo(0.9004, 4);
    expect(d.expectedMaxSharpe).toBeCloseTo(0.11317200186513214, 13);
    expect(d.probability).toBeCloseTo(0.9003968344493904, 12);
  });

  it('expected maximum Sharpe: 0 for one trial, floored at 0 just above one', () => {
    expect(expectedMaxSharpe(1, 1)).toBe(0);
    // N = 1.1: 0.4228 x PhiInv(1 - 1/1.1) + 0.5772 x PhiInv(1 - 1/(1.1 e)) = 0.4228 x -1.335 +
    // 0.5772 x 0.348 < 0, so the floor applies.
    expect(expectedMaxSharpe(1, 1.1)).toBe(0);
    // N = 2: 0.5772 x PhiInv(1 - 1/(2e)) = 0.51976 (the true E[max of 2] is 1/sqrt(pi) = 0.564).
    expect(expectedMaxSharpe(1, 2)).toBeCloseTo(0.5197553442805939, 13);
    expect(expectedMaxSharpe(4, 2)).toBeCloseTo(2 * 0.5197553442805939, 13);
    expect(() => expectedMaxSharpe(1, 0.5)).toThrow('>= 1');
    expect(() => expectedMaxSharpe(-1, 2)).toThrow('>= 0');
  });

  it('one trial is the probabilistic Sharpe ratio against 0', () => {
    const d = v(
      deflatedSharpeFromMoments({
        sharpe: 0.1,
        returns: 101,
        skewness: 0,
        kurtosis: 3,
        trialSharpeVariance: 0,
        effectiveTrials: 1,
      }),
    );
    // z = 0.1 x sqrt(100) / sqrt(1 + 2/4 x 0.01) = 1 / sqrt(1.005) = 0.99751; Phi(z) = 0.84074.
    expect(d.probability).toBeCloseTo(0.84074, 5);
  });

  it('no value when the denominator vanishes or the sample is too short', () => {
    // SR 2, skew 1, kurtosis 2 (= skew^2 + 1): 1 - 2 + 1/4 x 4 = 0.
    const base = {
      sharpe: 2,
      returns: 100,
      skewness: 1,
      kurtosis: 2,
      trialSharpeVariance: 0,
      effectiveTrials: 1,
    };
    expect(reason(deflatedSharpeFromMoments(base))).toBe('noDispersion');
    expect(reason(deflatedSharpeFromMoments({ ...base, returns: 1, kurtosis: 3 }))).toBe(
      'tooShort',
    );
    expect(() => deflatedSharpeFromMoments({ ...base, sharpe: NaN })).toThrow('sharpe');
  });

  it('falls as the effective number of trials rises', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1e4, noNaN: true }),
        fc.double({ min: 1, max: 1e4, noNaN: true }),
        fc.double({ min: -0.2, max: 0.3, noNaN: true }),
        (a, b, sharpe) => {
          const at = (n: number) =>
            v(
              deflatedSharpeFromMoments({
                sharpe,
                returns: 1000,
                skewness: -0.5,
                kurtosis: 6,
                trialSharpeVariance: 0.001,
                effectiveTrials: n,
              }),
            ).probability;
          const [lo, hi] = a < b ? [a, b] : [b, a];
          return at(lo) >= at(hi);
        },
      ),
    );
  });

  it('moments are population moments', () => {
    // mean 2.5; deviations -1.5, -0.5, 0.5, 1.5; m2 = 5/4, m3 = 0, m4 = 10.25/4 = 2.5625;
    // kurtosis = 2.5625 / 1.5625 = 1.64.
    const m = moments([1, 2, 3, 4]);
    expect(m.skewness).toBeCloseTo(0, 15);
    expect(m.kurtosis).toBeCloseTo(1.64, 14);
    // [0, 0, 0, 4]: mean 1, deviations -1, -1, -1, 3: m2 = 3, m3 = 24/4 = 6, m4 = 84/4 = 21.
    const s = moments([0, 0, 0, 4]);
    expect(s.skewness).toBeCloseTo(6 / 3 ** 1.5, 14);
    expect(s.kurtosis).toBeCloseTo(21 / 9, 14);
  });

  it("of a selected trial: its moments, the trials' Sharpe variance and their effective number", () => {
    const trials = [0, 1, 2].map((j) => normals(100 + j, 300, 0.0005 * j, 0.01));
    const d = v(deflatedSharpe(trials, 2));
    const sharpes = trials.map(dailySharpe);
    const mean = sharpes.reduce((s, x) => s + x, 0) / 3;
    const V = sharpes.reduce((s, x) => s + (x - mean) ** 2, 0) / 2;
    const want = v(
      deflatedSharpeFromMoments({
        sharpe: sharpes[2]!,
        returns: 300,
        ...moments(trials[2]!),
        trialSharpeVariance: V,
        effectiveTrials: v(effectiveTrials(trials)).effective,
      }),
    );
    expect(d).toEqual(want);
    expect(reason(deflatedSharpe([trials[0]!.slice(0, 19)], 0))).toBe('tooShort');
    expect(() => deflatedSharpe(trials, 3)).toThrow('no trial 3');
  });
});

describe('probability of backtest overfitting', () => {
  // S = 2: blocks of 20 rows (T = 40); IS = one block, OOS = the other.
  it('the in-sample best is the out-of-sample worst in every split: PBO 1', () => {
    const a = [...block(0.002, 20), ...block(-0.001, 20)];
    const b = [...block(-0.001, 20), ...block(0.002, 20)];
    // Split {0}: a is best in block 0, worst in block 1 (rank 1 of 2, w = 1/3, logit < 0).
    // Split {1}: b likewise.
    expect(v(backtestOverfitting([a, b], 2))).toEqual({
      pbo: 1,
      combinations: 2,
      trials: 2,
      partitions: 2,
      rowsUsed: 40,
      rowsDropped: 0,
    });
  });

  it('the best stays best: PBO 0', () => {
    const a = [...block(0.002, 20), ...block(0.002, 20)];
    const b = [...block(0.001, 20), ...block(0.001, 20)];
    expect(v(backtestOverfitting([a, b], 2)).pbo).toBe(0);
  });

  it('a logit of exactly 0 (the median) counts as overfit', () => {
    // Split {0}: a best (0.003); OOS block 1: a 0.002, b 0.003, c 0.001: rank 2 of 3, w = 0.5.
    // Split {1}: b best (0.003); OOS block 0: b 0.001 is the worst.
    const a = [...block(0.003, 20), ...block(0.002, 20)];
    const b = [...block(0.001, 20), ...block(0.003, 20)];
    const c = [...block(0.002, 20), ...block(0.001, 20)];
    expect(v(backtestOverfitting([a, b, c], 2)).pbo).toBe(1);
  });

  it('ties take the first trial and the mid-rank', () => {
    // a and its near copy b tie in and out of sample, c is lower: the first (a) is chosen; OOS
    // less = 1, tied = 2, r = 1 + 3/2 = 2.5, w = 2.5 / 4 > 0.5, so not overfit in either split.
    const a = [...block(0.002, 20), ...block(0.002, 20, 0.02)];
    const b = a.map((x) => x * (1 + 1e-13));
    const c = [...block(0.0005, 20), ...block(0.0005, 20)];
    expect(v(backtestOverfitting([a, b, c], 2)).pbo).toBe(0);
    // With rank = less + 1 instead of the mid-rank, w would be 2 / 4 and both splits overfit.
  });

  it('drops the oldest leftover rows', () => {
    // T = 43, S = 2: b = 21, the first row dropped; with it the best would differ in block 0.
    const a = [-0.5, ...block(0.002, 21), ...block(0.002, 21)];
    const b = [0.5, ...block(0.001, 21), ...block(0.001, 21)];
    expect(v(backtestOverfitting([a, b], 2))).toMatchObject({
      pbo: 0,
      rowsUsed: 42,
      rowsDropped: 1,
    });
  });

  it('no value without enough trials, rows or dispersion; refuses bad partitions', () => {
    const a = block(0.002, 40);
    expect(reason(backtestOverfitting([a], 2))).toBe('tooFewTrials');
    expect(reason(backtestOverfitting([a.slice(0, 39), a.slice(0, 39)], 2))).toBe('tooShort');
    // 16 partitions need 8 x b >= 20, b >= 3, T >= 48.
    expect(reason(backtestOverfitting([a, a], 16))).toBe('tooShort');
    const flatHalf = [...block(0.002, 20), ...Array.from({ length: 20 }, () => 0.001)];
    expect(reason(backtestOverfitting([a, flatHalf], 2))).toBe('noDispersion');
    expect(() => backtestOverfitting([a, a], 3)).toThrow('even');
    expect(() => backtestOverfitting([a, a], 0)).toThrow('even');
  });

  it('the dispersion floor scales with the returns: a constant return has no Sharpe', () => {
    // Constant c over a set of m rows: the variance is 0 up to rounding that grows with m (about
    // m x 1e-16 of c^2); the floor max(1e-24, 1e-9 x S2 / m) = max(1e-24, 1e-9 x c^2) catches it.
    const noise = (n: number) => normals(31, n, 0, 0.01);
    const constant = (c: number, n: number) => Array.from({ length: n }, () => c);
    // S = 2: m = 4,000 rows per set (T = 8,000). With the earlier 1e-14 floor, c = 0.00015 gave
    // a daily Sharpe of about 6.4e6.
    for (const c of [0.00015, 0.001]) {
      expect(reason(backtestOverfitting([constant(c, 8000), noise(8000)], 2)), String(c)).toBe(
        'noDispersion',
      );
    }
    // Shorter sets: m = 400 (c = 0.001) and m = 24 (c = 1e-4).
    expect(reason(backtestOverfitting([constant(0.001, 800), noise(800)], 2))).toBe('noDispersion');
    expect(reason(backtestOverfitting([constant(1e-4, 48), noise(48)], 2))).toBe('noDispersion');
    // A small but real spread around the same level is kept: 0.001 +/- 1e-5 has var about 1e-10,
    // far above 1e-9 x 1e-6 = 1e-15 (a daily Sharpe of about 100, measured, not refused).
    const small = constant(0.001, 8000).map((x, i) => x + (i % 2 === 0 ? 1e-5 : -1e-5));
    expect(reason(backtestOverfitting([small, noise(8000)], 2))).toBe('value');
  });

  it('noise trials overfit about half the time; a real edge does not', () => {
    const noise = Array.from({ length: 20 }, (_, j) => normals(500 + j, 800, 0, 0.01));
    const pure = v(backtestOverfitting(noise));
    expect(pure.combinations).toBe(12_870);
    expect(pure.pbo).toBeGreaterThan(0.2);
    expect(pure.pbo).toBeLessThan(0.8);
    const edge = [normals(499, 800, 0.003, 0.01), ...noise];
    expect(v(backtestOverfitting(edge)).pbo).toBeLessThan(0.05);
  });

  it('is a share in [0, 1]', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 40, max: 70 }),
        fc.constantFrom(2, 4),
        fc.integer({ min: 0, max: 10_000 }),
        (M, T, S, seed) => {
          const trials = Array.from({ length: M }, (_, j) => normals(seed * 7 + j, T, 0, 0.01));
          const r = backtestOverfitting(trials, S);
          return !r.ok || (r.value.pbo >= 0 && r.value.pbo <= 1);
        },
      ),
    );
  });
});

describe('overfitting', () => {
  it('gives the three statistics of a selected trial from equity curves', () => {
    const returns = [0, 1, 2].map((j) => normals(700 + j, 60, 0.0005 * j, 0.01));
    const trials = returns.map((r) => curve(r));
    const o = overfitting({
      currency: 'XYZ',
      trials: tr(trials),
      cashReturn: cr(() => 0),
      selected: 2,
      partitions: 2,
    });
    const excess = v(
      alignTrials({ currency: 'XYZ', trials: tr(trials), cashReturn: cr(() => 0) }),
    ).excess;
    // Each value carries the common dates it covers and its day counts (all green: 0).
    const span = { firstDate: '2024-01-01', lastDate: '2024-03-01', yellowDays: 0, redDays: 0 };
    expect(v(o.effectiveTrials)).toEqual({ ...v(effectiveTrials(excess)), ...span });
    expect(v(o.deflatedSharpe)).toEqual({ ...v(deflatedSharpe(excess, 2)), ...span });
    expect(v(o.overfittingProbability)).toEqual({ ...v(backtestOverfitting(excess, 2)), ...span });
    // Caller errors first: with no trial no index is in range; odd partitions throw even when
    // the trials have a no-value reason.
    expect(() =>
      overfitting({ currency: 'XYZ', trials: tr([]), cashReturn: cr(() => 0), selected: 0 }),
    ).toThrow('no trial');
    const one = [curve([0.01, 0.02])];
    expect(() =>
      overfitting({
        currency: 'XYZ',
        trials: tr(one),
        cashReturn: cr(() => 0),
        selected: 0,
        partitions: 3,
      }),
    ).toThrow('partitions');
    // PBO: fewer than 2 trials comes before any per-trial reason; the DSR has its own.
    const short = overfitting({
      currency: 'XYZ',
      trials: tr(one),
      cashReturn: cr(() => 0),
      selected: 0,
    });
    expect(reason(short.overfittingProbability)).toBe('tooFewTrials');
    expect(reason(short.deflatedSharpe)).toBe('tooShort');
    expect(() =>
      overfitting({ currency: 'XYZ', trials: tr(trials), cashReturn: cr(() => 0), selected: 5 }),
    ).toThrow('no trial 5');
  });
});

describe('cash-only trials', () => {
  const x = normals(41, 40, 0.001, 0.01);
  const y = normals(42, 40, 0.0005, 0.01);
  const zero = Array.from({ length: 40 }, () => 0);
  /** Within DISPERSION_FLOOR (1e-12) of 0 but not exactly 0: still cash only. */
  const nearZero = zero.map((_, i) => (i % 2 === 0 ? 1e-12 : -1e-12));

  it('are kept: Sharpe 0, correlation 0 with every other trial (counted independent)', () => {
    expect(dailySharpe(zero)).toBe(0);
    expect(dailySharpe(nearZero)).toBe(0);
    const pair = v(effectiveTrials([x, zero]));
    // rho = 0 for the only pair: N = 2.
    expect(pair).toMatchObject({ effective: 2, averageCorrelation: 0, fewRows: false });
    // Pairs (x, x) = 1, (x, 0) = 0, (x, 0) = 0: rho = 1/3, N = 1/3 + 2/3 x 3 = 7/3.
    expect(v(effectiveTrials([x, x, nearZero])).effective).toBeCloseTo(7 / 3, 14);
    // One return of 0 is cash only too (fewer than 2 returns is otherwise noDispersion).
    expect(v(effectiveTrials([[0]]))).toMatchObject({ effective: 1, trials: 1 });
    // A spread of 2e-12 is neither cash only nor a real swing.
    const tiny = zero.map((_, i) => (i === 0 ? 2e-12 : 0));
    expect(reason(effectiveTrials([x, tiny]))).toBe('noDispersion');
  });

  it('the DSR: V the larger of the variance with and without the zeros', () => {
    const z = normals(43, 40, -0.0005, 0.01);
    const s = [x, y, z].map(dailySharpe);
    const mean = (a: number[]) => a.reduce((p, q) => p + q, 0) / a.length;
    const variance = (a: number[]) =>
      a.reduce((p, q) => p + (q - mean(a)) ** 2, 0) / (a.length - 1);
    const n = (rows: number[][]) => v(effectiveTrials(rows)).effective;
    const { skewness, kurtosis } = moments(x);
    const expected = (V: number, N: number) =>
      v(
        deflatedSharpeFromMoments({
          sharpe: s[0]!,
          returns: 40,
          skewness,
          kurtosis,
          trialSharpeVariance: V,
          effectiveTrials: N,
        }),
      );
    // Both branches: Sharpes close together and far from 0 (the zero raises V), and Sharpes
    // spread around 0 (the zero lowers V, so the variance without it is used).
    const near = [x, x.map((r) => r * 1.1 + 0.0001), x.map((r) => r * 0.9 + 0.0002)];
    const spread = [x, x.map((r) => -r), y];
    for (const trials of [near, spread]) {
      const sh = trials.map(dailySharpe);
      const withZero = variance([...sh, 0]);
      const without = variance(sh);
      const rows = [...trials, zero];
      const d = v(deflatedSharpe(rows, 0));
      const { skewness: g3, kurtosis: g4 } = moments(trials[0]!);
      const want = v(
        deflatedSharpeFromMoments({
          sharpe: sh[0]!,
          returns: 40,
          skewness: g3,
          kurtosis: g4,
          trialSharpeVariance: Math.max(withZero, without),
          effectiveTrials: n(rows),
        }),
      );
      expect(d).toEqual(want);
    }
    expect(variance([...near.map(dailySharpe), 0])).toBeGreaterThan(
      variance(near.map(dailySharpe)),
    );
    expect(variance([...spread.map(dailySharpe), 0])).toBeLessThan(
      variance(spread.map(dailySharpe)),
    );
    const four = [x, y, z, zero];
    expect(v(deflatedSharpe(four, 0)).sharpe).toBe(s[0]);
    // One swinging trial and a cash-only one: V only with the zero (one Sharpe has no variance).
    expect(v(deflatedSharpe([x, zero], 0))).toEqual(expected(variance([s[0]!, 0]), 2));
    // A selected cash-only trial has no DSR (skewness and kurtosis 0 / 0).
    expect(reason(deflatedSharpe(four, 3))).toBe('noDispersion');
  });

  it('PBO: a cash-only trial has Sharpe 0 in every set', () => {
    // Split {0}: a best (Sharpe > 0) in block 0; OOS block 1: a < 0 below the zero: rank 1 of 2.
    // Split {1}: the zero trial is best in block 0 only if a is below 0 there: a is below 0 in
    // block 1 (IS), so the zero trial (0) is best IS; OOS block 0: a > 0 above it, rank 1.
    const a = [...block(0.002, 20), ...block(-0.002, 20)];
    expect(v(backtestOverfitting([a, zero], 2))).toMatchObject({ pbo: 1, trials: 2 });
    const b = [...block(0.002, 20), ...block(0.002, 20)];
    expect(v(backtestOverfitting([b, nearZero], 2)).pbo).toBe(0);
  });

  it('PBO: a trial cash only in one set has Sharpe 0 in that set, before the variance floor', () => {
    // a: Sharpe 0.2 in both blocks. c: cash only in block 0, then Sharpe 0.4 in block 1.
    // Split {0}: a best IS (0.2 > 0); OOS block 1: c above a, a rank 1 of 2 (overfit).
    // Split {1}: c best IS (0.4 > 0.2); OOS block 0: a above c's 0, c rank 1 (overfit). PBO 1.
    const a = [...block(0.002, 20), ...block(0.002, 20)];
    const c = [...Array.from({ length: 20 }, () => 0), ...block(0.004, 20)];
    expect(v(backtestOverfitting([a, c], 2))).toMatchObject({ pbo: 1, trials: 2 });
    // Within the floor counts as cash too; above it does not.
    const tiny = [
      ...Array.from({ length: 20 }, (_, i) => (i % 2 ? 1e-13 : -1e-13)),
      ...block(0.004, 20),
    ];
    expect(v(backtestOverfitting([a, tiny], 2)).pbo).toBe(1);
    // A constant non-zero return in a set is not cash: still noDispersion.
    const constant = [...Array.from({ length: 20 }, () => 0.0037), ...block(0.004, 20)];
    expect(reason(backtestOverfitting([a, constant], 2))).toBe('noDispersion');
  });

  it("PBO's first date is the start of the first row used, a_(rowsDropped)", () => {
    // T = 41 rows on 42 common dates (2024-01-01 .. 2024-02-11), S = 2: b = 20, one row dropped.
    const one = curve([...block(0.002, 20), ...block(0.001, 21)]);
    const two = curve([...block(0.001, 21), ...block(0.003, 20)]);
    const o = overfitting({
      currency: 'XYZ',
      trials: tr([one, two]),
      cashReturn: cr(() => 0),
      selected: 0,
      partitions: 2,
    });
    expect(v(o.overfittingProbability)).toMatchObject({
      rowsDropped: 1,
      rowsUsed: 40,
      firstDate: '2024-01-02',
      lastDate: '2024-02-11',
    });
    // The DSR and N cover every row, from a_0.
    expect(v(o.deflatedSharpe).firstDate).toBe('2024-01-01');
    expect(v(o.effectiveTrials).firstDate).toBe('2024-01-01');
    // With no row dropped the first date is a_0.
    const even = overfitting({
      currency: 'XYZ',
      trials: tr([curve(block(0.002, 40)), curve(block(0.001, 40))]),
      cashReturn: cr(() => 0),
      selected: 0,
      partitions: 2,
    });
    expect(v(even.overfittingProbability)).toMatchObject({
      rowsDropped: 0,
      firstDate: '2024-01-01',
    });
  });
});

describe('fewer rows than pairs', () => {
  it('N = M with fewRows when T < M (M - 1) / 2; at T = M (M - 1) / 2 the estimate is used', () => {
    // M = 7: 21 pairs. Copies would give N = 1; with 20 rows N = M = 7.
    const x = normals(51, 20, 0, 0.01);
    const seven = Array.from({ length: 7 }, () => x);
    expect(v(effectiveTrials(seven))).toMatchObject({
      effective: 7,
      trials: 7,
      averageCorrelation: 1,
      returns: 20,
      fewRows: true,
    });
    const x21 = normals(52, 21, 0, 0.01);
    const n = v(effectiveTrials(Array.from({ length: 7 }, () => x21)));
    expect(n.fewRows).toBe(false);
    expect(n.effective).toBeCloseTo(1, 12);
    // The DSR uses N = M too.
    expect(v(deflatedSharpe(seven, 0)).effectiveTrials).toBe(7);
  });
});

describe('one currency', () => {
  it('a missing or malformed currency throws (a caller error, before any data state)', () => {
    const t = [curve(block(0.001, 30))];
    for (const currency of [undefined, '', 'usd', 'US', 'USDX', 'U$D', 1]) {
      const input = { currency, trials: t, cashReturn: () => 0 } as never;
      expect(() => alignTrials(input)).toThrow('currency');
      expect(() => overfitting({ ...(input as object), selected: 0 } as never)).toThrow('currency');
    }
    // Every trial and the cash return in the input's currency, each well formed; else it throws,
    // before any no-value reason (even with too few rows).
    const ok = curve(block(0.001, 30));
    const short = curve(block(0.001, 3));
    const cases: [string, unknown, unknown][] = [
      [
        'a trial in another currency',
        [ok, ok].map((e, j) => ({ currency: j ? 'ABC' : 'XYZ', equity: e })),
        cr(() => 0),
      ],
      ['a malformed trial currency', [{ currency: 'xyz', equity: ok }], cr(() => 0)],
      ['a trial without a currency', [ok], cr(() => 0)],
      ['the cash in another currency', tr([ok]), cr(() => 0, 'ABC')],
      ['a malformed cash currency', tr([ok]), cr(() => 0, 'XY')],
      ['no cash return', tr([ok]), undefined],
      ['a cash return that is a function', tr([ok]), () => 0],
      ['a cash reader that is not a function', tr([ok]), { currency: 'XYZ', at: 0 }],
      ['a short trial in another currency', tr([short], 'ABC'), cr(() => 0)],
    ];
    for (const [label, trials, cashReturn] of cases) {
      const input = { currency: 'XYZ', trials, cashReturn } as never;
      expect(() => alignTrials(input), label).toThrow();
      expect(() => overfitting({ ...(input as object), selected: 0 } as never), label).toThrow();
    }
    expect(() =>
      alignTrials({ currency: 'XYZ', trials: tr([ok], 'ABC'), cashReturn: cr(() => 0) }),
    ).toThrow('trial 0 is in ABC, not XYZ');
    expect(() =>
      alignTrials({ currency: 'XYZ', trials: tr([ok]), cashReturn: cr(() => 0, 'ABC') }),
    ).toThrow('cashReturn is in ABC, not XYZ');
    // The same series in the input's currency is fine.
    expect(alignTrials({ currency: 'XYZ', trials: tr([ok]), cashReturn: cr(() => 0) }).ok).toBe(
      true,
    );
    // Even with no trial: the currency is checked first.
    expect(() =>
      overfitting({ trials: tr([]), cashReturn: cr(() => 0), selected: 0 } as never),
    ).toThrow('currency');
  });
});

describe('data health and unknown equity (data-health plan T1-T10)', () => {
  /** Weekday sessions from 2020-01-02: the common dates `a_0 .. a_(n-1)`. */
  const sessions = (n: number) => {
    const out: string[] = [];
    for (let t = Date.parse('2020-01-02T00:00:00Z'); out.length < n; t += DAY) {
      const d = new Date(t);
      if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
    }
    return out;
  };
  /** `m` trials over `n` sessions, every point green (seeded returns: every value exists). */
  const grid = (n: number, m = 3): TrialPoint[][] =>
    Array.from({ length: m }, (_, j) => {
      const r = normals(900 + j, n, 0.0003 * j, 0.01);
      let e = 1;
      return sessions(n).map((date, i) => {
        if (i > 0) e *= 1 + r[i]!;
        return { date, equity: e, health: 'green' as HealthStatus };
      });
    });
  const RED = { health: 'red' } as const;
  /** Trial `j`'s point `i` with `q` (red by default). */
  const set = (ps: TrialPoint[][], j: number, i: number, q: Partial<TrialPoint> = RED) => {
    ps[j]![i] = { ...ps[j]![i]!, ...q };
    return ps;
  };
  const nul = (unknown: UnknownEquity) => ({ equity: null, unknown });
  /** Trial `j` with an extra green point on `date` at position `at` (no other trial has it). */
  const extra = (ps: TrialPoint[][], j: number, at: number, date: string) => {
    ps[j]!.splice(at, 0, { date, equity: 1, health: 'green' });
    return ps;
  };
  const input = (ps: readonly TrialPoint[][], cashReturn: TrialCashReturn = cr(() => 0)) => ({
    currency: cashReturn.currency,
    trials: ps.map((equity) => ({ currency: cashReturn.currency, equity })),
    cashReturn,
  });
  const run = (ps: readonly TrialPoint[][], cash?: TrialCashReturn) =>
    overfitting({ ...input(ps, cash), selected: 0 });
  /** A `CASH_USD` cash return (trials in USD). */
  const usd = (at: (d: string) => number | undefined, health: (d: string) => unknown) =>
    ({ currency: 'USD', at, rate: 'CASH_USD', health }) as TrialCashReturn;
  const zero = () => 0;
  /** The three statistics: a value as its `[yellowDays, redDays]`, a no value whole. */
  const days = (o: Overfitting) =>
    [o.effectiveTrials, o.deflatedSharpe, o.overfittingProbability].map((s) =>
      s.ok ? [s.value.yellowDays, s.value.redDays] : s,
    );
  /** The effective number and DSR values with `r` red days; PBO `pbo` (a value with none). */
  const R = (r: number, pbo: unknown = [0, 0]) => [[0, r], [0, r], pbo];
  const H = (yellowDays: number, redDays: number) => ({
    ok: false,
    reason: 'dataHealth',
    yellowDays,
    redDays,
  });
  const E = (unknown: UnknownEquity) => ({ ok: false, reason: 'equityUnknown', unknown });
  const three = (s: unknown) => [s, s, s];
  const N = (reason: string) => three({ ok: false, reason });
  const unknownOf = (s: Statistic<unknown>) =>
    !s.ok && s.reason === 'equityUnknown' ? s.unknown : undefined;
  const allRed = (ps: TrialPoint[][], j: number) => {
    ps[j] = ps[j]!.map((q) => ({ ...q, health: 'red' }));
    return ps;
  };

  it('keeps the order of reasons (T1)', () => {
    const u = { date: '2020-01-03', reason: 'no FX rate (USDXYZ) known for 2020-01-03' };
    const unknownAndZero = set(set(grid(30), 1, 3, nul(u)), 2, 1, { equity: 0 });
    expect(days(run(unknownAndZero))).toEqual(three(E(u)));
    // A 0 point and an extra inner date (a Saturday between a_1 and a_2): not positive first.
    const zeroAndExtra = extra(set(grid(30), 2, 1, { equity: 0 }), 0, 2, '2020-01-04');
    expect(days(run(zeroAndExtra))).toEqual(N('equityNotPositive'));
    expect(days(run(extra(grid(30), 0, 2, '2020-01-04')))).toEqual(N('datesDiffer'));
    // 19 rows with a red date: tooShort before dataHealth.
    expect(days(run(set(grid(20), 0, 4)))).toEqual(N('tooShort'));
    // Every date red and a missing cash return: dataHealth before cashRateMissing (PBO over
    // a_13 .. a_29: T 29, b 1).
    const missing = cr((d) => (d === sessions(30)[5] ? undefined : 0));
    expect(days(run(allRed(grid(30), 0), missing))).toEqual([H(0, 30), H(0, 30), H(0, 17)]);
    // One trial with red dates: PBO tooFewTrials first, the others dataHealth.
    expect(days(run(allRed(grid(30, 1), 0)))).toEqual([
      H(0, 30),
      H(0, 30),
      { ok: false, reason: 'tooFewTrials' },
    ]);
  });

  it('picks the earliest unknown point, then the lowest trial, its own object (T2)', () => {
    const S = sessions(30);
    const u5 = { date: S[5]!, reason: 'a' };
    const u4 = { date: S[4]!, reason: 'b' };
    const later = run(set(set(grid(30), 0, 5, nul(u5)), 1, 4, nul(u4)));
    expect(days(later)).toEqual(three(E(u4)));
    expect(unknownOf(later.overfittingProbability)).toBe(u4);
    const u4b = { date: S[4]!, reason: 'c' };
    const same = run(set(set(grid(30), 0, 4, nul(u4)), 1, 4, nul(u4b)));
    expect(unknownOf(same.effectiveTrials)).toBe(u4);
    // The point's own `unknown` is carried even when its date is earlier than the point's.
    const own = { date: S[2]!, reason: 'd' };
    const o = run(set(grid(30), 2, 6, nul(own)));
    expect(unknownOf(o.deflatedSharpe)).toBe(own);
    expect(alignTrials(input(set(grid(30), 2, 6, nul(own))))).toEqual(E(own));
  });

  it('cuts an unknown point before the other trials first date (T3)', () => {
    const before = grid(60);
    before[0]!.unshift({ date: '2019-12-31', ...nul({ date: '2019-12-31', reason: 'x' }) });
    const o = run(grid(60));
    expect(days(o)).toEqual(three([0, 0]));
    expect(run(before)).toEqual(o);
  });

  it('fails on more than 0.5% red dates, each statistic over its own dates (T4)', () => {
    const reds = (n: number, at: number[]) => run(at.reduce((ps, i) => set(ps, 0, i), grid(n)));
    // 200 dates: PBO counts a_7 .. a_199 (T 199, b 12).
    expect(days(reds(200, [0]))).toEqual(R(1));
    expect(v(reds(200, [0]).overfittingProbability).firstDate).toBe(sessions(200)[7]);
    // 199 dates: 1 red of 199 is over 0.5%; PBO counts a_6 .. a_198.
    expect(days(reds(199, [0]))).toEqual([H(0, 1), H(0, 1), [0, 0]]);
    // 400 dates: PBO counts a_15 .. a_399.
    expect(days(reds(400, [0, 1]))).toEqual(R(2));
    expect(days(reds(400, [0, 1, 2]))).toEqual([H(0, 3), H(0, 3), [0, 0]]);
  });

  it('counts a point without health as red (T5)', () => {
    const absent = (at: number[]) => {
      const ps = grid(200);
      for (const i of at) delete ps[1]![i]!.health;
      return run(ps);
    };
    expect(days(absent([3]))).toEqual(R(1));
    expect(days(absent([3, 4]))).toEqual([H(0, 2), H(0, 2), [0, 0]]);
    // The grade of a date is the worst of its points.
    const ps = grid(30);
    delete ps[0]![2]!.health;
    expect(commonDateHealth(input(set(set(ps, 1, 3, { health: 'yellow' }), 2, 3)))).toEqual({
      dates: sessions(30),
      grades: sessions(30).map((_, i) => (i === 2 || i === 3 ? 'red' : 'green')),
    });
    const yellow = commonDateHealth(input(set(grid(30), 1, 3, { health: 'yellow' })));
    expect(yellow.grades[3]).toBe('yellow');
  });

  it('throws on a malformed point, also before a no-value reason (T6)', () => {
    const S = sessions(30);
    const cases: Partial<TrialPoint>[] = [
      ...['Green', null, 'orange'].map((health) => ({ health }) as never),
      { equity: null },
      { unknown: { date: S[3]!, reason: 'x' } },
      { equity: null, unknown: { date: '2020-02-30', reason: 'x' } },
      { equity: null, unknown: { date: '2020-1-3', reason: 'x' } },
      { equity: null, unknown: { date: S[3]!, reason: '' } },
      { equity: null, unknown: { date: S[3]!, reason: 5 as never } },
      // A bad grade on an unknown point is still a caller error.
      { equity: null, unknown: { date: S[3]!, reason: 'x' }, health: 'orange' as never },
    ];
    for (const q of cases) {
      for (const differ of [false, true]) {
        const ps = set(grid(30), 1, 3, q);
        if (differ) extra(ps, 0, 2, '2020-01-04');
        expect(() => run(ps)).toThrow();
        expect(() => commonDateHealth(input(ps))).toThrow();
        expect(() => alignTrials(input(ps))).toThrow();
      }
    }
  });

  it('grades the cash return from a_1, where it is known (T7)', () => {
    const S = sessions(200);
    const calls: string[] = [];
    const spy = (d: string) => {
      calls.push(d);
      return d === S[1] ? 'red' : 'green';
    };
    const h = commonDateHealth(input(grid(200), usd(zero, spy)));
    expect(h.grades).toEqual(S.map((d) => (d === S[1] ? 'red' : 'green')));
    expect(calls).toEqual(S.slice(1));
    expect(days(run(grid(200), usd(zero, spy)))).toEqual(R(1));
    calls.length = 0;
    const gapAt = (d: string) => (d === S[3] ? undefined : 0);
    const gap = run(grid(200), usd(gapAt, spy));
    expect(calls).not.toContain(S[3]);
    expect(calls).not.toContain(S[0]);
    expect(days(gap)).toEqual(N('cashRateMissing'));
    // NaN and Infinity are not known either: a red grade there is never read.
    for (const bad of [NaN, Infinity]) {
      calls.length = 0;
      const redOn3 = (d: string) => {
        calls.push(d);
        return d === S[3] ? 'red' : 'green';
      };
      const o = run(
        grid(200),
        usd((d) => (d === S[3] ? bad : 0), redOn3),
      );
      expect(calls).not.toContain(S[3]);
      expect(days(o)).toEqual(N('cashRateMissing'));
    }
    const at = zero;
    for (const cash of [
      usd(at, () => 'orange'),
      { currency: 'EUR', at, rate: 'CASH_USD', health: () => 'green' },
      { currency: 'XYZ', at, rate: 'CASH_BASE', health: () => 'green' },
      { currency: 'USD', at, rate: 'CASH_BASE', health: 'notGraded' },
      { currency: 'USD', at, rate: 'CASH_USD', health: 'notGraded' },
      // The same pairing where no grade would ever be read: refused by its shape, not by a call.
      { currency: 'USD', at: () => undefined, rate: 'CASH_USD', health: 'notGraded' },
    ] as TrialCashReturn[]) {
      expect(() => run(grid(30), cash)).toThrow();
      expect(() => commonDateHealth(input(grid(30), cash))).toThrow();
    }
    // CASH_BASE: no cash grade.
    expect(commonDateHealth(input(grid(30))).grades).toEqual(Array(30).fill('green'));
  });

  it('counts PBO over the dates its rows use; its other reasons over every date (T8)', () => {
    // 206 dates: T 205, b 12, rowsDropped 13: PBO counts a_13 .. a_205 (193 dates).
    const S = sessions(206);
    const red = (i: number) => run(set(grid(206), 0, i));
    expect(days(red(5))).toEqual(R(1));
    const pbo = v(red(5).overfittingProbability);
    expect([pbo.rowsDropped, pbo.rowsUsed, pbo.firstDate]).toEqual([13, 192, S[13]]);
    expect(days(red(100))).toEqual(R(1, H(0, 1)));
    expect(days(red(13))).toEqual(R(1, H(0, 1)));
    // The cash grade counts from the step ending on a_14 (the step ending on a_13 is dropped).
    const redOn = (i: number) => (d: string) => (d === S[i] ? 'red' : 'green');
    expect(days(run(grid(206), usd(zero, redOn(13))))).toEqual(R(1));
    expect(days(run(grid(206), usd(zero, redOn(14))))).toEqual(R(1, H(0, 1)));
    // On a dropped row (a_5, or a Saturday between a_6 and a_7), every reason still holds.
    const u = { date: S[5]!, reason: 'x' };
    expect(days(run(set(grid(206), 2, 5, nul(u))))).toEqual(three(E(u)));
    const missing = cr((d) => (d === S[5] ? undefined : 0));
    expect(days(run(grid(206), missing))).toEqual(N('cashRateMissing'));
    expect(days(run(extra(grid(206), 0, 7, '2020-01-11')))).toEqual(N('datesDiffer'));
  });

  it('counts PBO over 209 dates with 220 (T8b)', () => {
    // 220 dates: T 219, b 13, rowsDropped 11: PBO counts a_11 .. a_219.
    const red = (i: number) => run(set(grid(220), 0, i));
    expect(days(red(50))).toEqual(three([0, 1]));
    expect(days(red(5))).toEqual(R(1));
    const pbo = v(red(5).overfittingProbability);
    expect([pbo.rowsDropped, pbo.rowsUsed]).toEqual([11, 208]);
  });

  it('counts yellow days and never fails on them (T9)', () => {
    const ps = grid(200);
    ps[1] = ps[1]!.map((q) => ({ ...q, health: 'yellow' }));
    // Every date yellow: the effective number and DSR count a_0 .. a_199, PBO a_7 .. a_199.
    expect(days(run(ps))).toEqual([
      [200, 0],
      [200, 0],
      [193, 0],
    ]);
    expect(v(alignTrials(input(ps)))).toMatchObject({ yellowDays: 200, redDays: 0 });
    expect(alignTrials(input(allRed(grid(30), 2)))).toEqual(H(0, 30));
    // Its no value keeps both counts: trial 0 red on even dates, yellow on odd ones.
    const mixed = grid(41);
    mixed[0] = mixed[0]!.map((q, i) => ({ ...q, health: i % 2 === 0 ? 'red' : 'yellow' }));
    expect(alignTrials(input(mixed))).toEqual(H(20, 21));
  });

  it('keeps the matrix functions free of counts (T10)', () => {
    const x = v(alignTrials(input(grid(60)))).excess;
    const matrix: Statistic<object>[] = [
      effectiveTrials(x),
      deflatedSharpe(x, 0),
      backtestOverfitting(x, 16),
    ];
    for (const s of matrix) {
      expect(v(s)).not.toHaveProperty('yellowDays');
      expect(v(s)).not.toHaveProperty('redDays');
    }
    // A no value with fields is never built from its reason alone.
    expect(() => noValue('dataHealth' as never)).toThrow();
    expect(() => noValue('equityUnknown' as never)).toThrow();
  });
});
