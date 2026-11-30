// Checks of the reference statistics (docs/analytics.md "Statistics"): every "Check values" line
// of the contract, the paper's worked example, and cases worked out by hand from the contract's
// formulas (never read from the code). High-precision Phi values were computed separately with
// 420-digit decimal arithmetic (the all-positive erf series), outside this repository.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RefBar } from './index';
import { refMetrics, type RefEquitySample } from './metrics';
import {
  RefRandom,
  refDeflatedSharpe,
  refDeflatedSharpeFromMoments,
  refAlignedExcessReturns,
  refEffectiveTrials,
  refEffectiveTrialsOfTrials,
  refExpectedMaxSharpe,
  refNearTie,
  refPbo,
  refPhi,
  refPhiInv,
  refSplitMix64,
  refStationaryBootstrap,
  type RefStatistic,
} from './statistics';
import {
  REF_WILSON_Z,
  type RefCrisisWindow,
  refCrisisReplays,
  refGoalProjection,
  refNeighbors,
  refSweep,
  refSweepVariants,
  refWalkForward,
  refWilson,
} from './statistics-lab';

const value = <T>(s: RefStatistic<T>): T => {
  if (!s.ok) throw new Error(`expected a value, got ${s.reason}`);
  return s.value;
};
const reason = <T>(s: RefStatistic<T>) => (s.ok ? 'value' : s.reason);
const close = (a: number, b: number, rel = 1e-12) =>
  expect(Math.abs(a - b)).toBeLessThanOrEqual(rel * Math.max(Math.abs(b), 1e-300));

/** `count` consecutive calendar days from `start`. */
const dayList = (start: string, count: number): string[] => {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(t0 + i * 86_400_000).toISOString().slice(0, 10),
  );
};

/** Equity from returns: e_0 = 100, e_i = e_(i-1) (1 + r_i). */
const equity = (returns: number[], start = '2024-01-01'): RefEquitySample[] => {
  const dates = dayList(start, returns.length + 1);
  const out: RefEquitySample[] = [{ date: dates[0]!, equity: 100 }];
  returns.forEach((r, i) => out.push({ date: dates[i + 1]!, equity: out[i]!.equity * (1 + r) }));
  return out;
};

const zeroCash = () => 0;
/** Every trial in XYZ (the made-up currency of these tests). */
const tr = (ts: readonly (readonly RefEquitySample[])[], currency = 'XYZ') =>
  ts.map((equity) => ({ currency, equity }));
/** A series in XYZ. */
const cs = (equity: readonly RefEquitySample[], currency = 'XYZ') => ({ currency, equity });
/** The cash return in XYZ. */
const cr = (at: (date: string) => number | undefined, currency = 'XYZ') => ({ currency, at });
/** Every projection series in XYZ. */
const xyz = (h: Record<string, readonly RefBar[]>, currency = 'XYZ') =>
  Object.fromEntries(Object.entries(h).map(([k, bars]) => [k, { currency, bars }]));
/** +1, -1, +1, ... and +1, +1, -1, -1, ...: mean 0 over 20 rows, orthogonal. */
const p2 = (i: number) => (i % 2 === 0 ? 1 : -1);
const p4 = (i: number) => (i % 4 < 2 ? 1 : -1);
const series = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));

describe('reference random numbers: the contract check values', () => {
  it('SplitMix64 from x = 0', () => {
    expect(refSplitMix64(0n, 3)).toEqual([
      0xe220a8397b1dcdafn,
      0x6e789e6aa1b965f4n,
      0x06c45d188009454fn,
    ]);
  });
  it('xoshiro128** from the state (1, 2, 3, 4)', () => {
    const r = RefRandom.fromState(1, 2, 3, 4);
    expect(series(5, () => r.next())).toEqual([11520, 0, 5927040, 70819200, 2031721883]);
  });
  it('seeded from (42, 0) and (42, 7)', () => {
    const a = new RefRandom(42);
    expect(series(4, () => a.next())).toEqual([561131802, 1455960195, 1624807067, 676739556]);
    const b = new RefRandom(42, 7);
    expect(series(4, () => b.next())).toEqual([3218433758, 3595279162, 1425948380, 2234227796]);
  });
  it('the first float and the first ten integers in [0, 10) from seed 42', () => {
    expect(new RefRandom(42).float()).toBe(0.13064867510640732);
    const r = new RefRandom(42);
    expect(series(10, () => r.int(10))).toEqual([2, 5, 7, 6, 8, 3, 5, 4, 2, 6]);
  });
  it('a float is ((a >>> 5) 2^26 + (b >>> 6)) / 2^53 of two outputs', () => {
    const a = new RefRandom(9, 3);
    const b = new RefRandom(9, 3);
    const x = b.next();
    const y = b.next();
    expect(a.float()).toBe(((x >>> 5) * 2 ** 26 + (y >>> 6)) / 2 ** 53);
  });
  it('int(n) rejects outputs at or above 2^32 - (2^32 mod n), and int(2^32) is the output', () => {
    // n = 3 * 2^30: limit = 2^32 - 2^30; outputs at or above it are drawn again.
    const n = 3 * 2 ** 30;
    const a = new RefRandom(5);
    const b = new RefRandom(5);
    let x = b.next();
    while (x >= 2 ** 32 - 2 ** 30) x = b.next();
    expect(a.int(n)).toBe(x % n);
    expect(new RefRandom(42).int(2 ** 32)).toBe(561131802);
    expect(new RefRandom(42).int(1)).toBe(0);
  });
  it('refuses a seed, stream or n out of range', () => {
    expect(() => new RefRandom(-1)).toThrow();
    expect(() => new RefRandom(2 ** 32)).toThrow();
    expect(() => new RefRandom(1.5)).toThrow();
    expect(() => new RefRandom(1, 2 ** 32)).toThrow();
    expect(() => new RefRandom(1).int(0)).toThrow();
    expect(() => new RefRandom(1).int(2 ** 32 + 1)).toThrow();
  });
});

describe('reference normal distribution', () => {
  it('the contract check values', () => {
    // High-precision true values 0.158655253931457051, 0.617911422188952637,
    // -2.326347874040841101, 1.959963984540054236 (as nearest doubles), met within 1e-15 relative.
    close(refPhi(-1), 0.15865525393145705, 1e-15);
    close(refPhi(0.3), 0.6179114221889527, 1e-15);
    close(refPhiInv(0.01), -2.326347874040841, 1e-15);
    close(refPhiInv(0.975), 1.9599639845400543, 1e-15);
    expect(refPhi(-Infinity)).toBe(0);
    expect(refPhi(Infinity)).toBe(1);
  });
  it('1e-13 relative for |z| <= 8 and 1e-11 to |z| = 37 (420-digit values)', () => {
    const exact: [number, number][] = [
      [-1.9999, 0.022755531584767185],
      [-2.0001, 0.022744733391410546],
      [-3, 0.0013498980316300946],
      [-6, 9.86587645037698e-10],
      [-8, 6.220960574271784e-16],
      [1.5, 0.9331927987311419],
      [2, 0.9772498680518208],
      [5, 0.9999997133484281],
    ];
    for (const [z, p] of exact) close(refPhi(z), p, 1e-13);
    const far: [number, number][] = [
      [-12, 1.776482112077679e-33],
      [-20, 2.7536241186062337e-89],
      [-30, 4.906713927148187e-198],
      [-37, 5.725571222524577e-300],
    ];
    for (const [z, p] of far) close(refPhi(z), p, 1e-11);
  });
  it('PhiInv inverts Phi in both tails, the upper from q = 1 - p', () => {
    // The upper tail only near the center: Phi(8) rounds to within an ulp of 1, so 8 is lost.
    for (const z of [-37, -20, -8, -3, -1.2, -0.4, 0.4, 1.2, 2]) {
      close(refPhiInv(refPhi(z)), z, 1e-11);
    }
    expect(refPhiInv(0.5)).toBe(0);
    expect(refPhiInv(0.975)).toBe(-refPhiInv(1 - 0.975)); // q = 1 - 0.975, not 0.025
    close(refPhi(refPhiInv(1e-300)), 1e-300, 1e-11);
    expect(refPhiInv(0)).toBe(-Infinity);
    expect(refPhiInv(1)).toBe(Infinity);
    expect(() => refPhiInv(1.5)).toThrow();
    expect(() => refPhiInv(Number.NaN)).toThrow();
    expect(() => refPhi(Number.NaN)).toThrow();
  });
});

describe('reference stationary block bootstrap', () => {
  it('draws one integer on day 0, then a float and (on a new block) an integer', () => {
    const got = refStationaryBootstrap(new RefRandom(11), 7, 30, 3);
    const r = new RefRandom(11);
    let i = r.int(7);
    const want = [i];
    for (let d = 1; d < 30; d++) {
      i = r.float() < 1 / 3 ? r.int(7) : (i + 1) % 7;
      want.push(i);
    }
    expect(got).toEqual(want);
  });
  it('meanBlock 1 draws single days; a long block wraps after the last day', () => {
    const one = refStationaryBootstrap(new RefRandom(3), 5, 6, 1);
    const r = new RefRandom(3);
    const want = [r.int(5)];
    for (let d = 1; d < 6; d++) {
      r.float();
      want.push(r.int(5));
    }
    expect(one).toEqual(want);
    // meanBlock 2^60: 1 / meanBlock is below every float but 0, so blocks continue (circular).
    const long = refStationaryBootstrap(new RefRandom(42), 10, 6, 2 ** 60);
    expect(long).toEqual([2, 3, 4, 5, 6, 7]); // int(10) from seed 42 is 2
    const wrap = refStationaryBootstrap(new RefRandom(42), 3, 5, 2 ** 60);
    expect(wrap).toEqual([0, 1, 2, 0, 1]); // int(3) from seed 42: 561131802 mod 3 = 0
  });
  it('L = 0 draws nothing; refuses a bad n, L or meanBlock', () => {
    expect(refStationaryBootstrap(new RefRandom(1), 4, 0)).toEqual([]);
    expect(() => refStationaryBootstrap(new RefRandom(1), 0, 3)).toThrow();
    expect(() => refStationaryBootstrap(new RefRandom(1), 3, 3, 0.5)).toThrow();
  });
});

// Trials: x = 0.001 + 0.01 x pattern, cash 0.
const trial = (f: (i: number) => number, n = 20) => equity(series(n, (i) => 0.001 + 0.01 * f(i)));

describe('reference trials: no-value reasons in order', () => {
  const good = trial(p2);
  it('no trial, a wiped-out trial, too few returns, an unknown cash return, no swings', () => {
    expect(
      reason(
        refEffectiveTrialsOfTrials({ currency: 'XYZ', trials: tr([]), cashReturn: cr(zeroCash) }),
      ),
    ).toBe('tooFewTrials');
    const wiped = good.map((p, i) => (i === 3 ? { ...p, equity: 0 } : p));
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good, wiped]),
          cashReturn: cr(zeroCash),
        }),
      ),
    ).toBe('equityNotPositive');
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good, trial(p2, 19)]),
          cashReturn: cr(zeroCash),
        }),
      ),
    ).toBe('tooShort');
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good]),
          cashReturn: cr(() => undefined),
        }),
      ),
    ).toBe('cashRateMissing');
    // Unknown only on a_0 is not needed.
    const notFirst = (d: string) => (d === good[0]!.date ? undefined : 0);
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good]),
          cashReturn: cr(notFirst),
        }),
      ),
    ).toBe('value');
    const flat = equity(series(20, () => 0.001));
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good, flat]),
          cashReturn: cr(zeroCash),
        }),
      ),
    ).toBe('noDispersion');
    // Order: tooShort before cashRateMissing.
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([trial(p2, 19)]),
          cashReturn: cr(() => undefined),
        }),
      ),
    ).toBe('tooShort');
  });
  it('datesDiffer: a date strictly between consecutive common dates; checked after equity', () => {
    const gap = good.filter((_, i) => i !== 5); // the other trial has a date in its gap
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good, gap]),
          cashReturn: cr(zeroCash),
        }),
      ),
    ).toBe('datesDiffer');
    const wiped = gap.map((p, i) => (i === 2 ? { ...p, equity: -1 } : p));
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good, wiped]),
          cashReturn: cr(zeroCash),
        }),
      ),
    ).toBe('equityNotPositive');
    // datesDiffer before tooShort and cashRateMissing.
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([good.slice(0, 10), gap.slice(0, 9)]),
          cashReturn: cr(() => undefined),
        }),
      ),
    ).toBe('datesDiffer');
    // Dates before the first or after the last common date are only cut.
    const longer = trial(p2, 40);
    const middle = longer.slice(5, 30);
    const rows = value(
      refAlignedExcessReturns({
        currency: 'XYZ',
        trials: tr([longer, middle]),
        cashReturn: cr(zeroCash),
      }),
    );
    expect([rows.T, rows.dates[0], rows.dates[24]]).toEqual([
      24,
      middle[0]!.date,
      middle[24]!.date,
    ]);
  });
  it('uses only the dates every trial has', () => {
    const longer = trial(p2, 40); // 2024-01-01 .. 2024-02-10
    const later = longer.slice(15); // 26 dates, 25 returns in common
    const n = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([longer, later]),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(n.returns).toBe(25);
  });
  it('refuses unreal or unordered dates and non-finite equity', () => {
    const bad = [{ date: '2024-02-30', equity: 1 }];
    expect(() =>
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([bad]),
        cashReturn: cr(() => undefined),
      }),
    ).toThrow();
    const order = [good[1]!, good[0]!];
    expect(() =>
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([order]),
        cashReturn: cr(() => undefined),
      }),
    ).toThrow();
    expect(() =>
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([[{ date: '2024-01-01', equity: NaN }]]),
        cashReturn: cr(() => undefined),
      }),
    ).toThrow();
  });
});

