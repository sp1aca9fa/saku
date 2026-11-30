// Strategy check refusals (refusals.ts): each rule refuses at check, the strategy still parses
// (as written and as stored), and its nearest allowed neighbor is not refused.
import { describe, expect, it } from 'vitest';
import { compareStep, pointsPairStep } from './engine';
import { LEGACY_MODEL, REGISTRATION_MODEL, readsTotalReturn } from './engine-model';
import { type RefusalCode, comparisonRefusalsOf, strategyRefusals } from './refusals';
import { Strategy, parseStoredStrategy } from './schema';

const tr = (o: Record<string, unknown>) => ({ ticker: 'AAA', totalReturn: true, ...o });
const level = (threshold: number) => ({ threshold });

/** A strategy with one compare signal (or none), holding AAA while it is true. */
const withCompare = (
  c?: { left: unknown; op?: string; right: unknown; tolerancePct?: number },
  o: { account?: string; cash?: string } = {},
) => ({
  name: 'T',
  account: o.account ?? 'taxable',
  safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: c ? [{ id: 'A', type: 'compare', op: '>', ...c }] : [],
  allocations: [
    ...(c
      ? [{ name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] }]
      : []),
    { name: 'Out', holdings: [{ ticker: o.cash ?? 'CASH_USD', weight: 100 }] },
  ],
});

const codes = (written: unknown): RefusalCode[] =>
  strategyRefusals(Strategy.parse(written)).map((r) => r.code);

