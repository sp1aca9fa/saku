// The reference's own checks for the core-numerics rules (docs/indicators.md "Near-ties",
// "ensemble", data errors, "Synthetic leverage"), written from the doc and against the reference
// only (no @saku/core).
import { REF_CURRENT, REF_LEGACY } from './model';
import { describe, expect, it } from 'vitest';
import {
  type RefBar,
  type RefDay,
  type RefStrategy,
  refAtLeastN,
  refBacktest,
  refEvaluate,
  refPriceValue,
  refSma,
  refVolatility,
} from './index';

const u = undefined;
const dateOf = (i: number) =>
  new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
const mk = (closes: number[], opens?: number[], divs?: number[]): RefBar[] =>
  closes.map((close, i) => ({
    date: dateOf(i),
    ...(opens && { open: opens[i] }),
    close,
    divCash: divs?.[i] ?? 0,
    splitFactor: 1,
    closeIsSplitAdjusted: false,
  }));
/** The declared signals (left out of RefStrategy means none). */
type Signals = NonNullable<RefStrategy['signals']>;

const withSignals = (signals: Signals): RefStrategy => ({
  model: REF_CURRENT,
  signals,
  allocations: [
    { name: 'On', when: { all: [signals[0]!.id] }, holdings: [{ ticker: 'X', weight: 100 }] },
    { name: 'Off', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
});
const ret1 = { indicator: 'return', ticker: 'X', length: 1, totalReturn: false } as const;

describe('reference: near-tie at a bound of 0 (C27)', () => {
  it('within 1e-9 points of 0 keeps the state; beyond it the state follows', () => {
    const s = withSignals([
      { id: 'R', type: 'compare', left: ret1, op: '>', right: { threshold: 0 } },
    ] as Signals);
    // Returns in percent: +1, ~+2e-10 (tie), ~-1e-10 (tie), -1, ~+1e-10 (tie), +1.
    const steps = [1.01, 1 + 2e-12, 1 - 1e-12, 0.99, 1 + 1e-12, 1.01];
    const closes = [100];
    for (const g of steps) closes.push(closes.at(-1)! * g);
    const days = refEvaluate(s, { X: mk(closes) });
    expect(days.map((d) => d.signals.R)).toEqual([true, true, true, false, false, true]);
  });

  it('the first day: a value within 1e-9 of a reference of 0 is false', () => {
    const s = withSignals([
      { id: 'R', type: 'compare', left: ret1, op: '>', right: { threshold: 0 } },
    ] as Signals);
    expect(refEvaluate(s, { X: mk([100, 100 * (1 + 5e-12)]) })[0]!.signals.R).toBe(false);
    expect(refEvaluate(s, { X: mk([100, 100 * (1 + 2e-11)]) })[0]!.signals.R).toBe(true);
  });
});

describe("reference: ensemble's N (a whole number within 1e-9 of threshold x M, else rounded up)", () => {
  it.each([
    [0.5, 2, 1],
    [0.5, 3, 2],
    [5 / 6, 6, 5],
    [0.83, 6, 5],
    [0.84, 6, 6],
    [0.6, 5, 3],
    [1 / 3, 3, 1],
    [0.6666666667, 3, 2],
    [0.5000000001, 2, 1],
    [0.3333, 3, 1],
    [1, 6, 6],
    [1e-12, 3, 1],
  ])('threshold %d of %i members: N = %i', (threshold, members, n) => {
    expect(refAtLeastN(threshold, members)).toBe(n);
  });

  it('refuses what has no N', () => {
    for (const [t, m] of [
      [0, 2],
      [-0.5, 2],
      [1.5, 2],
      [NaN, 2],
      [0.5, 0],
      [0.5, 1.5],
    ] as const) {
      expect(() => refAtLeastN(t, m)).toThrow(/no N/);
    }
  });

  it('5 of 6 members at 0.8333333333333334 is on; the share is 5 / 6', () => {
    const member = (level: number) => ({ left: ret1, op: '>', right: { threshold: level } });
    const s = withSignals([
      {
        id: 'E',
        type: 'ensemble',
        threshold: 0.8333333333333334,
        members: [-5, 0, 1, 2, 3, 50].map(member),
      },
    ] as Signals);
    const [d] = refEvaluate(s, { X: mk([100, 110]) });
    expect(d!.signals.E).toBe(5 / 6);
    expect(d!.allocation).toBe('On');
  });
});

describe('reference: price, sma and close volatility on a bad value', () => {
  it('no value where a value read is not positive or not finite', () => {
    expect(refPriceValue([1, 0, -1, NaN, Infinity, 2])).toEqual([1, u, u, u, u, 2]);
    expect(refSma([10, 0, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    expect(refSma([10, NaN, 12, 13, 14], 2)).toEqual([u, u, u, 12.5, 13.5]);
    expect(refSma([10, Infinity, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    const v = refVolatility([100, 0, 101, 102, 103], 2);
    expect(v.slice(0, 4)).toEqual([u, u, u, u]);
    expect(v[4]).toBe(refVolatility([100, 50, 101, 102, 103], 2)[4]);
  });

  it('a 0 close gives no decision that day', () => {
    const s = withSignals([
      {
        id: 'P',
        type: 'compare',
        left: { indicator: 'price', ticker: 'X', totalReturn: false },
        op: '>',
        right: { indicator: 'sma', ticker: 'X', length: 2, totalReturn: false },
      },
    ] as Signals);
    const days = refEvaluate(s, { X: mk([10, 11, 12, 0, 13, 14]) });
    expect(days.map((d) => d.date)).toEqual([dateOf(1), dateOf(2), dateOf(5)]);
  });
});

describe('reference: synthetic leverage under next_open', () => {
  const rate = 4;
  const c = rate / 100 / 252;
  const plan = (tickers: (string | { ticker: string; weight: number }[])[]): RefDay[] =>
    tickers.map((t, i) => ({
      date: dateOf(i),
      signals: {},
      allocation: String(i),
      holdings: typeof t === 'string' ? [{ ticker: t, weight: 100 }] : t,
    }));
  const run = (days: RefDay[], X: RefBar[], model: RefStrategy['model'] = REF_CURRENT) =>
    refBacktest(
      { model, execution: 'next_open', costs: { slippageBps: 0, feePct: 0 } },
      days,
      { X },
      () => rate,
    );
  const rel = (a: number, b: number) => Math.abs(a / b - 1);

  it('the day part is the close value over the open value, so the session is the daily formula', () => {
    const X = mk([100, 104, 103, 106], [100, 102, 105, 104], [0, 0, 1, 0]);
    const e = 0.9 / 100 / 252;
    const days = plan(['X?L=3&E=0.9', 'X?E=0.9&L=3', 'X?L=3&E=0.9', 'X?L=3&E=0.9']);
    // saku-v0: (L - 1) x rate; testfol: SW 1.1 x (L - 1) x (rate + SP 0.4).
    const v0 = (r: number) => 1 + 3 * r - 2 * c - e;
    const tf = (r: number) => 1 + 3 * r - (1.1 * 2 * (rate + 0.4)) / 100 / 252 - e;
    for (const [model, fund] of [
      [REF_LEGACY, v0],
      [REF_CURRENT, tf],
    ] as const) {
      const eq = run(days, X, model).equity as number[];
      expect(rel(eq[1]!, fund(0.04) / fund(0.02))).toBeLessThanOrEqual(1e-12);
      expect(rel(eq[2]! / eq[1]!, fund((103 + 1) / 104 - 1))).toBeLessThanOrEqual(1e-12);
      expect(rel(eq[3]! / eq[2]!, fund(106 / 103 - 1))).toBeLessThanOrEqual(1e-12);
    }
  });

  const crash = () => mk([100, 100, 100, 101], [100, 100, 60, 100]);

  it('an open value at or below 0 is 0; all of it gone ends the curve at 0', () => {
    const r = run(plan(['X?L=3', 'CASH_USD', 'X?L=3', 'CASH_USD']), crash());
    expect(r.equity).toEqual([1, 1, 0, 0]);
    expect(r.switches).toBe(0);
  });

  it('a worthless part stays 0; the rest goes on', () => {
    const half = [
      { ticker: 'X?L=3', weight: 50 },
      { ticker: 'CASH_USD', weight: 50 },
    ];
    const r = run(plan([half, 'CASH_USD', 'CASH_USD', 'CASH_USD']), crash());
    const eq = r.equity as number[];
    expect(eq[1]).toBe(1);
    expect(rel(eq[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(rel(eq[3]!, 0.5 * (1 + c) ** 2)).toBeLessThanOrEqual(1e-12);
    expect(r.switches).toBe(1);
  });

  const half = [
    { ticker: 'X?L=3', weight: 50 },
    { ticker: 'CASH_USD', weight: 50 },
  ];

  it('held through a dead open without a trade that session: 0 there', () => {
    const r = run(plan(['X?L=3', 'X?L=3', 'X?L=3', 'X?L=3']), crash());
    expect(r.equity).toEqual([1, 1, 0, 0]);
  });

  it('held 50/50 through a night crash (100, open 60, close 80, 3x): the cash half goes on', () => {
    const X = mk([100, 100, 80, 80], [100, 100, 60, 80]);
    const r = run(plan([half, half, half, half]), X);
    const eq = r.equity as number[];
    expect(eq[1]).toBe(1);
    expect(rel(eq[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(rel(eq[3]!, 0.5 * (1 + c) ** 2)).toBeLessThanOrEqual(1e-12);
  });

  it('bought at an open worth 0 or less, 50/50 with cash: that half is 0, the cash goes on', () => {
    const r = run(plan(['CASH_USD', half, half, half]), crash());
    const eq = r.equity as number[];
    expect(rel(eq[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(rel(eq[3]!, 0.5 * (1 + c) ** 2)).toBeLessThanOrEqual(1e-12);
    expect(r.switches).toBe(1);
  });

  it('a 100% buy at an open worth 0 or less: the curve ends at 0', () => {
    const r = run(plan(['CASH_USD', 'X?L=3', 'X?L=3', 'X?L=3']), crash());
    expect(r.equity).toEqual([1, 1, 0, 0]);
  });

  it("bought at the open after a session without the base's bar: the night from its last bar", () => {
    const X = mk([100, 0, 104, 106], [100, 0, 102, 105]).filter((_, i) => i !== 1);
    const r = run(plan(['CASH_USD', 'X?L=3', 'X?L=3', 'X?L=3']), X, REF_LEGACY);
    expect(r.dates).toEqual([0, 1, 2, 3].map(dateOf));
    const eq = r.equity as number[];
    const fund = (x: number) => 1 + 3 * x - 2 * c;
    expect(rel(eq[2]! / eq[1]!, ((1 + c) * fund(0.04)) / fund(0.02))).toBeLessThanOrEqual(1e-12);
    // testfol: SW 1.1, SP 0.4, E 1.
    const t = run(plan(['CASH_USD', 'X?L=3', 'X?L=3', 'X?L=3']), X).equity as number[];
    const tf = (x: number) => 1 + 3 * x - (2.2 * (rate + 0.4) + 1) / 100 / 252;
    expect(rel(t[2]! / t[1]!, ((1 + c) * tf(0.04)) / tf(0.02))).toBeLessThanOrEqual(1e-12);
  });

  it('saku-v0: a whole day below -100% with an open above 0 throws', () => {
    const X = mk([100, 100, 60], [100, 100, 100]);
    expect(() => run(plan(['X?L=3', 'X?L=3', 'X?L=3']), X, REF_LEGACY)).toThrow(/growth/);
  });

  it('testfol: an open above 0 and a close at or below 0, traded or not: floored at the close', () => {
    // Session 2: base open 100 (fund 1 at the open), close 60 (1 - 1.2 less carry, below 0).
    const X = mk([100, 100, 60], [100, 100, 100]);
    const untraded = run(plan(['X?L=3', 'X?L=3', 'X?L=3']), X);
    expect(untraded.equity).toEqual([1, 1, 0]);
    expect(untraded.floored).toEqual([{ ticker: 'X?L=3', date: dateOf(2), baseReturn: -0.4 }]);
    // Bought at session 2's open (from cash): the day part is floored.
    const traded = run(plan(['CASH_USD', 'X?L=3', 'X?L=3']), X);
    expect(traded.equity[2]).toBe(0);
    expect(traded.floored?.map((f) => f.date)).toEqual([dateOf(2)]);
    // 50/50 with cash: the cash half goes on.
    const halfRun = run(plan([half, half, half]), X).equity as number[];
    expect(rel(halfRun[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
  });

  it('testfol: bought later after a floor, the fund starts fresh', () => {
    // Floored on session 2 (close 60), out to cash on 3, back in on 4 at the open of 60.
    const X = mk([100, 100, 60, 60, 60, 63], [100, 100, 100, 60, 60, 60]);
    const days = plan([half, half, 'CASH_USD', half, half, half]);
    const eq = run(days, X).equity as number[];
    // After the floor only the cash half is left; rebalanced 50/50 at session 4's open, the
    // fund half grows on session 5 by its daily formula (60 to 63, +5%).
    const tf = (x: number) => 1 + 3 * x - (2.2 * (rate + 0.4) + 1) / 100 / 252;
    expect(eq[5]! / eq[4]!).toBeGreaterThan(1);
    expect(rel(eq[5]! / eq[4]!, 0.5 * tf(0.05) + 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
  });

  it.each([0, Number.NaN])(
    'a held fund over an untraded session whose base opens at %s: bad data throws, never 0',
    (open) => {
      const X = mk([100, 100, 100, 101], [100, 100, open, 100]);
      expect(() => run(plan(['X?L=3', 'X?L=3', 'X?L=3', 'X?L=3']), X)).toThrow(
        /X has no usable open on/,
      );
    },
  );
});