describe('reference effective number of trials', () => {
  it('a returns matrix: tooFewTrials, noDispersion (flat or under 2 returns), throws on bad rows', () => {
    expect(reason(refEffectiveTrials([]))).toBe('tooFewTrials');
    expect(
      reason(
        refEffectiveTrials([
          [0.01, -0.01, 0.02],
          [0.001, 0.001, 0.001],
        ]),
      ),
    ).toBe('noDispersion');
    expect(reason(refEffectiveTrials([[0.01]]))).toBe('noDispersion');
    expect(() => refEffectiveTrials([[0.01, 0.02], [0.01]])).toThrow();
    expect(() => refEffectiveTrials([[0.01, NaN]])).toThrow();
    // p and -p: correlation -1, clamped to 0: N = 2; returns = the row length.
    const n = value(
      refEffectiveTrials([
        [1, -1, 1, -1],
        [-1, 1, -1, 1],
      ]),
    );
    // 4 rows, 1 pair: not fewer rows than pairs.
    expect(n).toEqual({
      effective: 2,
      trials: 2,
      averageCorrelation: 0,
      returns: 4,
      fewRows: false,
    });
  });
  it('one trial: N = 1, rho undefined', () => {
    const n = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([trial(p2)]),
        cashReturn: cr(zeroCash),
      }),
    );
    // Dates: a_0 = 2024-01-01, a_20 = 2024-01-21.
    expect(n).toEqual({
      effective: 1,
      trials: 1,
      averageCorrelation: undefined,
      returns: 20,
      fewRows: false,
      firstDate: '2024-01-01',
      lastDate: '2024-01-21',
    });
  });
  it('copies: rho = 1, N = 1; orthogonal: rho = 0, N = M; negative clamps to 0', () => {
    const copies = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([trial(p2), trial(p2), trial(p2)]),
        cashReturn: cr(zeroCash),
      }),
    );
    close(copies.averageCorrelation!, 1, 1e-12);
    close(copies.effective, 1, 1e-12);
    const orth = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([trial(p2), trial(p4)]),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(Math.abs(orth.averageCorrelation!)).toBeLessThan(1e-12);
    close(orth.effective, 2, 1e-12);
    // Pairs: +1, -1, -1: mean -1/3, clamped to 0, so N = M = 3.
    const neg = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([trial(p2), trial(p2), trial((i) => -p2(i))]),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(neg.averageCorrelation).toBe(0);
    expect(neg.effective).toBe(3);
  });
  it('corr(p, p + q) = 1 / sqrt(2) for orthogonal p, q of equal spread: N = rho + (1 - rho) 2', () => {
    const n = value(
      refEffectiveTrialsOfTrials({
        currency: 'XYZ',
        trials: tr([trial(p2), trial((i) => p2(i) + p4(i))]),
        cashReturn: cr(zeroCash),
      }),
    );
    const rho = Math.SQRT1_2;
    // Equity rounding moves the returns by ~1e-16; the correlation by about as much.
    close(n.averageCorrelation!, rho, 1e-12);
    close(n.effective, rho + (1 - rho) * 2, 1e-12);
  });
});

describe('reference deflated Sharpe ratio', () => {
  it("the paper's worked example: SR0 = 0.1132, DSR = 0.9004", () => {
    const d = value(
      refDeflatedSharpeFromMoments({
        sharpe: 2.5 / Math.sqrt(250),
        returns: 1250,
        effectiveTrials: 100,
        sharpeVariance: 0.5 / 250,
        skewness: -3,
        kurtosis: 10,
      }),
    );
    expect(d.expectedMaxSharpe).toBeCloseTo(0.1132, 4);
    expect(d.probability).toBeCloseTo(0.9004, 4);
  });
  it('one trial: SR0 = 0, the probabilistic Sharpe ratio; two-point returns have g3 = 0, g4 = 1', () => {
    // x alternates 0.02, -0.01 (10 each): mean 0.005, sample sd 0.015 sqrt(20/19);
    // SR = sqrt(19/20) / 3; denominator sqrt(1 - 0 + 0) = 1; DSR = Phi(SR sqrt(19)).
    const x = series(20, (i) => (i % 2 === 0 ? 0.02 : -0.01));
    const d = value(
      refDeflatedSharpe({
        currency: 'XYZ',
        trials: tr([equity(x)]),
        cashReturn: cr(zeroCash),
        selected: 0,
      }),
    );
    const SR = Math.sqrt(19 / 20) / 3;
    close(d.sharpe, SR, 1e-12);
    expect(d.expectedMaxSharpe).toBe(0);
    expect(Math.abs(d.skewness)).toBeLessThan(1e-12);
    close(d.kurtosis, 1, 1e-12);
    close(d.probability, refPhi(SR * Math.sqrt(19)), 1e-12);
    expect(d.returns).toBe(20);
    expect(d.effectiveTrials).toBe(1);
  });
  it('two orthogonal trials: N = 2, V the sample variance of the two daily Sharpes', () => {
    const a = trial(p2);
    const b = equity(series(20, (i) => 0.003 + 0.01 * p4(i))); // another mean, so V > 0
    const sr = (t: RefEquitySample[]) => {
      const r = t.slice(1).map((p, i) => p.equity / t[i]!.equity - 1);
      const m = r.reduce((s, v) => s + v, 0) / r.length;
      return m / Math.sqrt(r.reduce((s, v) => s + (v - m) ** 2, 0) / (r.length - 1));
    };
    const s = [sr(a), sr(b)];
    const V = (s[0]! - s[1]!) ** 2 / 2; // (n - 1) = 1
    const d = value(
      refDeflatedSharpe({
        currency: 'XYZ',
        trials: tr([a, b]),
        cashReturn: cr(zeroCash),
        selected: 0,
      }),
    );
    close(d.effectiveTrials, 2, 1e-12);
    const gamma = 0.5772156649015329;
    const z = (1 - gamma) * refPhiInv(0.5) + gamma * refPhiInv(1 - 1 / (2 * 2.718281828459045));
    close(d.expectedMaxSharpe, Math.max(0, Math.sqrt(V) * z), 1e-9);
  });
  it('SR0 is 0 for N = 1 and floored at 0 just above 1', () => {
    expect(refExpectedMaxSharpe(1, undefined)).toBe(0);
    expect(refExpectedMaxSharpe(1.1, 0.01)).toBe(0); // the formula is negative there
    expect(refExpectedMaxSharpe(5, 0)).toBe(0);
    expect(refExpectedMaxSharpe(100, 0.002)).toBeCloseTo(0.1132, 4);
  });
  it('the denominator square at or below 1e-12 is noDispersion', () => {
    // 1 - g3 SR + (g4 - 1)/4 SR^2 with g4 = 1: 1 - g3 SR; g3 SR = 1 gives 0.
    const d = refDeflatedSharpeFromMoments({
      sharpe: 0.5,
      returns: 100,
      effectiveTrials: 1,
      sharpeVariance: undefined,
      skewness: 2,
      kurtosis: 1,
    });
    expect(reason(d)).toBe('noDispersion');
  });
  it('refuses a selected index that is not a trial, before any data state', () => {
    expect(() =>
      refDeflatedSharpe({ currency: 'XYZ', trials: tr([]), cashReturn: cr(zeroCash), selected: 0 }),
    ).toThrow();
    expect(() =>
      refDeflatedSharpe({
        currency: 'XYZ',
        trials: tr([trial(p2, 5)]),
        cashReturn: cr(zeroCash),
        selected: 0.5,
      }),
    ).toThrow();
    expect(() =>
      refDeflatedSharpe({
        currency: 'XYZ',
        trials: tr([trial(p2)]),
        cashReturn: cr(zeroCash),
        selected: 1,
      }),
    ).toThrow();
  });
});

describe('reference PBO (CSCV)', () => {
  // Block-wise patterns over 40 rows (two blocks of 20): good then bad, or bad then good.
  const up = (i: number) => (i % 2 === 0 ? 0.02 : -0.01); // mean +0.005
  const down = (i: number) => (i % 2 === 0 ? 0.01 : -0.02); // mean -0.005
  const make = (f: (i: number) => number, n = 40) => equity(series(n, f));

  it('in-sample best always worst out of sample: PBO = 1', () => {
    const a = make((i) => (i < 20 ? up(i) : down(i)));
    const b = make((i) => (i < 20 ? down(i) : up(i)));
    const p = value(
      refPbo({ currency: 'XYZ', trials: tr([a, b]), cashReturn: cr(zeroCash), partitions: 2 }),
    );
    expect(p).toEqual({
      pbo: 1,
      combinations: 2,
      trials: 2,
      partitions: 2,
      rowsUsed: 40,
      rowsDropped: 0,
      firstDate: '2024-01-01',
      lastDate: '2024-02-10',
    });
  });
  it('one trial best in every block: rank 2 of 2, w = 2/3, PBO = 0', () => {
    const p = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up), make(down)]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      }),
    );
    expect(p.pbo).toBe(0);
  });
  it('tied trials: mid-rank 1.5 of 2, w = 1/2, logit 0 counts as overfit', () => {
    const p = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up), make(up)]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      }),
    );
    expect(p.pbo).toBe(1);
  });
  it('blocks: the oldest leftover rows dropped; C(S, S/2) combinations', () => {
    // T = 83, S = 4: b = 20, 3 rows dropped, 6 combinations.
    const p = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up, 83), make(down, 83)]),
        cashReturn: cr(zeroCash),
        partitions: 4,
      }),
    );
    expect(p).toMatchObject({ combinations: 6, rowsUsed: 80, rowsDropped: 3, pbo: 0 });
    // The dropped rows are the oldest: a wild start changes nothing.
    const wild = (f: (i: number) => number) =>
      make((i) => (i < 3 ? (i === 1 ? 0.5 : -0.3) : f(i)), 83);
    const q = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([wild(up), wild(down)]),
        cashReturn: cr(zeroCash),
        partitions: 4,
      }),
    );
    expect(q.pbo).toBe(0);
    const s16 = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up, 400), make(down, 400)]),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(s16).toMatchObject({ combinations: 12870, partitions: 16, rowsUsed: 400, pbo: 0 });
  });
  it('tooFewTrials, tooShort (S/2 x b < 20), noDispersion in a set', () => {
    expect(
      reason(
        refPbo({
          currency: 'XYZ',
          trials: tr([make(up)]),
          cashReturn: cr(zeroCash),
          partitions: 2,
        }),
      ),
    ).toBe('tooFewTrials');
    // T = 39, S = 2: b = 19, 19 < 20.
    expect(
      reason(
        refPbo({
          currency: 'XYZ',
          trials: tr([make(up, 39), make(down, 39)]),
          cashReturn: cr(zeroCash),
          partitions: 2,
        }),
      ),
    ).toBe('tooShort');
    // A trial flat (x = 0 exactly) in block 1 is cash only in that set: Sharpe 0 there (PBO
    // step 2, before the variance floor), so PBO has a value.
    const flatLater = make((i) => (i < 20 ? up(i) : 0));
    expect(
      reason(
        refPbo({
          currency: 'XYZ',
          trials: tr([make(up), flatLater]),
          cashReturn: cr(zeroCash),
          partitions: 2,
        }),
      ),
    ).toBe('value');
    // A constant non-zero return in block 1: (S2 - S1^2/m)/(m - 1) leaves only rounding, below
    // the floor 1e-9 x S2 / m.
    const constLater = make((i) => (i < 20 ? up(i) : 0.0037));
    expect(
      reason(
        refPbo({
          currency: 'XYZ',
          trials: tr([make(up), constLater]),
          cashReturn: cr(zeroCash),
          partitions: 2,
        }),
      ),
    ).toBe('noDispersion');
  });
  it('the floor at m = 4000: constants 0.00015 and 0.001 are noDispersion; 0.001 +- 1e-5 measured', () => {
    // T = 8000, S = 2: each set is one block of 4000 rows. Block 0 swings, block 1 is the case.
    const caseLater = (f: (i: number) => number) =>
      equity(series(8000, (i) => (i < 4000 ? up(i) : f(i))));
    const pbo = (t: RefEquitySample[]) =>
      refPbo({
        currency: 'XYZ',
        trials: tr([equity(series(8000, up)), t]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      });
    expect(reason(pbo(caseLater(() => 0.00015)))).toBe('noDispersion');
    expect(reason(pbo(caseLater(() => 0.001)))).toBe('noDispersion');
    // var = 1e-10 (x 4000/3999) against the floor 1e-9 x 1e-6: measured.
    const p = pbo(caseLater((i) => 0.001 + (i % 2 === 0 ? 1e-5 : -1e-5)));
    expect(value(p)).toMatchObject({ combinations: 2, rowsUsed: 8000 });
    expect(() =>
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up), make(down)]),
        cashReturn: cr(zeroCash),
        partitions: 3,
      }),
    ).toThrow();
    expect(() =>
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up), make(down)]),
        cashReturn: cr(zeroCash),
        partitions: 0,
      }),
    ).toThrow();
  });
  it('caller errors first, then fewer than 2 trials before any per-trial reason', () => {
    // Odd partitions throw even when the trials would give a no-value reason.
    expect(() =>
      refPbo({ currency: 'XYZ', trials: tr([]), cashReturn: cr(() => undefined), partitions: 3 }),
    ).toThrow();
    expect(() =>
      refPbo({
        currency: 'XYZ',
        trials: tr([make(up, 5)]),
        cashReturn: cr(() => undefined),
        partitions: 1,
      }),
    ).toThrow();
    // One wiped-out trial: tooFewTrials, not equityNotPositive.
    const wiped = make(up).map((p, i) => (i === 4 ? { ...p, equity: 0 } : p));
    expect(
      reason(
        refPbo({ currency: 'XYZ', trials: tr([wiped]), cashReturn: cr(zeroCash), partitions: 2 }),
      ),
    ).toBe('tooFewTrials');
    // A malformed series throws before tooFewTrials.
    expect(() =>
      refPbo({
        currency: 'XYZ',
        trials: tr([[{ date: '2024-02-30', equity: 1 }]]),
        cashReturn: cr(() => undefined),
      }),
    ).toThrow();
  });
});

