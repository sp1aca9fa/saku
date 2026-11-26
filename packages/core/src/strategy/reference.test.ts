// Core against the independent reference implementation (requirements 04 layer E, 13) on
// synthetic random data: signals and allocations equal, indicator values and equity within 1e-9
// relative. Where they disagree, find the root cause against docs/indicators.md; never copy one
// into the other.
import { CURRENT_MODEL, LEGACY_MODEL } from './engine-model';
import {
  REF_CURRENT,
  REF_LEGACY,
  refAtLeastN,
  refBacktest,
  refDrawdown,
  refEma,
  refEvaluate,
  refGarmanKlass,
  refHigh,
  refLow,
  refOhlc,
  refParkinson,
  refPrice,
  refPriceValue,
  refReturn,
  refSma,
  refTotalReturn,
  refVolatility,
  refYangZhang,
} from '@saku/reference';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { totalReturnIndex } from '../adjusted';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import type { StrategyDay } from './engine';
import { atLeast, evaluate, onSeriesBasis, splitAdjusted } from './engine';
import {
  drawdown,
  ema,
  garmanKlass,
  parkinson,
  periodReturn,
  price,
  rollingHigh,
  rollingLow,
  sma,
  volatility,
  yangZhang,
} from './indicators';
import { Strategy } from './schema';

/** A small seeded generator (mulberry32), so failures reproduce. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function walk(seed: number, n: number, vol: number): RawBar[] {
  const rnd = random(seed);
  const out: RawBar[] = [];
  let close = 100;
  const start = Date.UTC(2020, 0, 1);
  for (let i = 0; i < n; i++) {
    const split = i === Math.floor(n / 2) ? 2 : 1;
    const open = (close / split) * (1 + (rnd() - 0.5) * vol);
    close = open * (1 + (rnd() - 0.5) * vol);
    const divCash = i > 0 && i % 63 === 0 ? close * 0.004 : 0;
    out.push({
      date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      open,
      close,
      closeIsSplitAdjusted: false,
      divCash,
      splitFactor: split,
    });
  }
  return out;
}

// `plain` is spread into the operands that read the plain price: written out (`totalReturn:
// false`) for the current model, left out for the legacy one, as a version stored before the
// freeze holds them.
const setup = (execution: string, members: number[], plain: { totalReturn?: false }) =>
  Strategy.parse({
    name: 'Setup-like',
    account: 'taxable',
    execution,
    safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    costs: { slippageBps: 5, feePct: 0.1 },
    signals: [
      {
        id: 'A',
        type: 'ensemble',
        members: members.map((length) => ({
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length, totalReturn: true },
          tolerancePct: 3,
        })),
        threshold: 0.5,
      },
      {
        id: 'B',
        type: 'compare',
        left: { indicator: 'volatility', ticker: 'X', length: 10, ...plain },
        op: '<',
        right: { threshold: 30 },
      },
      {
        id: 'C',
        type: 'compare',
        left: { indicator: 'price', ticker: 'Y', ...plain },
        op: '>',
        right: { indicator: 'sma', ticker: 'Y', length: 15, ...plain },
        tolerancePct: 1,
      },
    ],
    allocations: [
      {
        name: 'Risk on',
        when: { all: ['A', 'B'] },
        holdings: [{ ticker: 'X?L=3&E=0.9', weight: 100 }],
      },
      {
        name: 'Trend',
        when: { all: ['A'], none: ['B'] },
        holdings: [{ ticker: 'X', weight: 100 }],
      },
      {
        name: 'Mix',
        when: { any: ['C'] },
        holdings: [
          { ticker: 'X', weight: 40 },
          { ticker: 'Y', weight: 60 },
        ],
      },
      { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  });

/** One equity point per session on both sides, matched by date, within 1e-9 relative. */
function expectSameEquity(a: ReturnType<typeof backtest>, b: ReturnType<typeof refBacktest>) {
  expect(a.points.map((p) => p.date)).toEqual(b.dates);
  const theirs = new Map(b.dates.map((d, i) => [d, b.equity[i]!]));
  for (const p of a.points) {
    expect(Math.abs(p.equity! / theirs.get(p.date)! - 1), p.date).toBeLessThanOrEqual(1e-9);
  }
}

// Under each model, each side its own constant (docs/indicators.md "Version freeze"): the
// current one (a draft, a new version) and the legacy one (a version stored before the freeze).
const MODELS = [
  ['current', CURRENT_MODEL, REF_CURRENT, { totalReturn: false }],
  ['legacy', LEGACY_MODEL, REF_LEGACY, {}],
] as const;

describe('core vs reference', () => {
  for (const seed of [1, 2, 3]) {
    for (const execution of ['next_open', 'next_close', 'same_close']) {
      for (const [label, coreModel, refModel, plain] of MODELS) {
        it(`agrees on seed ${seed}, ${execution}, the ${label} model`, () => {
          const bars = { X: walk(seed, 700, 0.04), Y: walk(seed + 100, 700, 0.02) };
          const strategy = { ...setup(execution, [20, 40, 60], plain), model: coreModel };
          const refStrategy = { ...strategy, model: refModel };
          const cashRate = (date: string) => 1 + (Date.parse(date) % 7) / 10;

          const core = evaluate(strategy, bars);
          const ref = refEvaluate(refStrategy, bars);
          expect(core.map((d) => d.date)).toEqual(ref.map((d) => d.date));
          expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
          expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
          expect(new Set(core.map((d) => d.allocation)).size).toBeGreaterThan(2);

          const a = backtest({ strategy, days: core, bars, cashRate });
          const b = refBacktest(refStrategy, ref, bars, cashRate);
          expect(a.switches).toBe(b.switches);
          expectSameEquity(a, b);
        });
      }
    }
  }
});