/** Each case: a strategy refused by exactly these codes. */
const REFUSED: [string, unknown, RefusalCode[]][] = [
  // C26 interim (decisions log 2026-11-11).
  [
    'a total-return price against a fixed level',
    withCompare({ left: tr({ indicator: 'price' }), right: level(100) }),
    ['trPriceAgainstLevel'],
  ],
  [
    'a fixed level against a total-return high',
    withCompare({ left: level(100), right: tr({ indicator: 'high', length: 5 }) }),
    ['trPriceAgainstLevel'],
  ],
  [
    'a total-return average against a percentage',
    withCompare({
      left: tr({ indicator: 'sma', length: 5 }),
      right: tr({ indicator: 'return', length: 5 }),
    }),
    ['trPriceAgainstLevel'],
  ],
  [
    "two funds' prices",
    withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'sma', ticker: 'BBB', length: 5 }),
    }),
    ['twoFunds'],
  ],
  [
    'a plain price against a total-return average',
    withCompare({
      left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
      right: tr({ indicator: 'sma', length: 5 }),
    }),
    ['plainAgainstTotalReturn'],
  ],
  // C111 and the account type.
  [
    'a strategy that may hold CASH_BASE',
    withCompare(undefined, { cash: 'CASH_BASE' }),
    ['cashBase'],
  ],
  ['an account other than taxable', withCompare(undefined, { account: 'tax_free' }), ['account']],
  // C33: a price against its own high or low, no delay.
  [
    'a price above its own high',
    withCompare({ left: tr({ indicator: 'price' }), right: tr({ indicator: 'high', length: 20 }) }),
    ['ownHighLow'],
  ],
  [
    'its own low below a price',
    withCompare({
      left: tr({ indicator: 'low', length: 20 }),
      op: '<',
      right: tr({ indicator: 'price' }),
    }),
    ['ownHighLow'],
  ],
  // Comparisons that never change (docs/indicators.md "Fixed levels").
  [
    'an average against its own high of a length at least as long',
    withCompare({
      left: tr({ indicator: 'sma', length: 20 }),
      right: tr({ indicator: 'high', length: 20 }),
    }),
    ['smaAgainstHighLow'],
  ],
  [
    'an average against its own longer low',
    withCompare({
      left: tr({ indicator: 'sma', length: 20 }),
      op: '<',
      right: tr({ indicator: 'low', length: 50 }),
    }),
    ['smaAgainstHighLow'],
  ],
  [
    'a drawdown against 0',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(0) }),
    ['drawdownEdge'],
  ],
  [
    'a drawdown against a level above 0',
    withCompare({ left: level(5), right: tr({ indicator: 'drawdown', length: 5 }) }),
    ['drawdownEdge'],
  ],
  [
    'a volatility against a level below 0, the level on the left',
    withCompare({ left: level(-1), right: tr({ indicator: 'volatility', length: 20 }) }),
    ['volatilityEdge'],
  ],
  [
    'a volatility against 0',
    withCompare({ left: tr({ indicator: 'volatility', length: 20 }), right: level(0) }),
    ['volatilityEdge'],
  ],
  // A drawdown or a return is above -100: a level of -100 or below never changes.
  [
    'a drawdown against -100',
    withCompare({ left: tr({ indicator: 'drawdown', length: 20 }), op: '<', right: level(-100) }),
    ['belowFloor'],
  ],
  [
    'a level below -100 against a return',
    withCompare({ left: level(-150), right: tr({ indicator: 'return', length: 5 }) }),
    ['belowFloor'],
  ],
  // Points bands with an edge the indicator never crosses (requirements 05 "Tolerance
  // semantics"): at each boundary, for `>` and `<`, the level on either side.
  [
    'a volatility below 20 with a tolerance of 25 (lower edge -5)',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      op: '<',
      right: level(20),
      tolerancePct: 25,
    }),
    ['pointsVolatilityEdge'],
  ],
  [
    'a volatility above 1 with a tolerance of 1 (lower edge exactly 0)',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      right: level(1),
      tolerancePct: 1,
    }),
    ['pointsVolatilityEdge'],
  ],
  [
    'a level of 25 above a volatility with a tolerance of 25, the level on the left',
    withCompare({
      left: level(25),
      right: tr({ indicator: 'volatility', length: 20 }),
      tolerancePct: 25,
    }),
    ['pointsVolatilityEdge'],
  ],
  [
    'a drawdown below -5 with a tolerance of 10 (upper edge 5)',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      op: '<',
      right: level(-5),
      tolerancePct: 10,
    }),
    ['pointsDrawdownEdge'],
  ],
  [
    'a drawdown above -3 with a tolerance of 3 (upper edge exactly 0)',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-3), tolerancePct: 3 }),
    ['pointsDrawdownEdge'],
  ],
  [
    'a level of -0.3 below a drawdown with a tolerance of 0.3, the level on the left',
    withCompare({
      left: level(-0.3),
      op: '<',
      right: tr({ indicator: 'drawdown', length: 20 }),
      tolerancePct: 0.3,
    }),
    ['pointsDrawdownEdge'],
  ],
  [
    'a return above -95 with a tolerance of 5 (lower edge exactly -100)',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: level(-95),
      tolerancePct: 5,
    }),
    ['pointsBelowFloor'],
  ],
  [
    'a level of -90 below a drawdown with a tolerance of 10, the level on the left',
    withCompare({
      left: level(-90),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
      tolerancePct: 10,
    }),
    ['pointsBelowFloor'],
  ],
  [
    'a return against -95.433 with a tolerance of 4.567: exactly -100 on the written decimals',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      op: '<',
      right: level(-95.433),
      tolerancePct: 4.567,
    }),
    ['pointsBelowFloor'],
  ],
  [
    // In float64 -95.43299999999999 - 4.567 rounds to -100; the written decimals give
    // -99.99999999999999, which is within the tie room (about 9.5e-8) of -100.
    'a return against -95.43299999999999 with a tolerance of 4.567: within the tie room of -100',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: level(-95.43299999999999),
      tolerancePct: 4.567,
    }),
    ['pointsBelowFloor'],
  ],
  // The points edges apply at any t, 0 included (requirements 05 "Tolerance semantics"): at t 0
  // the tie room 1e-9 x 99.99999995 alone keeps the edge from being crossed.
  [
    'a return above -99.99999995 with a tolerance of 0 (within the tie room of -100)',
    withCompare({ left: tr({ indicator: 'return', length: 20 }), right: level(-99.99999995) }),
    ['pointsBelowFloor'],
  ],
  [
    'a level of -99.99999995 below a drawdown with a tolerance of 0',
    withCompare({ left: level(-99.99999995), op: '<', right: tr({ indicator: 'drawdown' }) }),
    ['pointsBelowFloor'],
  ],
  // Its own tolerance 0 rule already refuses it: only that code.
  [
    'a return above -100 with a tolerance of 0: belowFloor only',
    withCompare({ left: tr({ indicator: 'return', length: 20 }), right: level(-100) }),
    ['belowFloor'],
  ],
  // At and inside the tie room w = 1e-9 x max(t, |level|) of each bound: a crossing must clear
  // the edge by more than w (requirements 05 "Tolerance semantics").
  [
    'a drawdown above -3 with a tolerance of 2.999999997 (the edge -3e-9, at the room)',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: level(-3),
      tolerancePct: 2.999999997,
    }),
    ['pointsDrawdownEdge'],
  ],
  [
    'a level of -3 below a drawdown with a tolerance of 2.999999998 (inside the room)',
    withCompare({
      left: level(-3),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
      tolerancePct: 2.999999998,
    }),
    ['pointsDrawdownEdge'],
  ],
  [
    'a level of 1 above a volatility with a tolerance of 0.999999999 (the edge 1e-9, at the room)',
    withCompare({
      left: level(1),
      right: tr({ indicator: 'volatility', length: 20 }),
      tolerancePct: 0.999999999,
    }),
    ['pointsVolatilityEdge'],
  ],
  [
    'a volatility below 1 with a tolerance of 0.9999999995 (inside the room)',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      op: '<',
      right: level(1),
      tolerancePct: 0.9999999995,
    }),
    ['pointsVolatilityEdge'],
  ],
  [
    'a return above -95 with a tolerance of 4.999999905 (the edge -100 + 9.5e-8, at the room)',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: level(-95),
      tolerancePct: 4.999999905,
    }),
    ['pointsBelowFloor'],
  ],
  [
    'a level of -95 below a drawdown with a tolerance of 4.99999995 (inside the room)',
    withCompare({
      left: level(-95),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
      tolerancePct: 4.99999995,
    }),
    ['pointsBelowFloor'],
  ],
  // A drawdown against a drawdown or a return: d stays within 100 of 0 on one side, so a points
  // band of t >= 100 - 1e-7 has an edge that is never crossed (either side, either operator).
  [
    "a drawdown against another fund's drawdown with a tolerance of 100",
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: tr({ indicator: 'drawdown', ticker: 'BBB', length: 20 }),
      tolerancePct: 100,
    }),
    ['pointsBandTooWide'],
  ],
  [
    'a drawdown against a drawdown with a tolerance of 99.9999999 (100 - 1e-7, at the room)',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      op: '<',
      right: tr({ indicator: 'drawdown', ticker: 'BBB' }),
      tolerancePct: 99.9999999,
    }),
    ['pointsBandTooWide'],
  ],
  [
    "a drawdown against another fund's return with a tolerance of 150",
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: tr({ indicator: 'return', ticker: 'BBB', length: 20 }),
      tolerancePct: 150,
    }),
    ['pointsBandTooWide'],
  ],
  [
    'a return below a drawdown with a tolerance of 100, the drawdown on the right',
    withCompare({
      left: tr({ indicator: 'return', ticker: 'BBB', length: 20 }),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
      tolerancePct: 100,
    }),
    ['pointsBandTooWide'],
  ],
  [
    'a drawdown against -50 with a tolerance of 60: both edges out of reach',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-50), tolerancePct: 60 }),
    ['pointsDrawdownEdge', 'pointsBelowFloor'],
  ],
  [
    'a drawdown against -100 with a tolerance: the tolerance 0 rule only',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-100), tolerancePct: 5 }),
    ['belowFloor'],
  ],
  [
    'a drawdown against 0 with a tolerance: the tolerance 0 rule only',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(0), tolerancePct: 2 }),
    ['drawdownEdge'],
  ],
  [
    'a volatility against 0 with a tolerance: the tolerance 0 rule only',
    withCompare({
      left: level(0),
      right: tr({ indicator: 'volatility', length: 20 }),
      tolerancePct: 2,
    }),
    ['volatilityEdge'],
  ],
  // One series' high or low against its own high or low: one side never crosses the other.
  [
    'a high above its own low (upper > lower: turns true at most once)',
    withCompare({
      left: tr({ indicator: 'high', length: 20 }),
      right: tr({ indicator: 'low', length: 20 }),
    }),
    ['highLowPair'],
  ],
  [
    'a low above its own longer high (lower > upper: never true)',
    withCompare({
      left: tr({ indicator: 'low', length: 5 }),
      right: tr({ indicator: 'high', length: 50 }),
    }),
    ['highLowPair'],
  ],
  [
    'a longer high above its shorter high',
    withCompare({
      left: tr({ indicator: 'high', length: 50 }),
      right: tr({ indicator: 'high', length: 20 }),
      tolerancePct: 3,
    }),
    ['highLowPair'],
  ],
  [
    'a shorter high below its longer high',
    withCompare({
      left: tr({ indicator: 'high', length: 20 }),
      op: '<',
      right: tr({ indicator: 'high', length: 50 }),
    }),
    ['highLowPair'],
  ],
  [
    'a plain low against its own plain longer low',
    withCompare({
      left: { indicator: 'low', ticker: 'AAA', length: 10, totalReturn: false },
      op: '<',
      right: { indicator: 'low', ticker: 'AAA', length: 30, totalReturn: false },
    }),
    ['highLowPair'],
  ],
  [
    "two funds' highs: two funds only, not a high-low pair",
    withCompare({
      left: tr({ indicator: 'high', length: 20 }),
      right: tr({ indicator: 'high', ticker: 'BBB', length: 50 }),
    }),
    ['twoFunds'],
  ],
  // The same value on both sides: every day a tie.
  [
    'a price against itself',
    withCompare({ left: tr({ indicator: 'price' }), right: tr({ indicator: 'price' }) }),
    ['identicalOperands'],
  ],
  [
    'a high against the same high: identical only',
    withCompare({
      left: tr({ indicator: 'high', length: 20 }),
      right: tr({ indicator: 'high', length: 20 }),
    }),
    ['identicalOperands'],
  ],
  [
    'a volatility without a method against the same with method close, with a tolerance',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      right: tr({ indicator: 'volatility', length: 20, method: 'close' }),
      tolerancePct: 5,
    }),
    ['identicalOperands'],
  ],
  // A fixed level on both sides: neither side moves (checked before the same value).
  ['two different levels', withCompare({ left: level(5), right: level(3) }), ['twoLevels']],
  [
    'the same level on both sides: two levels, not identical',
    withCompare({ left: level(5), right: level(5), tolerancePct: 150 }),
    ['twoLevels'],
  ],
  // Ordered pairs: one side is never above the other.
  [
    "a volatility against another fund's drawdown",
    withCompare({
      left: tr({ indicator: 'volatility', length: 20, method: 'parkinson' }),
      op: '<',
      right: tr({ indicator: 'drawdown', ticker: 'BBB', length: 5 }),
    }),
    ['volatilityAgainstDrawdown'],
  ],
  [
    'a plain all-time drawdown against a total-return volatility, the drawdown on the left',
    withCompare({
      left: { indicator: 'drawdown', ticker: 'AAA', totalReturn: false },
      right: tr({ indicator: 'volatility', length: 2 }),
    }),
    ['volatilityAgainstDrawdown'],
  ],
  [
    'two drawdowns of one series at different lengths',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 5 }),
      op: '<',
      right: tr({ indicator: 'drawdown', length: 50 }),
    }),
    ['drawdownPair'],
  ],
  [
    'a drawdown against its own all-time drawdown',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: tr({ indicator: 'drawdown', length: 250 }),
    }),
    ['drawdownPair'],
  ],
  [
    'a drawdown one day longer than its own return',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 21 }),
      right: tr({ indicator: 'return', length: 20 }),
    }),
    ['drawdownAgainstReturn'],
  ],
  [
    'its own return below an all-time drawdown',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
    }),
    ['drawdownAgainstReturn'],
  ],
  [
    'a total-return return against its own plain return of the same length',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: { indicator: 'return', ticker: 'AAA', length: 5, totalReturn: false },
    }),
    ['returnTotalAgainstPlain'],
  ],
  // Length 1: sma, ema, high, low read as the price, drawdown as the level 0.
  [
    'a 1-day SMA against the price',
    withCompare({ left: tr({ indicator: 'sma', length: 1 }), right: tr({ indicator: 'price' }) }),
    ['lengthOne'],
  ],
  [
    'the price against a 1-day EMA',
    withCompare({ left: tr({ indicator: 'price' }), right: tr({ indicator: 'ema', length: 1 }) }),
    ['lengthOne'],
  ],
  [
    'a 1-day EMA against its own 20-day high',
    withCompare({
      left: tr({ indicator: 'ema', length: 1 }),
      right: tr({ indicator: 'high', length: 20 }),
    }),
    ['lengthOne'],
  ],
  [
    'a 1-day drawdown against -5',
    withCompare({ left: tr({ indicator: 'drawdown', length: 1 }), right: level(-5) }),
    ['lengthOne'],
  ],
  [
    "a 1-day drawdown against another fund's 20-day drawdown",
    withCompare({
      left: tr({ indicator: 'drawdown', length: 1 }),
      right: tr({ indicator: 'drawdown', ticker: 'BBB', length: 20 }),
    }),
    ['lengthOne'],
  ],
  [
    'a 1-day drawdown against -5 with a tolerance of 5: still a percent-unit operand',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 1 }),
      right: level(-5),
      tolerancePct: 5,
    }),
    ['lengthOne', 'pointsDrawdownEdge'],
  ],
  [
    'a 1-day high against its own low: the rule as written',
    withCompare({
      left: tr({ indicator: 'high', length: 1 }),
      right: tr({ indicator: 'low', length: 20 }),
    }),
    ['highLowPair'],
  ],
  [
    "an average against another fund's longer high: two funds only (not bounded)",
    withCompare({
      left: tr({ indicator: 'sma', length: 20 }),
      right: tr({ indicator: 'high', ticker: 'BBB', length: 50 }),
    }),
    ['twoFunds'],
  ],
  [
    'a total-return price against its own plain high: mixed only (not bounded today)',
    withCompare({
      left: tr({ indicator: 'price' }),
      right: { indicator: 'high', ticker: 'AAA', length: 20, totalReturn: false },
    }),
    ['plainAgainstTotalReturn'],
  ],
  [
    'a relative band of 100%',
    withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'sma', length: 5 }),
      tolerancePct: 100,
    }),
    ['band100'],
  ],
];