describe('reference PBO: cash only in a set, and the first date', () => {
  const up = (i: number) => (i % 2 === 0 ? 0.02 : -0.01); // mean 0.005, Sharpe 1/3
  const better = (i: number) => (i % 2 === 0 ? 0.014 : -0.006); // mean 0.004, Sharpe 0.4
  it('a trial in cash for the oldest half, active after, has Sharpe 0 in that set', () => {
    // Split {0}: up best IS (1/3 > 0); OOS block 1: the other above it (0.4), rank 1 of 2.
    // Split {1}: the other best IS; OOS block 0: up above its 0, rank 1. PBO 1.
    const cashThenActive = equity(series(40, (i) => (i < 20 ? 0 : better(i))));
    const r = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([equity(series(40, up)), cashThenActive]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      }),
    );
    expect([r.pbo, r.trials]).toEqual([1, 2]);
    // Earning exactly the cash return counts as cash too.
    const atCash = equity(series(40, (i) => (i < 20 ? 0.0002 : better(i))));
    const c = refPbo({
      currency: 'XYZ',
      trials: tr([equity(series(40, up)), atCash]),
      cashReturn: cr(() => 0.0002),
      partitions: 2,
    });
    expect(reason(c)).toBe('value');
    // A constant non-zero excess return in a set stays noDispersion.
    const constant = equity(series(40, (i) => (i < 20 ? 0.0037 : better(i))));
    expect(
      reason(
        refPbo({
          currency: 'XYZ',
          trials: tr([equity(series(40, up)), constant]),
          cashReturn: cr(zeroCash),
          partitions: 2,
        }),
      ),
    ).toBe('noDispersion');
  });

  it('firstDate is a_(rowsDropped), the start of the first row used', () => {
    // T = 41 rows on 42 dates (2024-01-01 .. 2024-02-11), S = 2: b = 20, one row dropped.
    const r = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([equity(series(41, up)), equity(series(41, better))]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      }),
    );
    expect(r).toMatchObject({
      rowsDropped: 1,
      rowsUsed: 40,
      firstDate: '2024-01-02',
      lastDate: '2024-02-11',
    });
    const even = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([equity(series(40, up)), equity(series(40, better))]),
        cashReturn: cr(zeroCash),
        partitions: 2,
      }),
    );
    expect(even).toMatchObject({ rowsDropped: 0, firstDate: '2024-01-01' });
  });
});

describe('reference cash-only trials (Sharpe 0, correlation 0)', () => {
  // Excess returns exactly 0: equity growing at the cash rate c each day.
  const c = 0.0001;
  const cash = () => c;
  const atCash = (n: number) => equity(series(n, () => c));
  const swing = (f: (i: number) => number, n: number) =>
    equity(series(n, (i) => c + 0.001 + 0.01 * f(i)));

  it('alignment keeps them; a constant return above the cash is still noDispersion', () => {
    const t = [swing(p2, 40), atCash(40)];
    expect(
      reason(refEffectiveTrialsOfTrials({ currency: 'XYZ', trials: tr(t), cashReturn: cr(cash) })),
    ).toBe('value');
    const steady = equity(series(40, () => c + 0.001));
    expect(
      reason(
        refEffectiveTrialsOfTrials({
          currency: 'XYZ',
          trials: tr([swing(p2, 40), steady]),
          cashReturn: cr(cash),
        }),
      ),
    ).toBe('noDispersion');
  });
  it('matrix: correlation 0 with a cash-only row, so p, p and 0 give rho = 1/3, N = 7/3', () => {
    const p = series(20, p2);
    const zero = series(20, () => 0);
    const n = value(refEffectiveTrials([p, p, zero]));
    close(n.averageCorrelation!, 1 / 3);
    close(n.effective, 7 / 3);
    // A lone return of 0 is cash only; a lone 0.01 is noDispersion.
    expect(reason(refEffectiveTrials([[0]]))).toBe('value');
    expect(reason(refEffectiveTrials([[0], [0.01]]))).toBe('noDispersion');
  });
  it('DSR: V the larger with and without the zeros; a cash-only selection has none', () => {
    // Sharpes of p2-swings scaled: SR_j = (0.001 a_j) / (0.01 a_j x sd(p2)) the same for any a_j,
    // so two copies-in-Sharpe and a zero: with the zero V > 0, without it V = 0: V(with) used.
    const a = swing(p2, 40);
    const b = equity(series(40, (i) => c + 0.002 + 0.02 * p2(i)));
    const t = [a, b, atCash(40)];
    const d = value(
      refDeflatedSharpe({ currency: 'XYZ', trials: tr(t), cashReturn: cr(cash), selected: 0 }),
    );
    // Sharpe of x = 0.001 + 0.01 p2 over 40 rows: mean 0.001, sd 0.01 sqrt(40/39).
    const SR = 0.001 / (0.01 * Math.sqrt(40 / 39));
    close(d.sharpe, SR, 1e-9);
    // V with the zero: sample variance of (SR, SR, 0) = SR^2 / 3; N: rho = (1 + 0 + 0) / 3.
    close(d.expectedMaxSharpe, refExpectedMaxSharpe(1 / 3 + (2 / 3) * 3, (SR * SR) / 3), 1e-9);
    expect(
      reason(
        refDeflatedSharpe({ currency: 'XYZ', trials: tr(t), cashReturn: cr(cash), selected: 2 }),
      ),
    ).toBe('noDispersion');
    // Sharpes +SR and -SR: without the zero V = 2 SR^2 beats SR^2 with it.
    const neg = equity(series(40, (i) => c - 0.001 + 0.01 * p2(i)));
    const u = value(
      refDeflatedSharpe({
        currency: 'XYZ',
        trials: tr([a, neg, atCash(40)]),
        cashReturn: cr(cash),
        selected: 0,
      }),
    );
    const SRn = -0.001 / (0.01 * Math.sqrt(40 / 39));
    const Sm = (SR + SRn) / 2;
    const without = (SR - Sm) ** 2 + (SRn - Sm) ** 2;
    close(u.expectedMaxSharpe, refExpectedMaxSharpe(u.effectiveTrials, without), 1e-9);
  });
  it('PBO: Sharpe 0 in every set', () => {
    // A trial up in block 0 and down in block 1, against cash: in-sample best is out-of-sample
    // worst in both splits (PBO = 1).
    const updown = equity(series(40, (i) => c + (i < 20 ? 0.005 : -0.005) + 0.01 * p2(i)));
    const p = value(
      refPbo({
        currency: 'XYZ',
        trials: tr([updown, atCash(40)]),
        cashReturn: cr(cash),
        partitions: 2,
      }),
    );
    expect(p.pbo).toBe(1);
  });
});

describe('reference fewer rows than pairs', () => {
  it('T < M (M - 1) / 2: N = M with fewRows; at T = M (M - 1) / 2 the estimate', () => {
    // 7 copies: 21 pairs. 20 rows: N = 7; 21 rows: rho = 1, N = 1.
    const copies = (n: number) => Array.from({ length: 7 }, () => series(n, p2));
    expect(value(refEffectiveTrials(copies(20)))).toMatchObject({
      effective: 7,
      averageCorrelation: 1,
      fewRows: true,
    });
    expect(value(refEffectiveTrials(copies(21)))).toMatchObject({ effective: 1, fewRows: false });
  });
});

describe('reference one currency', () => {
  it('trials and walk-forward refuse a missing or malformed currency', () => {
    const t = [trial(p2)];
    for (const currency of [undefined, '', 'abc', 'AB', 'ABCD']) {
      expect(() =>
        refEffectiveTrialsOfTrials({ currency, trials: tr(t), cashReturn: cr(zeroCash) } as never),
      ).toThrow('currency');
      expect(() =>
        refPbo({ currency, trials: tr([t[0]!, t[0]!]), cashReturn: cr(zeroCash) } as never),
      ).toThrow('currency');
      expect(() =>
        refDeflatedSharpe({
          currency,
          trials: tr(t),
          cashReturn: cr(zeroCash),
          selected: 0,
        } as never),
      ).toThrow('currency');
      const e = equity(series(800, p2));
      expect(() =>
        refWalkForward({
          currency,
          points: cs(e),
          benchmark: cs(e),
          cashReturn: cr(zeroCash),
        } as never),
      ).toThrow('currency');
    }
  });
});

describe('reference one currency per series and cash', () => {
  it('a trial, benchmark or cash return in another or a malformed currency throws', () => {
    const t = trial(p2);
    const trialFns = [
      (i: object) => refAlignedExcessReturns(i as never),
      (i: object) => refEffectiveTrialsOfTrials(i as never),
      (i: object) => refDeflatedSharpe({ ...i, selected: 0 } as never),
      (i: object) => refPbo({ ...i, partitions: 2 } as never),
    ];
    const cases: [string, unknown, unknown][] = [
      ['a trial in another currency', [cs(t), cs(t, 'ABC')], cr(zeroCash)],
      ['a malformed trial currency', [cs(t, 'xyz')], cr(zeroCash)],
      ['a trial without a currency', [t], cr(zeroCash)],
      ['the cash in another currency', tr([t, t]), cr(zeroCash, 'ABC')],
      ['a malformed cash currency', tr([t, t]), cr(zeroCash, 'XY')],
      ['no cash return', tr([t, t]), undefined],
      ['a bare cash function', tr([t, t]), zeroCash],
      ['a cash reader not a function', tr([t, t]), { currency: 'XYZ', at: 0 }],
      ['a short trial in another currency', tr([trial(p2, 3)], 'ABC'), cr(zeroCash)],
    ];
    for (const [label, trials, cashReturn] of cases) {
      for (const f of trialFns) {
        expect(() => f({ currency: 'XYZ', trials, cashReturn }), label).toThrow();
      }
    }
    expect(() =>
      refAlignedExcessReturns({
        currency: 'XYZ',
        trials: tr([t], 'ABC'),
        cashReturn: cr(zeroCash),
      }),
    ).toThrow('trial 0 is in ABC, not XYZ');
    const e = equity(series(800, p2));
    const wf: [string, unknown, unknown, unknown][] = [
      ['strategy in another currency', cs(e, 'ABC'), cs(e), cr(zeroCash)],
      ['malformed strategy currency', cs(e, 'xyz'), cs(e), cr(zeroCash)],
      ['benchmark in another currency', cs(e), cs(e, 'ABC'), cr(zeroCash)],
      ['benchmark without a currency', cs(e), e, cr(zeroCash)],
      ['cash in another currency', cs(e), cs(e), cr(zeroCash, 'ABC')],
      ['malformed cash currency', cs(e), cs(e), cr(zeroCash, 'X1Z')],
      ['no cash return', cs(e), cs(e), undefined],
    ];
    for (const [label, points, benchmark, cashReturn] of wf) {
      const input = { currency: 'XYZ', points, benchmark, cashReturn } as never;
      expect(() => refWalkForward(input), label).toThrow();
    }
    expect(() =>
      refWalkForward({
        currency: 'XYZ',
        points: cs(e),
        benchmark: cs(e, 'ABC'),
        cashReturn: cr(zeroCash),
      }),
    ).toThrow('benchmark is in ABC, not XYZ');
  });
});

