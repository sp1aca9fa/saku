// Strategy check refusals (refusals.ts): each rule refuses at check, the strategy still parses
// (as written and as stored), and its nearest allowed neighbor is not refused.
import { describe, expect, it } from 'vitest';
import { compareStep } from './engine';
import { type RefusalCode, strategyRefusals } from './refusals';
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
  // An omitted totalReturn (requirements 05 "Signals"), on either side, in an ensemble too.
  [
    'an omitted totalReturn (left)',
    withCompare({
      left: { indicator: 'price', ticker: 'AAA' },
      right: tr({ indicator: 'sma', length: 5 }),
    }),
    // An omitted value reads the plain price, so the pair is also plain against total return.
    ['totalReturnOmitted', 'plainAgainstTotalReturn'],
  ],
  [
    'an omitted totalReturn on a percentage',
    withCompare({ left: { indicator: 'volatility', ticker: 'AAA', length: 20 }, right: level(25) }),
    ['totalReturnOmitted'],
  ],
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
  // A tolerance on a percent-unit comparison: points bands not built (the engine's is relative).
  [
    'a volatility below 20 with a tolerance of 25 (an edge a points band would cross)',
    withCompare({
      left: tr({ indicator: 'volatility', length: 20 }),
      op: '<',
      right: level(20),
      tolerancePct: 25,
    }),
    ['pointsBandNotBuilt'],
  ],
  [
    'a drawdown below -5 with a tolerance of 10',
    withCompare({
      left: tr({ indicator: 'drawdown' }),
      op: '<',
      right: level(-5),
      tolerancePct: 10,
    }),
    ['pointsBandNotBuilt'],
  ],
  [
    "two funds' returns with a tolerance of 100: points, not band100",
    withCompare({
      left: tr({ indicator: 'return', length: 5 }),
      right: tr({ indicator: 'return', ticker: 'BBB', length: 5 }),
      tolerancePct: 100,
    }),
    ['pointsBandNotBuilt'],
  ],
  [
    'a level against a drawdown with a small tolerance',
    withCompare({ left: level(-10), right: tr({ indicator: 'drawdown' }), tolerancePct: 0.5 }),
    ['pointsBandNotBuilt'],
  ],
  [
    'a drawdown against -100 with a tolerance: each rule on its own',
    withCompare({ left: tr({ indicator: 'drawdown' }), right: level(-100), tolerancePct: 5 }),
    ['belowFloor', 'pointsBandNotBuilt'],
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
  [
    'a plain average with totalReturn omitted against the same written false',
    withCompare({
      left: { indicator: 'sma', ticker: 'AAA', length: 5 },
      right: { indicator: 'sma', ticker: 'AAA', length: 5, totalReturn: false },
    }),
    ['totalReturnOmitted', 'identicalOperands'],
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
    'a 1-day drawdown against -5 with a tolerance: still a percent-unit operand',
    withCompare({
      left: tr({ indicator: 'drawdown', length: 1 }),
      right: level(-5),
      tolerancePct: 2,
    }),
    ['lengthOne', 'pointsBandNotBuilt'],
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
  ['a strategy holding CASH_USD', withCompare(undefined, { cash: 'CASH_USD' })],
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
      expect(parseStoredStrategy(stored, 1).data).toEqual(Strategy.parse(written));
    },
  );

  it.each(ALLOWED)('%s: not refused', (_, written) => {
    expect(codes(written)).toEqual([]);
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
      { code: 'totalReturnOmitted', path: ['signals', 0, 'members', 1, 'left'], values: {} },
      { code: 'pointsBandNotBuilt', path: ['signals', 1], values: { tolerance: 5 } },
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
    expect(parseStoredStrategy(JSON.parse(JSON.stringify(stored)), 1).data).toEqual(stored);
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
    ) => {
      const states: boolean[] = [];
      let prev: boolean | undefined;
      for (let i = 0; i < v.length; i++) {
        if (a[i] === undefined || b[i] === undefined) continue;
        prev = compareStep(a[i]!, b[i]!, { op, tolerancePct: t }, prev).state;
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
    for (const [name, upper, lower] of pairs) {
      for (const t of [0, 3]) {
        expect(changes(run(upper, lower, '>', t)), name).toBeLessThanOrEqual(1);
        expect(
          run(lower, upper, '>', t).every((s) => !s),
          name,
        ).toBe(true);
        expect(
          run(upper, lower, '<', t).every((s) => !s),
          name,
        ).toBe(true);
        expect(changes(run(lower, upper, '<', t)), name).toBeLessThanOrEqual(1);
      }
    }
    // The series is not constant: a high against an average does change (the test can fail).
    const sma = window(20, (...a) => a.reduce((p, q) => p + q, 0) / a.length);
    expect(changes(run(sma, high(10), '>', 0))).toBeGreaterThan(1);
    // A drawdown against its own return of the same length (not refused) does change.
    expect(changes(run(ret(20), drawdown(20), '>', 0))).toBeGreaterThan(1);
  });
});