/** Each case: the nearest allowed neighbor of a refusal above. */
const ALLOWED: [string, unknown][] = [
  // An omitted totalReturn reads the total-return series under the current model (requirements
  // 05 "Signals"), never refused for the omission itself.
  [
    'an omitted totalReturn against its own total-return average',
    withCompare({
      left: { indicator: 'price', ticker: 'AAA' },
      right: tr({ indicator: 'sma', length: 5 }),
    }),
  ],
  [
    'an omitted totalReturn on a percentage against a level',
    withCompare({ left: { indicator: 'volatility', ticker: 'AAA', length: 20 }, right: level(25) }),
  ],
  [
    'a fund against its own average, total return',
    withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'sma', length: 5 }),
      tolerancePct: 3,
    }),
  ],
  [
    'a fund against its own average, plain',
    withCompare({
      left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
      right: { indicator: 'sma', ticker: 'AAA', length: 5, totalReturn: false },
    }),
  ],
  [
    'a total-return volatility against a level, no tolerance',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      op: '<',
      right: level(25),
    }),
  ],
  [
    "two funds' returns",
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: tr({ indicator: 'return', ticker: 'BBB', length: 5 }),
    }),
  ],
  [
    'a drawdown against a level just below 0',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-0.01) }),
  ],
  [
    'a volatility against a level just above 0',
    withCompare({ left: tr({ indicator: 'volatility', length: 20 }), right: level(0.01) }),
  ],
  [
    'a drawdown against a level just above -100',
    withCompare({ left: tr({ indicator: 'drawdown' }), op: '<', right: level(-99.99) }),
  ],
  [
    'a return against -99',
    withCompare({ left: tr({ indicator: 'return', length: 5 }), right: level(-99) }),
  ],
  [
    'an average against the next length',
    withCompare({
      left: tr({ indicator: 'sma', length: 5 }),
      right: tr({ indicator: 'sma', length: 6 }),
    }),
  ],
  [
    'a band just below 100% on prices (no percent operand)',
    withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'ema', length: 5 }),
      tolerancePct: 99,
    }),
  ],
  [
    'an average against its own shorter high',
    withCompare({
      left: tr({ indicator: 'sma', length: 20 }),
      right: tr({ indicator: 'high', length: 19 }),
    }),
  ],
  [
    'a band just below 100%',
    withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'sma', length: 5 }),
      tolerancePct: 99.99,
    }),
  ],
  [
    'a 1-day SMA against a 20-day SMA',
    withCompare({
      left: tr({ indicator: 'sma', length: 1 }),
      right: tr({ indicator: 'sma', length: 20 }),
    }),
  ],
  [
    'a 1-day drawdown against a return',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 1 }),
      right: tr({ indicator: 'return', length: 5 }),
    }),
  ],
  [
    'a 2-day EMA against the price',
    withCompare({ left: tr({ indicator: 'ema', length: 2 }), right: tr({ indicator: 'price' }) }),
  ],
  [
    "two funds' drawdowns at different lengths",
    withCompare({
      left: tr({ indicator: 'drawdown', length: 20 }),
      right: tr({ indicator: 'drawdown', ticker: 'BBB', length: 50 }),
    }),
  ],
  [
    "one fund's total-return drawdown against its plain drawdown",
    withCompare({
      left: tr({ indicator: 'drawdown', length: 20 }),
      right: { indicator: 'drawdown', ticker: 'AAA', length: 50, totalReturn: false },
    }),
  ],
  [
    'a drawdown against its own return of the same length',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 20 }),
      right: tr({ indicator: 'return', length: 20 }),
    }),
  ],
  [
    "a drawdown against another fund's return",
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: tr({ indicator: 'return', ticker: 'BBB', length: 20 }),
    }),
  ],
  [
    'a total-return return against its own plain return of another length',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: { indicator: 'return', ticker: 'AAA', length: 10, totalReturn: false },
    }),
  ],
  [
    "a total-return return against another fund's plain return",
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: { indicator: 'return', ticker: 'BBB', length: 5, totalReturn: false },
    }),
  ],
  // Just inside each points edge (requirements 05 "Tolerance semantics").
  [
    'a drawdown above -3 with a tolerance of 2.99',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-3), tolerancePct: 2.99 }),
  ],
  [
    'a level of -10 against a drawdown with a tolerance of 0.5',
    withCompare({ left: level(-10), right: tr({ indicator: 'drawdown' }), tolerancePct: 0.5 }),
  ],
  [
    'a volatility below 1 with a tolerance of 0.99',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      op: '<',
      right: level(1),
      tolerancePct: 0.99,
    }),
  ],
  [
    'a return above -95 with a tolerance of 4.99',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: level(-95),
      tolerancePct: 4.99,
    }),
  ],
  [
    'a level of -90 below a drawdown with a tolerance of 9.99',
    withCompare({
      left: level(-90),
      op: '<',
      right: tr({ indicator: 'drawdown' }),
      tolerancePct: 9.99,
    }),
  ],
  // Just outside each points edge's tie room (w = 1e-9 x max(t, |level|)).
  [
    'a drawdown above -3 with a tolerance of 2.999999996 (4e-9 below the edge 0, w 3e-9)',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: level(-3),
      tolerancePct: 2.999999996,
    }),
  ],
  [
    'a level of 1 above a volatility with a tolerance of 0.999999998 (2e-9 above 0, w 1e-9)',
    withCompare({
      left: level(1),
      right: tr({ indicator: 'volatility', length: 20 }),
      tolerancePct: 0.999999998,
    }),
  ],
  [
    'a return above -95 with a tolerance of 4.9999999 (1e-7 above -100, w 9.5e-8)',
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: level(-95),
      tolerancePct: 4.9999999,
    }),
  ],
  [
    'a drawdown against a drawdown with a tolerance of 99.99999989 (below 100 - 1e-7)',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      right: tr({ indicator: 'drawdown', ticker: 'BBB' }),
      tolerancePct: 99.99999989,
    }),
  ],
  [
    "two funds' returns with a tolerance of 100: points, not band100",
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: tr({ indicator: 'return', ticker: 'BBB', length: 5 }),
      tolerancePct: 100,
    }),
  ],
  ['a strategy holding CASH_USD', withCompare(undefined, { cash: 'CASH_USD' })],
  // Just outside the tie room at t 0: -99.9999998 - 0 + 100 is 2e-7, above w (about 1e-7).
  [
    'a return above -99.9999998 with a tolerance of 0',
    withCompare({ left: tr({ indicator: 'return', length: 20 }), right: level(-99.9999998) }),
  ],
  ['no signals, taxable', withCompare()],
];