describe('reference walk-forward: a cash-only fold', () => {
  // 2020-01-01 .. 2023-01-01; folds start 2020-01-01, 2020-12-31, 2021-12-31.
  const days = dayList('2020-01-01', 1097);
  const from = (f: (d: string, i: number) => number) => {
    const out: RefEquitySample[] = [{ date: days[0]!, equity: 100 }];
    for (let i = 1; i < days.length; i++) {
      out.push({ date: days[i]!, equity: out[i - 1]!.equity * (1 + f(days[i]!, i)) });
    }
    return out;
  };
  const swing = (m: number) => (_: string, i: number) => m + 0.01 * p2(i);
  const points = from((d, i) => (d < '2020-12-31' ? 0 : swing(0.001)(d, i)));
  const falling = from(swing(-0.001));

  it('has Sharpe 0 (PBO step 2): beats a falling benchmark, ties a cash one', () => {
    const w = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(falling),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(w.folds[0]!.strategy).toEqual({ ok: true, value: 0 });
    expect(w.folds[0]!.beat).toBe(true);
    expect([w.won, w.measured]).toEqual([3, 3]);
    const flat = from(() => 0);
    const t = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(flat),
        cashReturn: cr(zeroCash),
      }),
    );
    expect(t.folds[0]!.benchmark).toEqual({ ok: true, value: 0 });
    expect(t.folds[0]!.beat).toBe(false);
    expect(t.measured).toBe(3);
    // Exactly the cash rate is cash only; a constant return above it keeps noDispersion.
    const atCash = from(() => 0.0001);
    const c = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(atCash),
        benchmark: cs(falling),
        cashReturn: cr(() => 0.0001),
      }),
    );
    expect(c.folds.map((f) => f.strategy)).toEqual([0, 0, 0].map((v) => ({ ok: true, value: v })));
    const constant = from(() => 0.0003);
    expect(
      reason(
        refWalkForward({
          currency: 'XYZ',
          points: cs(constant),
          benchmark: cs(falling),
          cashReturn: cr(() => 0.0001),
        }),
      ),
    ).toBe('noDispersion');
  });
});

describe('reference walk-forward folds', () => {
  // 1096 calendar days 2020-01-01 .. 2022-12-31: D = 1095, K = min(10, 3) = 3,
  // B = 2020-01-01, 2020-12-31, 2021-12-31, 2022-12-31.
  const returns = series(1095, (i) => 0.0004 + 0.01 * Math.sin(i * 0.7) + 0.003 * p4(i));
  const pts = equity(returns, '2020-01-01');
  const cash = (d: string) => (d < '2021-06-01' ? 0.0001 : 0.00005);

  it('a cash reader that is a class instance keeps its `this`', () => {
    class Cash {
      readonly currency = 'XYZ';
      private readonly early = 0.0001;
      private readonly late = 0.00005;
      at(d: string): number | undefined {
        return d < '2021-06-01' ? this.early : this.late;
      }
    }
    const bench = equity(
      series(1095, (i) => 0.0003 + 0.012 * Math.cos(i * 0.4)),
      '2020-01-01',
    );
    const input = { currency: 'XYZ', points: cs(pts), benchmark: cs(bench) };
    const byClass = value(refWalkForward({ ...input, cashReturn: new Cash() }));
    expect(byClass).toEqual(value(refWalkForward({ ...input, cashReturn: cr(cash) })));
    expect(byClass.measured).toBe(3);
  });

  it('reads the cash per step at its end date; unknown there is cashRateMissing, never 0', () => {
    const asked: string[] = [];
    refWalkForward({
      currency: 'XYZ',
      points: cs(pts),
      benchmark: cs(pts),
      cashReturn: cr((d) => {
        if (!asked.includes(d)) asked.push(d);
        return cash(d);
      }),
    });
    expect([...asked].sort()).toEqual(pts.slice(1).map((p) => p.date));
    // 2020-12-31 ends fold 1's first step (from 2020-12-30, fold 0's last point).
    for (const bad of [undefined, Number.NaN, -Infinity]) {
      const w = value(
        refWalkForward({
          currency: 'XYZ',
          points: cs(pts),
          benchmark: cs(pts),
          cashReturn: cr((d) => (d === '2020-12-31' ? bad : cash(d))),
        }),
      );
      expect(w.folds.map((f) => reason(f.strategy))).toEqual(['value', 'cashRateMissing', 'value']);
    }
  });

  it('a point without a value (equity null) throws in either series', () => {
    const holed = pts.map((p, i) => (i === 500 ? { date: p.date, equity: null } : p));
    const base = { currency: 'XYZ', cashReturn: cr(cash) };
    expect(() =>
      refWalkForward({ ...base, points: cs(holed as RefEquitySample[]), benchmark: cs(pts) }),
    ).toThrow();
    expect(() =>
      refWalkForward({ ...base, points: cs(pts), benchmark: cs(holed as RefEquitySample[]) }),
    ).toThrow();
  });

  it('cuts equal calendar spans, each fold starting from the last point before it', () => {
    const w = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(pts),
        cashReturn: cr(cash),
      }),
    );
    expect(w.folds.map((f) => [f.start, f.end])).toEqual([
      ['2020-01-01', '2020-12-30'],
      ['2020-12-31', '2021-12-30'],
      ['2021-12-31', '2022-12-31'],
    ]);
    const cut = (from: number, to: number) => pts.slice(from, to);
    const sharpe = (s: RefEquitySample[]) =>
      refMetrics({ currency: 'XYZ', points: s, cashReturn: cash }).sharpe;
    // Fold 0: indexes 0 .. 364; fold 1: 364 .. 729; fold 2: 729 .. 1095.
    expect(w.folds[0]!.strategy).toEqual(sharpe(cut(0, 365)));
    expect(w.folds[1]!.strategy).toEqual(sharpe(cut(364, 730)));
    expect(w.folds[2]!.strategy).toEqual(sharpe(cut(729, 1096)));
    // The same series as the benchmark: every fold tied, so never beaten.
    expect(w.folds.every((f) => f.beat === false)).toBe(true);
    expect([w.won, w.measured]).toEqual([0, 3]);
  });
  it('a weaker benchmark (half the return less 5 bp a day) is beaten in every fold', () => {
    const bench = equity(
      returns.map((r) => 0.5 * r - 0.0005),
      '2020-01-01',
    );
    const w = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(bench),
        cashReturn: cr(zeroCash),
      }),
    );
    expect([w.won, w.measured]).toEqual([3, 3]);
  });
  it('a benchmark without a value in a fold: no value there, beat undefined', () => {
    // Equity 0 on 2021-06-01 (fold 1: 2020-12-31 .. 2021-12-30).
    const bench = pts.map((p) => (p.date === '2021-06-01' ? { date: p.date, equity: 0 } : p));
    const w = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(bench),
        cashReturn: cr(cash),
      }),
    );
    expect(reason(w.folds[1]!.benchmark)).toBe('equityNotPositive');
    expect(w.folds[1]!.beat).toBeUndefined();
    expect(w.measured).toBe(2);
  });

  describe('dates: both cut to the common range', () => {
    const run = (
      a: RefEquitySample[],
      b: RefEquitySample[],
      at: (d: string) => number | undefined = cash,
    ) => refWalkForward({ currency: 'XYZ', points: cs(a), benchmark: cs(b), cashReturn: cr(at) });
    const from = (d: string) => (p: RefEquitySample) => p.date >= d;
    const upTo = (d: string) => (p: RefEquitySample) => p.date <= d;

    it('a benchmark from 2021-01-01: t_0 = 2021-01-01, D = 729, K = 1, tooShort', () => {
      // Without the cut, D = 1095 and K = 3.
      expect(reason(run(pts, pts.filter(from('2021-01-01'))))).toBe('tooShort');
    });
    it('a benchmark from 2020-07-01: D = 913, K = 2, boundaries 2020-07-01, 2021-09-30', () => {
      // floor(913 / 2) = 456 days after 2020-07-01 is 2021-09-30.
      const late = pts.filter(from('2020-07-01'));
      const w = value(run(pts, late));
      expect([w.firstDate, w.lastDate]).toEqual(['2020-07-01', '2022-12-31']);
      expect(w.folds.map((f) => [f.start, f.end])).toEqual([
        ['2020-07-01', '2021-09-29'],
        ['2021-09-30', '2022-12-31'],
      ]);
      // The strategy's fold 0 starts at 2020-07-01 (index 182), nothing earlier.
      const sharpe = (x: RefEquitySample[]) =>
        refMetrics({ currency: 'XYZ', points: x, cashReturn: cash }).sharpe;
      expect(w.folds[0]!.strategy).toEqual(sharpe(pts.slice(182, 638)));
      expect(w.folds[0]!.beat).toBe(false);
      // Points after the other's last date are cut the same way.
      const w2 = value(run(pts.filter(upTo('2022-06-30')), pts));
      expect([w2.firstDate, w2.lastDate]).toEqual(['2020-01-01', '2022-06-30']);
    });
    it('a date one series lacks inside the range is datesDiffer; outside it only cut', () => {
      const hole = pts.filter((p) => p.date !== '2021-03-03');
      expect(reason(run(pts, hole))).toBe('datesDiffer');
      expect(reason(run(hole, pts))).toBe('datesDiffer');
      // The strategy's first date 2020-01-02 is in the range, the benchmark lacks it.
      const noSecond = pts.filter((p) => p.date !== '2020-01-02');
      expect(reason(run(pts.filter(from('2020-01-02')), noSecond))).toBe('datesDiffer');
      // Extra benchmark dates before and after the strategy's range: only cut.
      const inner = pts.filter((p) => p.date >= '2020-02-01' && p.date <= '2022-11-30');
      const w = value(run(inner, pts));
      expect([w.firstDate, w.lastDate]).toEqual(['2020-02-01', '2022-11-30']);
      expect(run(inner, pts)).toEqual(run(inner, inner));
    });
    it('no overlap, or one date, is notCovered, before datesDiffer and tooShort', () => {
      const a = pts.filter(upTo('2021-01-01'));
      expect(reason(run(a, pts.filter(from('2021-01-02'))))).toBe('notCovered');
      expect(reason(run(a, pts.filter(from('2021-01-01'))))).toBe('notCovered');
      expect(reason(run([], pts))).toBe('notCovered');
      expect(reason(run(pts, []))).toBe('notCovered');
      // A short overlap with a hole: datesDiffer, not tooShort.
      const brief = pts.slice(0, 50);
      expect(reason(run(brief, brief))).toBe('tooShort');
      expect(
        reason(
          run(
            brief,
            brief.filter((_, i) => i !== 20),
          ),
        ),
      ).toBe('datesDiffer');
      // Before a fold reason too.
      expect(
        reason(
          run(
            pts,
            pts.filter((_, i) => i !== 20),
            () => undefined,
          ),
        ),
      ).toBe('datesDiffer');
    });
  });
  it('folds caps K; fewer than 2 folds of a year is tooShort', () => {
    expect(
      value(
        refWalkForward({
          currency: 'XYZ',
          points: cs(pts),
          benchmark: cs(pts),
          cashReturn: cr(cash),
          folds: 2,
        }),
      ).folds,
    ).toHaveLength(2);
    expect(
      reason(
        refWalkForward({
          currency: 'XYZ',
          points: cs(pts.slice(0, 730)),
          benchmark: cs(pts),
          cashReturn: cr(cash),
        }),
      ),
    ).toBe('tooShort');
    expect(
      reason(
        refWalkForward({
          currency: 'XYZ',
          points: cs([]),
          benchmark: cs(pts),
          cashReturn: cr(cash),
        }),
      ),
    ).toBe('notCovered');
    expect(() =>
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(pts),
        cashReturn: cr(cash),
        folds: 0,
      }),
    ).toThrow();
    // folds below 2 throws, before the notCovered of an empty series.
    expect(() =>
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(pts),
        cashReturn: cr(cash),
        folds: 1,
      }),
    ).toThrow();
    expect(() =>
      refWalkForward({
        currency: 'XYZ',
        points: cs([]),
        benchmark: cs(pts),
        cashReturn: cr(cash),
        folds: 1,
      }),
    ).toThrow();
    // cashReturn is required.
    expect(() =>
      refWalkForward({
        currency: 'XYZ',
        points: cs(pts),
        benchmark: cs(pts),
      } as unknown as Parameters<typeof refWalkForward>[0]),
    ).toThrow();
  });
  it('a fold with no point of its own: end undefined, no value', () => {
    // Nothing dated 2020-12-31 .. 2021-12-30 (fold 1); D and K stay 1095 and 3.
    const gap = pts.filter((p) => p.date < '2020-12-31' || p.date >= '2021-12-31');
    const w = value(
      refWalkForward({
        currency: 'XYZ',
        points: cs(gap),
        benchmark: cs(gap),
        cashReturn: cr(cash),
      }),
    );
    expect(w.folds[1]!.end).toBeUndefined();
    expect(reason(w.folds[1]!.strategy)).toBe('tooShort');
    expect(w.folds[1]!.beat).toBeUndefined();
    expect(w.measured).toBe(2);
  });
  it('nothing measured: no value with the first fold reason (strategy, else benchmark)', () => {
    const noCash = () => undefined;
    expect(
      reason(
        refWalkForward({
          currency: 'XYZ',
          points: cs(pts),
          benchmark: cs(pts),
          cashReturn: cr(noCash),
        }),
      ),
    ).toBe('cashRateMissing');
    // A benchmark never positive: the strategy has values, the benchmark is equityNotPositive.
    expect(
      reason(
        refWalkForward({
          currency: 'XYZ',
          points: cs(pts),
          benchmark: cs(pts.map((p) => ({ date: p.date, equity: -1 }))),
          cashReturn: cr(cash),
        }),
      ),
    ).toBe('equityNotPositive');
  });
});

