// Core numerics (docs/indicators.md "Near-ties", "ensemble", data errors, "Synthetic leverage",
// "Summary"; requirements 05, 06): the near-tie at a bound of 0 (C27), the ensemble's exact count,
// no value from a non-positive price, the daily-reset split at the open, a worthless open, and no
// summary for a curve too short to give one. Expected values are written from the doc's formulas.
import { LEGACY_MODEL } from './engine-model';
import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import { backtest, summary } from './backtest';
import { type StrategyDay, atLeast, evaluate, whyUndecided } from './engine';
import { forwardDecision } from './forward';
import { price, sma, volatility } from './indicators';
import { type Holding, Strategy } from './schema';

const u = undefined;
const day = (i: number) =>
  new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
const bars = (closes: number[], extra: (i: number) => Partial<RawBar> = () => ({})): RawBar[] =>
  closes.map((close, i) => ({
    date: day(i),
    close,
    closeIsSplitAdjusted: false,
    divCash: 0,
    splitFactor: 1,
    ...extra(i),
  }));
const withSignals = (signals: unknown[]) =>
  Strategy.parse({
    name: 't',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals,
    allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
  });

describe('near-tie at a bound of 0 (C27), through evaluate', () => {
  it('a 1-day return within 1e-9 points of 0 keeps the state; beyond it the state follows', () => {
    const s = withSignals([
      {
        id: 'R',
        type: 'compare',
        left: { indicator: 'return', ticker: 'X', length: 1, totalReturn: false },
        op: '>',
        right: { threshold: 0 },
      },
    ]);
    // Returns in percent: +1, about +2e-10 (a tie), about -1e-10 (a tie), -1, about +1e-10 on
    // its first day after (a tie: kept false), +1.
    const c = [100, 101];
    c.push(c[1]! * (1 + 2e-12));
    c.push(c[2]! * (1 - 1e-12));
    c.push(c[3]! * 0.99);
    c.push(c[4]! * (1 + 1e-12));
    c.push(c[5]! * 1.01);
    const days = evaluate(s, { X: bars(c) });
    expect(days.map((d) => d.signals.R)).toEqual([true, true, true, false, false, true]);
    expect(days.map((d) => d.ties)).toEqual([[], ['R'], ['R'], [], ['R'], []]);
  });
});

describe('ensemble: the count against N, exact (testfol "At least N")', () => {
  // The worked cases (triage 1, fix 5): x = threshold x M in float64, N = the whole number k
  // nearest x when |x - k| <= 1e-9 x k, else ceil(x); at least 1.
  const cases: [threshold: number, m: number, n: number][] = [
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
  ];
  it.each(cases)('threshold %d of %i members: N = %i', (threshold, m, n) => {
    expect(atLeast(n, m, threshold)).toBe(true);
    expect(atLeast(n - 1, m, threshold)).toBe(false);
    expect(atLeast(m, m, threshold)).toBe(true);
  });

  it('the products behind the worked cases are as stated', () => {
    expect(5 / 6).toBe(0.8333333333333334);
    expect(0.8333333333333334 * 6).toBe(5);
    expect(0.6 * 5).toBe(3);
    // A tie within 1e-9 of a whole number: ceil would give 3.
    expect(Math.ceil(0.6666666667 * 3)).toBe(3);
    // 5 of 6 is true at 5/6, which a float share also says; the 1e-9 tie case differs from it.
    expect(2 / 3 >= 0.6666666667).toBe(false);
    expect(atLeast(2, 3, 0.6666666667)).toBe(true);
  });

  it('refuses a count or threshold it cannot read (never a guess)', () => {
    expect(() => atLeast(1.5, 2, 0.5)).toThrow(/not a valid input/);
    expect(() => atLeast(1, 2, NaN)).toThrow(/not a valid input/);
    expect(() => atLeast(1, 2, -0.5)).toThrow(/not a valid input/);
    expect(() => atLeast(1, 2, 0)).toThrow(/not a valid input/);
    expect(() => atLeast(1, 2, 1.5)).toThrow(/not a valid input/);
    expect(() => atLeast(1, 0, 0.5)).toThrow(/not a valid input/);
    expect(() => atLeast(3, 2, 0.5)).toThrow(/not a valid input/);
  });

  it('evaluate: 5 of 6 members at 0.8333333333333334 is true; the share stays 5 / 6', () => {
    const member = (level: number) => ({
      left: { indicator: 'return', ticker: 'X', length: 1, totalReturn: false },
      op: '>',
      right: { threshold: level },
    });
    const s = withSignals([
      {
        id: 'E',
        type: 'ensemble',
        threshold: 0.8333333333333334,
        members: [-5, 0, 1, 2, 3, 50].map(member),
      },
    ]);
    const s2 = withSignals([
      {
        id: 'E',
        type: 'ensemble',
        threshold: 0.8333333333333334,
        members: [-5, 0, 1, 2, 3, 4].map(member),
      },
    ]);
    // One return of +10%: five members true (above -5, 0, 1, 2, 3), the last false.
    const x = { X: bars([100, 110]) };
    const [d] = evaluate(s, x);
    expect(d!.signals.E).toBe(5 / 6);
    const ens = withSignals([
      {
        id: 'E',
        type: 'ensemble',
        threshold: 0.8333333333333334,
        members: [-5, 0, 1, 2, 3, 50].map(member),
      },
      { id: 'N', type: 'not', of: 'E' },
    ]);
    expect(evaluate(ens, x)[0]!.signals.N).toBe(false);
    // Four of six: false.
    const s4 = withSignals([
      {
        id: 'E',
        type: 'ensemble',
        threshold: 0.8333333333333334,
        members: [-5, 0, 1, 2, 40, 50].map(member),
      },
      { id: 'N', type: 'not', of: 'E' },
    ]);
    expect(evaluate(s4, x)[0]!.signals.N).toBe(true);
    // All six true: the state is true.
    expect(evaluate(s2, x)[0]!.signals.E).toBe(1);
  });
});