describe('strategyRefusals', () => {
  it.each(REFUSED)(
    '%s: refused at check, still parses (as written and as stored)',
    (_, written, expected) => {
      expect(codes(written)).toEqual(expected);
      expect(Strategy.safeParse(written).success).toBe(true);
      // A stored version is read with the stored schema, which knows nothing of these rules.
      const stored = JSON.parse(JSON.stringify(Strategy.parse(written)));
      expect(parseStoredStrategy(stored, REGISTRATION_MODEL.modelKeys).data).toEqual(
        Strategy.parse(written),
      );
    },
  );

  // docs/analytics.md "Parameter sweep": a sweep variant gets the comparison refusals only, not
  // the registration-only account and CASH_BASE gates.
  it('comparison refusals only: no account or cashBase gate', () => {
    const s = Strategy.parse(
      withCompare(
        { left: tr({ indicator: 'drawdown' }), right: level(0) },
        { account: 'tax_free', cash: 'CASH_BASE' },
      ),
    );
    expect(strategyRefusals(s).map((r) => r.code)).toEqual(['account', 'cashBase', 'drawdownEdge']);
    expect(comparisonRefusalsOf(s)).toEqual([
      { code: 'drawdownEdge', path: ['signals', 0], values: { level: 0 } },
    ]);
    expect(
      comparisonRefusalsOf(Strategy.parse(withCompare(undefined, { account: 'tax_free' }))),
    ).toEqual([]);
    expect(() => comparisonRefusalsOf({ ...s, model: undefined } as never)).toThrow('engine model');
  });

  it.each(ALLOWED)('%s: not refused', (_, written) => {
    expect(codes(written)).toEqual([]);
  });

  // The band rules are read under the strategy's model (docs/analytics.md "Parameter sweep": a
  // sweep variant of a legacy version keeps relative bands).
  it('under the legacy model: a tolerance on a percent comparison is refused, no points edges', () => {
    const legacyRefusals = (written: unknown) =>
      strategyRefusals({ ...Strategy.parse(written), model: LEGACY_MODEL });
    const legacyCodes = (written: unknown) => legacyRefusals(written).map((r) => r.code);
    const dd = tr({ indicator: 'drawdown' });
    const band = withCompare({ left: dd, right: level(-20), tolerancePct: 2 });
    expect(codes(band)).toEqual([]);
    expect(legacyRefusals(band)).toEqual([
      { code: 'relativePercentBand', path: ['signals', 0], values: { tolerance: 2 } },
    ]);
    // Either side, either operator, a percent against a percent; never a points code.
    const lt = withCompare({ left: level(-3), op: '<', right: dd, tolerancePct: 3 });
    expect(codes(lt)).toEqual(['pointsDrawdownEdge']);
    expect(legacyCodes(lt)).toEqual(['relativePercentBand']);
    const wide = withCompare({
      left: dd,
      right: tr({ indicator: 'return', ticker: 'BBB', length: 5 }),
      tolerancePct: 100,
    });
    expect(codes(wide)).toEqual(['pointsBandTooWide']);
    expect(legacyCodes(wide)).toEqual(['relativePercentBand']);
    // A tolerance of 0, and a comparison with no percent-unit operand: relative in both models.
    expect(legacyCodes(withCompare({ left: dd, right: level(-20) }))).toEqual([]);
    const trend = withCompare({
      left: tr({ indicator: 'price' }),
      right: tr({ indicator: 'sma', length: 20 }),
      tolerancePct: 2,
    });
    expect(legacyCodes(trend)).toEqual([]);
    expect(codes(trend)).toEqual([]);
    // The tolerance 0 rules do not depend on the model.
    expect(legacyCodes(withCompare({ left: dd, right: level(0), tolerancePct: 2 }))).toEqual([
      'drawdownEdge',
      'relativePercentBand',
    ]);
  });

  it('names where each refusal is and its values, in file order; an ensemble member by its path', () => {
    const s = Strategy.parse({
      ...withCompare(undefined, { account: 'other' }),
      signals: [
        {
          id: 'A',
          type: 'ensemble',
          threshold: 0.5,
          members: [
            {
              left: tr({ indicator: 'price' }),
              op: '>',
              right: tr({ indicator: 'sma', length: 5 }),
            },
            {
              left: { indicator: 'price', ticker: 'AAA' },
              op: '>',
              right: { indicator: 'sma', ticker: 'AAA', length: 5, totalReturn: false },
            },
          ],
        },
        {
          id: 'B',
          type: 'compare',
          left: tr({ indicator: 'drawdown' }),
          op: '<',
          right: level(-3),
          tolerancePct: 5,
        },
      ],
      allocations: [
        { name: 'In', when: { all: ['A', 'B'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
        { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    expect(strategyRefusals(s)).toEqual([
      { code: 'account', path: ['account'], values: { account: 'other' } },
      // The omitted price reads total return (the current model), its average the plain one.
      { code: 'plainAgainstTotalReturn', path: ['signals', 0, 'members', 1], values: {} },
      {
        code: 'pointsDrawdownEdge',
        path: ['signals', 1],
        values: { level: -3, tolerance: 5 },
      },
    ]);
  });

  it('a length-1 refusal names each length-1 operand, on its side', () => {
    const s = Strategy.parse(
      withCompare({
        left: tr({ indicator: 'ema', length: 1 }),
        right: { indicator: 'low', ticker: 'AAA', length: 1, totalReturn: true },
      }),
    );
    expect(strategyRefusals(s)).toEqual([
      {
        code: 'lengthOne',
        path: ['signals', 0, 'left'],
        values: { ticker: 'AAA', indicator: 'ema' },
      },
      {
        code: 'lengthOne',
        path: ['signals', 0, 'right'],
        values: { ticker: 'AAA', indicator: 'low' },
      },
    ]);
  });

  it('a stored definition with an omitted totalReturn parses and reads the plain price', () => {
    const written = withCompare({
      left: { indicator: 'volatility', ticker: 'AAA', length: 20 },
      right: level(25),
    });
    const stored = parseStoredStrategy(written, 0).data!;
    const left = (stored.signals[0] as { left: { totalReturn?: boolean } }).left;
    expect(left.totalReturn).toBeUndefined();
    expect(readsTotalReturn(left, stored.model)).toBe(false);
    expect(strategyRefusals(stored)).toEqual([]);
    // The parsed output (LEGACY_MODEL, every key written) re-parses to itself under key set 2,
    // and not under key set 1, which had no `omittedTotalReturn`.
    const copy = JSON.parse(JSON.stringify(stored));
    expect(parseStoredStrategy(copy, 2).data).toEqual(stored);
    expect(parseStoredStrategy(copy, 1).error?.issues.map((i) => i.path)).toEqual([
      ['model', 'omittedTotalReturn'],
    ]);
  });

  // An omitted totalReturn reads by the strategy's model in every rule (requirements 05
  // "Signals"; docs/indicators.md "Series" *Omitted*): the total-return series under the current
  // model, the plain price under the legacy one (a stored version with model_keys 0). No rule
  // refuses the omission itself (docs/indicators.md "Series" *Omitted*: it reads by the model).
  it.each<[string, unknown, RefusalCode[], RefusalCode[] | 'C18']>([
    [
      'an omitted price against a fixed level',
      withCompare({ left: { indicator: 'price', ticker: 'AAA' }, right: level(100) }),
      ['trPriceAgainstLevel'],
      'C18',
    ],
    [
      'an omitted price against its own total-return high (C33)',
      withCompare({
        left: { indicator: 'price', ticker: 'AAA' },
        right: tr({ indicator: 'high', length: 20 }),
      }),
      ['ownHighLow'],
      ['plainAgainstTotalReturn'],
    ],
    [
      'an omitted price against its own total-return average',
      withCompare({
        left: { indicator: 'price', ticker: 'AAA' },
        right: tr({ indicator: 'sma', length: 5 }),
      }),
      [],
      ['plainAgainstTotalReturn'],
    ],
    [
      'an omitted return against the same written false',
      withCompare({
        left: { indicator: 'return', ticker: 'AAA', length: 5 },
        right: { indicator: 'return', ticker: 'AAA', length: 5, totalReturn: false },
      }),
      ['returnTotalAgainstPlain'],
      ['identicalOperands'],
    ],
    [
      'an omitted average against the same written true',
      withCompare({
        left: { indicator: 'sma', ticker: 'AAA', length: 5 },
        right: tr({ indicator: 'sma', length: 5 }),
      }),
      ['identicalOperands'],
      ['plainAgainstTotalReturn'],
    ],
    [
      'an omitted average against the same written false',
      withCompare({
        left: { indicator: 'sma', ticker: 'AAA', length: 5 },
        right: { indicator: 'sma', ticker: 'AAA', length: 5, totalReturn: false },
      }),
      ['plainAgainstTotalReturn'],
      ['identicalOperands'],
    ],
    [
      'an omitted volatility against a level',
      withCompare({
        left: { indicator: 'volatility', ticker: 'AAA', length: 20 },
        right: level(25),
      }),
      [],
      [],
    ],
  ])('%s: read by the model', (_, written, current, legacy) => {
    expect(codes(written)).toEqual(current);
    expect(comparisonRefusalsOf(Strategy.parse(written)).map((r) => r.code)).toEqual(current);
    const stored = parseStoredStrategy(written, 0);
    if (legacy === 'C18') {
      expect(stored.success).toBe(false);
      expect(stored.error?.issues.map((i) => i.path)).toEqual([['signals', 0]]);
      expect(stored.error?.issues[0]?.message).toContain(
        "(totalReturn: false, or left out where the version's engine model reads it as the price)",
      );
      return;
    }
    expect(strategyRefusals(stored.data!).map((r) => r.code)).toEqual(legacy);
    expect(comparisonRefusalsOf(stored.data!).map((r) => r.code)).toEqual(legacy);
  });

  // The drawdown breaker (C69) and delays have no field yet: refused at parse as unknown keys,
  // never read loosely. When they are built, their refusals move here (C69: until it is answered).
  it.each([
    ['a drawdown breaker', { drawdownBreaker: { pct: 20 } }],
    ['a breaker', { breaker: { pct: 20 } }],
  ])('%s is refused at parse (no field yet)', (_, extra) => {
    expect(Strategy.safeParse({ ...withCompare(), ...extra }).success).toBe(false);
  });

  it('a delay on an operand is refused at parse (no field yet)', () => {
    const c = withCompare({
      left: tr({ indicator: 'price', delayDays: 1 }),
      right: tr({ indicator: 'high', length: 20 }),
    });
    expect(Strategy.safeParse(c).success).toBe(false);
  });

  // The reasoning behind highLowPair, drawdownPair, drawdownAgainstReturn and identicalOperands,
  // on the engine's own comparison step over a made-up series: with the upper side U and the lower
  // side D of a pair, `U > D` changes at most once (to true), and `D > U` and `U < D` are false on
  // every day.
  it('an ordered pair changes at most once, and the lower-above-upper direction never holds', () => {
    let x = 100;
    let seed = 7;
    const v = Array.from({ length: 400 }, (_, i) => {
      seed = (seed * 48271) % 2147483647;
      // Flat runs every 50 days, so the windows also hold equal values (ties).
      if (i % 50 < 6) return x;
      x *= 1 + (seed / 2147483647 - 0.5) * 0.04;
      return x;
    });
    const window = (n: number, f: (...a: number[]) => number) =>
      v.map((_, i) => (i >= n - 1 ? f(...v.slice(i - n + 1, i + 1)) : undefined));
    const high = (n: number) => window(n, Math.max);
    const low = (n: number) => window(n, Math.min);
    const run = (
      a: (number | undefined)[],
      b: (number | undefined)[],
      op: '>' | '<',
      t: number,
      step = compareStep,
    ) => {
      const states: boolean[] = [];
      let prev: boolean | undefined;
      for (let i = 0; i < v.length; i++) {
        if (a[i] === undefined || b[i] === undefined) continue;
        prev = step(a[i]!, b[i]!, { op, tolerancePct: t }, prev).state;
        states.push(prev);
      }
      return states;
    };
    const changes = (s: boolean[]) => s.filter((x, i) => i > 0 && x !== s[i - 1]).length;
    const pairs: [string, (number | undefined)[], (number | undefined)[]][] = [
      ['high 20 over low 20', high(20), low(20)],
      ['high 50 over high 20', high(50), high(20)],
      ['low 10 over low 30', low(10), low(30)],
      ['high 1 over low 1 (equal every day)', high(1), low(1)],
    ];
    // The drawdown pairs: the shorter window's drawdown is the upper side, and a return(N) is
    // never below a drawdown whose window holds the value it starts from (M >= N + 1).
    const drawdown = (n: number) =>
      v.map((x, i) =>
        i >= n - 1 ? (x / Math.max(...v.slice(i - n + 1, i + 1)) - 1) * 100 : undefined,
      );
    const ret = (n: number) => v.map((x, i) => (i >= n ? (x / v[i - n]! - 1) * 100 : undefined));
    pairs.push(
      ['drawdown 20 over drawdown 50', drawdown(20), drawdown(50)],
      ['return 20 over drawdown 21', ret(20), drawdown(21)],
      ['return 5 over drawdown 60', ret(5), drawdown(60)],
    );
    // Each pair under a relative band and under a points band (the drawdown and return pairs are
    // points bands under the current model; the rule holds for either).
    for (const [name, upper, lower] of pairs) {
      for (const step of [compareStep, pointsPairStep]) {
        for (const t of [0, 3]) {
          expect(changes(run(upper, lower, '>', t, step)), name).toBeLessThanOrEqual(1);
          expect(
            run(lower, upper, '>', t, step).every((s) => !s),
            name,
          ).toBe(true);
          expect(
            run(upper, lower, '<', t, step).every((s) => !s),
            name,
          ).toBe(true);
          expect(changes(run(lower, upper, '<', t, step)), name).toBeLessThanOrEqual(1);
        }
      }
    }
    // The series is not constant: a high against an average does change (the test can fail).
    const sma = window(20, (...a) => a.reduce((p, q) => p + q, 0) / a.length);
    expect(changes(run(sma, high(10), '>', 0))).toBeGreaterThan(1);
    // A drawdown against its own return of the same length (not refused) does change.
    expect(changes(run(ret(20), drawdown(20), '>', 0))).toBeGreaterThan(1);
  });
});