describe('reference parameter sweep', () => {
  const strategy = {
    signals: [{ left: { length: 50 } }, { left: { length: 50 } }],
    allocations: [{ weight: 60 }],
  };
  const grid = [
    {
      paths: [
        ['signals', 0, 'left', 'length'],
        ['signals', 1, 'left', 'length'],
      ],
      values: [20, 50, 100],
    },
    { paths: [['allocations', 0, 'weight']], values: [40, 60] },
  ];
  // The parse's defaults this text leaves out, which every variant holds (docs/analytics.md
  // "Parameter sweep", Variants); its signals have no `type`, so no tolerancePct is written.
  const DEFAULTS = { costs: {}, execution: 'next_open' };

  it('the Cartesian product, first parameter outermost, paths sharing one value', () => {
    const v = refSweepVariants(strategy, grid);
    expect(v.map((x) => x.index)).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
    expect(v[3]!.values).toEqual([50, 60]);
    expect(v[4]!.strategy).toEqual({
      ...DEFAULTS,
      signals: [{ left: { length: 100 } }, { left: { length: 100 } }],
      allocations: [{ weight: 40 }],
    });
    expect(strategy.signals[0]!.left.length).toBe(50); // the original is untouched
  });
  it('keeps an invalid variant with its error and runs only the valid ones', () => {
    const out = refSweep(
      strategy,
      grid,
      (s) => {
        const w = (s as typeof strategy).allocations[0]!.weight;
        return w < 50
          ? { ok: false, error: 'weight below 50' }
          : { ok: true, strategy: s as typeof strategy };
      },
      (s) => ({ result: s.signals[0]!.left.length * 2 }),
    );
    expect(out).toHaveLength(6);
    expect(out[0]).toEqual({ index: [0, 0], values: [20, 40], error: 'weight below 50' });
    expect(out[5]!.result).toBe(200);
  });

  // docs/analytics.md "Parameter sweep", Variants and Evaluation: a failed run keeps its error
  // and its strategy, the later variants still run, and the run returns exactly one of
  // { result } and { error }.
  const valid = (s: unknown) => ({ ok: true as const, strategy: s as typeof strategy });
  const weight = (s: typeof strategy) => s.allocations[0]!.weight;

  it('a failed run is kept with its error and strategy, no result; later variants still run', () => {
    const ran: number[][] = [];
    const out = refSweep(
      strategy,
      grid,
      (s) => {
        const w = (s as typeof strategy).allocations[0]!.weight;
        return w === 40 && (s as typeof strategy).signals[0]!.left.length === 20
          ? { ok: false, error: 'invalid' }
          : { ok: true, strategy: s as typeof strategy };
      },
      (s) => {
        ran.push([s.signals[0]!.left.length, weight(s)]);
        return s.signals[0]!.left.length === 50
          ? { error: `no deposit rate known (${weight(s)})` }
          : { result: s.signals[0]!.left.length + weight(s) };
      },
    );
    // The variant that failed validation is never run.
    expect(ran).toEqual([
      [20, 60],
      [50, 40],
      [50, 60],
      [100, 40],
      [100, 60],
    ]);
    expect(out[0]).toEqual({ index: [0, 0], values: [20, 40], error: 'invalid' });
    expect(out[1]).toEqual({
      index: [0, 1],
      values: [20, 60],
      strategy: {
        ...DEFAULTS,
        signals: [{ left: { length: 20 } }, { left: { length: 20 } }],
        allocations: [{ weight: 60 }],
      },
      result: 80,
    });
    expect(out[2]).toEqual({
      index: [1, 0],
      values: [50, 40],
      strategy: {
        ...DEFAULTS,
        signals: [{ left: { length: 50 } }, { left: { length: 50 } }],
        allocations: [{ weight: 40 }],
      },
      error: 'no deposit rate known (40)',
    });
    expect(Object.keys(out[2]!).sort()).toEqual(['error', 'index', 'strategy', 'values']);
    expect(out[3]!.error).toBe('no deposit rate known (60)');
    expect(out[3]!.strategy).toBeDefined();
    expect(out[4]).toMatchObject({ index: [2, 0], result: 140 });
    expect(out[5]).toMatchObject({ index: [2, 1], result: 160 });
    expect('error' in out[5]!).toBe(false);
  });

  it('the run gets a deep copy: changing nested fields leaves the kept strategy as validated', () => {
    // docs/analytics.md "Parameter sweep", Variants: the driver passes the function a deep copy
    // (structuredClone) of the variant, so the kept `strategy` stays as validated, for a result
    // and for a failed run alike. A shallow copy shares `signals` and `allocations` and fails it.
    const out = refSweep(strategy, grid, valid, (s) => {
      const length = s.signals[0]!.left.length;
      s.signals[0]!.left.length = 999;
      s.signals[1]!.left = { length: -1 };
      s.signals.push({ left: { length: 7 } });
      s.allocations[0]!.weight = 0;
      return length === 50 ? { error: 'no deposit rate known' } : { result: length };
    });
    expect(out.map((e) => e.index)).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
    for (const e of out) {
      const length = [20, 50, 100][e.index[0]!]!;
      expect(e.strategy).toEqual({
        ...DEFAULTS,
        signals: [{ left: { length } }, { left: { length } }],
        allocations: [{ weight: [40, 60][e.index[1]!] }],
      });
    }
    expect(out[2]).toMatchObject({ error: 'no deposit rate known' });
    expect(out[5]).toMatchObject({ result: 100 });
    expect(strategy).toEqual({
      signals: [{ left: { length: 50 } }, { left: { length: 50 } }],
      allocations: [{ weight: 60 }],
    });
  });

  it('a throw from the run or from validation fails the whole sweep (nothing is caught)', () => {
    expect(() =>
      refSweep(strategy, grid, valid, (s) => {
        if (weight(s) === 60) throw new TypeError('a fault in the code');
        return { result: 1 };
      }),
    ).toThrow(TypeError);
    expect(() =>
      refSweep(
        strategy,
        grid,
        () => {
          throw new Error('validation fault');
        },
        () => ({ result: 1 }),
      ),
    ).toThrow('validation fault');
  });

  it.each<[string, unknown]>([
    ['{}', {}],
    ['both result and error', { result: 1, error: 'x' }],
    ["error ''", { error: '' }],
    ['error not a string', { error: 5 }],
    ['result undefined', { result: undefined }],
    ['result with error undefined (an own key counts)', { result: 1, error: undefined }],
    ['error with result undefined (an own key counts)', { error: 'x', result: undefined }],
    ['another key', { result: 1, extra: true }],
    ['another key alone', { value: 1 }],
    ['null', null],
    ['undefined', undefined],
    ['a number', 3],
    ['an array', [{ result: 1 }]],
    ['result only on the prototype', Object.create({ result: 1 }) as unknown],
    // Every own key counts (Reflect.ownKeys), a Symbol key and a non-enumerable one too.
    ['result with a Symbol key', { result: 1, [Symbol('k')]: 1 }],
    ['error with a Symbol key', { error: 'x', [Symbol('k')]: 1 }],
    [
      'result with a non-enumerable key',
      Object.defineProperty({ result: 1 }, 'k', { value: 1, enumerable: false }),
    ],
  ])('a run returning %s for one variant fails the whole sweep', (_name, bad) => {
    const run = (s: typeof strategy) =>
      (weight(s) === 60 && s.signals[0]!.left.length === 50 ? bad : { result: 1 }) as {
        result: number;
      };
    expect(() => refSweep(strategy, grid, valid, run)).toThrow(/reference sweep: variant \[1,1\]/);
  });

  it('an omitted totalReturn and a written true are two values (compared as written)', () => {
    // docs/analytics.md "Parameter sweep", Grid: the no-repeats check reads the field as written
    // (docs/indicators.md "Series" *Omitted*).
    const s = { signals: [{ left: { indicator: 'sma', ticker: 'X', length: 20 } }] };
    const v = refSweepVariants(s, [
      {
        paths: [['signals', 0, 'left']],
        values: [
          { indicator: 'sma', ticker: 'X', length: 20 },
          { indicator: 'sma', ticker: 'X', length: 20, totalReturn: true },
        ],
      },
    ]);
    expect(v).toHaveLength(2);
    expect('totalReturn' in (v[0]!.strategy as typeof s).signals[0]!.left).toBe(false);
  });

  // docs/analytics.md "Parameter sweep", Variants: grid paths are found on the text with the
  // parse's defaults written in wherever the text has that place but leaves the key out (today
  // tolerancePct 0 on a compare signal and on each ensemble member, costs {}, execution next_open,
  // signals []); a key written as null stays.
  describe('the parse defaults written into the base', () => {
    const member = (length: number) => ({
      left: { indicator: 'price', ticker: 'X' },
      op: '>',
      right: { indicator: 'sma', ticker: 'X', length },
    });
    const draft = () => ({
      signals: [
        { id: 'a', type: 'compare', ...member(50) },
        { id: 'e', type: 'ensemble', threshold: 0.5, members: [member(20), member(100)] },
        { id: 'n', type: 'not', of: 'a' },
      ],
      allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
    });

    it('a draft without tolerancePct sweeps it: 2 variants, the defaults written in each', () => {
      const base = draft();
      const v = refSweepVariants(base, [
        { paths: [['signals', 0, 'tolerancePct']], values: [0, 1] },
      ]);
      expect(v).toHaveLength(2);
      expect(v.map((x) => x.values)).toEqual([[0], [1]]);
      expect(v[1]!.strategy).toEqual({
        costs: {},
        execution: 'next_open',
        signals: [
          { id: 'a', type: 'compare', ...member(50), tolerancePct: 1 },
          {
            id: 'e',
            type: 'ensemble',
            threshold: 0.5,
            members: [
              { ...member(20), tolerancePct: 0 },
              { ...member(100), tolerancePct: 0 },
            ],
          },
          // A derived signal is no comparison: nothing is written.
          { id: 'n', type: 'not', of: 'a' },
        ],
        allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
      });
      expect(base).toEqual(draft()); // the caller's text is untouched
    });

    it('finds the defaulted places: a member tolerance, costs, execution, signals', () => {
      const v = refSweepVariants(draft(), [
        { paths: [['signals', 1, 'members', 1, 'tolerancePct']], values: [2] },
        { paths: [['costs']], values: [{ slippageBps: 5 }] },
        { paths: [['execution']], values: ['next_close'] },
      ]);
      expect(v).toHaveLength(1);
      const s = v[0]!.strategy as ReturnType<typeof draft> & Record<string, unknown>;
      expect(s.costs).toEqual({ slippageBps: 5 });
      expect(s.execution).toBe('next_close');
      expect(
        s.signals[1]!.members!.map((m) => (m as Record<string, unknown>).tolerancePct),
      ).toEqual([0, 2]);
      const none = { allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }] };
      const w = refSweepVariants(none, [{ paths: [['signals']], values: [[], [{ id: 'a' }]] }]);
      expect(w.map((x) => (x.strategy as { signals: unknown[] }).signals)).toEqual([
        [],
        [{ id: 'a' }],
      ]);
      // Still no default below a default written in: costs {} holds no slippageBps.
      expect(() =>
        refSweepVariants(none, [{ paths: [['costs', 'slippageBps']], values: [5] }]),
      ).toThrow(/not in the strategy/);
    });

    it('a key written as null stays (the parse refuses it), and so does any written value', () => {
      const base = {
        ...draft(),
        costs: null,
        execution: 'same_close',
        signals: [
          { id: 'a', type: 'compare', ...member(50), tolerancePct: null },
          { id: 'e', type: 'ensemble', threshold: 0.5, members: [member(20), null, 7] },
        ],
      };
      const v = refSweepVariants(base, [{ paths: [['signals', 0, 'tolerancePct']], values: [3] }]);
      const s = v[0]!.strategy as Record<string, unknown> & { signals: Record<string, unknown>[] };
      expect(s.costs).toBeNull();
      expect(s.execution).toBe('same_close');
      expect(s.signals[0]!.tolerancePct).toBe(3);
      // A member that is not an object is no place: left as written.
      expect(s.signals[1]!.members).toEqual([{ ...member(20), tolerancePct: 0 }, null, 7]);
      const kept = refSweepVariants(base, [{ paths: [['signals', 1, 'threshold']], values: [1] }]);
      expect((kept[0]!.strategy as typeof s).signals[0]!.tolerancePct).toBeNull();
      // A null key is in the text, so its path is found and set.
      expect(
        refSweepVariants(base, [{ paths: [['costs']], values: [{}] }])[0]!.strategy,
      ).toMatchObject({ costs: {} });
    });

    it('a text that does not parse: only the places it has get a default', () => {
      // `signals` not a list: no comparison is reached, and a path into it is not found.
      const odd = { signals: 'none', allocations: [] };
      expect(
        refSweepVariants(odd, [{ paths: [['allocations']], values: [[]] }])[0]!.strategy,
      ).toEqual({ signals: 'none', allocations: [], costs: {}, execution: 'next_open' });
      expect(() => refSweepVariants(odd, [{ paths: [['signals', 0]], values: [1] }])).toThrow(
        /not in the strategy/,
      );
      // A base that is not an object has no place at all.
      expect(() => refSweepVariants([1], [{ paths: [['costs']], values: [{}] }])).toThrow(
        /not in the strategy/,
      );
      expect(refSweepVariants([1], [{ paths: [[0]], values: [2] }])[0]!.strategy).toEqual([2]);
    });
  });

  it('refuses a path not in the strategy, an empty value list and repeats', () => {
    expect(() =>
      refSweepVariants(strategy, [{ paths: [['signals', 2, 'left']], values: [1] }]),
    ).toThrow();
    expect(() =>
      refSweepVariants(strategy, [{ paths: [['signals', '0', 'left']], values: [1] }]),
    ).toThrow();
    expect(() =>
      refSweepVariants(strategy, [{ paths: [['allocations', 0, 'wieght']], values: [1] }]),
    ).toThrow();
    expect(() =>
      refSweepVariants(strategy, [{ paths: [['allocations', 0, 'weight']], values: [] }]),
    ).toThrow();
    expect(() =>
      refSweepVariants(strategy, [{ paths: [['allocations', 0, 'weight']], values: [1, 2, 1] }]),
    ).toThrow();
  });
  it('neighbors: one step in one parameter, by parameter, previous before next', () => {
    expect(refNeighbors([3, 2], [1, 0])).toEqual([
      [0, 0],
      [2, 0],
      [1, 1],
    ]);
    expect(refNeighbors([3, 3, 1], [2, 1, 0])).toEqual([
      [1, 1, 0],
      [2, 0, 0],
      [2, 2, 0],
    ]);
  });
});

