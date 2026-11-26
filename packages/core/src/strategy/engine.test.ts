import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import {
  compareStep,
  evaluate,
  hasPercentOperand,
  pointsPairStep,
  pointsStep,
  signalLookbacks,
  signalTickers,
  splitAdjusted,
  whyUndecided,
} from './engine';
import { CURRENT_MODEL, LEGACY_MODEL } from './engine-model';
import { periodReturn, sma, volatility } from './indicators';
import { Strategy } from './schema';
import { parsePlainAgainstLevel } from './testkit';

const day = (i: number) => {
  const d = new Date(Date.UTC(2026, 0, 5) + i * 86_400_000);
  return d.toISOString().slice(0, 10);
};
const bars = (closes: number[], extra: (i: number) => Partial<RawBar> = () => ({})): RawBar[] =>
  closes.map((close, i) => ({
    date: day(i),
    close,
    closeIsSplitAdjusted: false,
    divCash: 0,
    splitFactor: 1,
    ...extra(i),
  }));

describe('indicators', () => {
  it('SMA over its own window, undefined during warm-up', () => {
    expect(sma([1, 2, 3, 4], 2)).toEqual([undefined, 1.5, 2.5, 3.5]);
  });

  it('volatility: sample standard deviation of daily returns, annualized, in percent', () => {
    // Expected values computed independently (Python statistics.stdev).
    const v = volatility([100, 101, 99, 102], 2);
    expect(v.slice(0, 2)).toEqual([undefined, undefined]);
    expect(v[2]).toBeCloseTo(33.452639804523486, 10);
    expect(v[3]).toBeCloseTo(56.242734796692, 10);
  });

  it('split-adjusts closes to the latest share basis', () => {
    expect(splitAdjusted(bars([100, 50, 51], (i) => ({ splitFactor: i === 1 ? 2 : 1 })))).toEqual([
      50, 50, 51,
    ]);
  });
});

const strategy = (s: unknown) => Strategy.parse(s);
/** Parsed, then run under the legacy model (relative bands everywhere). */
const legacy = (s: unknown) => ({ ...Strategy.parse(s), model: LEGACY_MODEL });
/** A plain price against a level (refused by the schema, C18 (a)): the band math on exact closes. */
const thresholdStrategy = (tolerancePct: number) =>
  parsePlainAgainstLevel({
    name: 't',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals: [
      {
        id: 'A',
        type: 'compare',
        left: { indicator: 'price', ticker: 'X' },
        op: '>',
        right: { threshold: 100 },
        tolerancePct,
      },
    ],
    allocations: [
      { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'X', weight: 100 }] },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  });