// docs/indicators.md "Signals", compare: the band is reference +- |reference| x t/100, so a
// negative reference (a drawdown, a negative return) has its upper bound above the lower one
// (the legacy model); under the current model the same comparisons have points bands.
describe('core vs reference: tolerance bands on negative references', () => {
  for (const seed of [11, 12, 13]) {
    for (const [label, coreModel, refModel] of MODELS) {
      it(`agrees on seed ${seed}, the ${label} model`, () => {
        const bars = { X: walk(seed, 500, 0.05) };
        const members: Record<string, unknown>[] = [
          { indicator: 'drawdown', ticker: 'X', totalReturn: true },
          { indicator: 'drawdown', ticker: 'X', length: 60, totalReturn: true },
          { indicator: 'return', ticker: 'X', length: 20, totalReturn: true },
        ].flatMap((left) =>
          [-4, -8, -15].flatMap((level) =>
            (['>', '<'] as const).map((op) => ({
              left,
              op,
              right: { threshold: level },
              tolerancePct: 25,
            })),
          ),
        );
        // A reference that changes sign (a 60-day return): the band flips with it.
        const changing = { indicator: 'return', ticker: 'X', length: 60, totalReturn: true };
        const sixty = periodReturn(totalReturnIndex(bars.X), 60).filter(
          (v): v is number => v !== undefined,
        );
        expect(sixty.some((v) => v > 0) && sixty.some((v) => v < 0)).toBe(true);
        members.push({
          left: { indicator: 'return', ticker: 'X', length: 20, totalReturn: true },
          op: '>',
          right: changing,
          tolerancePct: 25,
        });
        const strategy = Strategy.parse({
          name: 'Negative references',
          account: 'taxable',
          safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
          evaluation: { frequency: 'daily' },
          signals: members.map((m, i) => ({ id: `s${i}`, type: 'compare', ...m })),
          allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
        });
        const core = evaluate({ ...strategy, model: coreModel }, bars);
        const ref = refEvaluate({ ...strategy, model: refModel }, bars);
        expect(core.map((d) => d.date)).toEqual(ref.map((d) => d.date));
        expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
      });
    }
  }
});

// Points bands (requirements 05 "Tolerance semantics", 06 "Near-ties"), core against the
// reference on random percent comparisons: a return, volatility or drawdown against a level or
// another percent indicator, either side, either operator, tolerances from 0 to wide, levels
// near the values so the edges and ties are reached. The states are equal on every day.
describe('core vs reference: points bands on random percent comparisons', () => {
  const operand = fc.oneof(
    fc.record({
      indicator: fc.constant('return'),
      ticker: fc.constantFrom('X', 'Y'),
      length: fc.integer({ min: 1, max: 10 }),
      totalReturn: fc.boolean(),
    }),
    fc.record({
      indicator: fc.constant('volatility'),
      ticker: fc.constantFrom('X', 'Y'),
      length: fc.integer({ min: 2, max: 10 }),
      totalReturn: fc.boolean(),
    }),
    fc.record({
      indicator: fc.constant('drawdown'),
      ticker: fc.constantFrom('X', 'Y'),
      length: fc.option(fc.integer({ min: 2, max: 15 }), { nil: undefined }),
      totalReturn: fc.boolean(),
    }),
  );
  const level = fc
    .oneof(
      // Levels at -t (an edge of exactly 0) and near 0, where the tie room's floor applies.
      fc.constantFrom(0, -0.5, -1, 1, -2, -3, -5, 5, -10, 20, -20, -25),
      fc.integer({ min: -3000, max: 3000 }),
    )
    .map((n) => ({ threshold: Number.isInteger(n) && Math.abs(n) > 20 ? n / 100 : n }));
  const comparison = fc
    .tuple(
      operand,
      fc.oneof(operand, level),
      fc.boolean(),
      fc.constantFrom<'>' | '<'>('>', '<'),
      fc.constantFrom(0, 0.5, 1, 2, 3, 10, 25),
    )
    .map(([pct, other, levelLeft, op, tolerancePct]) => ({
      left: levelLeft ? other : pct,
      op,
      right: levelLeft ? pct : other,
      tolerancePct,
    }));
  // Daily moves with exact repeats and zero days, so returns of 0 and equal values occur.
  // Steps of 5e-12 and 7e-12 give 1-day returns within 1e-9 (percent) of 0, a tie only by the
  // floor of 1e-9, so a level on the left that core and the reference read differently shows.
  const moves = fc.array(
    fc.constantFrom(0, 0, 0.01, -0.01, 0.02, -0.03, 0.005, 1e-12, -1e-12, 5e-12, -7e-12),
    {
      minLength: 25,
      maxLength: 60,
    },
  );

  it('core and reference states are equal every day (a level on either side)', () => {
    fc.assert(
      fc.property(
        fc.array(comparison, { minLength: 1, maxLength: 4 }),
        moves,
        moves,
        (cs, mx, my) => {
          const series = (m: number[]) => {
            const closes = [100];
            for (const x of m) closes.push(closes.at(-1)! * (1 + x));
            return closes.map((close, i) => ({
              date: new Date(Date.UTC(2022, 0, 3) + i * 86_400_000).toISOString().slice(0, 10),
              close,
              closeIsSplitAdjusted: false,
              divCash: i === 10 ? close * 0.01 : 0,
              splitFactor: 1,
            }));
          };
          const s = Strategy.parse({
            name: 'Points',
            account: 'taxable',
            safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
            evaluation: { frequency: 'daily' },
            signals: cs.map((c, i) => ({ id: `s${i}`, type: 'compare', ...c })),
            allocations: [{ name: 'All', holdings: [{ ticker: 'CASH_USD', weight: 100 }] }],
          });
          expect(s.model.bands).toBe('points');
          const bars = { X: series(mx), Y: series(my) };
          const core = evaluate(s, bars);
          const ref = refEvaluate({ ...s, model: REF_CURRENT }, bars);
          expect(core.map((d) => d.date)).toEqual(ref.map((d) => d.date));
          expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
        },
      ),
      { numRuns: 400, seed: 57 },
    );
  });
});