describe('reference crisis replays', () => {
  const strategy: RefEquitySample[] = [
    { date: '2020-02-18', equity: 100 },
    { date: '2020-02-20', equity: 110 },
    { date: '2020-03-01', equity: 88 },
    { date: '2020-03-10', equity: 99 },
    { date: '2020-03-24', equity: 120 },
  ];
  const benchmark: RefEquitySample[] = [
    { date: '2020-02-19', equity: 50 },
    { date: '2020-03-01', equity: 30 },
    { date: '2020-03-23', equity: 40 },
  ];
  const windows = JSON.parse(
    readFileSync(new URL('../../../templates/crises/us-equity.json', import.meta.url), 'utf8'),
  ) as RefCrisisWindow[];
  const covidOnly = windows.filter((w) => w.id === 'covid');
  /** Both series and the input in XYZ. */
  const replays = (a: RefEquitySample[], b: RefEquitySample[], w: RefCrisisWindow[]) =>
    refCrisisReplays({ currency: 'XYZ', strategy: cs(a), benchmark: cs(b), windows: w });

  it('from the last point <= start to the last <= end; covered needs points on both sides', () => {
    const r = value(replays(strategy, benchmark, windows));
    expect(r.windows.map((w) => w.id)).toEqual(['dotCom', 'financialCrisis', 'covid', 'rates2022']);
    expect(r.windows[2]!.source).toBe(windows[2]!.source);
    const covid = r.windows[2]!;
    // Strategy: 100, 110, 88, 99: 88/110 - 1 = -0.2; 99/100 - 1 = -0.01.
    close(value(covid.strategy).maxDrawdown, -0.2);
    close(value(covid.strategy).return, -0.01);
    // Benchmark: 50, 30, 40: -0.4 and -0.2.
    close(value(covid.benchmark).maxDrawdown, -0.4);
    close(value(covid.benchmark).return, -0.2);
    expect(covid.shallower).toBe(true);
    expect(reason(r.windows[0]!.strategy)).toBe('notCovered');
    expect(r.windows[0]!.shallower).toBeUndefined();
    expect([r.covered, r.shallower]).toEqual([1, 1]);
  });
  it('a tie is not shallower; an equity <= 0 in the window is equityNotPositive', () => {
    const same = value(replays(strategy, strategy, windows));
    expect(same.windows[2]!.shallower).toBe(false);
    // A series ending on the trough date is covered (a point dated >= end).
    const short = value(replays(benchmark, benchmark, windows));
    expect(short.windows[2]!.strategy.ok).toBe(true);
    // Nothing covered: the first window's reason, the strategy's before the benchmark's.
    const wiped = benchmark.map((p, i) => (i === 1 ? { ...p, equity: 0 } : p));
    const r = replays(strategy, wiped, covidOnly);
    expect(reason(r)).toBe('equityNotPositive');
    expect(reason(replays(strategy, wiped, windows))).toBe('notCovered');
    expect(reason(replays(strategy, benchmark, []))).toBe('notCovered');
  });
  it('one currency: another, malformed or missing throws; the same computes as before', () => {
    const bad: [string, unknown, unknown, unknown][] = [
      ['strategy in ABC', 'XYZ', cs(strategy, 'ABC'), cs(benchmark)],
      ['benchmark in ABC', 'XYZ', cs(strategy), cs(benchmark, 'ABC')],
      ['bare benchmark', 'XYZ', cs(strategy), benchmark],
      ['no currency', undefined, cs(strategy), cs(benchmark)],
      ['malformed currency', 'xyz', cs(strategy), cs(benchmark)],
    ];
    for (const [label, currency, a, b] of bad) {
      expect(
        () => refCrisisReplays({ currency, strategy: a, benchmark: b, windows } as never),
        label,
      ).toThrow();
    }
    const abc = refCrisisReplays({
      currency: 'ABC',
      strategy: cs(strategy, 'ABC'),
      benchmark: cs(benchmark, 'ABC'),
      windows,
    });
    expect(abc).toEqual(replays(strategy, benchmark, windows));
  });
  it('windows are required input: real dates, start before end, unique ids, a source', () => {
    const w = covidOnly[0]!;
    const bad: unknown[] = [
      undefined,
      [w, w],
      [{ ...w, end: w.start }],
      [{ ...w, start: '2020-02-30' }],
      [{ ...w, source: undefined }],
    ];
    for (const b of bad) {
      expect(() => replays(strategy, benchmark, b as RefCrisisWindow[])).toThrow();
    }
  });
});