describe('evaluate', () => {
  it('applies the tolerance band: changes state only past the far bound', () => {
    const days = evaluate(thresholdStrategy(3), { X: bars([101, 98, 96.9, 102, 103.5, 99]) });
    expect(days.map((d) => d.signals.A)).toEqual([true, true, false, false, true, true]);
    expect(days.map((d) => d.allocation)).toEqual(['In', 'In', 'Out', 'Out', 'In', 'In']);
  });

  it('keeps the previous state on a near-tie and logs it', () => {
    const days = evaluate(thresholdStrategy(3), {
      X: bars([96, 103 * (1 + 5e-10), 103 * (1 + 2e-9)]),
    });
    expect(days.map((d) => d.signals.A)).toEqual([false, false, true]);
    expect(days.map((d) => d.ties)).toEqual([[], ['A'], []]);
  });

  it('a first-day tie with the reference is not true', () => {
    const days = evaluate(thresholdStrategy(0), { X: bars([100, 100, 100.5, 100]) });
    expect(days.map((d) => d.signals.A)).toEqual([false, false, true, true]);
  });

  it('runs the owner-style setup: ensemble trend AND low volatility, fallbacks, warm-up', () => {
    const s = strategy({
      name: 'Setup',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [
        {
          id: 'A',
          type: 'ensemble',
          members: [2, 3, 4].map((length) => ({
            left: { indicator: 'price', ticker: 'X', totalReturn: true },
            op: '>',
            right: { indicator: 'sma', ticker: 'X', length, totalReturn: true },
          })),
          threshold: 0.5,
        },
        {
          id: 'B',
          type: 'compare',
          left: { indicator: 'volatility', ticker: 'X', length: 2, totalReturn: false },
          op: '<',
          right: { threshold: 25 },
        },
      ],
      allocations: [
        { name: 'Risk on', when: { all: ['A', 'B'] }, holdings: [{ ticker: 'X3', weight: 100 }] },
        { name: 'Trend only', when: { all: ['A'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    // Steady small rises (low volatility), then a jump (high volatility), then a fall.
    const closes = [100, 100.1, 100.2, 100.3, 100.4, 103, 103.1, 95, 94];
    const days = evaluate(s, { X: bars(closes) });
    // SMA 4 needs 4 bars; volatility 2 needs 3: the first day is the 4th bar.
    expect(days[0]!.date).toBe(day(3));
    expect(days.map((d) => d.allocation)).toEqual([
      'Risk on', // 100.3: above all SMAs, quiet
      'Risk on',
      'Trend only', // 103: the jump makes volatility high
      'Trend only',
      'Cash', // 95: below every SMA
      'Cash',
    ]);
    expect(days[4]!.signals.A).toBe(0);
    expect(days[0]!.signals.A).toBe(1);
  });

  it('evaluates only dates every signal ticker has', () => {
    const s = strategy({
      name: 't',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: { indicator: 'price', ticker: 'X', totalReturn: false },
          op: '>',
          right: { indicator: 'price', ticker: 'Y', totalReturn: false },
        },
      ],
      allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
    });
    const y = bars([1, 1, 1]).filter((_, i) => i !== 1);
    expect(evaluate(s, { X: bars([2, 2, 2]), Y: y }).map((d) => d.date)).toEqual([day(0), day(2)]);
  });
});

// docs/indicators.md "Signals", compare: the band is reference +- |reference| x t/100 (decisions
// log 2026-11-01), symmetric and the right way up for a negative reference. The relative band of
// the legacy model on every comparison (a version stored before the freeze), so these run under
// LEGACY_MODEL; under the current model these percent comparisons have points bands (below).
describe('tolerance band on a negative reference', () => {
  // All-time drawdown of these closes: 0, -8, -10.5, -12, -10, -8.5, -10, -11.5.
  const closes = [100, 92, 89.5, 88, 90, 91.5, 90, 88.5];
  const withSignals = (signals: unknown[]) =>
    legacy({
      name: 't',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals,
      allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
    });
  const drawdown = { indicator: 'drawdown', ticker: 'X', totalReturn: false };
  const member = (op: string, tolerancePct: number) => ({
    left: drawdown,
    op,
    right: { threshold: -10 },
    tolerancePct,
  });

  it('drawdown against -10 with t = 10: true above -9, false below -11, unchanged between', () => {
    const s = withSignals([
      { id: 'up', type: 'compare', ...member('>', 10) },
      { id: 'down', type: 'compare', ...member('<', 10) },
    ]);
    const days = evaluate(s, { X: bars(closes) });
    // The inverted band (-11 as the upper bound) would flip on days 4 and 6 (-10).
    expect(days.map((d) => d.signals.up)).toEqual([
      true,
      true,
      true,
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(days.map((d) => d.signals.down)).toEqual([
      false,
      false,
      false,
      true,
      true,
      false,
      false,
      true,
    ]);
  });

  it('ensemble members use the same band', () => {
    const s = withSignals([
      { id: 'E', type: 'ensemble', threshold: 0.5, members: [member('>', 10), member('>', 0)] },
    ]);
    const days = evaluate(s, { X: bars(closes) });
    // Member 1 as above; member 2 (no band): -10.5 and -12 false; -9.999999999999998 (day 4,
    // 90 / 100 - 1) is a near-tie with -10 and keeps the state, as on day 6.
    expect(days.map((d) => d.signals.E)).toEqual([1, 1, 0.5, 0, 0, 1, 1, 0]);
  });

  it('a near-tie at either bound keeps the state', () => {
    const c = { op: '>' as const, tolerancePct: 10 };
    // Upper bound -9: within 1e-9 relative is a tie, beyond it the state follows.
    expect(compareStep(-9 + 9 * 5e-10, -10, c, false)).toEqual({ state: false, tie: true });
    expect(compareStep(-9 + 9 * 2e-9, -10, c, false)).toEqual({ state: true, tie: false });
    // Lower bound -11.
    expect(compareStep(-11 - 11 * 5e-10, -10, c, true)).toEqual({ state: true, tie: true });
    expect(compareStep(-11 - 11 * 2e-9, -10, c, true)).toEqual({ state: false, tie: false });
    // `<` mirrors it.
    const lt = { op: '<' as const, tolerancePct: 10 };
    expect(compareStep(-11 - 11 * 2e-9, -10, lt, false)).toEqual({ state: true, tie: false });
    expect(compareStep(-9 + 9 * 2e-9, -10, lt, true)).toEqual({ state: false, tie: false });
    expect(compareStep(-9.5, -10, lt, true)).toEqual({ state: true, tie: false });
    // A positive reference: 100 +- 10, as before.
    expect(compareStep(109, 100, c, false)).toEqual({ state: false, tie: false });
    expect(compareStep(110 * (1 + 2e-9), 100, c, false)).toEqual({ state: true, tie: false });
    expect(compareStep(91, 100, c, true)).toEqual({ state: true, tie: false });
  });

  it('the first valid day is a plain comparison, its tie the one with the reference', () => {
    const c = { op: '>' as const, tolerancePct: 10 };
    // 110 is on the upper bound (100 + 10) but clearly above the reference: true, not a tie.
    expect(compareStep(110, 100, c, undefined)).toEqual({ state: true, tie: false });
    // Exactly the reference: a tie, false.
    expect(compareStep(100, 100, c, undefined)).toEqual({ state: false, tie: true });
    expect(compareStep(100 * (1 + 5e-10), 100, c, undefined)).toEqual({ state: false, tie: true });
    // 90 is on the lower bound, below the reference: false, not a tie.
    expect(compareStep(90, 100, c, undefined)).toEqual({ state: false, tie: false });
    const lt = { op: '<' as const, tolerancePct: 10 };
    expect(compareStep(90, 100, lt, undefined)).toEqual({ state: true, tie: false });
    expect(compareStep(100, 100, lt, undefined)).toEqual({ state: false, tie: true });
  });

  it('a reference of 0 gives a band of no width; within 1e-9 absolute of 0 is a tie (C27)', () => {
    const c = { op: '>' as const, tolerancePct: 10 };
    // Within 1e-9 of the bound 0 (absolute): a tie, the previous state is kept.
    expect(compareStep(1e-12, 0, c, false)).toEqual({ state: false, tie: true });
    expect(compareStep(-1e-12, 0, c, true)).toEqual({ state: true, tie: true });
    expect(compareStep(1e-9, 0, c, false)).toEqual({ state: false, tie: true });
    expect(compareStep(-1e-9, 0, c, true)).toEqual({ state: true, tie: true });
    expect(compareStep(0, 0, c, true)).toEqual({ state: true, tie: true });
    expect(compareStep(0, 0, c, false)).toEqual({ state: false, tie: true });
    expect(compareStep(-0, 0, c, true)).toEqual({ state: true, tie: true });
    expect(compareStep(1e-9, -0, c, false)).toEqual({ state: false, tie: true });
    // Beyond it: the state changes.
    expect(compareStep(1.1e-9, 0, c, false)).toEqual({ state: true, tie: false });
    expect(compareStep(-1.1e-9, 0, c, true)).toEqual({ state: false, tie: false });
    // `<` mirrors it.
    const lt = { op: '<' as const, tolerancePct: 0 };
    expect(compareStep(-5e-10, 0, lt, false)).toEqual({ state: false, tie: true });
    expect(compareStep(-2e-9, 0, lt, false)).toEqual({ state: true, tie: false });
    // The first valid day: a tie with the reference 0 is false.
    expect(compareStep(5e-10, 0, c, undefined)).toEqual({ state: false, tie: true });
    expect(compareStep(-5e-10, 0, lt, undefined)).toEqual({ state: false, tie: true });
    expect(compareStep(2e-9, 0, c, undefined)).toEqual({ state: true, tie: false });
    // A bound other than 0 keeps the relative rule: 1e-12 from 1e-6 is no tie.
    expect(compareStep(1e-6 + 1e-12, 1e-6, { op: '>', tolerancePct: 0 }, false)).toEqual({
      state: true,
      tie: false,
    });
    // Through a strategy: one-day returns +1, -0.99, 0, -1, +0.5 against 0 with t = 10.
    const s = withSignals([
      {
        id: 'R',
        type: 'compare',
        left: { indicator: 'return', ticker: 'X', length: 1, totalReturn: false },
        op: '>',
        right: { threshold: 0 },
        tolerancePct: 10,
      },
    ]);
    const days = evaluate(s, { X: bars([100, 101, 100, 100, 99, 99.5]) });
    expect(days.map((d) => d.signals.R)).toEqual([true, false, false, false, true]);
    expect(days.map((d) => d.ties)).toEqual([[], [], ['R'], [], []]);
  });
});

// Points bands (requirements 05 "Tolerance semantics", 06 "Near-ties"; docs/indicators.md
// "Signals", compare): under the current model, a comparison with a return, volatility or
// drawdown on either side has a band of t percentage points on d = left - right.
describe('points bands', () => {
  const withSignals = (signals: unknown[], model = CURRENT_MODEL) => ({
    ...strategy({
      name: 't',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals,
      allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
    }),
    model,
  });
  const dd = { indicator: 'drawdown', ticker: 'X', totalReturn: false };
  const ret = (length: number) => ({
    indicator: 'return',
    ticker: 'X',
    length,
    totalReturn: false,
  });
  const states = (s: ReturnType<typeof withSignals>, closes: number[], id = 'k') =>
    evaluate(s, { X: bars(closes) }).map((d) => d.signals[id]);
  // All-time drawdowns (peak 100): 0, -15, -21, -23, -20, -19, -17, -21, -22.5.
  const closes = [100, 85, 79, 77, 80, 81, 83, 79, 77.5];
  const ddAbove20 = [
    { id: 'k', type: 'compare', left: dd, op: '>', right: { threshold: -20 }, tolerancePct: 2 },
  ];

  it('the current model has points bands, the legacy one relative; only percent operands', () => {
    expect(CURRENT_MODEL.bands).toBe('points');
    expect(LEGACY_MODEL.bands).toBe('relative');
    const level = { threshold: 5 };
    const price = { indicator: 'price', ticker: 'X' } as const;
    for (const indicator of ['return', 'volatility', 'drawdown'] as const) {
      const o = { indicator, ticker: 'X', length: 5 } as never;
      expect(hasPercentOperand({ left: o, right: level })).toBe(true);
      expect(hasPercentOperand({ left: level, right: o })).toBe(true);
    }
    expect(hasPercentOperand({ left: price, right: level })).toBe(false);
    expect(
      hasPercentOperand({ left: price, right: { ...price, indicator: 'sma', length: 5 } as never }),
    ).toBe(false);
  });

  it('drawdown > -20 with t 2: true above -18, false below -22, kept between', () => {
    expect(states(withSignals(ddAbove20), closes)).toEqual([
      true, // first day: plain, 0 > -20
      true, // -15: d 5 > 2
      true, // -21: d -1, kept
      false, // -23: d -3 < -2
      false, // -20: kept
      false, // -19: kept
      true, // -17: d 3 > 2
      true, // -21: kept
      false, // -22.5: d -2.5 < -2
    ]);
  });

  it('the legacy model keeps relative bands for the same strategy (-20 +- 0.4)', () => {
    expect(states(withSignals(ddAbove20, LEGACY_MODEL), closes)).toEqual([
      true,
      true,
      false, // -21 is below -20.4
      false,
      false,
      true, // -19 is above -19.6
      true,
      false,
      false,
    ]);
  });

  it('the level on the left: -20 < drawdown with t 2 reads the same', () => {
    const s = withSignals([
      { id: 'k', type: 'compare', left: { threshold: -20 }, op: '<', right: dd, tolerancePct: 2 },
    ]);
    expect(states(s, closes)).toEqual(states(withSignals(ddAbove20), closes));
    expect(states(s, closes)).toEqual([true, true, true, false, false, false, true, true, false]);
  });

  // ref is the level whichever side holds it (requirements 05 "Tolerance semantics": a level on
  // the left is read as the mirror), so the tie room is the same in both spellings.
  it('both spellings tie alike: return > 0 and 0 < return, t 0, r about -5e-10', () => {
    // Day 1: return(1) 1, true. Day 2: return(1) about -5e-10 (percent): within C27's 1e-9 of
    // the level 0, so a tie that keeps true (read with ref = the return, `0 < return` would have
    // no room and turn false).
    const c = [100, 101, 101 * (1 - 5e-12)];
    const r = periodReturn(c, 1)[2]!;
    expect(Math.abs(r)).toBeLessThan(1e-9);
    expect(r).toBeLessThan(0);
    const level = { threshold: 0 };
    for (const [left, op, right] of [
      [ret(1), '>', level],
      [level, '<', ret(1)],
    ] as const) {
      const days = evaluate(withSignals([{ id: 'k', type: 'compare', left, op, right }]), {
        X: bars(c),
      });
      expect(days.map((d) => d.signals.k)).toEqual([true, true]);
      expect(days.map((d) => d.ties)).toEqual([[], ['k']]);
    }
  });

  it('both spellings tie alike: drawdown < -20 and -20 > drawdown, t 5, D = -15 + 1.8e-8', () => {
    // The upper edge -15, the tie room 1e-9 x max(5, 20) = 2e-8 with ref the level -20 (with ref
    // the drawdown it would be 1.5e-8, and 1.8e-8 would flip the state).
    for (const [close, want, tie] of [
      [85 + 1.8e-8, true, ['k']],
      [85 + 2.5e-8, false, []],
    ] as const) {
      const c = [100, 70, close];
      for (const [left, op, right] of [
        [dd, '<', { threshold: -20 }],
        [{ threshold: -20 }, '>', dd],
      ] as const) {
        const s = withSignals([{ id: 'k', type: 'compare', left, op, right, tolerancePct: 5 }]);
        const days = evaluate(s, { X: bars(c) });
        // First day 0: false; -30: true; then the tie (kept true) or a clear crossing (false).
        expect(days.map((d) => d.signals.k)).toEqual([false, true, want]);
        expect(days.map((d) => d.ties)).toEqual([[], [], tie]);
      }
    }
  });

  it('an edge of exactly 0: return > -0.5, t 0.5, r 7e-10 from false is a tie (room 1e-9)', () => {
    const c = { op: '>' as const, tolerancePct: 0.5 };
    // The upper edge -0.5 + 0.5 is 0, so the room is at least 1e-9 (1e-9 x 0.5 alone would not
    // hold 7e-10).
    expect(pointsStep(7e-10, -0.5, c, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(1.1e-9, -0.5, c, false)).toEqual({ state: true, tie: false });
    // The lower edge of `volatility < 0.5`, t 0.5, is 0 too.
    const lt = { op: '<' as const, tolerancePct: 0.5 };
    expect(pointsStep(-7e-10, 0.5, lt, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(-1.1e-9, 0.5, lt, false)).toEqual({ state: true, tie: false });
    // A non-zero edge keeps 1e-9 x max(t, |ref|): edge 0.5 (ref 0, t 0.5), room 5e-10.
    expect(pointsStep(0.5 + 7e-10, 0, c, false)).toEqual({ state: true, tie: false });
    // Through a strategy, with the level on either side.
    for (const [left, op, right] of [
      [ret(1), '>', { threshold: -0.5 }],
      [{ threshold: -0.5 }, '<', ret(1)],
    ] as const) {
      const s = withSignals([{ id: 'k', type: 'compare', left, op, right, tolerancePct: 0.5 }]);
      // Day 1: return -10, false. Day 2: return about 7e-10 (d - t about 7e-10): a tie at the
      // edge 0, kept false.
      const days = evaluate(s, { X: bars([100, 90, 90 * (1 + 7e-12)]) });
      expect(days.map((d) => d.signals.k)).toEqual([false, false]);
      expect(days.map((d) => d.ties)).toEqual([[], ['k']]);
    }
  });

  // Requirements 05 "Tolerance semantics": between two indicators the room is 1e-9 x max(t,
  // |left|, |right|), at least 1e-9 when an edge read from either side is exactly 0, so a swap
  // of the sides never changes a tie.
  it('between two indicators a swap never changes a tie: D_B 0, D_A -1e-14, t 0', () => {
    const gt = { op: '>' as const, tolerancePct: 0 };
    const lt = { op: '<' as const, tolerancePct: 0 };
    // drawdown(A) > drawdown(B) and drawdown(B) < drawdown(A): both a tie, the state kept.
    expect(pointsPairStep(-1e-14, 0, gt, true)).toEqual({ state: true, tie: true });
    expect(pointsPairStep(0, -1e-14, lt, true)).toEqual({ state: true, tie: true });
    expect(pointsPairStep(-1e-14, 0, gt, undefined)).toEqual({ state: false, tie: true });
    expect(pointsPairStep(0, -1e-14, lt, undefined)).toEqual({ state: false, tie: true });
    // Read against the right side alone (the level rule), the swapped spelling would not tie.
    expect(pointsStep(0, -1e-14, lt, true)).toEqual({ state: false, tie: false });
    // With t 2 the upper edge read from the left, left - t, is 0 on the swapped side too.
    const gt2 = { op: '>' as const, tolerancePct: 2 };
    const lt2 = { op: '<' as const, tolerancePct: 2 };
    expect(pointsPairStep(-1e-14, -2, gt2, false)).toEqual({ state: false, tie: true });
    expect(pointsPairStep(-2, -1e-14, lt2, false)).toEqual({ state: false, tie: true });
    // The room scales with the larger side, the left one too: t 50, left -60 - 5.5e-8, right
    // -10, |d + t| 5.5e-8 within 1e-9 x 60 (not within 1e-9 x max(t, |right|), 5e-8).
    const gt50 = { op: '>' as const, tolerancePct: 50 };
    const lt50 = { op: '<' as const, tolerancePct: 50 };
    expect(pointsPairStep(-60 - 5.5e-8, -10, gt50, true)).toEqual({ state: true, tie: true });
    expect(pointsPairStep(-10, -60 - 5.5e-8, lt50, true)).toEqual({ state: true, tie: true });
    expect(pointsPairStep(-60 - 7e-8, -10, gt50, true)).toEqual({ state: false, tie: false });
    // Through a strategy, both spellings: A's total-return drawdown is -100 x 2^-53 on day 3,
    // B's 0.
    const a = { indicator: 'drawdown', ticker: 'X', totalReturn: true };
    const b = { indicator: 'drawdown', ticker: 'Y', totalReturn: false };
    for (const [left, op, right] of [
      [a, '>', b],
      [b, '<', a],
    ] as const) {
      const s = withSignals([{ id: 'k', type: 'compare', left, op, right, tolerancePct: 0 }]);
      const days = evaluate(s, { X: bars([1, 1, 1 - 2 ** -53]), Y: bars([1, 0.9, 1]) });
      expect(days.map((d) => d.signals.k)).toEqual([false, true, true]);
      expect(days.map((d) => d.ties)).toEqual([['k'], [], ['k']]);
    }
  });

  // Requirements 05 "Tolerance semantics": under points a relative band with a fixed level takes
  // the level as ref (a level on the left read as the mirror); under relative ref stays the right.
  it('a relative band with the level on the left: ref the level under points only', () => {
    const tr = { indicator: 'price', ticker: 'X', totalReturn: true };
    const spell = (left: unknown, op: string, right: unknown, model = CURRENT_MODEL) =>
      withSignals([{ id: 'k', type: 'compare', left, op, right, tolerancePct: 10 }], model);
    // The total-return index 1, 1.105, 1, 0.895; ref 1 gives the band 0.9 to 1.1.
    const closes = [100, 110.5, 100, 89.5];
    const asRef = [false, true, true, false];
    expect(states(spell(tr, '>', { threshold: 1 }), closes)).toEqual(asRef);
    expect(states(spell({ threshold: 1 }, '<', tr), closes)).toEqual(asRef);
    expect(states(spell(tr, '>', { threshold: 1 }, LEGACY_MODEL), closes)).toEqual(asRef);
    // Under relative, `1 < price` keeps ref the price: 1 against 1.105 x (1 +- 0.1) is inside
    // the band, so it stays false.
    expect(states(spell({ threshold: 1 }, '<', tr, LEGACY_MODEL), closes)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it('volatility < 25 with t 1: true below 24, false above 26, kept between', () => {
    // A 2-day volatility is |r1 - r2| / sqrt(2) x sqrt(252) x 100, so each day's step in the
    // return sets it: 23.5, 26.5, 24.5, 25.5, 23.5.
    const k = Math.SQRT2 / (Math.sqrt(252) * 100);
    const r = [0];
    for (const [sign, v] of [
      [1, 23.5],
      [-1, 26.5],
      [1, 24.5],
      [-1, 25.5],
      [1, 23.5],
    ] as const) {
      r.push(r.at(-1)! + sign * k * v);
    }
    const c = [100];
    for (const x of r) c.push(c.at(-1)! * (1 + x));
    volatility(c, 2)
      .slice(2)
      .forEach((v, i) => expect(v).toBeCloseTo([23.5, 26.5, 24.5, 25.5, 23.5][i]!, 9));
    const vol = { indicator: 'volatility', ticker: 'X', length: 2, totalReturn: false };
    const signal = [
      { id: 'k', type: 'compare', left: vol, op: '<', right: { threshold: 25 }, tolerancePct: 1 },
    ];
    // 23.5 (first day true), 26.5 (d 1.5: false), 24.5 (d -0.5: kept), 25.5 (kept), 23.5 (true).
    expect(states(withSignals(signal), c)).toEqual([true, false, false, false, true]);
    // Relative (legacy), 25 +- 0.25: 24.5 is below it.
    expect(states(withSignals(signal, LEGACY_MODEL), c)).toEqual([true, false, true, false, true]);
    // The step itself, `<` mirrored.
    const lt = { op: '<' as const, tolerancePct: 1 };
    expect(pointsStep(23.9, 25, lt, false)).toEqual({ state: true, tie: false });
    expect(pointsStep(24.5, 25, lt, false)).toEqual({ state: false, tie: false });
    expect(pointsStep(25.5, 25, lt, true)).toEqual({ state: true, tie: false });
    expect(pointsStep(26.1, 25, lt, true)).toEqual({ state: false, tie: false });
  });

  it('a return against a return: d is left - right, in points', () => {
    const c = { op: '>' as const, tolerancePct: 1.5 };
    expect(pointsStep(3, 1, c, false)).toEqual({ state: true, tie: false });
    expect(pointsStep(0, 1, c, true)).toEqual({ state: true, tie: false });
    expect(pointsStep(-1, 1, c, true)).toEqual({ state: false, tie: false });
    // Through a strategy: X's 1-day return against Y's.
    const grow = (returns: number[]) => {
      const out = [100];
      for (const r of returns) out.push(out.at(-1)! * (1 + r / 100));
      return out;
    };
    const s = withSignals([
      {
        id: 'k',
        type: 'compare',
        left: ret(1),
        op: '>',
        right: { ...ret(1), ticker: 'Y' },
        tolerancePct: 1.5,
      },
    ]);
    const days = evaluate(s, { X: bars(grow([3, 1, -1, 2, 4])), Y: bars(grow([1, 1, 1, 1, 1])) });
    // d: 2 (first day: plain, true), 0 (kept), -2 (false), 1 (kept), 3 (true).
    expect(days.map((d) => d.signals.k)).toEqual([true, true, false, false, true]);
    // Relative (legacy) on the same strategy: Y's return 1 +- 0.015, so d 0 (X 1) is a tie and
    // X 2 against 1 is true.
    const legacyDays = evaluate(
      { ...s, model: LEGACY_MODEL },
      { X: bars(grow([3, 1, -1, 2, 4])), Y: bars(grow([1, 1, 1, 1, 1])) },
    );
    expect(legacyDays.map((d) => d.signals.k)).toEqual([true, true, false, true, true]);
  });

  it('drawdown > -3 with t 3: never true again once false; d = t is a tie', () => {
    const s = withSignals([
      { id: 'k', type: 'compare', left: dd, op: '>', right: { threshold: -3 }, tolerancePct: 3 },
    ]);
    // Drawdowns 0 (first day true), -1 (kept), -7 (false), 0 (d 3 = t: a tie, kept), 0 (kept).
    const days = evaluate(s, { X: bars([100, 99, 93, 100, 101]) });
    expect(days.map((d) => d.signals.k)).toEqual([true, true, false, false, false]);
    expect(days.map((d) => d.ties)).toEqual([[], [], [], ['k'], ['k']]);
  });

  it('t 0, reference 5, value 5 + 4e-9 keeps the state under both band modes', () => {
    const c = { op: '>' as const, tolerancePct: 0 };
    expect(pointsStep(5 + 4e-9, 5, c, false)).toEqual({ state: false, tie: true });
    expect(compareStep(5 + 4e-9, 5, c, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(5 + 6e-9, 5, c, false)).toEqual({ state: true, tie: false });
    // t 0 and a reference of 0: C27's absolute rule, 1e-9.
    expect(pointsStep(1e-9, 0, c, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(1.1e-9, 0, c, false)).toEqual({ state: true, tie: false });
    expect(pointsStep(-1e-9, -0, c, true)).toEqual({ state: true, tie: true });
    // A tolerance against a reference of 0: the room is 1e-9 x t, at either edge.
    const t2 = { op: '>' as const, tolerancePct: 2 };
    expect(pointsStep(2 + 1.5e-9, 0, t2, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(2 + 3e-9, 0, t2, false)).toEqual({ state: true, tie: false });
    expect(pointsStep(-2 - 3e-9, 0, t2, true)).toEqual({ state: false, tie: false });
  });

  it('a near-tie at a non-zero edge: within 1e-9 x max(t, |ref|), not 1e-9 x t', () => {
    const c = { op: '>' as const, tolerancePct: 2 };
    // Upper edge -18 (d = 2): room 1e-9 x 20 = 2e-8.
    expect(pointsStep(-18 + 1e-8, -20, c, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(-18 + 3e-8, -20, c, false)).toEqual({ state: true, tie: false });
    // Lower edge -22 (d = -2).
    expect(pointsStep(-22 - 1e-8, -20, c, true)).toEqual({ state: true, tie: true });
    expect(pointsStep(-22 - 3e-8, -20, c, true)).toEqual({ state: false, tie: false });
    // `<` mirrors it.
    const lt = { op: '<' as const, tolerancePct: 2 };
    expect(pointsStep(-22 - 1e-8, -20, lt, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(-22 - 3e-8, -20, lt, false)).toEqual({ state: true, tie: false });
    expect(pointsStep(-18 + 3e-8, -20, lt, true)).toEqual({ state: false, tie: false });
    // A large t against a small reference: the room is 1e-9 x t.
    const t50 = { op: '>' as const, tolerancePct: 50 };
    expect(pointsStep(51 + 4e-8, 1, t50, false)).toEqual({ state: false, tie: true });
    expect(pointsStep(51 + 6e-8, 1, t50, false)).toEqual({ state: true, tie: false });
  });

  it('the first valid day is a plain comparison, a tie with the reference false', () => {
    const c = { op: '>' as const, tolerancePct: 2 };
    expect(pointsStep(-19, -20, c, undefined)).toEqual({ state: true, tie: false });
    expect(pointsStep(-21, -20, c, undefined)).toEqual({ state: false, tie: false });
    expect(pointsStep(-20 + 1e-8, -20, c, undefined)).toEqual({ state: false, tie: true });
    expect(pointsStep(-20 + 3e-8, -20, c, undefined)).toEqual({ state: true, tie: false });
    expect(pointsStep(5e-10, 0, c, undefined)).toEqual({ state: false, tie: true });
    const lt = { op: '<' as const, tolerancePct: 2 };
    expect(pointsStep(-21, -20, lt, undefined)).toEqual({ state: true, tie: false });
    expect(pointsStep(-20, -20, lt, undefined)).toEqual({ state: false, tie: true });
  });

  it('the float trap: return(5) = 0 against return(20) = -1 with t 1 is a tie, not a flip', () => {
    const c = Array.from({ length: 22 }, () => 100);
    c[0] = 90;
    c[15] = 100;
    c[20] = 95;
    c[16] = 99;
    c[21] = 99;
    const s = withSignals([
      { id: 'k', type: 'compare', left: ret(5), op: '>', right: ret(20), tolerancePct: 1 },
    ]);
    // Day 20: return(5) -5 against return(20) about 5.6: false. Day 21: 0 against 99 / 100 - 1 as
    // a percent, -1 with float noise, so d is 1 up to rounding: a tie, kept false.
    const days = evaluate(s, { X: bars(c) });
    expect(days.map((d) => d.signals.k)).toEqual([false, false]);
    expect(days.map((d) => d.ties)).toEqual([[], ['k']]);
    const r5 = periodReturn(c, 5)[21]!;
    const r20 = periodReturn(c, 20)[21]!;
    expect(r5).toBe(0);
    // In float64 d is above t, and the edge as a sum (r20 + t) is below r5: either would flip.
    expect(r5 - r20).toBeGreaterThan(1);
    expect(r5).toBeGreaterThan(r20 + 1);
  });
});

describe('Strategy schema', () => {
  const base = {
    name: 't',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
    evaluation: { frequency: 'daily' },
  };

  it('requires an unconditional last allocation, known signals and weights adding to 100', () => {
    expect(() =>
      Strategy.parse({
        ...base,
        allocations: [
          { name: 'a', when: { all: ['A'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        ],
      }),
    ).toThrow(/unconditional fallback/);
    expect(() =>
      Strategy.parse({
        ...base,
        allocations: [
          { name: 'a', when: { all: ['Z'] }, holdings: [{ ticker: 'X', weight: 100 }] },
          { name: 'b', holdings: [{ ticker: 'X', weight: 100 }] },
        ],
      }),
    ).toThrow(/unknown signal/);
    expect(() =>
      Strategy.parse({
        ...base,
        allocations: [{ name: 'a', holdings: [{ ticker: 'X', weight: 60 }] }],
      }),
    ).toThrow(/add up to 100/);
    const twice = Strategy.safeParse({
      ...base,
      allocations: [
        {
          name: 'a',
          holdings: [
            { ticker: 'X', weight: 50 },
            { ticker: 'X', weight: 50 },
          ],
        },
      ],
    });
    expect(twice.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      [
        'allocations.0.holdings',
        '"X" is listed twice; list each ticker once with its total weight',
      ],
    ]);
    // The safe state too, reported at its own path.
    const safe = Strategy.safeParse({
      ...base,
      safeState: {
        holdings: [
          { ticker: 'Y', weight: 30 },
          { ticker: 'X', weight: 40 },
          { ticker: 'Y', weight: 30 },
        ],
      },
      allocations: [{ name: 'a', holdings: [{ ticker: 'X', weight: 100 }] }],
    });
    expect(safe.success).toBe(false);
    expect(safe.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['safeState.holdings', '"Y" is listed twice; list each ticker once with its total weight'],
    ]);
  });

  it('defaults to next-day execution', () => {
    const s = Strategy.parse({
      ...base,
      allocations: [{ name: 'a', holdings: [{ ticker: 'X', weight: 100 }] }],
    });
    expect(s.execution).toBe('next_open');
  });
});

// Derived and aggregate signals (requirements 05 "Signals"; docs/indicators.md "Signals"): they
// read the other signals' states on the same date, keep no state of their own, and are defined
// when every signal they read is.
describe('evaluate: not, and, or', () => {
  // `up`: X above 100 (band 3%, stateful); `fast`: X above its 2-day SMA (from day 1).
  const up = {
    id: 'up',
    type: 'compare',
    left: { indicator: 'price', ticker: 'X' },
    op: '>',
    right: { threshold: 100 },
    tolerancePct: 3,
  };
  const fast = {
    id: 'fast',
    type: 'compare',
    left: { indicator: 'price', ticker: 'X' },
    op: '>',
    right: { indicator: 'sma', ticker: 'X', length: 2 },
  };
  const derived = [
    { id: 'down', type: 'not', of: 'up' },
    { id: 'both', type: 'and', of: ['up', 'fast'] },
    { id: 'either', type: 'or', of: ['down', 'fast'] },
    { id: 'neither', type: 'not', of: 'either' },
  ];
  const make = (signals: unknown[]) =>
    parsePlainAgainstLevel({
      name: 't',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals,
      allocations: [
        { name: 'Both', when: { all: ['both'] }, holdings: [{ ticker: 'X3', weight: 100 }] },
        { name: 'Neither', when: { all: ['neither'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        { name: 'Else', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
  // up (band 97..103): T T F F T T; fast (above the 2-day SMA, from day 1): - F F T T F
  const closes = [101, 98, 96.9, 102, 103.5, 99];
  const input = { X: bars(closes) };

  it("reads the inputs' states on the same date (the band applied by the input)", () => {
    const days = evaluate(make([up, fast, ...derived]), input);
    // `fast` has no value on day 0, so nothing is decided that day.
    expect(days.map((d) => d.date)).toEqual([1, 2, 3, 4, 5].map(day));
    expect(days.map((d) => d.signals)).toEqual([
      { up: true, fast: false, down: false, both: false, either: false, neither: true },
      { up: false, fast: false, down: true, both: false, either: true, neither: false },
      { up: false, fast: true, down: true, both: false, either: true, neither: false },
      { up: true, fast: true, down: false, both: true, either: true, neither: false },
      { up: true, fast: false, down: false, both: false, either: false, neither: true },
    ]);
    expect(days.map((d) => d.allocation)).toEqual(['Neither', 'Else', 'Else', 'Both', 'Neither']);
    // No ties of their own (none here at all).
    expect(days.every((d) => d.ties.length === 0)).toBe(true);
  });

  it('the order in the file does not matter', () => {
    const base = evaluate(make([up, fast, ...derived]), input);
    const orders = [
      [...[...derived].reverse(), fast, up],
      [derived[3], up, derived[2], fast, derived[0], derived[1]],
      [derived[2], derived[3], derived[1], derived[0], up, fast],
    ];
    for (const signals of orders) {
      const days = evaluate(make(signals), input);
      expect(days.map((d) => [d.date, d.signals, d.allocation])).toEqual(
        base.map((d) => [d.date, d.signals, d.allocation]),
      );
    }
  });

  it("reads an ensemble's state (its share against its threshold), not its share", () => {
    const ens = {
      id: 'trend',
      type: 'ensemble',
      members: [2, 3].map((length) => ({
        left: { indicator: 'price', ticker: 'X' },
        op: '>',
        right: { indicator: 'sma', ticker: 'X', length },
      })),
      threshold: 0.5,
    };
    const days = evaluate(
      make([ens, { id: 'flat', type: 'not', of: 'trend' }, up, fast, ...derived]),
      {
        X: bars([100, 101, 102, 101.9, 90]),
      },
    );
    // Day 3: 101.9 above SMA 2 (101.95)? no; above SMA 3 (101.63)? yes: share 0.5, true.
    expect(days.map((d) => [d.signals.trend, d.signals.flat])).toEqual([
      [1, false],
      [0.5, false],
      [0, true],
    ]);
  });

  it('tickers, lookbacks and the reasons for no decision come from the inputs only', () => {
    const s = make([...derived, up, fast]);
    expect(signalTickers(s)).toEqual(['X']);
    expect(signalLookbacks(s).get('X')).toEqual({ bars: 2, totalReturn: false });
    expect(whyUndecided(s, input, day(0))).toEqual(['X:warm_up(sma)']);
  });
});