// Two signal tickers on different calendars (made-up AAA and BBB): evaluation runs on the dates
// both have a bar, and a banded compare starts its state on the first shared date where both
// operands have a value (docs/indicators.md "Signals"), the same in core and reference.
describe('core vs reference: band state on tickers with different calendars', () => {
  it('starts on the first shared date with both operand values', () => {
    const aaa = walk(31, 120, 0.03);
    // BBB lists from day 10 and skips every third date, so its calendar differs from AAA's.
    const bbb = walk(32, 120, 0.03).filter((_, i) => i >= 10 && i % 3 !== 0);
    const bars = { AAA: aaa, BBB: bbb };
    const strategy = Strategy.parse({
      name: 'Two calendars',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [
        {
          id: 'S',
          type: 'compare',
          left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
          op: '>',
          right: { indicator: 'sma', ticker: 'BBB', length: 5, totalReturn: false },
          tolerancePct: 2,
        },
      ],
      allocations: [
        { name: 'On', when: { all: ['S'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
        { name: 'Off', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    const core = evaluate(strategy, bars);
    const ref = refEvaluate(strategy, bars);
    const shared = aaa.map((b) => b.date).filter((d) => bbb.some((x) => x.date === d));
    // Days before BBB's fifth bar have no SMA, so no state and no decision; the first day with
    // both values is the first shared date from BBB's fifth bar on.
    const start = shared.filter((d) => d >= bbb[4]!.date);
    expect(core.map((d) => d.date)).toEqual(start);
    expect(ref.map((d) => d.date)).toEqual(start);
    expect(start.length).toBeGreaterThan(30);
    expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
    expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
  });
});

describe('core vs reference: a reorder of the same holdings', () => {
  const mix = [
    { ticker: 'X', weight: 40 },
    { ticker: 'Y', weight: 60 },
  ];
  const reordered = [mix[1]!, mix[0]!];
  const other = [
    { ticker: 'X', weight: 70 },
    { ticker: 'Y', weight: 30 },
  ];
  const cash = [{ ticker: 'CASH_USD', weight: 100 }];
  for (const execution of ['next_open', 'next_close', 'same_close'] as const) {
    it(`agrees on switches and equity, ${execution}`, () => {
      const bars = { X: walk(7, 60, 0.04), Y: walk(107, 60, 0.02) };
      const cycle = [mix, reordered, reordered, mix, other, other, reordered, cash, mix, reordered];
      const days: StrategyDay[] = bars.X.map((b, i) => ({
        date: b.date,
        signals: {},
        allocation: `a${i % cycle.length}`,
        holdings: cycle[i % cycle.length]!,
        ties: [],
      }));
      const strategy = { execution, costs: { slippageBps: 5, feePct: 0.1 }, model: CURRENT_MODEL };
      const cashRate = (date: string) => 1 + (Date.parse(date) % 7) / 10;
      const a = backtest({ strategy, days, bars, cashRate });
      const b = refBacktest(strategy, days, bars, cashRate);
      // Per 10-day cycle: mix -> other -> reordered mix -> cash -> mix, 4 switches (reorders: none).
      expect(a.switches).toBe(b.switches);
      expect(a.switches).toBe(4 * 6);
      expectSameEquity(a, b);
    });
  }
});

// ---- B1 indicators (docs/indicators.md "Indicators (B1, v1)"): core vs reference on random
// OHLC data with splits, dividends, flat days and days with missing or inconsistent open, high or
// low, on both series bases, per indicator and through whole strategies. ----

const RUNS = { seed: 20261101, numRuns: 300 };

/** What a generated day is: a normal one, a flat one, or one of layer A's O/H/L data errors. */
const DAY_KINDS = [
  'flat',
  'noOpen',
  'noHigh',
  'noLow',
  'highBelowLow',
  'openAboveHigh',
  'closeBelowLow',
  'zeroLow',
  'negativeOpen',
  'nanHigh',
  'infiniteLow',
] as const;
type DayKind = 'normal' | (typeof DAY_KINDS)[number];

/**
 * A random OHLC walk on one ticker. `adjusted`: the source gives prices already on today's share
 * basis (closeIsSplitAdjusted, no jump on the split day). Closes stay positive and finite (a
 * close is the series itself; layer A refuses a bad one); only open, high and low carry faults.
 */
const ohlcWalk = fc
  .record({
    steps: fc.array(
      fc.record({
        gap: fc.double({ min: -0.02, max: 0.02, noNaN: true }),
        move: fc.double({ min: -0.04, max: 0.04, noNaN: true }),
        up: fc.double({ min: 0, max: 0.02, noNaN: true }),
        down: fc.double({ min: 0, max: 0.02, noNaN: true }),
        split: fc.oneof(
          { weight: 30, arbitrary: fc.constant(1) },
          { weight: 1, arbitrary: fc.constantFrom(2, 3, 0.5) },
        ),
        dividend: fc.oneof(
          { weight: 20, arbitrary: fc.constant(0) },
          { weight: 1, arbitrary: fc.double({ min: 0.001, max: 0.01, noNaN: true }) },
        ),
        kind: fc.oneof(
          { weight: 60, arbitrary: fc.constant<DayKind>('normal') },
          { weight: 6, arbitrary: fc.constant<DayKind>('flat') },
          { weight: 4, arbitrary: fc.constantFrom<DayKind>(...DAY_KINDS.slice(1)) },
        ),
      }),
      { minLength: 2, maxLength: 90, size: 'max' },
    ),
    start: fc.double({ min: 20, max: 500, noNaN: true }),
    adjusted: fc.boolean(),
  })
  .map(({ steps, start, adjusted }): RawBar[] => {
    let close = start;
    return steps.map((s, i) => {
      const base = adjusted ? close : close / s.split;
      let open: number | undefined;
      let high: number | undefined;
      let low: number | undefined;
      if (s.kind === 'flat') {
        open = high = low = close = base;
      } else {
        open = base * (1 + s.gap);
        close = open * (1 + s.move);
        high = Math.max(open, close) * (1 + s.up);
        low = Math.min(open, close) * (1 - s.down);
      }
      switch (s.kind) {
        case 'noOpen':
          open = undefined;
          break;
        case 'noHigh':
          high = undefined;
          break;
        case 'noLow':
          low = undefined;
          break;
        case 'highBelowLow':
          high = low * 0.999;
          break;
        case 'openAboveHigh':
          open = high * 1.001;
          break;
        case 'closeBelowLow':
          low = close * 1.001;
          break;
        case 'zeroLow':
          low = 0;
          break;
        case 'negativeOpen':
          open = -open;
          break;
        case 'nanHigh':
          high = NaN;
          break;
        case 'infiniteLow':
          low = Infinity;
          break;
      }
      return {
        date: new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
        ...(open === undefined ? {} : { open }),
        ...(high === undefined ? {} : { high }),
        ...(low === undefined ? {} : { low }),
        close,
        divCash: i > 0 ? close * s.dividend : 0,
        splitFactor: s.split,
        closeIsSplitAdjusted: adjusted,
      };
    });
  });

/**
 * Agreement of one value: within 1e-9 relative (requirements 13). For percentages (return,
 * drawdown, volatility) the bound is 1e-9 x max(|value|, 1) percentage points, as in core's own
 * incremental property test: a relative bound has no width at 0, and a percentage that is exactly
 * 0 on one implementation's series (a flat window across a split) is +-1e-14 on the other's,
 * whose split-adjusted series is rounded differently (both are exact to the last bits of the
 * underlying ratio). Levels (price, averages, highs and lows) are compared purely relative.
 */
function agrees(
  a: (number | undefined)[],
  b: (number | undefined)[],
  kind: 'level' | 'percent',
): string | undefined {
  if (a.length !== b.length) return `length ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) {
      if (x !== y) return `bar ${i}: core ${x} vs reference ${y}`;
      continue;
    }
    const scale = kind === 'level' ? Math.abs(y) : Math.max(Math.abs(y), 1);
    if (!(Math.abs(x - y) <= 1e-9 * scale)) return `bar ${i}: core ${x} vs reference ${y}`;
  }
  return undefined;
}

describe('core vs reference: B1 indicators per indicator (random OHLC)', () => {
  it('agree within 1e-9 and give no value on the same bars, on both series bases', () => {
    // Counts across all runs, so the test proves it exercised values and missing values of each.
    const defined: Record<string, number> = {};
    const missing: Record<string, number> = {};
    fc.assert(
      fc.property(ohlcWalk, fc.integer({ min: 1, max: 30 }), (bars, n) => {
        const n2 = Math.max(2, n); // close-to-close and Yang-Zhang need length >= 2
        for (const tr of [false, true]) {
          const cs = tr ? totalReturnIndex(bars) : splitAdjusted(bars);
          const rs = tr ? refTotalReturn(bars) : refPrice(bars);
          const cb = onSeriesBasis(bars, cs);
          const rb = refOhlc(bars, tr, REF_CURRENT);
          const pairs: [
            string,
            'level' | 'percent',
            (number | undefined)[],
            (number | undefined)[],
          ][] = [
            ['series', 'level', cs, rs],
            ['sma', 'level', sma(cs, n), refSma(rs, n)],
            ['ema', 'level', ema(cs, n), refEma(rs, n)],
            ['high', 'level', rollingHigh(cs, n), refHigh(rs, n)],
            ['low', 'level', rollingLow(cs, n), refLow(rs, n)],
            ['return', 'percent', periodReturn(cs, n), refReturn(rs, n)],
            ['drawdown N', 'percent', drawdown(cs, n), refDrawdown(rs, n)],
            ['drawdown all-time', 'percent', drawdown(cs), refDrawdown(rs)],
            ['volatility close', 'percent', volatility(cs, n2), refVolatility(rs, n2)],
            ['parkinson', 'percent', parkinson(cb, n), refParkinson(rb, n)],
            ['garman_klass', 'percent', garmanKlass(cb, n), refGarmanKlass(rb, n)],
            ['yang_zhang', 'percent', yangZhang(cb, n2), refYangZhang(rb, n2)],
          ];
          // The day's O, H, L and C on the series basis themselves (where both have them).
          for (const f of ['open', 'high', 'low', 'close'] as const) {
            const finite = (v: number | undefined) =>
              v !== undefined && Number.isFinite(v) ? v : undefined;
            pairs.push([
              `series ${f}`,
              'level',
              cb.map((d) => finite(d[f])),
              rb.map((d) => finite(d[f])),
            ]);
          }
          for (const [name, kind, c, r] of pairs) {
            const why = agrees(c, r, kind);
            if (why) throw new Error(`${name} (${tr ? 'total return' : 'price'}, n ${n}): ${why}`);
            defined[name] = (defined[name] ?? 0) + c.filter((v) => v !== undefined).length;
            missing[name] = (missing[name] ?? 0) + c.filter((v) => v === undefined).length;
          }
        }
      }),
      RUNS,
    );
    for (const name of Object.keys(defined)) expect(defined[name], name).toBeGreaterThan(0);
    // Warm-ups and O/H/L faults leave bars without a value; the all-time drawdown and the series
    // itself have neither (closes stay valid).
    for (const name of ['sma', 'ema', 'return', 'parkinson', 'garman_klass', 'yang_zhang']) {
      expect(missing[name], name).toBeGreaterThan(0);
    }
  });

  it('a fault on one day removes the range volatilities of exactly the windows holding it', () => {
    // Deterministic companion to the random test: one day without a low in a clean walk.
    const bars: RawBar[] = walk(11, 40, 0.03).map((b, i) => ({
      ...b,
      high: Math.max(b.open!, b.close) * 1.01,
      ...(i === 20 ? {} : { low: Math.min(b.open!, b.close) * 0.99 }),
    }));
    const n = 5;
    for (const tr of [false, true]) {
      const cb = onSeriesBasis(bars, tr ? totalReturnIndex(bars) : splitAdjusted(bars));
      const rb = refOhlc(bars, tr, REF_CURRENT);
      for (const [c, r] of [
        [parkinson(cb, n), refParkinson(rb, n)],
        [garmanKlass(cb, n), refGarmanKlass(rb, n)],
        [yangZhang(cb, n), refYangZhang(rb, n)],
      ] as const) {
        expect(agrees(c, r, 'percent')).toBeUndefined();
        // Windows ending on bars 20..24 hold bar 20; 25 does not.
        for (let i = 20; i < 25; i++) expect(c[i]).toBeUndefined();
        expect(c[19]).toBeDefined();
        expect(c[25]).toBeDefined();
      }
    }
  });
});

describe('core vs reference: whole strategies with every B1 operand (random OHLC)', () => {
  const params = fc.record({
    n: fc.integer({ min: 1, max: 20 }),
    m: fc.integer({ min: 2, max: 20 }),
    totalReturn: fc.boolean(),
    execution: fc.constantFrom('next_open', 'next_close', 'same_close'),
    tolerances: fc.array(fc.constantFrom(0, 0, 0.5, 1, 3), { minLength: 5, maxLength: 5 }),
    ops: fc.array(fc.constantFrom('>', '<'), { minLength: 7, maxLength: 7 }),
    // Levels per percent operand (return, drawdown all-time and N-day, four volatilities), with
    // 0 now and then.
    levels: fc.tuple(
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: -15, max: 15, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: -20, max: 0, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: -20, max: 0, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: 0, max: 80, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: 0, max: 80, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: 0, max: 80, noNaN: true }) },
      ),
      fc.oneof(
        { weight: 1, arbitrary: fc.constant(0) },
        { weight: 9, arbitrary: fc.double({ min: 0, max: 80, noNaN: true }) },
      ),
    ),
    shareThreshold: fc.constantFrom(0.25, 0.5, 0.75, 1),
    // Derived signals (not, and, or), each reading the signals above or earlier derived ones,
    // nested; the whole list then shuffled (the order in the file does not matter).
    derived: fc.array(
      fc.record({
        type: fc.constantFrom('not', 'and', 'or'),
        picks: fc.array(fc.nat(), { minLength: 2, maxLength: 3 }),
      }),
      { maxLength: 4 },
    ),
    order: fc.nat(),
  });

  /** `base` with the derived signals added (inputs chosen by `picks`), in a shuffled order. */
  const withDerived = <T extends { id: string }>(
    base: T[],
    derived: { type: string; picks: number[] }[],
    order: number,
  ) => {
    const pool = base.map((b) => b.id);
    const out: object[] = [...base];
    derived.forEach(({ type, picks }, i) => {
      const id = `d${i}`;
      const pick = (k: number) => pool[k % pool.length]!;
      if (type === 'not') out.push({ id, type, of: pick(picks[0]!) });
      else {
        const of = [...new Set(picks.map(pick))];
        if (of.length < 2) of.push(pick(picks[0]! + 1));
        out.push({ id, type, of });
      }
      pool.push(id);
    });
    const rnd = random(order);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };

  it('signals, allocations and equity agree on both series bases', () => {
    let evaluated = 0;
    /** Sessions without a decision (the safe state), valued by both. */
    let undecided = 0;
    const allocations = new Set<string>();
    /** Evaluated days of strategies with at least 2 derived signals (often one reading another). */
    let derivedDays = 0;
    fc.assert(
      fc.property(ohlcWalk, params, (bars, p) => {
        // On plain prices, a level of exactly 0 or one away from 0: a percentage that is exactly
        // 0 on one implementation's split-adjusted series (a flat window across a split) can be
        // +-1e-14 on the other's. At a level of exactly 0 both are ties (1e-9 absolute, C27,
        // requirements 06); at a tiny level other than 0 the relative rule has almost no width,
        // so that one comparison may legitimately differ. On total return both build the index
        // with the same products: every level included.
        fc.pre(p.totalReturn || p.levels.every((l) => l === 0 || Math.abs(l) > 1e-6));
        const x = (o: Record<string, unknown>) => ({
          ticker: 'X',
          totalReturn: p.totalReturn,
          ...o,
        });
        const price = x({ indicator: 'price' });
        const vs = (left: object, i: number) => ({
          left,
          op: p.ops[i],
          right: { threshold: p.levels[i] },
          tolerancePct: p.tolerances[i % p.tolerances.length],
        });
        const strategy = Strategy.parse({
          name: 'B1 operands',
          account: 'taxable',
          execution: p.execution,
          safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
          evaluation: { frequency: 'daily' },
          costs: { slippageBps: 5, feePct: 0.1 },
          signals: withDerived(
            [
              {
                id: 'trend',
                type: 'compare',
                left: price,
                op: '>',
                right: x({ indicator: 'ema', length: p.n }),
                tolerancePct: p.tolerances[0],
              },
              {
                id: 'cross',
                type: 'compare',
                left: x({ indicator: 'ema', length: p.n }),
                op: '>',
                right: x({ indicator: 'sma', length: p.m }),
                tolerancePct: p.tolerances[1],
              },
              // The price equals its N-day high (or low) on every new high (low): exact ties.
              {
                id: 'breakout',
                type: 'compare',
                left: price,
                op: '<',
                right: x({ indicator: 'high', length: p.n }),
                tolerancePct: p.tolerances[2],
              },
              {
                id: 'floor',
                type: 'compare',
                left: price,
                op: '>',
                right: x({ indicator: 'low', length: p.m }),
                tolerancePct: p.tolerances[3],
              },
              {
                id: 'pct',
                type: 'ensemble',
                threshold: p.shareThreshold,
                members: [
                  vs(x({ indicator: 'return', length: p.n }), 0),
                  vs(x({ indicator: 'drawdown' }), 1),
                  vs(x({ indicator: 'drawdown', length: p.m }), 2),
                  vs(x({ indicator: 'volatility', length: p.m }), 3),
                  vs(x({ indicator: 'volatility', method: 'parkinson', length: p.n }), 4),
                  vs(x({ indicator: 'volatility', method: 'garman_klass', length: p.n }), 5),
                  vs(x({ indicator: 'volatility', method: 'yang_zhang', length: p.m }), 6),
                ],
              },
            ],
            p.derived,
            p.order,
          ),
          allocations: [
            {
              name: 'Lever',
              // The last derived signal, when there is one, also decides, and with 2 or more the
              // first one in `none` (Lever only, so Hold and Cash stay reachable as before).
              when: {
                all: ['trend', 'pct', ...(p.derived.length ? [`d${p.derived.length - 1}`] : [])],
                none: ['breakout', ...(p.derived.length > 1 ? ['d0'] : [])],
              },
              holdings: [{ ticker: 'X?L=2&E=0.5', weight: 100 }],
            },
            {
              name: 'Hold',
              when: { any: ['cross', 'floor'] },
              holdings: [{ ticker: 'X', weight: 100 }],
            },
            { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
          ],
        });

        const core = evaluate(strategy, { X: bars });
        const ref = refEvaluate(strategy, { X: bars });
        expect(core.map((d) => d.date)).toEqual(ref.map((d) => d.date));
        expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
        expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
        evaluated += core.length;
        if (p.derived.length > 1) derivedDays += core.length;
        for (const d of core) allocations.add(d.allocation);

        // Equity on every session from the first evaluated day (days without a decision
        // included), when every open the trades may read is a usable price.
        const first = core[0]?.date;
        const usable = (o: number | undefined) => o !== undefined && o > 0 && Number.isFinite(o);
        if (first === undefined || !bars.every((b) => b.date < first || usable(b.open))) return;
        const cashRate = (date: string) => 1 + (Date.parse(date) % 7) / 10;
        const sub = { X: bars };
        const a = backtest({ strategy, days: core, bars: sub, cashRate });
        const b = refBacktest(strategy, ref, sub, cashRate);
        expect(a.switches).toBe(b.switches);
        expectSameEquity(a, b);
        undecided += a.points.filter((pt) => !pt.decided).length;
      }),
      RUNS,
    );
    expect(evaluated).toBeGreaterThan(0);
    expect(undecided).toBeGreaterThan(0);
    expect(derivedDays).toBeGreaterThan(0);
    expect(allocations.size).toBe(3);
  });
});

// docs/indicators.md "Equity curves", "Returns" (covered days): a held ticker's bars on dates
// that are no session (another ticker it may hold, and the signal ticker, have no bar there) are
// compounded day by day: cash, synthetic leverage, financing and expense per covered day. Runs of
// up to 4 such dates in a row; both price bases; all three execution modes.
describe('core vs reference: bars between sessions (covered days)', () => {
  /** On today's split basis: prices and dividends divided by the later splits. */
  const toAdjusted = (bars: RawBar[]): RawBar[] => {
    let after = 1;
    const out = new Array<RawBar>(bars.length);
    for (let i = bars.length - 1; i >= 0; i--) {
      const b = bars[i]!;
      const f = (v: number | undefined) => (v === undefined ? undefined : v / after);
      out[i] = {
        ...b,
        open: f(b.open),
        close: b.close / after,
        divCash: b.divCash / after,
        closeIsSplitAdjusted: true,
      };
      after *= b.splitFactor;
    }
    return out;
  };
  const gapped = (seed: number) => {
    const n = 300;
    const rnd = random(seed * 7 + 1);
    const x = walk(seed, n, 0.04);
    // Y without its split (prices after it on the old basis), so Y may miss that date.
    const half = Math.floor(n / 2);
    const y = walk(seed + 50, n, 0.02).map((b, i) =>
      i < half
        ? b
        : { ...b, open: b.open! * 2, close: b.close * 2, divCash: b.divCash * 2, splitFactor: 1 },
    );
    const s = walk(seed + 90, n, 0.03);
    const dropX = new Set<string>();
    // X's split and two of its dividends always fall on dates that are no session (Y, and so S,
    // have no bar there).
    const dropY = new Set<string>([half, 63, 126].map((i) => x[i]!.date));
    for (let i = 40; i < n - 1;) {
      if (rnd() < 0.1) {
        const which = rnd() < 0.6 ? dropY : dropX;
        const len = 1 + Math.floor(rnd() * 4);
        // Keep the split bars (a dropped split would be a fake crash, not a gap).
        for (let k = 0; k < len && i < n - 1; k++, i++) {
          if (i !== half) which.add(x[i]!.date);
        }
      } else i++;
    }
    const keep = (drop: Set<string>) => (b: RawBar) => !drop.has(b.date);
    const both = new Set([...dropX, ...dropY]);
    return {
      X: x.filter(keep(dropX)),
      Y: y.filter(keep(dropY)),
      S: s.filter(keep(both)),
      dropped: both.size,
    };
  };
  /** What the cases exercised, over every step that covers a date that is no session. */
  const seen = { leveredOverGap: 0, heldXWithoutBar: 0, exDateOnGap: 0 };
  const count = (a: ReturnType<typeof backtest>, bars: Record<string, RawBar[]>) => {
    const on = (t: string) => new Map(bars[t]!.map((b) => [b.date, b]));
    const X = on('X');
    const Y = on('Y');
    const holdable = [...new Set([...X.keys(), ...Y.keys()])].sort();
    for (let i = 1; i < a.points.length; i++) {
      const [prev, cur] = [a.points[i - 1]!, a.points[i]!];
      const between = holdable.filter((d) => d > prev.date && d < cur.date);
      if (between.length === 0) continue;
      // Held over the step: the holdings at the previous close.
      const held = Object.keys(prev.weights);
      if (held.includes('X?L=3&E=0.9')) seen.leveredOverGap++;
      const heldX = held.some((t) => t.startsWith('X'));
      if (heldX && between.some((d) => !X.has(d))) seen.heldXWithoutBar++;
      for (const [t, list] of [
        ['X', X],
        ['Y', Y],
      ] as const) {
        if (!held.some((h) => h.startsWith(t))) continue;
        for (const d of between) {
          const b = list.get(d);
          if (b && (b.splitFactor !== 1 || b.divCash > 0)) seen.exDateOnGap++;
        }
      }
    }
  };
  const strategyFor = (execution: string) =>
    Strategy.parse({
      name: 'Gaps',
      account: 'taxable',
      execution,
      safeState: { holdings: [{ ticker: 'Y', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      costs: { slippageBps: 5, feePct: 0.1 },
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: { indicator: 'price', ticker: 'S', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'S', length: 10, totalReturn: true },
          tolerancePct: 0.5,
        },
        {
          id: 'B',
          type: 'compare',
          left: { indicator: 'price', ticker: 'S', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'S', length: 30, totalReturn: true },
        },
      ],
      allocations: [
        {
          name: 'Lever',
          when: { all: ['A', 'B'] },
          holdings: [{ ticker: 'X?L=3&E=0.9', weight: 100 }],
        },
        {
          name: 'Mix',
          when: { all: ['A'] },
          holdings: [
            { ticker: 'X', weight: 40 },
            { ticker: 'CASH_USD', weight: 20 },
            { ticker: 'Y', weight: 40 },
          ],
        },
        { name: 'Cash', when: { all: ['B'] }, holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
        { name: 'Y', holdings: [{ ticker: 'Y', weight: 100 }] },
      ],
    });

  for (const seed of [11, 12, 13]) {
    for (const execution of ['next_open', 'next_close', 'same_close']) {
      for (const adjusted of [false, true]) {
        it(`agrees on seed ${seed}, ${execution}, ${adjusted ? 'split-adjusted' : 'raw'} bars`, () => {
          const g = gapped(seed);
          const bars = adjusted
            ? { X: toAdjusted(g.X), Y: toAdjusted(g.Y), S: toAdjusted(g.S) }
            : { X: g.X, Y: g.Y, S: g.S };
          const strategy = strategyFor(execution);
          const cashRate = (date: string) => 1 + (Date.parse(date) % 7) / 10;
          const core = evaluate(strategy, bars);
          const ref = refEvaluate(strategy, bars);
          expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
          expect(new Set(core.map((d) => d.allocation)).size).toBeGreaterThan(2);
          const a = backtest({ strategy, days: core, bars, cashRate });
          // Gaps inside the run: sessions fewer than X's and Y's dates together.
          expect(g.dropped).toBeGreaterThan(10);
          expect(a.points.length).toBeLessThan(new Set([...g.X, ...g.Y].map((b) => b.date)).size);
          const b = refBacktest(strategy, ref, bars, cashRate);
          expect(a.switches).toBe(b.switches);
          expectSameEquity(a, b);
          count(a, bars);
        });
      }
    }
  }

  it('the cases cover leverage over a covered day, a held X without a bar there, and gap ex-dates', () => {
    expect(seen.leveredOverGap).toBeGreaterThan(0);
    expect(seen.heldXWithoutBar).toBeGreaterThan(0);
    expect(seen.exDateOnGap).toBeGreaterThan(0);
  });
});

// The core-numerics rules (docs/indicators.md "Near-ties", "ensemble", data errors, "Synthetic
// leverage"): core and reference built separately from the doc, compared here.
describe('core vs reference: core numerics', () => {
  it('near-ties at a bound of 0 (C27): the same states on returns around 0', () => {
    const s = Strategy.parse({
      name: 'Zero',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [
        {
          id: 'R',
          type: 'compare',
          left: { indicator: 'return', ticker: 'X', length: 1, totalReturn: false },
          op: '>',
          right: { threshold: 0 },
        },
        {
          id: 'Q',
          type: 'compare',
          left: { indicator: 'return', ticker: 'X', length: 2, totalReturn: false },
          op: '<',
          right: { threshold: 0 },
          tolerancePct: 1,
        },
      ],
      allocations: [
        { name: 'On', when: { all: ['R'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        { name: 'Off', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    // Day moves of 0, +-1e-13 to +-1e-10 (all ties at 0 in percent), and +-1% now and then.
    const steps = [
      0, 1e-13, -1e-13, 1e-12, -1e-12, 5e-12, -5e-12, 1e-11, -1e-11, 1e-10, 0.01, -0.01,
    ];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...steps), { minLength: 3, maxLength: 60 }), (moves) => {
        const closes = [100];
        for (const m of moves) closes.push(closes.at(-1)! * (1 + m));
        const list = closes.map((close, i) => ({
          date: new Date(Date.UTC(2021, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
          close,
          closeIsSplitAdjusted: false,
          divCash: 0,
          splitFactor: 1,
        }));
        const core = evaluate(s, { X: list });
        const ref = refEvaluate(s, { X: list });
        expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
        expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
      }),
      { numRuns: 300, seed: 27 },
    );
  });

  it('the ensemble count: the same verdict for every count, M up to 40, tricky thresholds', () => {
    const thresholds = new Set<number>([
      0.5, 0.6, 1, 0.1, 1e-7, 1.5e-7, 1e-12, 0.33333333333333337, 0.83, 0.84, 0.3333, 0.6666666667,
      0.5000000001, 0.5000000002, 0.4999999999,
    ]);
    for (let m = 1; m <= 40; m++) {
      for (let k = 1; k <= m; k++) {
        thresholds.add(k / m);
        // Just above and below each share, inside and outside the 1e-9 tie.
        for (const d of [1e-12, 1e-10, 1e-8]) {
          thresholds.add(Math.min(1, (k / m) * (1 + d)));
          thresholds.add((k / m) * (1 - d));
        }
      }
    }
    let ties = 0;
    const differ: string[] = [];
    for (const t of thresholds) {
      for (let m = 1; m <= 40; m++) {
        const n = refAtLeastN(t, m);
        for (let count = 0; count <= m; count++) {
          if (atLeast(count, m, t) !== count >= n) differ.push(`${count} of ${m} at ${t}`);
          // A share exactly at N counts against a threshold just above it (the 1e-9 tie).
          if (count === n && count / m < t) ties++;
        }
      }
    }
    expect(differ).toEqual([]);
    expect(ties).toBeGreaterThan(0);
  });

  it('price, sma and close volatility: no value at the same places on bad values', () => {
    const bad = [0, -1, NaN, Infinity, -Infinity];
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            { weight: 1, arbitrary: fc.constantFrom(...bad) },
            { weight: 12, arbitrary: fc.double({ min: 1, max: 200, noNaN: true }) },
          ),
          { minLength: 0, maxLength: 40 },
        ),
        fc.integer({ min: 1, max: 6 }),
        (values, n) => {
          const same = (a: (number | undefined)[], b: (number | undefined)[]) => {
            expect(a.length).toBe(b.length);
            a.forEach((x, i) => {
              const y = b[i];
              if (x === undefined || y === undefined) expect(x, `bar ${i}`).toBe(y);
              else expect(Math.abs(x - y) <= 1e-9 * Math.abs(y), `bar ${i}`).toBe(true);
            });
          };
          same(price(values), refPriceValue(values));
          same(sma(values, n), refSma(values, n));
          if (n >= 2) same(volatility(values, n), refVolatility(values, n));
        },
      ),
      { numRuns: 500, seed: 3 },
    );
  });

  describe.each(MODELS)(
    'synthetic leverage under next_open, the %s model',
    (label, coreModel, refModel) => {
      const fund = 'X?L=3&E=0.9';
      const same = 'X?E=0.9&L=3';
      const targets = [
        [{ ticker: fund, weight: 100 }],
        [{ ticker: same, weight: 100 }],
        [
          { ticker: fund, weight: 60 },
          { ticker: 'CASH_USD', weight: 40 },
        ],
        [{ ticker: 'X', weight: 100 }],
        [{ ticker: 'CASH_USD', weight: 100 }],
      ];
      /** Random sessions with a dividend now and then and, with `crash`, a night of -30% to -45%. */
      const sessions = (seed: number, n: number, crash: boolean): RawBar[] => {
        const rnd = random(seed);
        const out: RawBar[] = [];
        let close = 100;
        for (let i = 0; i < n; i++) {
          const night = crash && rnd() < 0.05 ? -0.3 - rnd() * 0.15 : (rnd() - 0.5) * 0.04;
          const open = close * (1 + night);
          const divCash = rnd() < 0.1 ? open * 0.01 : 0;
          close = open * (1 + (rnd() - 0.5) * 0.04);
          out.push({
            date: new Date(Date.UTC(2022, 0, 3) + i * 86_400_000).toISOString().slice(0, 10),
            open,
            close,
            closeIsSplitAdjusted: false,
            divCash,
            splitFactor: 1,
          });
        }
        return out;
      };
      const plan = (seed: number, list: RawBar[]): StrategyDay[] => {
        const rnd = random(seed + 1000);
        return list.map((b) => ({
          date: b.date,
          signals: {},
          allocation: 'p',
          holdings: targets[Math.floor(rnd() * targets.length)]!,
          ties: [],
        }));
      };
      const testfol = coreModel.synthetic === 'testfol';
      const run = (seed: number, crash: boolean) => {
        const list = sessions(seed, 120, crash);
        const days = plan(seed, list);
        const strategy = {
          execution: 'next_open' as const,
          costs: { slippageBps: 5, feePct: 0.1 },
          model: coreModel,
        };
        const refStrategy = { ...strategy, model: refModel };
        const cashRate = (date: string) => 1 + (Date.parse(date) % 5) / 10;
        const outcome = <T>(f: () => T): T | Error => {
          try {
            return f();
          } catch (e) {
            return e as Error;
          }
        };
        return {
          a: outcome(() => backtest({ strategy, days, bars: { X: list }, cashRate })),
          b: outcome(() => refBacktest(refStrategy, days, { X: list }, cashRate)),
        };
      };

      it('the daily-reset split: equity within 1e-9 on random sessions with dividends', () => {
        for (const seed of [11, 12, 13, 14, 15]) {
          const { a, b } = run(seed, false);
          if (a instanceof Error || b instanceof Error) throw a instanceof Error ? a : b;
          expect(a.switches).toBe(b.switches);
          expectSameEquity(a, b);
        }
      });

      it('worthless opens: both give 0 on the same sessions; a whole day below -100% floored (testfol) or failing on both (saku-v0)', () => {
        const seen = { wiped: 0, part: 0, dayBelow: 0, floored: 0 };
        for (let seed = 1; seed <= 60; seed++) {
          const { a, b } = run(seed, true);
          if (a instanceof Error || b instanceof Error) {
            // testfol floors every finite day at or below -100%: nothing fails on good data.
            if (testfol) throw a instanceof Error ? a : b;
            expect(a instanceof Error && b instanceof Error, `seed ${seed}`).toBe(true);
            // saku-v0: a whole day below -100% with an open above 0 fails (it has no floor).
            expect((a as Error).message, `seed ${seed}`).toMatch(/growth/);
            expect((b as Error).message, `seed ${seed}`).toMatch(/growth/);
            seen.dayBelow++;
            continue;
          }
          expect(a.switches, `seed ${seed}`).toBe(b.switches);
          expect(a.points.map((p) => p.date)).toEqual(b.dates);
          // The same floored days on both sides (ticker, date and base return).
          expect(
            a.floored?.map((f) => [f.ticker, f.date]),
            `seed ${seed}`,
          ).toEqual(b.floored?.map((f) => [f.ticker, f.date]));
          (a.floored ?? []).forEach((f, i) =>
            expect(Math.abs(f.baseReturn - b.floored![i]!.baseReturn)).toBeLessThanOrEqual(1e-12),
          );
          if (a.floored) seen.floored++;
          if (!testfol) expect(a.floored).toBeUndefined();
          a.points.forEach((p, i) => {
            const theirs = b.equity[i]!;
            if (theirs === 0) expect(p.equity, `seed ${seed} ${p.date}`).toBe(0);
            else
              expect(
                Math.abs(p.equity! / theirs - 1),
                `seed ${seed} ${p.date}`,
              ).toBeLessThanOrEqual(1e-9);
          });
          if (a.points.some((p) => p.equity === 0)) seen.wiped++;
          if (a.points.some((p) => p.equity! > 0 && Object.values(p.weights).includes(0))) {
            seen.part++;
          }
        }
        expect(seen.wiped).toBeGreaterThan(0);
        expect(seen.part).toBeGreaterThan(0);
        if (testfol) expect(seen.floored).toBeGreaterThan(0);
        else expect(seen.dayBelow).toBeGreaterThan(0);
      });

      it('the worked cases: dead opens held, bought, half in cash, and a night from the last bar', () => {
        const day = (i: number) =>
          new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
        const mk = (closes: number[], opens: number[]): RawBar[] =>
          closes.map((close, i) => ({
            date: day(i),
            open: opens[i]!,
            close,
            closeIsSplitAdjusted: false,
            divCash: 0,
            splitFactor: 1,
          }));
        const half = [
          { ticker: 'X?L=3', weight: 50 },
          { ticker: 'CASH_USD', weight: 50 },
        ];
        const one = (ticker: string) => [{ ticker, weight: 100 }];
        const crash = mk([100, 100, 100, 101], [100, 100, 60, 100]);
        const cases: [string, { ticker: string; weight: number }[][], RawBar[]][] = [
          ['held through a dead open', [0, 1, 2, 3].map(() => one('X?L=3')), crash],
          [
            'held 50/50 through C0 100, O 60, C 80',
            [half, half, half, half],
            mk([100, 100, 80, 80], [100, 100, 60, 80]),
          ],
          ['bought 50/50 at a dead open', [one('CASH_USD'), half, half, half], crash],
          [
            'bought 100% at a dead open',
            [one('CASH_USD'), one('X?L=3'), one('X?L=3'), one('X?L=3')],
            crash,
          ],
          [
            'bought after a session without the base bar',
            [one('CASH_USD'), one('X?L=3'), one('X?L=3'), one('X?L=3')],
            mk([100, 0, 104, 106], [100, 0, 102, 105]).filter((_, i) => i !== 1),
          ],
        ];
        const strategy = {
          execution: 'next_open' as const,
          costs: { slippageBps: 5, feePct: 0.1 },
          model: coreModel,
        };
        const refStrategy = { ...strategy, model: refModel };
        for (const [name, targets, list] of cases) {
          const days: StrategyDay[] = targets.map((holdings, i) => ({
            date: day(i),
            signals: {},
            allocation: String(i),
            holdings,
            ties: [],
          }));
          const a = backtest({ strategy, days, bars: { X: list }, cashRate: () => 4 });
          const b = refBacktest(refStrategy, days, { X: list }, () => 4);
          expect(a.floored, name).toEqual(b.floored);
          expect(
            a.points.map((p) => p.date),
            name,
          ).toEqual(b.dates);
          expect(a.switches, name).toBe(b.switches);
          a.points.forEach((p, i) => {
            const theirs = b.equity[i]!;
            if (theirs === 0) expect(p.equity, `${name} ${p.date}`).toBe(0);
            else
              expect(Math.abs(p.equity! / theirs - 1), `${name} ${p.date}`).toBeLessThanOrEqual(
                1e-12,
              );
          });
        }
        // Fault cases: a held fund over an untraded session whose base opens at 0 or NaN is bad
        // data; both throw, neither reads it as a fund worth 0.
        for (const open of [0, Number.NaN]) {
          const list = mk([100, 100, 100, 101], [100, 100, open, 100]);
          const days: StrategyDay[] = [0, 1, 2, 3].map((i) => ({
            date: day(i),
            signals: {},
            allocation: String(i),
            holdings: one('X?L=3'),
            ties: [],
          }));
          expect(() => backtest({ strategy, days, bars: { X: list }, cashRate: () => 4 })).toThrow(
            /X has no usable open/,
          );
          expect(() => refBacktest(refStrategy, days, { X: list }, () => 4)).toThrow(
            /X has no usable open/,
          );
        }
      });
    },
  );
});