describe('reference goal projection', () => {
  /** Bars whose close grows 0.1% a day; one 2-for-1 split day (raw close halves). */
  const growing = (count: number, start = '2024-01-01', splitAt = 100): RefBar[] => {
    const dates = dayList(start, count);
    const bars: RefBar[] = [];
    let close = 50;
    dates.forEach((date, i) => {
      let splitFactor = 1;
      if (i > 0) close *= 1.001;
      if (i === splitAt) {
        close /= 2;
        splitFactor = 2;
      }
      bars.push({ date, close, divCash: 0, splitFactor, closeIsSplitAdjusted: false });
    });
    return bars;
  };
  const history = { A: growing(300) }; // ends 2024-10-26; 299 sample days
  const h = history.A[299]!.date;
  const future = dayList('2024-10-27', 40); // .. 2024-12-05; month changes on 11-01 and 12-01
  const runA = (bars: Record<string, RefBar[]>) => {
    // Buy and hold A's total return, 1 at h.
    const list = bars.A!;
    const at = list.findIndex((b) => b.date === future[0]) - 1; // h, the last real bar
    const out: RefEquitySample[] = [{ date: list[at]!.date, equity: 1 }];
    for (let i = at + 1; i < list.length; i++) {
      const b = list[i]!;
      const p = list[i - 1]!;
      const k = b.closeIsSplitAdjusted ? 1 : b.splitFactor;
      out.push({
        date: b.date,
        equity: (out[out.length - 1]!.equity * (b.close + b.divCash) * k) / p.close,
      });
    }
    return out;
  };
  // Every sample day is +0.1% (the split day too), so every path is the same.
  let W = 1000;
  for (let i = 0; i < future.length; i++) {
    const before = i === 0 ? h : future[i - 1]!;
    W = W * 1.001 + (future[i]!.slice(0, 7) !== before.slice(0, 7) ? 100 : 0);
  }

  it('money: contributions on each new month, every path the same', () => {
    const r = value(
      refGoalProjection({
        rates: {},
        history: xyz(history),
        future,
        run: runA,
        initial: 1000,
        monthly: 100,
        goal: 1200,
        afterTax: false,
        currency: 'XYZ',
        paths: 20,
        seed: 7,
      }),
    );
    expect(W).toBeGreaterThan(1200);
    for (const q of Object.values(r.endValues)) close(q, W, 1e-12);
    expect([r.reached, r.probability]).toEqual([20, 1]);
    // p = 1: the Wilson interval is [1 / (1 + z^2 / P), 1].
    close(r.low, 1 / (1 + REF_WILSON_Z ** 2 / 20), 1e-14);
    expect(r.high).toBe(1);
    expect(r).toMatchObject({
      paths: 20,
      sampleDays: 299,
      sampleStart: '2024-01-02',
      sampleEnd: h,
      meanBlock: 20,
      seed: 7,
      currency: 'XYZ',
    });
    const miss = value(
      refGoalProjection({
        rates: {},
        history: xyz(history),
        future,
        run: runA,
        initial: 1000,
        monthly: 100,
        goal: W * 1.0001,
        afterTax: false,
        currency: 'XYZ',
        paths: 20,
        seed: 7,
      }),
    );
    expect([miss.reached, miss.low]).toEqual([0, 0]);
  });
  it('synthesized bars: relative to the previous close, split factor 1, no open without one', () => {
    let seen: RefBar[] = [];
    refGoalProjection({
      rates: {},
      history: xyz(history),
      future,
      run: (bars) => {
        seen = bars.A!;
        return runA(bars);
      },
      initial: 1,
      monthly: 0,
      goal: 1,
      afterTax: false,
      currency: 'XYZ',
      paths: 1,
      seed: 1,
    });
    expect(seen).toHaveLength(340);
    for (let i = 300; i < 340; i++) {
      close(seen[i]!.close / seen[i - 1]!.close, 1.001, 1e-13);
      expect(seen[i]).toMatchObject({
        date: future[i - 300],
        splitFactor: 1,
        divCash: 0,
        closeIsSplitAdjusted: false,
      });
      expect(seen[i]!.open).toBeUndefined();
    }
  });
  it('path p draws from stream p: the sampled days follow the bootstrap', () => {
    // Close returns alternate +2% / -1% on the history; a 5-day future.
    const dates = dayList('2023-01-01', 400);
    let c = 10;
    const bars: RefBar[] = dates.map((date, i) => {
      if (i > 0) c *= i % 2 === 1 ? 1.02 : 0.99;
      return {
        date,
        close: c,
        open: c * 0.995,
        divCash: 0,
        splitFactor: 1,
        closeIsSplitAdjusted: true,
      };
    });
    const h2 = dates[399]!;
    const fut = dayList(dayList(h2, 2)[1]!, 5);
    const runB = (b: Record<string, RefBar[]>) => {
      const list = b.B!;
      return [h2, ...fut].map((date) => ({
        date,
        equity: list.find((x) => x.date === date)!.close,
      }));
    };
    const r = value(
      refGoalProjection({
        rates: {},
        history: xyz({ B: bars }),
        future: fut,
        run: runB,
        initial: 100,
        monthly: 0,
        goal: 101,
        afterTax: false,
        currency: 'XYZ',
        paths: 3,
        seed: 99,
        meanBlock: 2,
      }),
    );
    const ends = [0, 1, 2].map((p) => {
      const idx = refStationaryBootstrap(new RefRandom(99, p), 399, 5, 2);
      let w = 100;
      for (const k of idx) w *= bars[k + 1]!.close / bars[k]!.close; // sample day k is date k + 1
      return w;
    });
    // The run is told the past day each future session was drawn from.
    const told: (readonly string[])[] = [];
    refGoalProjection({
      rates: {},
      history: xyz({ B: bars }),
      future: fut,
      run: (b, sampled) => {
        told.push(sampled);
        return runB(b);
      },
      initial: 100,
      monthly: 0,
      goal: 101,
      afterTax: false,
      currency: 'XYZ',
      paths: 3,
      seed: 99,
      meanBlock: 2,
    });
    expect(told).toEqual(
      [0, 1, 2].map((p) =>
        refStationaryBootstrap(new RefRandom(99, p), 399, 5, 2).map((k) => dates[k + 1]!),
      ),
    );
    const reached = ends.filter((w) => w >= 101).length;
    expect(r.reached).toBe(reached);
    close(r.endValues.p50, [...ends].sort((a, b) => a - b)[1]!, 1e-12);
    expect(Object.keys(r)).toEqual([
      'reached',
      'paths',
      'probability',
      'low',
      'high',
      'endValues',
      'sampleDays',
      'sampleStart',
      'sampleEnd',
      'meanBlock',
      'seed',
      'currency',
      'afterTax',
    ]);
    // Look-ahead guard: a run whose output up to h changes with the simulated future throws.
    const peeking = (b: Record<string, RefBar[]>) => {
      const out = runB(b);
      return [{ date: dates[398]!, equity: b.B![b.B!.length - 1]!.close }, ...out];
    };
    const base = {
      rates: {},
      history: xyz({ B: bars }),
      future: fut,
      initial: 100,
      monthly: 0,
      goal: 101,
      afterTax: false,
      currency: 'XYZ',
      paths: 3,
      seed: 99,
      meanBlock: 2,
    };
    expect(() => refGoalProjection({ ...base, run: peeking })).toThrow(/look-ahead/);
    // The same past on every path passes.
    const steady = (b: Record<string, RefBar[]>) => [{ date: dates[398]!, equity: 1 }, ...runB(b)];
    expect(refGoalProjection({ ...base, run: steady }).ok).toBe(true);

    // One-day look-ahead: the decision at h reads the bar of h + 1. With next-day execution the
    // equity at h is unchanged, so only the returned decision (or weights) shows it.
    const many = { ...base, paths: 20 };
    const upNext = (b: Record<string, RefBar[]>) => (b.B![400]!.close > b.B![399]!.close ? 1 : 0);
    const withDecision = (b: Record<string, RefBar[]>) =>
      runB(b).map((x) =>
        x.date === h2 ? { ...x, decision: { B: upNext(b), CASH_USD: 1 - upNext(b) } } : x,
      );
    expect(refGoalProjection({ ...many, run: runB }).ok).toBe(true); // equity alone misses it
    expect(() => refGoalProjection({ ...many, run: withDecision })).toThrow(/look-ahead/);
    const withWeights = (b: Record<string, RefBar[]>) =>
      runB(b).map((x) => (x.date === h2 ? { ...x, weights: { B: upNext(b) } } : x));
    expect(() => refGoalProjection({ ...many, run: withWeights })).toThrow(/look-ahead/);
    // A decision that reads only the past passes; absent on one path and present on another fails.
    const fixed = (b: Record<string, RefBar[]>) =>
      runB(b).map((x) => (x.date === h2 ? { ...x, decision: { B: 1 }, weights: { B: 1 } } : x));
    expect(refGoalProjection({ ...many, run: fixed }).ok).toBe(true);
    let calls = 0;
    const sometimes = (b: Record<string, RefBar[]>) => {
      calls++;
      return calls === 1 ? fixed(b) : runB(b);
    };
    expect(() => refGoalProjection({ ...many, run: sometimes })).toThrow(/look-ahead/);
  });
  it('sample days need the previous common date as every series previous bar', () => {
    const b = growing(300).filter((x) => x.date !== '2024-03-01');
    const r = value(
      refGoalProjection({
        rates: {},
        history: xyz({ A: history.A, B: b }),
        future,
        run: runA,
        initial: 1,
        monthly: 0,
        goal: 1,
        afterTax: false,
        currency: 'XYZ',
        paths: 1,
        seed: 1,
      }),
    );
    expect(r.sampleDays).toBe(297); // 2024-03-01 and 2024-03-02 drop out
    const from = value(
      refGoalProjection({
        rates: {},
        history: xyz(history),
        future,
        run: runA,
        initial: 1,
        monthly: 0,
        goal: 1,
        afterTax: false,
        currency: 'XYZ',
        paths: 1,
        seed: 1,
        sampleFrom: '2024-01-10',
      }),
    );
    expect([from.sampleDays, from.sampleStart]).toEqual([291, '2024-01-10']);
  });
  it('tooShort under 252 sample days; equityNotPositive at h; a wiped-out path is lost', () => {
    const base = {
      rates: {},
      future,
      initial: 1,
      monthly: 0,
      goal: 0.5,
      afterTax: false,
      currency: 'XYZ',
      paths: 2,
      seed: 1,
    };
    expect(
      reason(refGoalProjection({ ...base, history: xyz({ A: growing(252) }), run: runA })),
    ).toBe('tooShort');
    expect(
      value(refGoalProjection({ ...base, history: xyz({ A: growing(253) }), run: runA }))
        .sampleDays,
    ).toBe(252);
    const zeroAtH = (bars: Record<string, RefBar[]>) =>
      runA(bars).map((p, i) => (i === 0 ? { ...p, equity: 0 } : p));
    expect(reason(refGoalProjection({ ...base, history: xyz(history), run: zeroAtH }))).toBe(
      'equityNotPositive',
    );
    // Equity 0 on the 3rd future day, back up later: lost, W = 0, the goal 0.5 not reached.
    const wiped = (bars: Record<string, RefBar[]>) =>
      runA(bars).map((p, i) => (i === 3 ? { ...p, equity: 0 } : p));
    const r = value(refGoalProjection({ ...base, history: xyz(history), run: wiped }));
    expect([r.reached, r.endValues.p95]).toEqual([0, 0]);
  });
  it('a run dropping a past date on a later path is look-ahead too', () => {
    let calls = 0;
    const flaky = (bars: Record<string, RefBar[]>) => {
      calls++;
      const out = runA(bars);
      return calls === 1 ? [{ date: '2024-10-01', equity: 1 }, ...out] : out;
    };
    expect(() =>
      refGoalProjection({
        rates: {},
        history: xyz(history),
        future,
        run: flaky,
        initial: 1,
        monthly: 0,
        goal: 1,
        afterTax: false,
        currency: 'XYZ',
        paths: 2,
        seed: 1,
      }),
    ).toThrow(/look-ahead/);
  });
  it('equity <= 0 at h waits for every path: a later path missing a session still throws', () => {
    let calls = 0;
    const run = (bars: Record<string, RefBar[]>) => {
      calls++;
      const out = runA(bars).map((p, i) => (i === 0 ? { ...p, equity: 0 } : p));
      return calls === 1 ? out : out.slice(0, -1);
    };
    const base = {
      rates: {},
      history: xyz(history),
      future,
      initial: 1,
      monthly: 0,
      goal: 1,
      afterTax: false,
      currency: 'XYZ',
      seed: 1,
    };
    expect(() => refGoalProjection({ ...base, run, paths: 2 })).toThrow(/no equity/);
    // Every path complete: equityNotPositive.
    const complete = (bars: Record<string, RefBar[]>) =>
      runA(bars).map((p, i) => (i === 0 ? { ...p, equity: 0 } : p));
    expect(reason(refGoalProjection({ ...base, run: complete, paths: 2 }))).toBe(
      'equityNotPositive',
    );
  });
  it('the minimum sample is the larger of 252 and the horizon', () => {
    const base = {
      rates: {},
      initial: 1,
      monthly: 0,
      goal: 0.5,
      afterTax: false,
      currency: 'XYZ',
      paths: 1,
      seed: 1,
    };
    const hist = { A: growing(301) }; // 300 sample days, ends 2024-10-27
    const ok = dayList('2024-10-28', 300);
    const long = dayList('2024-10-28', 301);
    const run = (fut: string[]) => (bars: Record<string, RefBar[]>) =>
      [hist.A[300]!.date, ...fut].map((date) => ({
        date,
        equity: bars.A!.find((x) => x.date === date)!.close,
      }));
    expect(refGoalProjection({ ...base, history: xyz(hist), future: ok, run: run(ok) }).ok).toBe(
      true,
    );
    expect(
      reason(refGoalProjection({ ...base, history: xyz(hist), future: long, run: run(long) })),
    ).toBe('tooShort');
  });
  it('rates: unknown on any sample day is cashRateMissing before any path, whatever the seed', () => {
    let calls = 0;
    const counted = (bars: Record<string, RefBar[]>) => {
      calls++;
      return runA(bars);
    };
    const base = {
      rates: {},
      history: xyz(history),
      future,
      initial: 1,
      monthly: 0,
      goal: 1,
      afterTax: false,
      currency: 'XYZ',
      paths: 3,
    };
    const hole = history.A[40]!.date;
    const rates = { deposit: () => 0, cash: (d: string) => (d === hole ? undefined : 0.0002) };
    for (const seed of [0, 5, 77, 2 ** 32 - 1]) {
      expect(reason(refGoalProjection({ ...base, run: counted, rates, seed }))).toBe(
        'cashRateMissing',
      );
    }
    expect(calls).toBe(0);
    for (const x of [NaN, -Infinity]) {
      expect(
        reason(refGoalProjection({ ...base, run: runA, seed: 1, rates: { cash: () => x } })),
      ).toBe('cashRateMissing');
    }
    // Known on every sample day: a value. A hole before sampleFrom is never read.
    expect(refGoalProjection({ ...base, run: runA, seed: 1, rates: { cash: () => 0 } }).ok).toBe(
      true,
    );
    const longer = { A: growing(400, '2023-09-23') };
    const lateHole = longer.A[30]!.date;
    const late = { cash: (d: string) => (d === lateHole ? undefined : 0) };
    expect(
      reason(refGoalProjection({ ...base, history: xyz(longer), run: runA, seed: 1, rates: late })),
    ).toBe('cashRateMissing');
    expect(
      refGoalProjection({
        ...base,
        history: xyz(longer),
        run: runA,
        seed: 1,
        rates: late,
        sampleFrom: longer.A[31]!.date,
      }).ok,
    ).toBe(true);
    // Order: tooShort before cashRateMissing; cashRateMissing before equityNotPositive.
    expect(
      reason(
        refGoalProjection({
          ...base,
          history: xyz({ A: growing(252) }),
          run: runA,
          seed: 1,
          rates,
        }),
      ),
    ).toBe('tooShort');
    const zeroAtH = (bars: Record<string, RefBar[]>) =>
      runA(bars).map((p, i) => (i === 0 ? { ...p, equity: 0 } : p));
    expect(reason(refGoalProjection({ ...base, run: zeroAtH, seed: 1, rates }))).toBe(
      'cashRateMissing',
    );
  });
  it('an FX-shaped series missing a day: that day and the next are no sample days', () => {
    // An FX rate as a series: divCash 0, split factor 1, adjusted close.
    const fx = growing(300, '2024-01-01', -1)
      .map((b) => ({ ...b, closeIsSplitAdjusted: true }))
      .filter((_, i) => i !== 60);
    const seen: Record<string, RefBar[]>[] = [];
    const r = value(
      refGoalProjection({
        rates: {},
        history: xyz({ A: history.A, FX: fx }),
        future,
        run: (bars) => {
          seen.push(bars);
          return runA(bars);
        },
        initial: 1,
        monthly: 0,
        goal: 1,
        afterTax: true,
        currency: 'XYZ',
        paths: 2,
        seed: 3,
      }),
    );
    expect(r.sampleDays).toBe(297);
    expect(r.afterTax).toBe(true);
    for (const bars of seen) {
      for (const b of bars.FX!.slice(-future.length)) {
        expect([b.divCash, b.splitFactor, b.closeIsSplitAdjusted]).toEqual([0, 1, true]);
      }
    }
  });
  it('refuses malformed input', () => {
    const base = {
      rates: {},
      history: xyz(history),
      future,
      run: runA,
      initial: 1,
      monthly: 0,
      goal: 1,
      afterTax: false,
      currency: 'XYZ',
      paths: 1,
      seed: 1,
    };
    const bad: Partial<Parameters<typeof refGoalProjection>[0]>[] = [
      { history: xyz({ A: history.A, B: growing(299) }) }, // ends on another date
      { history: xyz({ A: history.A.map((x, i) => (i === 5 ? { ...x, close: 0 } : x)) }) },
      { history: xyz({ A: history.A.map((x, i) => (i === 5 ? { ...x, splitFactor: 0 } : x)) }) },
      { history: xyz({ A: history.A.map((x, i) => (i === 5 ? { ...x, open: NaN } : x)) }) },
      { future: [] },
      { future: [h] },
      { future: ['2024-11-02', '2024-11-01'] },
      { initial: -1 },
      { monthly: NaN },
      { goal: 0 },
      { seed: 2 ** 32 },
      { seed: -1 },
      { meanBlock: 0.5 },
      { paths: 0 },
      { sampleFrom: '2024-02-30' },
      { run: (bars) => runA(bars).slice(0, -1) },
      { run: (bars) => runA(bars).map((p, i) => (i === 2 ? { ...p, equity: Infinity } : p)) },
      { history: xyz({ A: history.A.map((x, i) => (i === 5 ? { ...x, divCash: -0.1 } : x)) }) },
      {
        history: xyz({
          A: history.A.map((x, i) =>
            i === 5 ? ({ ...x, closeIsSplitAdjusted: 'no' } as unknown as RefBar) : x,
          ),
        }),
      },
      { afterTax: undefined as unknown as boolean },
      { afterTax: 1 as unknown as boolean },
      { rates: { cash: 0 as unknown as () => number } },
      { rates: null as unknown as Record<string, () => number> },
      // A session missing from the run's output throws even with equity <= 0 at h.
      {
        run: (bars) =>
          runA(bars)
            .slice(0, -1)
            .map((p, i) => (i === 0 ? { ...p, equity: 0 } : p)),
      },
    ];
    for (const b of bad) expect(() => refGoalProjection({ ...base, ...b })).toThrow();
  });
  describe('rates, currency, FX, paths', () => {
    const base = {
      rates: {} as Record<string, (d: string) => number | undefined>,
      history: xyz(history),
      future,
      run: runA,
      initial: 1000,
      monthly: 0,
      goal: 1000,
      afterTax: false,
      currency: 'XYZ',
      paths: 3,
      seed: 5,
    };
    type Over = Partial<Parameters<typeof refGoalProjection>[0]>;
    const throws = (over: Over, message: string | RegExp) =>
      expect(() => refGoalProjection({ ...base, ...over })).toThrow(message);

    it('rates is required; {} gives a value and an empty rateValues', () => {
      throws({ rates: undefined as never }, 'rates');
      throws({ rates: null as never }, 'rates');
      const seen: unknown[] = [];
      const run = (bars: Record<string, RefBar[]>, _: readonly string[], rv: object) => {
        seen.push(rv);
        return runA(bars);
      };
      expect(refGoalProjection({ ...base, run }).ok).toBe(true);
      expect(seen).toEqual([{}, {}, {}]);
    });

    it("the run gets each rate's value for each drawn sample day", () => {
      const cash = (d: string) => Date.parse(d) / 1e15;
      const deposit = (d: string) => -Date.parse(d) / 1e16;
      const got: { sampled: readonly string[]; rv: Readonly<Record<string, readonly number[]>> }[] =
        [];
      const run = (
        bars: Record<string, RefBar[]>,
        sampled: readonly string[],
        rv: Readonly<Record<string, readonly number[]>>,
      ) => {
        got.push({ sampled, rv });
        return runA(bars);
      };
      value(refGoalProjection({ ...base, run, rates: { cash, deposit }, meanBlock: 3 }));
      expect(got).toHaveLength(3);
      for (const { sampled, rv } of got) {
        expect(Object.keys(rv).sort()).toEqual(['cash', 'deposit']);
        expect(rv.cash).toEqual(sampled.map(cash));
        expect(rv.deposit).toEqual(sampled.map(deposit));
        expect(sampled).toHaveLength(future.length);
      }
    });

    it('currency and paths', () => {
      for (const currency of [undefined, '', 'abc', 'AB', 'ABCD']) {
        throws({ currency: currency as never }, 'currency');
      }
      throws({ paths: 4294967297 }, 'paths');
      throws({ paths: 1.5 }, 'paths');
    });

    it('equity <= 0 at h is no value only after every path: a later look-ahead throws', () => {
      let calls = 0;
      const dead = (bars: Record<string, RefBar[]>) => runA(bars).map((p) => ({ ...p, equity: 0 }));
      const breaking = (bars: Record<string, RefBar[]>) => {
        calls++;
        const out = dead(bars);
        return calls === 2 ? out.map((p, i) => (i === 0 ? { ...p, equity: 0.5 } : p)) : out;
      };
      throws({ run: breaking }, /look-ahead/);
      expect(reason(refGoalProjection({ ...base, run: dead }))).toBe('equityNotPositive');
    });

    it('FX: a series in another currency needs its FX series; the rules on it', () => {
      const a = history.A;
      const fxBars = growing(300, '2024-01-01', -1).map((b) => ({
        ...b,
        closeIsSplitAdjusted: true,
      }));
      const usd = { A: { currency: 'USD', bars: a }, FX: { currency: 'XYZ', bars: fxBars } };
      const converted = value(refGoalProjection({ ...base, history: usd, fx: { USD: 'FX' } }));
      const plain = value(refGoalProjection({ ...base, history: xyz({ A: a, FX: fxBars }) }));
      expect(converted).toEqual(plain);
      const cases: [Over, string | RegExp][] = [
        [{ history: { A: { currency: 'usd', bars: a } } }, 'currency'],
        [{ history: { A: a as never } }, 'currency, bars'],
        [{ history: usd }, 'no fx series'],
        [{ history: usd, fx: { USD: 'FX', usd: 'FX' } }, 'currency'],
        [{ history: usd, fx: { USD: 'FX', XYZ: 'A' } }, 'base'],
        [{ history: usd, fx: { USD: 'NOPE' } }, 'not in history'],
        [
          { history: { ...usd, FX: { currency: 'USD', bars: fxBars } }, fx: { USD: 'FX' } },
          'not in the base',
        ],
        [
          { history: { ...usd, B: { currency: 'ABC', bars: a } }, fx: { USD: 'FX', ABC: 'FX' } },
          'named twice',
        ],
      ];
      for (const [over, message] of cases) throws(over, message);
      const broken = (f: (b: RefBar) => RefBar) => ({
        history: {
          ...usd,
          FX: { currency: 'XYZ', bars: fxBars.map((b, i) => (i === 7 ? f(b) : b)) },
        },
        fx: { USD: 'FX' },
      });
      throws(
        broken((b) => ({ ...b, divCash: 0.1 })),
        'dividend',
      );
      throws(
        broken((b) => ({ ...b, splitFactor: 2 })),
        'split',
      );
      throws(
        broken((b) => ({ ...b, closeIsSplitAdjusted: false })),
        'split-adjusted',
      );
    });

    it("FX moving: the run converting with each session's FX bar equals a pre-converted series", () => {
      // 301 dates; X in USD (close split-adjusted, a dividend every 40th bar), the FX rate in
      // XYZ per USD on another pattern, and X priced in XYZ (every amount times the FX close).
      const dates = dayList('2023-03-01', 301);
      let x = 80;
      let f = 1.3;
      const xd: RefBar[] = [];
      const fxBars: RefBar[] = [];
      dates.forEach((date, i) => {
        if (i > 0) {
          x *= 1 + 0.004 * Math.sin(i * 1.3) + 0.0003;
          f *= 1 + 0.005 * Math.cos(i * 0.9);
        }
        const divCash = i > 0 && i % 40 === 0 ? 0.4 : 0;
        xd.push({
          date,
          close: x,
          open: x * 0.998,
          divCash,
          splitFactor: 1,
          closeIsSplitAdjusted: true,
        });
        fxBars.push({ date, close: f, divCash: 0, splitFactor: 1, closeIsSplitAdjusted: true });
      });
      const conv: RefBar[] = xd.map((b, i) => {
        const r = fxBars[i]!.close;
        return { ...b, close: b.close * r, open: b.open! * r, divCash: b.divCash * r };
      });
      const hBar = fxBars[300]!;
      const later = dayList('2023-12-27', 30);
      // e_t = e_(t-1) (X_t close + X_t dividend) / X_(t-1) close x F_t / F_(t-1); `stale` uses
      // the FX close at h for every future session (what the FX rule forbids).
      const holdIn =
        (fxName?: string, stale = false) =>
        (bars: Record<string, RefBar[]>): RefEquitySample[] => {
          const b = bars.A!;
          const F = fxName === undefined ? undefined : bars[fxName]!;
          const rateAt = (i: number) => {
            if (F === undefined) return 1;
            expect(F[i]!.date).toBe(b[i]!.date);
            return stale && F[i]!.date > hBar.date ? hBar.close : F[i]!.close;
          };
          const out: RefEquitySample[] = [{ date: b[0]!.date, equity: 1 }];
          for (let i = 1; i < b.length; i++) {
            const step = (b[i]!.close + b[i]!.divCash) / b[i - 1]!.close;
            out.push({
              date: b[i]!.date,
              equity: out[i - 1]!.equity * step * (rateAt(i) / rateAt(i - 1)),
            });
          }
          return out;
        };
      const usd = { A: { currency: 'USD', bars: xd }, FX: { currency: 'XYZ', bars: fxBars } };
      const common = { ...base, future: later, paths: 150, seed: 11, monthly: 25, meanBlock: 4 };
      const converting = value(
        refGoalProjection({ ...common, history: usd, fx: { USD: 'FX' }, run: holdIn('FX') }),
      );
      const pre = value(refGoalProjection({ ...common, history: xyz({ A: conv }), run: holdIn() }));
      expect(converting.sampleDays).toBe(pre.sampleDays);
      for (const q of ['p5', 'p25', 'p50', 'p75', 'p95'] as const) {
        close(converting.endValues[q], pre.endValues[q], 1e-9);
      }
      const stale = value(
        refGoalProjection({ ...common, history: usd, fx: { USD: 'FX' }, run: holdIn('FX', true) }),
      );
      expect(Math.abs(stale.endValues.p50 - pre.endValues.p50)).toBeGreaterThan(
        1e-6 * pre.endValues.p50,
      );
      // fx: null is a caller error, even when every series is in the base.
      throws({ fx: null as never }, 'fx');
    });
  });

  it('Wilson: p = 0 gives [0, z^2/P / (1 + z^2/P)]; a middle value by hand', () => {
    const z2 = REF_WILSON_Z ** 2;
    const zero = refWilson(0, 100);
    expect(zero.low).toBe(0); // exact at the end, not left to rounding
    close(zero.high, z2 / 100 / (1 + z2 / 100), 1e-14);
    // 50 of 100: center 0.5; half = z / (1 + z^2/100) sqrt(0.0025 + z^2 / 40000).
    const mid = refWilson(50, 100);
    const half = (REF_WILSON_Z / (1 + z2 / 100)) * Math.sqrt(0.0025 + z2 / 40000);
    close(mid.low, 0.5 - half, 1e-14);
    close(mid.high, 0.5 + half, 1e-14);
  });
});

describe('reference near tie', () => {
  it('relative 1e-9; two zeros are tied', () => {
    expect(refNearTie(0, 0)).toBe(true);
    expect(refNearTie(1, 1 + 1e-10)).toBe(true);
    expect(refNearTie(1, 1 + 2e-9)).toBe(false);
    expect(refNearTie(0, 1e-300)).toBe(false);
  });
});