describe('price, sma and close volatility: no value from a non-positive or non-finite value', () => {
  it('price', () => {
    expect(price([1, 0, -1, NaN, Infinity, -Infinity, 2])).toEqual([1, u, u, u, u, u, 2]);
    expect(price([])).toEqual([]);
  });

  it('sma: a window holding one has no value; later windows are unaffected', () => {
    expect(sma([10, 0, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    expect(sma([10, -1, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    expect(sma([10, NaN, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    expect(sma([10, Infinity, 12, 13], 2)).toEqual([u, u, u, 12.5]);
    expect(sma([0], 1)).toEqual([u]);
    expect(sma([4], 1)).toEqual([4]);
    expect(sma([], 3)).toEqual([]);
  });

  it('close volatility: any of its length + 1 values; later windows equal a clean series', () => {
    const v = volatility([100, 0, 101, 102, 103, 101], 2);
    // Bar 2 reads bars 0..2, bar 3 reads 1..3 (both hold the 0); bar 4 reads 2..4.
    expect(v.slice(0, 4)).toEqual([u, u, u, u]);
    const clean = volatility([100, 50, 101, 102, 103, 101], 2);
    expect(v[4]).toBe(clean[4]);
    expect(v[5]).toBe(clean[5]);
    const nan = volatility([100, NaN, 101, 102, 103], 2);
    expect(nan.slice(0, 4)).toEqual([u, u, u, u]);
    expect(nan[4]).toBe(volatility([100, 1, 101, 102, 103], 2)[4]);
    expect(volatility([100, -5, 101, 102, 103], 2).slice(0, 4)).toEqual([u, u, u, u]);
  });

  const sig = (left: object, right: object) =>
    withSignals([{ id: 'S', type: 'compare', left, op: '>', right }]);
  const x = (o: object) => ({ ticker: 'X', totalReturn: false, ...o });

  it('whyUndecided names the indicator and the day of the bad value', () => {
    const s = sig(x({ indicator: 'price' }), x({ indicator: 'sma', length: 2 }));
    const list = bars([10, 11, 12, 0, 13, 14]);
    expect(evaluate(s, { X: list }).map((d) => d.date)).toEqual([day(1), day(2), day(5)]);
    expect(whyUndecided(s, { X: list }, day(3))).toEqual([
      `X:value_invalid(price)@${day(3)}`,
      `X:value_invalid(sma)@${day(3)}`,
    ]);
    expect(whyUndecided(s, { X: list }, day(4))).toEqual([`X:value_invalid(sma)@${day(3)}`]);
    expect(whyUndecided(s, { X: list }, day(5))).toEqual([]);

    const vol = sig(x({ indicator: 'volatility', length: 2 }), { threshold: 1 });
    const neg = bars([10, -11, 12, 13, 14, 15]);
    expect(whyUndecided(vol, { X: neg }, day(3))).toEqual([
      `X:value_invalid(volatility)@${day(1)}`,
    ]);
    expect(whyUndecided(vol, { X: neg }, day(4))).toEqual([]);
    expect(evaluate(vol, { X: neg }).map((d) => d.date)).toEqual([day(4), day(5)]);
  });

  it('fault case: a 0 close on a green day gives red, the safe state and the reason', () => {
    const s = sig(x({ indicator: 'price' }), x({ indicator: 'sma', length: 2 }));
    const list = bars([10, 11, 12, 0]);
    const d = forwardDecision(s, day(3), { X: list }, { X: { status: 'green', reasons: [] } });
    expect(d).toMatchObject({ safeStateApplied: true, dataStatus: 'red' });
    expect(d.holdings).toEqual([{ ticker: 'CASH_USD', weight: 100 }]);
    expect(d.reasons).toEqual([
      `X:value_invalid(price)@${day(3)}`,
      `X:value_invalid(sma)@${day(3)}`,
    ]);
    // The day before is a normal decision.
    const ok = forwardDecision(s, day(2), { X: list }, { X: { status: 'green', reasons: [] } });
    expect(ok).toMatchObject({ safeStateApplied: false, dataStatus: 'green' });
  });
});

// saku-v0's financing ((L - 1) x the rate, no SW or SP) and its failing whole day; testfol's
// formula and -100% floor are in synthetic.test.ts.
describe('saku-v0 synthetic leverage under next_open: the daily-reset split and a worthless open', () => {
  const D = [day(0), day(1), day(2), day(3)];
  const rate = 4; // percent a year
  const c = rate / 100 / 252;
  const costs = { slippageBps: 0, feePct: 0 };
  const plan = (targets: Holding[][]): StrategyDay[] =>
    targets.map((holdings, i) => ({
      date: D[i]!,
      signals: {},
      allocation: String(i),
      holdings,
      ties: [],
    }));
  const one = (ticker: string): Holding[] => [{ ticker, weight: 100 }];
  const run = (targets: Holding[][], x: RawBar[]) =>
    backtest({
      strategy: { model: LEGACY_MODEL, execution: 'next_open', costs },
      days: plan(targets),
      bars: { X: x },
      cashRate: () => rate,
    });
  const rel = (a: number, b: number) => Math.abs(a / b - 1);

  it('the session compounds to the daily formula, the dividend and financing included', () => {
    // X: D1 open 102 close 104; D2 open 105 close 103 with a 1 dividend; D3 open 104 close 106.
    const x = bars([100, 104, 103, 106], (i) => ({
      open: [100, 102, 105, 104][i],
      divCash: i === 2 ? 1 : 0,
    }));
    const e = 0.9 / 100 / 252;
    const f = (r: number) => 1 + 3 * r - 2 * c - e;
    // The same fund under two texts: switching between them at the open costs nothing, so the
    // curve is the fund held through each split session.
    const a = 'X?L=3&E=0.9';
    const b = 'X?E=0.9&L=3';
    const r = run([one(a), one(b), one(a), one(a)], x);
    expect(r.points.map((p) => p.traded)).toEqual([false, true, true, true]);
    const eq = r.points.map((p) => p.equity!);
    // D1: bought at the open, value at the open f(102 / 100 - 1), at the close f(104 / 100 - 1).
    expect(rel(eq[1]!, f(104 / 100 - 1) / f(102 / 100 - 1))).toBeLessThanOrEqual(1e-12);
    // Not the old reading (L x the open-to-close return).
    expect(rel(eq[1]!, 1 + 3 * (104 / 102 - 1))).toBeGreaterThan(1e-6);
    // D2 and D3: night x day is the whole day's formula, close to close with the dividend.
    expect(rel(eq[2]! / eq[1]!, f((103 + 1) / 104 - 1))).toBeLessThanOrEqual(1e-12);
    expect(rel(eq[3]! / eq[2]!, f(106 / 103 - 1))).toBeLessThanOrEqual(1e-12);
  });

  it('a plain ticker keeps open to close for the day part', () => {
    const x = bars([100, 104, 103], (i) => ({
      open: [100, 102, 105][i],
      divCash: i === 2 ? 1 : 0,
    }));
    const r = run([one('X'), one('CASH_USD'), one('CASH_USD')], x);
    expect(rel(r.points[1]!.equity!, 104 / 102)).toBeLessThanOrEqual(1e-12);
  });

  // X: D1 flat at 100; D2 opens at 60 (a night of -40%: 3x is -120%), closes at 100.
  const crash = () => bars([100, 100, 100, 101], (i) => ({ open: [100, 100, 60, 100][i] }));

  it('an open value at or below 0 is 0: the curve ends at 0 there, one point per session', () => {
    const r = run([one('X?L=3'), one('CASH_USD'), one('X?L=3'), one('CASH_USD')], crash());
    expect(r.points.map((p) => p.equity)).toEqual([1, 1, 0, 0]);
    expect(r.points.slice(2).map((p) => p.weights)).toEqual([{}, {}]);
    expect(r.points.map((p) => p.traded)).toEqual([false, true, false, false]);
    expect(r.switches).toBe(0);
    expect(r.costs).toBe(0);
    // The close-to-close return that day is 0: the daily formula alone would give 1 - 2c > 0.
    expect(1 + 3 * 0 - 2 * c).toBeGreaterThan(0);
  });

  it('a worthless holding stays 0 next to the rest of the book', () => {
    const half: Holding[] = [
      { ticker: 'X?L=3', weight: 50 },
      { ticker: 'CASH_USD', weight: 50 },
    ];
    const r = run([half, one('CASH_USD'), one('CASH_USD'), one('CASH_USD')], crash());
    const eq = r.points.map((p) => p.equity!);
    expect(eq[1]).toBe(1); // flat day, no costs
    // D2: the fund is 0 at the open, the cash half earns the night; selling 0 costs nothing.
    expect(rel(eq[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(r.points[2]!.weights).toEqual({ CASH_USD: 1 });
    expect(rel(eq[3]!, 0.5 * (1 + c) ** 2)).toBeLessThanOrEqual(1e-12);
    expect(r.switches).toBe(1);
  });

  const half: Holding[] = [
    { ticker: 'X?L=3', weight: 50 },
    { ticker: 'CASH_USD', weight: 50 },
  ];

  it('held through a dead open without a trade that session: 0 there (fix 1)', () => {
    // Held from D1 on, no trade at D2's open: the whole day's formula alone would leave
    // 1 + 3 x 0 - 2c > 0, but the open value 1 + 3 x (-40%) - 2c is below 0.
    const r = run([one('X?L=3'), one('X?L=3'), one('X?L=3'), one('X?L=3')], crash());
    expect(r.points.map((p) => p.equity)).toEqual([1, 1, 0, 0]);
    expect(r.points.map((p) => p.traded)).toEqual([false, true, false, false]);
    // The same session with a trade at its open gives the same 0.
    const t = run([one('X?L=3'), one('CASH_USD'), one('X?L=3'), one('CASH_USD')], crash());
    expect(t.points.map((p) => p.equity)).toEqual([1, 1, 0, 0]);
  });

  it('held 50/50 with cash through a night crash (100, open 60, close 80, 3x): the cash half goes on', () => {
    const x = bars([100, 100, 80, 80], (i) => ({ open: [100, 100, 60, 80][i] }));
    const r = run([half, half, half, half], x);
    const eq = r.points.map((p) => p.equity!);
    expect(eq[1]).toBe(1);
    // The whole day (-20%, 3x) would leave the fund 0.4 - 2c; its open value is below 0.
    expect(rel(eq[2]!, 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(r.points[2]!.weights).toEqual({ 'X?L=3': 0, CASH_USD: 1 });
    expect(rel(eq[3]!, 0.5 * (1 + c) ** 2)).toBeLessThanOrEqual(1e-12);
    expect(r.switches).toBe(0);
  });

  it('bought at an open where it is worth 0 or less, 50/50 with cash: that half is 0 (fix 3)', () => {
    const r = run([one('CASH_USD'), half, half, half], crash());
    const eq = r.points.map((p) => p.equity!);
    // D2: cash's night, then the buy at the dead open: the fund half is 0, the cash half goes on.
    expect(rel(eq[2]!, (1 + c) * 0.5)).toBeLessThanOrEqual(1e-12);
    expect(r.points[2]!.weights).toEqual({ 'X?L=3': 0, CASH_USD: 1 });
    expect(rel(eq[3]!, (1 + c) * 0.5 * (1 + c))).toBeLessThanOrEqual(1e-12);
    expect(r.switches).toBe(1);
  });

  it('bought again at the open where it became worthless: that part is 0, the rest goes on', () => {
    const other: Holding[] = [
      { ticker: 'X?L=3', weight: 50 },
      { ticker: 'CASH_USD', weight: 25 },
      { ticker: 'X', weight: 25 },
    ];
    const r = run([half, other, other, other], crash());
    const eq = r.points.map((p) => p.equity!);
    // D2's open: the fund is 0, cash 0.5 (1 + c); traded into `other` at no cost: half of it in
    // the dead fund (0), a quarter cash, a quarter X (open 60 to close 100).
    const v = 0.5 * (1 + c);
    expect(rel(eq[2]!, v * (0.25 + 0.25 * (100 / 60)))).toBeLessThanOrEqual(1e-12);
    expect(r.points[2]!.weights['X?L=3']).toBe(0);
  });

  it('a 100% buy at an open where the fund is worth 0 or less: the curve ends at 0', () => {
    const r = run([one('CASH_USD'), one('X?L=3'), one('X?L=3'), one('X?L=3')], crash());
    expect(r.points.map((p) => p.equity)).toEqual([1, 1, 0, 0]);
    // D1 enters cash at its open; D2 buys the fund at its dead open.
    expect(r.points.map((p) => p.traded)).toEqual([false, true, true, false]);
  });

  it('bought at the open after a session where its base has no bar: the night from its last bar (fix 2)', () => {
    // X has no bar on D1 (an evaluated day held in cash); bought at D2's open.
    const x = bars([100, 0, 104, 106], (i) => ({ open: [100, 0, 102, 105][i] })).filter(
      (_, i) => i !== 1,
    );
    const r = run([one('CASH_USD'), one('X?L=3'), one('X?L=3'), one('X?L=3')], x);
    const eq = r.points.map((p) => p.equity!);
    expect(r.points.map((p) => p.date)).toEqual(D);
    const f = (ret: number) => 1 + 3 * ret - 2 * c;
    // D2's day part: from X's D0 close 100 to D2's open 102 and close 104.
    expect(rel(eq[2]! / eq[1]!, ((1 + c) * f(0.04)) / f(0.02))).toBeLessThanOrEqual(1e-12);
  });

  it('a whole day below -100% fails the run under saku-v0 (it has no -100% floor)', () => {
    // No trade on D2, so the session is not split: the day's formula 1 + 3 x (-40%) - 2c < 0.
    const x = bars([100, 100, 60], (i) => ({ open: [100, 100, 100][i] }));
    expect(() => run([one('X?L=3'), one('X?L=3'), one('X?L=3')], x)).toThrow(
      /X\?L=3 on 2026-01-07: growth/,
    );
  });

  it.each([0, Number.NaN])(
    'a held fund over an untraded session whose base opens at %s: bad data throws, never 0',
    (open) => {
      // Held from D1 on, no trade at D2's open: an open of 0 would otherwise read as a fund
      // worth 0 (wiped), and NaN would book the whole day.
      const x = bars([100, 100, 100, 101], (i) => ({ open: [100, 100, open, 100][i] }));
      expect(() => run([one('X?L=3'), one('X?L=3'), one('X?L=3'), one('X?L=3')], x)).toThrow(
        /X has no usable open on 2026-01-07/,
      );
    },
  );
});

describe('summary: no CAGR or drawdown from fewer than 2 priced points or a wiped-out curve', () => {
  const point = (date: string, equity: number) => ({
    date,
    decided: true,
    equity,
    weights: {},
    traded: false,
  });
  it('empty and one point give undefined, never 0', () => {
    expect(summary([])).toEqual({ cagr: undefined, maxDrawdown: undefined });
    expect(summary([point('2026-01-05', 1)])).toEqual({ cagr: undefined, maxDrawdown: undefined });
  });
  it('a wiped-out curve (a point at or below 0) gives undefined, never -100%', () => {
    const none = { cagr: undefined, maxDrawdown: undefined };
    expect(summary([point('2025-01-01', 1), point('2026-01-01', 0)])).toEqual(none);
    expect(
      summary([point('2025-01-01', 1), point('2025-06-01', 0), point('2026-01-01', 0)]),
    ).toEqual(none);
    expect(summary([point('2025-01-01', 1), point('2026-01-01', -0.1)])).toEqual(none);
  });
  it('two points give both', () => {
    const s = summary([point('2025-01-01', 1), point('2026-01-01', 0.9)]);
    expect(s.maxDrawdown).toBeCloseTo(-0.1, 12);
    expect(s.cagr).toBeCloseTo(0.9 ** (365.25 / 365) - 1, 12);
  });
});
