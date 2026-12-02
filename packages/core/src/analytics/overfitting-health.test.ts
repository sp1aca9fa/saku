// Data health and unknown equity of the overfitting statistics' trials, tested blind from the doc:
// docs/analytics.md "Statistics" ("Caller errors and the order of reasons", "Data health inputs"),
// "Trials (inputs of the overfitting statistics)" (its no-value list and its "Data health"
// bullet), "Effective number of independent trials", "Deflated Sharpe ratio", "Probability of
// backtest overfitting (CSCV)", and docs/robustness-score.md D8. Every expected value is derived
// by hand in the comments from the doc's text. Days are calendar days counted from 2024-01-01
// (day 0); unless a test says otherwise every trial starts on day 0, so day i is the common date
// a_i, and `run` uses S = 2 partitions.
import { describe, expect, it } from 'vitest';
import type { HealthStatus, TradingDate } from '../domain';
import {
  backtestOverfitting,
  commonDateHealth,
  deflatedSharpe,
  effectiveTrials,
  overfitting,
  type Overfitting,
  type TrialCashReturn,
  type TrialPoint,
  type TrialSeries,
  type TrialsInput,
} from './overfitting';
import {
  noEquity,
  noHealth,
  noValue,
  STATISTIC_NO_VALUE_REASONS,
  type Statistic,
} from './statistic';

const START = '2024-01-01';
const DAY = 86_400_000;
/** Day `n` counted from 2024-01-01 (negative: before it), as `YYYY-MM-DD`. */
const day = (n: number): TradingDate =>
  new Date(Date.parse(`${START}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** A small seeded generator (mulberry32), so the file needs no dependency. */
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};
/** Normal daily returns (Box-Muller): every trial has a spread, so none lacks dispersion. */
const normals = (seed: number, count: number, mean = 0.0003, sd = 0.01) => {
  const r = rng(seed);
  return Array.from({ length: count }, () => {
    const u = 1 - r();
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
  });
};

type Grade = HealthStatus | 'absent';
type Grades = Readonly<Record<number, Grade>>;
/**
 * Points on days `from .. from + returns.length`, equity compounding `returns` from 1. Each point
 * is green unless `grades` names its day; 'absent' leaves `health` out (counts as red).
 */
const points = (returns: readonly number[], grades: Grades = {}, from = 0): TrialPoint[] => {
  let e = 1;
  return Array.from({ length: returns.length + 1 }, (_, i) => {
    if (i > 0) e *= 1 + returns[i - 1]!;
    const date = day(from + i);
    const g = grades[from + i] ?? 'green';
    return g === 'absent' ? { date, equity: e } : { date, equity: e, health: g };
  });
};
/** The same grade on every day `from .. to`. */
const every = (from: number, to: number, g: Grade): Record<number, Grade> =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, g]));
/** The point on day `d` made unknown (its health kept), with `unknown` dated `date`. */
const unknownOn = (
  pts: readonly TrialPoint[],
  d: number,
  reason = `no FX rate (USDXYZ) known for ${day(d)}`,
  date = day(d),
): TrialPoint[] =>
  pts.map((p) => (p.date === day(d) ? { ...p, equity: null, unknown: { date, reason } } : p));
const trial = (equity: readonly TrialPoint[], currency = 'XYZ'): TrialSeries => ({
  currency,
  equity,
});
/** One noisy trial per grade map, `T` returns each from day `from` (seed 100 + its index). */
const noisy = (T: number, grades: readonly Grades[] = [{}, {}], currency = 'XYZ', from = 0) =>
  grades.map((g, j) => trial(points(normals(100 + j, T), g, from), currency));

type At = (date: TradingDate) => number | undefined;
const zero: At = () => 0;
/** The cash in XYZ (a base currency other than USD): `CASH_BASE`, not graded. */
const baseCash = (at: At = zero): TrialCashReturn => ({
  currency: 'XYZ',
  at,
  rate: 'CASH_BASE',
  health: 'notGraded',
});
/** The cash in USD: `CASH_USD`, graded green unless `grades` names the day. */
const usdCash = (grades: Readonly<Record<number, HealthStatus>> = {}, at: At = zero) => {
  const byDate = new Map(Object.entries(grades).map(([d, g]) => [day(Number(d)), g]));
  const cash: TrialCashReturn = {
    currency: 'USD',
    at,
    rate: 'CASH_USD',
    health: (date) => byDate.get(date) ?? 'green',
  };
  return cash;
};
const run = (
  trials: readonly TrialSeries[],
  cashReturn: TrialCashReturn = baseCash(),
  { selected = 0, partitions = 2 as number | 'default' } = {},
): Overfitting =>
  overfitting({
    currency: cashReturn.currency,
    trials,
    cashReturn,
    selected,
    ...(partitions === 'default' ? {} : { partitions }),
  });
const health = (input: Omit<TrialsInput, 'currency'>) =>
  commonDateHealth({ currency: input.cashReturn.currency, ...input });

const v = <T>(s: Statistic<T>): T => {
  if (!s.ok) throw new Error(`no value: ${s.reason}`);
  return s.value;
};
const counts = <T extends { yellowDays: number; redDays: number }>(s: Statistic<T>) => {
  const { yellowDays, redDays } = v(s);
  return { yellowDays, redDays };
};
const dataHealth = (yellowDays: number, redDays: number) => ({
  ok: false,
  reason: 'dataHealth',
  yellowDays,
  redDays,
});
const plain = (reason: string) => ({ ok: false, reason });
const unknownShape = (date: TradingDate, reason: string) => ({
  ok: false,
  reason: 'equityUnknown',
  unknown: { date, reason },
});
const three = (o: Overfitting): Statistic<unknown>[] => [
  o.effectiveTrials,
  o.deflatedSharpe,
  o.overfittingProbability,
];
const reasons = (o: Overfitting) => three(o).map((s) => (s.ok ? 'value' : s.reason));
/** Same keys; numbers tied within 1e-9 relative (the near-tie size), the rest strictly equal. */
const sameNumbers = (actual: object, expected: object) => {
  const a = actual as Record<string, unknown>;
  const e = expected as Record<string, unknown>;
  expect(Object.keys(a).sort()).toEqual(Object.keys(e).sort());
  for (const k of Object.keys(e)) {
    const x = a[k];
    const y = e[k];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(y)) {
      expect(Math.abs(x - y), k).toBeLessThanOrEqual(1e-9 * Math.max(Math.abs(x), Math.abs(y)));
    } else {
      expect(x, k).toStrictEqual(y);
    }
  }
};

describe('statistic shapes', () => {
  it('adds dataHealth and equityUnknown to the reasons and keeps the others', () => {
    for (const r of [
      'tooShort',
      'equityNotPositive',
      'cashRateMissing',
      'noDispersion',
      'tooFewTrials',
      'notCovered',
      'datesDiffer',
      'dataHealth',
      'equityUnknown',
    ]) {
      expect(STATISTIC_NO_VALUE_REASONS).toContain(r);
    }
  });

  it('noHealth, noEquity and noValue build exactly the no-value shapes, no other field', () => {
    expect(noHealth({ yellowDays: 3, redDays: 2 })).toStrictEqual(dataHealth(3, 2));
    expect(noHealth({ yellowDays: 0, redDays: 0 })).toStrictEqual(dataHealth(0, 0));
    const unknown = { date: '2024-01-05', reason: 'no FX rate (USDXYZ) known for 2024-01-05' };
    expect(noEquity(unknown)).toStrictEqual(unknownShape(unknown.date, unknown.reason));
    expect(noValue('tooShort')).toStrictEqual(plain('tooShort'));
    expect(noValue('datesDiffer')).toStrictEqual(plain('datesDiffer'));
  });
});

describe('caller errors throw before any no-value reason', () => {
  // Trial 0 on days -2 .. T (days -2 and -1 are cut), trial 1 on days 0 .. T: the common days are
  // 0 .. T. Each state is what the input gives without the caller error. T = 40 so that PBO with
  // S = 2 has a value too: b = 20, S / 2 x b = 20, not below MIN_RETURNS (CSCV step 1).
  const STATES = [
    'values',
    'tooShort',
    'equityUnknown',
    'equityNotPositive',
    'datesDiffer',
    'dataHealth',
    'cashRateMissing',
    'noDispersion',
  ] as const;
  type State = (typeof STATES)[number];
  const state = (s: State) => {
    const T = s === 'tooShort' ? 5 : 40;
    const t0 = points(normals(1, T + 2), {}, -2);
    let t1 = points(normals(2, T));
    let at: At = zero;
    if (s === 'equityUnknown') t1 = unknownOn(t1, 7);
    // Return 19 is -1: the equity is 0 from day 20 on.
    if (s === 'equityNotPositive') t1 = points([...normals(2, 19), -1, ...normals(3, T - 20)]);
    if (s === 'datesDiffer') t1 = t1.filter((p) => p.date !== day(10));
    if (s === 'dataHealth') t1 = t1.map((p) => ({ ...p, health: 'red' as const }));
    if (s === 'cashRateMissing') at = (d) => (d === day(8) ? undefined : 0);
    // A constant return above the cash (0): not cash only, no spread.
    if (s === 'noDispersion') t1 = points(Array.from({ length: T }, () => 0.001));
    return { t0, t1, at };
  };
  const call = (input: TrialsInput) => () => overfitting({ ...input, selected: 0, partitions: 2 });

  it('the states hold without a caller error (so each throw below is the caller error)', () => {
    for (const s of STATES) {
      const { t0, t1, at } = state(s);
      const o = run([trial(t0), trial(t1)], baseCash(at));
      // 'dataHealth': trial 1 red on all 41 common days: 200 x 41 > 41, for N, the DSR and PBO
      // (S = 2: b = 20, no row dropped, 41 dates). 'tooShort': T = 5 < 20, all three.
      const expected = s === 'values' ? 'value' : s;
      expect(reasons(o), s).toEqual([expected, expected, expected]);
    }
  });

  const date = (d: unknown) => (p: TrialPoint) => ({
    date: p.date,
    equity: null,
    unknown: { date: d, reason: 'no FX rate' },
    health: 'green',
  });
  const reason = (r: unknown) => (p: TrialPoint) => ({
    date: p.date,
    equity: null,
    unknown: { date: p.date, reason: r },
    health: 'green',
  });
  const grade = (g: unknown) => (p: TrialPoint) => ({ ...p, health: g });
  const BAD_POINTS: readonly [string, (p: TrialPoint) => unknown][] = [
    ['equity null without unknown', (p) => ({ date: p.date, equity: null, health: 'green' })],
    [
      'equity null with unknown null',
      (p) => ({ date: p.date, equity: null, unknown: null, health: 'green' }),
    ],
    ['unknown on a number', (p) => ({ ...p, unknown: { date: p.date, reason: 'stale' } })],
    [
      'unknown that is a string',
      (p) => ({ date: p.date, equity: null, unknown: 'no FX', health: 'green' }),
    ],
    ...[
      '2024-02-30',
      '2023-02-29',
      '2024-04-31',
      '2024-13-01',
      '2024-00-10',
      '2024-01-00',
      '2024-01-32',
      '2024-1-05',
      '24-01-05',
      '2024/01/05',
      '2024-01-05T00:00:00Z',
      ' 2024-01-05',
      '',
      20240105,
      null,
      undefined,
    ].map((d): [string, (p: TrialPoint) => unknown] => [`unknown.date ${String(d)}`, date(d)]),
    ...['', 7, null, undefined, ['stale'], {}].map((r): [string, (p: TrialPoint) => unknown] => [
      `unknown.reason ${JSON.stringify(r)}`,
      reason(r),
    ]),
    // DOC-AMBIGUOUS: `health: null` is read as present and not one of the three (a throw), not as
    // absent (red); the doc: "a `health` ... present but not 'green', 'yellow' or 'red'".
    ...['orange', 'Green', 'GREEN', 'green ', '', 'notGraded', 0, 1, true, {}, null].map(
      (g): [string, (p: TrialPoint) => unknown] => [`health ${JSON.stringify(g)}`, grade(g)],
    ),
  ];

  it.each(STATES)(
    'a malformed point throws in state %s, on a common date and on a cut date',
    (s) => {
      const { t0, t1, at } = state(s);
      for (const [label, bad] of BAD_POINTS) {
        for (const d of [3, -2]) {
          const broken = t0.map((p) => (p.date === day(d) ? bad(p) : p)) as TrialPoint[];
          const input = {
            currency: 'XYZ',
            trials: [trial(broken), trial(t1)],
            cashReturn: baseCash(at),
          };
          expect(call(input), `${label} on day ${d}`).toThrow();
          expect(() => commonDateHealth(input), `${label} on day ${d}`).toThrow();
        }
      }
    },
  );

  it('a malformed unknown point throws even when it would be the first unknown point', () => {
    // Trial 1 is unknown on day 7 (well formed); trial 0's malformed unknown on day 3 is earlier.
    const { t0, t1 } = state('equityUnknown');
    const broken = unknownOn(t0, 3, '');
    const input = { currency: 'XYZ', trials: [trial(broken), trial(t1)], cashReturn: baseCash() };
    expect(call(input)).toThrow();
    expect(() => commonDateHealth(input)).toThrow();
  });

  it('a cashReturn whose currency, rate and health do not pair throws, in every state', () => {
    const g = () => 'green' as const;
    const bad: readonly [string, string, Record<string, unknown>][] = [
      ['CASH_USD in another currency', 'XYZ', { currency: 'XYZ', rate: 'CASH_USD', health: g }],
      ['CASH_BASE in USD', 'USD', { currency: 'USD', rate: 'CASH_BASE', health: 'notGraded' }],
      ['CASH_BASE with a grade function', 'XYZ', { currency: 'XYZ', rate: 'CASH_BASE', health: g }],
      [
        'notGraded with CASH_USD',
        'USD',
        { currency: 'USD', rate: 'CASH_USD', health: 'notGraded' },
      ],
      [
        'CASH_USD with a fixed grade',
        'USD',
        { currency: 'USD', rate: 'CASH_USD', health: 'green' },
      ],
      ['CASH_BASE with a grade', 'XYZ', { currency: 'XYZ', rate: 'CASH_BASE', health: 'green' }],
      ['CASH_USD without health', 'USD', { currency: 'USD', rate: 'CASH_USD' }],
      ['CASH_BASE without health', 'XYZ', { currency: 'XYZ', rate: 'CASH_BASE' }],
      ['CASH_USD with health null', 'USD', { currency: 'USD', rate: 'CASH_USD', health: null }],
      ['no rate, USD', 'USD', { currency: 'USD', health: g }],
      ['no rate, XYZ', 'XYZ', { currency: 'XYZ', health: 'notGraded' }],
      ['an unknown rate', 'XYZ', { currency: 'XYZ', rate: 'CASH_XYZ', health: 'notGraded' }],
      ['a lower-case rate', 'USD', { currency: 'USD', rate: 'cash_usd', health: g }],
      [
        'a lower-case base rate',
        'XYZ',
        { currency: 'XYZ', rate: 'cash_base', health: 'notGraded' },
      ],
    ];
    for (const s of STATES) {
      const { t0, t1, at } = state(s);
      for (const [label, currency, cash] of bad) {
        const input = {
          currency,
          trials: [trial(t0, currency), trial(t1, currency)],
          cashReturn: { ...cash, at },
        } as unknown as TrialsInput;
        expect(call(input), `${label} (${s})`).toThrow();
        expect(() => commonDateHealth(input), `${label} (${s})`).toThrow();
      }
      // The two pairings the doc allows never throw.
      for (const [currency, cash] of [
        ['USD', { currency: 'USD', rate: 'CASH_USD', health: g }],
        ['XYZ', { currency: 'XYZ', rate: 'CASH_BASE', health: 'notGraded' }],
        ['ABC', { currency: 'ABC', rate: 'CASH_BASE', health: 'notGraded' }],
      ] as const) {
        const input = {
          currency,
          trials: [trial(t0, currency), trial(t1, currency)],
          cashReturn: { ...cash, at },
        } as unknown as TrialsInput;
        expect(call(input), `${currency} (${s})`).not.toThrow();
        expect(() => commonDateHealth(input), `${currency} (${s})`).not.toThrow();
      }
    }
  });

  it('a CASH_USD grade other than the three, read for a_i (i >= 1) with a known cash return, throws in every state', () => {
    // Day 5 is a common date a_5 in every state (state tooShort ends on day 5, datesDiffer lacks
    // day 10, cashRateMissing lacks the cash return of day 8), and its cash return is known.
    const BAD = ['orange', 'Green', 'RED', '', 'notGraded', undefined, null, 0, 2, true, {}];
    for (const s of STATES) {
      const { t0, t1, at } = state(s);
      for (const b of BAD) {
        const input = {
          currency: 'USD',
          trials: [trial(t0, 'USD'), trial(t1, 'USD')],
          cashReturn: {
            currency: 'USD',
            at,
            rate: 'CASH_USD',
            health: (d: TradingDate) => (d === day(5) ? b : 'green'),
          },
        } as unknown as TrialsInput;
        expect(call(input), `${JSON.stringify(b)} (${s})`).toThrow();
        expect(() => commonDateHealth(input), `${JSON.stringify(b)} (${s})`).toThrow();
      }
    }
  });

  it('the CASH_USD grade is read only for a_i (i >= 1) with a known cash return: an odd value elsewhere is never read', () => {
    // DOC-AMBIGUOUS: "a CASH_USD health(date) returning anything but the three grades" throws;
    // read with "health is a function giving, for a common date a_i (i >= 1)" and "The cash grade
    // is read only for a date whose at(a_i) is known": a date outside those is never asked, so an
    // odd value there is no caller error (the other reading would validate every date it asks).
    // T = 40 so that PBO (S = 2: b = 20, S / 2 x b = 20, not below 20) has a value too.
    const t0 = points(normals(1, 43), {}, -2); // days -2 .. 41
    const t1 = points(normals(2, 40)); // days 0 .. 40: the common days are 0 .. 40
    const input = (oddDays: readonly number[], at: At = zero) =>
      ({
        currency: 'USD',
        trials: [trial(t0, 'USD'), trial(t1, 'USD')],
        cashReturn: {
          currency: 'USD',
          at,
          rate: 'CASH_USD',
          health: (d: TradingDate) => (oddDays.map(day).includes(d) ? 'orange' : 'green'),
        },
      }) as unknown as TrialsInput;
    // a_0 (day 0) and the cut days -2, -1 and 41.
    const cut = input([-2, -1, 0, 41]);
    expect(reasons(overfitting({ ...cut, selected: 0, partitions: 2 }))).toEqual([
      'value',
      'value',
      'value',
    ]);
    expect(commonDateHealth(cut).grades).toEqual(Array.from({ length: 41 }, () => 'green'));
    // Day 8's cash return is unknown: its grade is not read, the result is cashRateMissing.
    const missing = input([8], (d) => (d === day(8) ? undefined : 0));
    expect(three(overfitting({ ...missing, selected: 0, partitions: 2 }))).toStrictEqual([
      plain('cashRateMissing'),
      plain('cashRateMissing'),
      plain('cashRateMissing'),
    ]);
    expect(commonDateHealth(missing).grades[8]).toBe('green');
  });

  it('selected and partitions still throw with red days or an unknown point', () => {
    for (const s of ['dataHealth', 'equityUnknown'] as const) {
      const { t0, t1 } = state(s);
      const base = { currency: 'XYZ', trials: [trial(t0), trial(t1)], cashReturn: baseCash() };
      for (const selected of [2, -1, 0.5, NaN]) {
        expect(() => overfitting({ ...base, selected }), `selected ${selected} (${s})`).toThrow();
      }
      for (const partitions of [3, 1, 0, -2]) {
        expect(
          () => overfitting({ ...base, selected: 0, partitions }),
          `partitions ${partitions} (${s})`,
        ).toThrow();
      }
    }
  });

  it('well-formed points never throw: a leap day, an unknown dated before its point, an absent health', () => {
    const t0 = unknownOn(points(normals(1, 70)), 59, 'no FX rate (USDXYZ) known for 2024-02-29');
    // Day 59 is 2024-02-29 (2024 is a leap year).
    expect(day(59)).toBe('2024-02-29');
    const t1 = unknownOn(points(normals(2, 70), { 3: 'absent' }), 64, 'after a red day', day(59));
    const input = { currency: 'XYZ', trials: [trial(t0), trial(t1)], cashReturn: baseCash() };
    expect(call(input)).not.toThrow();
    expect(() => commonDateHealth(input)).not.toThrow();
  });
});

describe('unknown equity', () => {
  const T = 30;
  const t = (j: number, grades: Grades = {}) => points(normals(10 + j, T), grades);

  it('an unknown point on a common date: every statistic is equityUnknown with its own date and reason', () => {
    const r = 'no FX rate (USDXYZ) known for 2024-01-13';
    const o = run([trial(t(0)), trial(unknownOn(t(1), 12, r)), trial(t(2))]);
    // Day 12 is 2024-01-13.
    expect(three(o)).toStrictEqual([
      unknownShape('2024-01-13', r),
      unknownShape('2024-01-13', r),
      unknownShape('2024-01-13', r),
    ]);
  });

  it("carries the unknown's own date and reason, not the point's date", () => {
    // After a red-day conversion every later value is unknown: the point is day 12, its cause day 9.
    const o = run([trial(t(0)), trial(unknownOn(t(1), 12, 'red FX conversion', day(9)))]);
    for (const s of three(o)) expect(s).toStrictEqual(unknownShape(day(9), 'red FX conversion'));
  });

  it('the first unknown point: the earliest by date, then the lowest trial index', () => {
    // Day 8: trials 1 and 2; day 15: trial 0. The earliest day is 8, its lowest index trial 1.
    const a = run([
      trial(unknownOn(t(0), 15, 'a')),
      trial(unknownOn(t(1), 8, 'b')),
      trial(unknownOn(t(2), 8, 'c')),
    ]);
    for (const s of three(a)) expect(s).toStrictEqual(unknownShape(day(8), 'b'));
    // The earlier date wins over the lower index.
    const b = run([trial(unknownOn(t(0), 20, 'a')), trial(unknownOn(t(1), 5, 'b'))]);
    for (const s of three(b)) expect(s).toStrictEqual(unknownShape(day(5), 'b'));
    // A trial's later unknown points do not move it: trial 0 unknown on days 3 and 4, trial 1 on 3.
    const c = run([
      trial(unknownOn(unknownOn(t(0), 4, 'a4'), 3, 'a3')),
      trial(unknownOn(t(1), 3, 'b3')),
    ]);
    for (const s of three(c)) expect(s).toStrictEqual(unknownShape(day(3), 'a3'));
    // The last common date and the first.
    const d = run([trial(unknownOn(t(0), 30, 'last')), trial(t(1))]);
    for (const s of three(d)) expect(s).toStrictEqual(unknownShape(day(30), 'last'));
    const e = run([trial(t(0)), trial(unknownOn(unknownOn(t(1), 30, 'z'), 0, 'first'))]);
    for (const s of three(e)) expect(s).toStrictEqual(unknownShape(day(0), 'first'));
  });

  it("the earliest is the point's date, not its unknown's date", () => {
    // DOC-AMBIGUOUS: "the first unknown point: the earliest by date" read as the point's date
    // (the other reading: the `unknown.date` carried). Trial 0's point is day 20 (its unknown dated
    // day 2), trial 1's point day 5 (dated day 5): trial 1's point is first.
    const o = run([
      trial(unknownOn(t(0), 20, 'a', day(2))),
      trial(unknownOn(t(1), 5, 'b', day(5))),
    ]);
    for (const s of three(o)) expect(s).toStrictEqual(unknownShape(day(5), 'b'));
  });

  it('unknown points outside the common dates are only cut (null is never read as equity <= 0)', () => {
    // Trial 0 on days -3 .. 40 (unknown and red on days -3 and -1), trial 1 on days 0 .. 43
    // (unknown on 41 and 43, no health on 42): the common days are 0 .. 40, so the results equal
    // those of the same points cut to days 0 .. 40 (the same equity numbers). T = 40 so that PBO
    // (S = 2: b = 20, S / 2 x b = 20, not below 20) has a value too.
    const t0 = unknownOn(
      unknownOn(points(normals(1, 43), { [-3]: 'red', [-1]: 'red' }, -3), -3),
      -1,
    );
    const t1 = unknownOn(unknownOn(points(normals(2, 43), { 42: 'absent' }), 41), 43);
    const inRange = (p: TrialPoint) => p.date >= day(0) && p.date <= day(40);
    const full = run([trial(t0), trial(t1)]);
    const cut = run([trial(t0.filter(inRange)), trial(t1.filter(inRange))]);
    expect(reasons(full)).toEqual(['value', 'value', 'value']);
    expect(full).toStrictEqual(cut);
    expect(counts(full.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 0 });
  });

  it('an unknown point on a date only its trial has is datesDiffer, not equityUnknown', () => {
    // Trial 1 lacks day 10, so day 10 is not common and lies between the common days 9 and 11.
    const o = run([trial(unknownOn(t(0), 10)), trial(t(1).filter((p) => p.date !== day(10)))]);
    expect(three(o)).toStrictEqual([
      plain('datesDiffer'),
      plain('datesDiffer'),
      plain('datesDiffer'),
    ]);
  });

  it('every point unknown and too short: equityUnknown, not tooShort (no FX start)', () => {
    // Trial 0 is 5 points (days 0 .. 4), each unknown: the common days are 0 .. 4 (T = 4 < 20),
    // but equityUnknown comes before tooShort; the first is day 0's.
    let fx = points(normals(1, 4));
    for (let d = 0; d <= 4; d++) fx = unknownOn(fx, d);
    const o = run([trial(fx), trial(t(1))]);
    for (const s of three(o)) {
      expect(s).toStrictEqual(unknownShape(day(0), `no FX rate (USDXYZ) known for ${day(0)}`));
    }
    // One trial of one unknown point (T = 0): N and the DSR equityUnknown; PBO tooFewTrials first.
    const one = run([
      trial([{ date: day(0), equity: null, unknown: { date: day(0), reason: 'r' } }]),
    ]);
    expect(three(one)).toStrictEqual([
      unknownShape(day(0), 'r'),
      unknownShape(day(0), 'r'),
      plain('tooFewTrials'),
    ]);
  });

  it('equityUnknown comes before equityNotPositive, datesDiffer, tooShort, dataHealth, cashRateMissing and noDispersion', () => {
    const u = trial(unknownOn(t(0), 20, 'u'));
    const expected = [unknownShape(day(20), 'u'), unknownShape(day(20), 'u')];
    const cases: [string, Overfitting][] = [
      // Trial 1's return 4 is -1: equity 0 from day 5 on, earlier than the unknown day 20.
      ['equityNotPositive', run([u, trial(points([...normals(2, 4), -1, ...normals(3, 25)]))])],
      ['datesDiffer', run([u, trial(t(1).filter((p) => p.date !== day(3)))])],
      // Every point red: 31 red days of 31.
      [
        'dataHealth',
        run([
          trial(unknownOn(t(0, every(0, 30, 'red')), 20, 'u')),
          trial(t(1, every(0, 30, 'red'))),
        ]),
      ],
      [
        'cashRateMissing',
        run(
          [u, trial(t(1))],
          baseCash((d) => (d === day(2) ? undefined : 0)),
        ),
      ],
      ['noDispersion', run([u, trial(points(Array.from({ length: T }, () => 0.001)))])],
    ];
    for (const [label, o] of cases) {
      expect(three(o), label).toStrictEqual([...expected, unknownShape(day(20), 'u')]);
    }
    // tooShort: T = 5, unknown on day 4.
    const short = run([
      trial(unknownOn(points(normals(1, 5)), 4, 'u')),
      trial(points(normals(2, 5))),
    ]);
    for (const s of three(short)) expect(s).toStrictEqual(unknownShape(day(4), 'u'));
    // One trial: PBO's fewer than 2 trials comes first.
    const one = run([u]);
    expect(three(one)).toStrictEqual([...expected, plain('tooFewTrials')]);
  });

  it('PBO: equityUnknown, datesDiffer and cashRateMissing apply to every common date, its dropped rows too', () => {
    // T = 199, S = 2: b = 99, rowsUsed 198, rowsDropped 1 (row 0, the step a_0 -> a_1, dropped).
    const T2 = 199;
    const u = run([trial(unknownOn(points(normals(1, T2)), 0, 'u0')), ...noisy(T2, [{}])]);
    for (const s of three(u)) expect(s).toStrictEqual(unknownShape(day(0), 'u0'));
    // Trial 0 on days 0 .. 200, trial 1 lacks day 1: common days 0, 2 .. 200 (200 dates, T = 199)
    // and trial 0's day 1 lies inside the dropped row.
    const d = run([
      trial(points(normals(1, 200))),
      trial(points(normals(2, 200)).filter((p) => p.date !== day(1))),
    ]);
    expect(three(d)).toStrictEqual([
      plain('datesDiffer'),
      plain('datesDiffer'),
      plain('datesDiffer'),
    ]);
    // The cash return of the dropped step (ending on a_1) unknown.
    const c = run(
      noisy(T2),
      baseCash((x) => (x === day(1) ? undefined : 0)),
    );
    expect(three(c)).toStrictEqual([
      plain('cashRateMissing'),
      plain('cashRateMissing'),
      plain('cashRateMissing'),
    ]);
  });

  it('an unknown point still carries its health; it is not red by itself', () => {
    // Days 0 .. 5. Trial 0 unknown on day 2 (green), 3 (yellow), 4 (no health: red).
    const t0 = points(normals(1, 5), { 3: 'yellow', 4: 'absent' });
    const u = [2, 3, 4].reduce((p, d) => unknownOn(p, d), t0);
    expect(u[4]).not.toHaveProperty('health');
    const h = health({ trials: [trial(u), trial(points(normals(2, 5)))], cashReturn: baseCash() });
    expect(h.dates).toEqual([0, 1, 2, 3, 4, 5].map(day));
    expect(h.grades).toEqual(['green', 'green', 'green', 'yellow', 'red', 'green']);
  });

  it('an unknown point with selected out of range still throws', () => {
    expect(() =>
      overfitting({
        currency: 'XYZ',
        trials: [trial(unknownOn(t(0), 3)), trial(t(1))],
        cashReturn: baseCash(),
        selected: 2,
      }),
    ).toThrow();
  });
});

describe('grades of the common dates (commonDateHealth)', () => {
  it('a date takes the worst grade of its points and, from a_1 on, of a known CASH_USD value', () => {
    // Trial 0 on days 0 .. 9, trial 1 on days 0 .. 11, trial 2 on days -2 .. 9: common days 0 .. 9.
    const t0 = points(normals(1, 9), { 1: 'yellow', 3: 'yellow', 6: 'yellow' });
    const t1 = points(normals(2, 11), { 2: 'yellow', 3: 'red', 9: 'yellow', 10: 'red', 11: 'red' });
    const t2 = points(
      normals(3, 11),
      { [-2]: 'red', [-1]: 'absent', 2: 'yellow', 4: 'absent' },
      -2,
    );
    const cashGrades = {
      [-1]: 'red',
      0: 'red',
      5: 'yellow',
      6: 'red',
      7: 'red',
      9: 'yellow',
      10: 'red',
      11: 'red',
    } as const;
    const at: At = (d) => (d === day(7) ? undefined : 0.0001);
    const h = health({
      trials: [trial(t0, 'USD'), trial(t1, 'USD'), trial(t2, 'USD')],
      cashReturn: usdCash(cashGrades, at),
    });
    expect(h.dates).toEqual(Array.from({ length: 10 }, (_, i) => day(i)));
    // 0: points green; the cash grade is not read for a_0 (red there ignored) -> green.
    // 1: trial 0 yellow -> yellow. 2: trials 1 and 2 yellow -> yellow. 3: trial 1 red -> red.
    // 4: trial 2 no health -> red. 5: cash yellow -> yellow. 6: cash red over trial 0 yellow -> red.
    // 7: cash red, but its cash return is unknown, so the grade is not read -> green. 8: green.
    // 9: trial 1 yellow, cash yellow -> yellow. Days -2, -1, 10, 11 are cut, grades with them.
    expect(h.grades).toEqual([
      'green',
      'yellow',
      'yellow',
      'red',
      'red',
      'yellow',
      'red',
      'green',
      'green',
      'yellow',
    ]);
    // CASH_BASE is not graded: the points alone (5 green, 6 yellow, 9 yellow).
    const b = health({ trials: [trial(t0), trial(t1), trial(t2)], cashReturn: baseCash(at) });
    expect(b.grades).toEqual([
      'green',
      'yellow',
      'yellow',
      'red',
      'red',
      'green',
      'yellow',
      'green',
      'green',
      'yellow',
    ]);
  });

  it('the common dates are the dates every trial has, also when a trial has one more between them', () => {
    // Trial 1 lacks day 4 (red in trial 0): days 0 .. 3, 5 .. 8; day 4 and its red are not there.
    const h = health({
      trials: [
        trial(points(normals(1, 8), { 4: 'red', 5: 'yellow' })),
        trial(points(normals(2, 8)).filter((p) => p.date !== day(4))),
      ],
      cashReturn: baseCash(),
    });
    expect(h.dates).toEqual([0, 1, 2, 3, 5, 6, 7, 8].map(day));
    expect(h.grades).toEqual([
      'green',
      'green',
      'green',
      'green',
      'yellow',
      'green',
      'green',
      'green',
    ]);
  });

  it('disjoint trials have no common date; one point is a_0 alone, graded by its point only', () => {
    const none = health({
      trials: [trial(points(normals(1, 3))), trial(points(normals(2, 3), {}, 10))],
      cashReturn: baseCash(),
    });
    expect(none.dates).toEqual([]);
    expect(none.grades).toEqual([]);
    // One point with no health: red. The CASH_USD grade (red) of a_0 is not read.
    const one = health({
      trials: [trial([{ date: day(0), equity: 1 }], 'USD')],
      cashReturn: usdCash({ 0: 'red' }),
    });
    expect(one).toMatchObject({ dates: [day(0)], grades: ['red'] });
    const green = health({
      trials: [trial([{ date: day(0), equity: 1, health: 'green' }], 'USD')],
      cashReturn: usdCash({ 0: 'red' }),
    });
    expect(green).toMatchObject({ dates: [day(0)], grades: ['green'] });
  });
});

describe('data health counts and the 0.5% rule', () => {
  it('every value carries yellowDays and redDays, integers, 0 when all green', () => {
    const o = run(noisy(60));
    for (const s of three(o)) {
      const c = counts(s as Statistic<{ yellowDays: number; redDays: number }>);
      expect(c).toEqual({ yellowDays: 0, redDays: 0 });
      expect(Number.isInteger(c.yellowDays) && Number.isInteger(c.redDays)).toBe(true);
    }
  });

  it('yellow never blocks: every date yellow still gives values, with the count', () => {
    // T = 60, 61 dates, all yellow: N and the DSR count 61. PBO with the default S = 16: b = 3,
    // rowsUsed 48, rowsDropped 12, so a_12 .. a_60 = 49 dates.
    const o = run(noisy(60, [every(0, 60, 'yellow'), {}]), baseCash(), { partitions: 'default' });
    expect(counts(o.effectiveTrials)).toEqual({ yellowDays: 61, redDays: 0 });
    expect(counts(o.deflatedSharpe)).toEqual({ yellowDays: 61, redDays: 0 });
    expect(v(o.overfittingProbability)).toMatchObject({
      partitions: 16,
      rowsDropped: 12,
      rowsUsed: 48,
      firstDate: day(12),
      lastDate: day(60),
      yellowDays: 49,
      redDays: 0,
    });
  });

  it('no value only when 200 x redDays is greater than the dates counted: k + 1 for N and the DSR, rowsUsed + 1 for PBO', () => {
    // T = 199: 200 dates (a_0 .. a_199). One red: 200 x 1 = 200, not greater than 200: values.
    // PBO, S = 2: b = 99, rowsUsed 198, rowsDropped 1: a_1 .. a_199 = 199 dates; 200 > 199.
    const a = run(noisy(199, [{ 50: 'red' }, {}]));
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(counts(a.deflatedSharpe)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(a.overfittingProbability).toStrictEqual(dataHealth(0, 1));
    // T = 198: 199 dates, 200 > 199 for all three (PBO: b = 99, nothing dropped, 199 dates).
    const b = run(noisy(198, [{ 50: 'red' }, {}]));
    expect(three(b)).toStrictEqual([dataHealth(0, 1), dataHealth(0, 1), dataHealth(0, 1)]);
    // T = 200: 201 dates for all three (b = 100, nothing dropped): values.
    const c = run(noisy(200, [{ 50: 'red' }, {}]));
    expect(counts(c.overfittingProbability)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(counts(c.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    // Two reds: T = 399 (400 dates): 400 > 400 is false, values; PBO b = 199, rowsUsed 398,
    // rowsDropped 1: 399 dates, 400 > 399. T = 398 (399 dates): no value for all three.
    const d = run(noisy(399, [{ 100: 'red' }, { 300: 'red' }]));
    expect(counts(d.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 2 });
    expect(counts(d.deflatedSharpe)).toEqual({ yellowDays: 0, redDays: 2 });
    expect(d.overfittingProbability).toStrictEqual(dataHealth(0, 2));
    const e = run(noisy(398, [{ 100: 'red' }, { 300: 'red' }]));
    expect(three(e)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), dataHealth(0, 2)]);
  });

  it('counts dates, not points; a date red and yellow is red only', () => {
    // T = 199 (200 dates). Both trials red on day 50: one red day, a value.
    const a = run(noisy(199, [{ 50: 'red' }, { 50: 'red' }]));
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    // Red {50}; yellow {10, 20} (day 20 yellow in both trials counts once).
    const b = run(
      noisy(199, [
        { 10: 'yellow', 20: 'yellow', 50: 'red' },
        { 20: 'yellow', 50: 'red' },
      ]),
    );
    expect(counts(b.effectiveTrials)).toEqual({ yellowDays: 2, redDays: 1 });
    expect(counts(b.deflatedSharpe)).toEqual({ yellowDays: 2, redDays: 1 });
    // Day 10 yellow in trial 0, red in trial 1: red, not yellow. Red {10, 50}: 400 > 200.
    const c = run(noisy(199, [{ 10: 'yellow' }, { 10: 'red', 50: 'red' }]));
    expect(three(c)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), dataHealth(0, 2)]);
    // A yellow point and a red CASH_USD value on the same date: red only.
    const d = run(noisy(199, [{ 60: 'yellow' }, {}], 'USD'), usdCash({ 60: 'red' }));
    expect(counts(d.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
  });

  it('a point without a health counts as red', () => {
    // T = 199 (200 dates): one absent, a value with 1 red; two (days 30, 31) give no value.
    const a = run(noisy(199, [{}, { 30: 'absent' }]));
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    const b = run(noisy(199, [{}, { 30: 'absent', 31: 'absent' }]));
    expect(three(b)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), dataHealth(0, 2)]);
  });

  it('the first and the last date: a_0 by its points only, a_k by its points and its cash grade', () => {
    // T = 200 (201 dates; PBO S = 2: b = 100, nothing dropped, the same 201 dates), USD.
    const usd = (g: Grades) => noisy(200, [g, {}], 'USD');
    // a_0's cash grade is never read.
    expect(counts(run(usd({}), usdCash({ 0: 'red' })).effectiveTrials)).toEqual({
      yellowDays: 0,
      redDays: 0,
    });
    // a_0's point counts; a_200's cash grade counts: 2 red of 201, 400 > 201.
    const o = run(usd({ 0: 'red' }), usdCash({ 200: 'red' }));
    expect(three(o)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), dataHealth(0, 2)]);
    // a_200's point yellow and a_1's cash yellow: 2 yellow days.
    const y = run(usd({ 200: 'yellow' }), usdCash({ 1: 'yellow' }));
    for (const s of three(y)) {
      expect(counts(s as Statistic<{ yellowDays: number; redDays: number }>)).toEqual({
        yellowDays: 2,
        redDays: 0,
      });
    }
  });

  it('grades on cut dates never count, and never move a value', () => {
    // Trial 0 on days -5 .. 60 (red or no health before day 0), trial 1 on days 0 .. 65 (red on
    // 61 .. 65); the CASH_USD grade red on every cut day. Common days 0 .. 60: nothing counted.
    const t0 = points(normals(1, 65), { ...every(-5, -1, 'red'), [-2]: 'absent' }, -5);
    const t1 = points(normals(2, 65), every(61, 65, 'red'));
    const cash = usdCash({ ...every(-5, -1, 'red'), ...every(61, 65, 'red') } as Record<
      number,
      HealthStatus
    >);
    const inRange = (p: TrialPoint) => p.date >= day(0) && p.date <= day(60);
    const full = run([trial(t0, 'USD'), trial(t1, 'USD')], cash);
    const cut = run([trial(t0.filter(inRange), 'USD'), trial(t1.filter(inRange), 'USD')], cash);
    expect(counts(full.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 0 });
    expect(full).toStrictEqual(cut);
  });

  it('red days are counted, never cut: the values are those of the same trials all green', () => {
    // T = 250 (251 dates), 3 USD trials, S = 4: b = 62, rowsUsed 248, rowsDropped 2 (PBO dates
    // a_2 .. a_250, 249). Points: yellow day 0 (trial 0), red day 100 (trial 1), yellow day 200
    // (trial 2); cash: yellow on days 2 and 7.
    // N, DSR: yellow {0, 2, 7, 200} = 4, red {100} = 1; 200 <= 251, values.
    // PBO: day 0 is cut from its range, day 2 is a_(rowsDropped) (its cash grade not counted):
    // yellow {7, 200} = 2, red 1; 200 <= 249, a value.
    const grades = [{ 0: 'yellow' }, { 100: 'red' }, { 200: 'yellow' }] as const;
    const o = run(noisy(250, grades, 'USD'), usdCash({ 2: 'yellow', 7: 'yellow' }), {
      selected: 1,
      partitions: 4,
    });
    const g = run(noisy(250, [{}, {}, {}], 'USD'), usdCash(), { selected: 1, partitions: 4 });
    expect(v(o.effectiveTrials)).toStrictEqual({
      ...v(g.effectiveTrials),
      yellowDays: 4,
      redDays: 1,
    });
    expect(v(o.deflatedSharpe)).toStrictEqual({
      ...v(g.deflatedSharpe),
      yellowDays: 4,
      redDays: 1,
    });
    expect(v(o.overfittingProbability)).toStrictEqual({
      ...v(g.overfittingProbability),
      yellowDays: 2,
      redDays: 1,
    });
    expect(v(g.overfittingProbability)).toMatchObject({ rowsDropped: 2, firstDate: day(2) });
  });

  it('each value is its matrix function on the common rows, with the span and the counts', () => {
    // T = 60 common rows (days 0 .. 60), 3 trials (trial 0 from day -2, trial 2 to day 62: cut),
    // cash 0, so x = e(a_i) / e(a_(i-1)) - 1 ("Trials"). Trial 1 yellow on day 5: 1 yellow day.
    const t0 = points(normals(1, 62), {}, -2);
    const t1 = points(normals(2, 60), { 5: 'yellow' });
    const t2 = points(normals(3, 62));
    const o = run([trial(t0), trial(t1), trial(t2)], baseCash(), { selected: 1 });
    const common = (p: readonly TrialPoint[]) =>
      p.filter((x) => x.date >= day(0) && x.date <= day(60)).map((x) => x.equity as number);
    const excess = [t0, t1, t2].map((p) => {
      const e = common(p);
      return e.slice(1).map((x, i) => x / e[i]! - 1 - 0);
    });
    const extra = { firstDate: day(0), lastDate: day(60), yellowDays: 1, redDays: 0 };
    sameNumbers(v(o.effectiveTrials), { ...v(effectiveTrials(excess)), ...extra });
    sameNumbers(v(o.deflatedSharpe), { ...v(deflatedSharpe(excess, 1)), ...extra });
    sameNumbers(v(o.overfittingProbability), { ...v(backtestOverfitting(excess, 2)), ...extra });
    // A returns matrix has no dates and no health: no span, no counts.
    for (const s of [
      effectiveTrials(excess),
      deflatedSharpe(excess, 1),
      backtestOverfitting(excess, 2),
    ]) {
      const value = v(s as Statistic<object>);
      for (const k of ['yellowDays', 'redDays', 'firstDate', 'lastDate']) {
        expect(value).not.toHaveProperty(k);
      }
    }
  });

  it('one trial: N and the DSR count; PBO is tooFewTrials, with no count', () => {
    // T = 30 (31 dates): reds on days 3 and 4: 400 > 31.
    const o = run(noisy(30, [{ 3: 'red', 4: 'red' }]));
    expect(three(o)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), plain('tooFewTrials')]);
    const g = run(noisy(30, [{ 3: 'yellow' }]));
    expect(counts(g.effectiveTrials)).toEqual({ yellowDays: 1, redDays: 0 });
    expect(counts(g.deflatedSharpe)).toEqual({ yellowDays: 1, redDays: 0 });
    expect(g.overfittingProbability).toStrictEqual(plain('tooFewTrials'));
  });
});

describe('PBO counts the dates its rows use', () => {
  // T = 199, S = 2: b = 99, rowsUsed 198, rowsDropped 1. PBO counts a_1 .. a_199 (199 dates): a_1
  // by its points only, the cash grade from a_2 on. N and the DSR count a_0 .. a_199 (200 dates).
  const usd = (g: Grades = {}) => noisy(199, [g, {}], 'USD');

  it("a_(rowsDropped) by its points only: its cash grade is in the dropped row's step", () => {
    const a = run(usd(), usdCash({ 1: 'red' }));
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(counts(a.deflatedSharpe)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(v(a.overfittingProbability)).toMatchObject({
      rowsDropped: 1,
      firstDate: day(1),
      yellowDays: 0,
      redDays: 0,
    });
    // a_(rowsDropped + 1)'s cash grade counts: 200 > 199.
    const b = run(usd(), usdCash({ 2: 'red' }));
    expect(b.overfittingProbability).toStrictEqual(dataHealth(0, 1));
    expect(counts(b.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    // a_(rowsDropped)'s own point counts (its whole grade).
    expect(run(usd({ 1: 'red' }), usdCash()).overfittingProbability).toStrictEqual(
      dataHealth(0, 1),
    );
    // a_1: point yellow, cash red. N and the DSR: red. PBO: yellow (points only).
    const c = run(usd({ 1: 'yellow' }), usdCash({ 1: 'red' }));
    expect(counts(c.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(counts(c.overfittingProbability)).toEqual({ yellowDays: 1, redDays: 0 });
  });

  it('a_0, before the rows used, is not counted by PBO', () => {
    const a = run(usd({ 0: 'red' }), usdCash());
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(counts(a.overfittingProbability)).toEqual({ yellowDays: 0, redDays: 0 });
    // Yellow on a_0 (point) and a_1 (cash): N 2 yellow days, PBO none.
    const b = run(usd({ 0: 'yellow' }), usdCash({ 1: 'yellow' }));
    expect(counts(b.deflatedSharpe)).toEqual({ yellowDays: 2, redDays: 0 });
    expect(counts(b.overfittingProbability)).toEqual({ yellowDays: 0, redDays: 0 });
    // A no value carries PBO's own counts: yellow a_0, red a_5: N value (1, 1), PBO (0, 1).
    const c = run(usd({ 0: 'yellow', 5: 'red' }), usdCash());
    expect(counts(c.effectiveTrials)).toEqual({ yellowDays: 1, redDays: 1 });
    expect(c.overfittingProbability).toStrictEqual(dataHealth(0, 1));
  });

  it('with the default 16 partitions', () => {
    // T = 199, S = 16: b = 12, rowsUsed 192, rowsDropped 7: PBO counts a_7 .. a_199 (193 dates).
    const opts = { partitions: 'default' as const };
    const a = run(usd({ 6: 'red' }), usdCash(), opts);
    expect(v(a.overfittingProbability)).toMatchObject({
      partitions: 16,
      rowsDropped: 7,
      rowsUsed: 192,
      firstDate: day(7),
      yellowDays: 0,
      redDays: 0,
    });
    expect(counts(a.effectiveTrials)).toEqual({ yellowDays: 0, redDays: 1 });
    expect(run(usd({ 7: 'red' }), usdCash(), opts).overfittingProbability).toStrictEqual(
      dataHealth(0, 1),
    );
    expect(counts(run(usd(), usdCash({ 7: 'red' }), opts).overfittingProbability)).toEqual({
      yellowDays: 0,
      redDays: 0,
    });
    expect(run(usd(), usdCash({ 8: 'red' }), opts).overfittingProbability).toStrictEqual(
      dataHealth(0, 1),
    );
  });

  it("PBO's data health comes before its block tooShort, counted on its own dates", () => {
    // T = 30, S = 16: b = 1, rowsUsed 16, rowsDropped 14, S / 2 x b = 8 < 20 (block tooShort).
    // PBO counts a_14 .. a_30 (17 dates); N and the DSR a_0 .. a_30 (31 dates).
    const t = (g: Grades) => noisy(30, [g, {}], 'USD');
    const opts = { partitions: 'default' as const };
    // A red a_13: N and the DSR 200 > 31; PBO has no red, so its block tooShort.
    expect(three(run(t({ 13: 'red' }), usdCash(), opts))).toStrictEqual([
      dataHealth(0, 1),
      dataHealth(0, 1),
      plain('tooShort'),
    ]);
    // A red a_14 (PBO's a_(rowsDropped), by its point): 200 > 17.
    expect(run(t({ 14: 'red' }), usdCash(), opts).overfittingProbability).toStrictEqual(
      dataHealth(0, 1),
    );
    // A red cash grade on a_14: not PBO's (dropped step); N's.
    expect(three(run(t({}), usdCash({ 14: 'red' }), opts))).toStrictEqual([
      dataHealth(0, 1),
      dataHealth(0, 1),
      plain('tooShort'),
    ]);
    // Partitions above T (S = 40): b = 0, rowsUsed 0, rowsDropped 30: PBO counts a_30 alone.
    const s40 = { partitions: 40 };
    expect(run(t({ 29: 'red' }), usdCash(), s40).overfittingProbability).toStrictEqual(
      plain('tooShort'),
    );
    expect(run(t({ 30: 'red' }), usdCash(), s40).overfittingProbability).toStrictEqual(
      dataHealth(0, 1),
    );
    expect(run(t({}), usdCash({ 30: 'red' }), s40).overfittingProbability).toStrictEqual(
      plain('tooShort'),
    );
  });
});

describe('the order of reasons around dataHealth', () => {
  it('tooShort comes before dataHealth (T = 19 vs T = 20)', () => {
    // T = 19 < MIN_RETURNS, every point red: tooShort, plain.
    const all = every(0, 19, 'red');
    expect(three(run(noisy(19, [all, all])))).toStrictEqual([
      plain('tooShort'),
      plain('tooShort'),
      plain('tooShort'),
    ]);
    // T = 20 (21 dates), one red on day 10: 200 > 21. PBO S = 2: b = 10, nothing dropped, 21
    // dates; its block tooShort (S / 2 x b = 10 < 20) comes after.
    expect(three(run(noisy(20, [{ 10: 'red' }, {}])))).toStrictEqual([
      dataHealth(0, 1),
      dataHealth(0, 1),
      dataHealth(0, 1),
    ]);
  });

  it('equityNotPositive and datesDiffer come before dataHealth', () => {
    const red = every(-1, 31, 'red');
    // Trial 1's return 19 is -1: equity 0 from day 20.
    const neg = run([
      trial(points(normals(1, 30), red)),
      trial(points([...normals(2, 19), -1, ...normals(3, 10)], red)),
    ]);
    expect(three(neg)).toStrictEqual([
      plain('equityNotPositive'),
      plain('equityNotPositive'),
      plain('equityNotPositive'),
    ]);
    const diff = run([
      trial(points(normals(1, 30), red)),
      trial(points(normals(2, 30), red).filter((p) => p.date !== day(10))),
    ]);
    expect(three(diff)).toStrictEqual([
      plain('datesDiffer'),
      plain('datesDiffer'),
      plain('datesDiffer'),
    ]);
  });

  it('dataHealth comes before cashRateMissing; an unknown cash return grades nothing', () => {
    // T = 30 (31 dates), two red points, the cash return of day 5 unknown: dataHealth (0, 2).
    const missing = baseCash((d) => (d === day(5) ? undefined : 0));
    expect(three(run(noisy(30, [{ 3: 'red' }, { 9: 'red' }]), missing))).toStrictEqual([
      dataHealth(0, 2),
      dataHealth(0, 2),
      dataHealth(0, 2),
    ]);
    // CASH_USD red only on day 5, whose cash return is unknown: not read, so no red day;
    // cashRateMissing (were it counted, 200 > 31 would give dataHealth).
    const at: At = (d) => (d === day(5) ? undefined : 0);
    const o = run(noisy(30, [{}, {}], 'USD'), usdCash({ 5: 'red' }, at));
    expect(three(o)).toStrictEqual([
      plain('cashRateMissing'),
      plain('cashRateMissing'),
      plain('cashRateMissing'),
    ]);
    // A red point on that day still counts (only the cash grade is not read).
    const p = run(noisy(30, [{ 5: 'red' }, {}], 'USD'), usdCash({}, at));
    expect(three(p)).toStrictEqual([dataHealth(0, 1), dataHealth(0, 1), dataHealth(0, 1)]);
  });

  it("dataHealth comes before noDispersion, the DSR's selected cash-only trial and PBO's own reasons", () => {
    // Trial 1 a constant return of 0.001 above a cash of 0: no spread (noDispersion), all three.
    const steady = points(Array.from({ length: 30 }, () => 0.001));
    const reds = { 3: 'red', 9: 'red' } as const;
    expect(reasons(run([trial(points(normals(1, 30))), trial(steady)]))).toEqual([
      'noDispersion',
      'noDispersion',
      'noDispersion',
    ]);
    expect(three(run([trial(points(normals(1, 30), reds)), trial(steady)]))).toStrictEqual([
      dataHealth(0, 2),
      dataHealth(0, 2),
      dataHealth(0, 2),
    ]);
    // Trial 1 earns exactly the cash (cash only): kept; selected, the DSR is noDispersion. PBO's
    // own reason at T = 30, S = 2: b = 15, S / 2 x b = 15 < 20, its block tooShort.
    const flat = points(Array.from({ length: 30 }, () => 0));
    const clean = run([trial(points(normals(1, 30))), trial(flat)], baseCash(), { selected: 1 });
    expect(three(clean)[1]).toStrictEqual(plain('noDispersion'));
    expect(three(clean)[2]).toStrictEqual(plain('tooShort'));
    expect(reasons(clean)).toEqual(['value', 'noDispersion', 'tooShort']);
    // The same at T = 40 (b = 20, not below 20): PBO has a value.
    const long = run(
      [trial(points(normals(1, 40))), trial(points(Array.from({ length: 40 }, () => 0)))],
      baseCash(),
      { selected: 1 },
    );
    expect(reasons(long)).toEqual(['value', 'noDispersion', 'value']);
    const red = run([trial(points(normals(1, 30), reds)), trial(flat)], baseCash(), {
      selected: 1,
    });
    expect(three(red)).toStrictEqual([dataHealth(0, 2), dataHealth(0, 2), dataHealth(0, 2)]);
  });

  it('PBO: fewer than 2 trials comes before dataHealth', () => {
    const o = run(noisy(40, [every(0, 40, 'red')]));
    expect(three(o)).toStrictEqual([dataHealth(0, 41), dataHealth(0, 41), plain('tooFewTrials')]);
  });

  it('every no value has exactly its shape: no counts, dates or other fields', () => {
    // Yellow and red days present, each state a plain no value.
    const g = { 2: 'yellow', 4: 'red' } as const;
    const short = run(noisy(10, [g, {}]));
    for (const s of three(short)) expect(s).toStrictEqual(plain('tooShort'));
    const diff = run([
      trial(points(normals(1, 30), g)),
      trial(points(normals(2, 30)).filter((p) => p.date !== day(7))),
    ]);
    for (const s of three(diff)) expect(s).toStrictEqual(plain('datesDiffer'));
  });
});

describe('seeded properties', () => {
  const W = { green: 0, yellow: 1, red: 2 } as const;
  const worse = (a: HealthStatus, b: HealthStatus): HealthStatus => (W[a] >= W[b] ? a : b);

  /** A random input: M trials, T common rows on days 0 .. T, trials j > 0 longer on both sides. */
  const scenario = (seed: number) => {
    const r = rng(seed);
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)]!;
    const M = 1 + Math.floor(r() * 4);
    const T = 40 + Math.floor(r() * 221);
    const usd = r() < 0.5;
    const pRed = pick([0, 0, 0.001, 0.003, 0.006, 0.02]);
    const pYellow = pick([0, 0.01, 0.1, 0.6]);
    const pAbsent = pick([0, 0, 0.002]);
    const grade = (absent = pAbsent): Grade => {
      const u = r();
      if (u < absent) return 'absent';
      if (u < absent + pRed) return 'red';
      if (u < absent + pRed + pYellow) return 'yellow';
      return 'green';
    };
    const trials = Array.from({ length: M }, (_, j) => {
      const lead = j === 0 ? 0 : Math.floor(r() * 4);
      const trail = j === 0 ? 0 : Math.floor(r() * 4);
      const grades: Record<number, Grade> = {};
      for (let d = -lead; d <= T + trail; d++) grades[d] = grade();
      return { lead, returns: normals(seed * 16 + j, T + lead + trail), grades };
    });
    const cash: Record<number, HealthStatus> = {};
    for (let d = -4; d <= T + 4; d++) cash[d] = grade(0) as HealthStatus;
    const S = pick([2, 4, 6, 8, 16].filter((s) => (s / 2) * Math.floor(T / s) >= 20));
    const selected = Math.floor(r() * M);
    const currency = usd ? 'USD' : 'XYZ';
    const build = (green: boolean) => ({
      trials: trials.map((t) => trial(points(t.returns, green ? {} : t.grades, -t.lead), currency)),
      cashReturn: usd ? usdCash(green ? {} : cash, () => 0.0001) : baseCash(() => 0.0001),
    });
    return { M, T, usd, trials, cash, S, selected, build };
  };

  it('counts, no values and grades follow the doc on random grades (60 seeds)', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const sc = scenario(seed);
      const { M, T, S, selected } = sc;
      // The model, from the doc: a date's point grade is the worst of its points (absent: red);
      // from a_1 on, with CASH_USD, also the cash grade (every cash return here is known).
      const pointGrade = (d: number) =>
        sc.trials.reduce<HealthStatus>((g, t) => {
          const x = t.grades[d]!;
          return worse(g, x === 'absent' ? 'red' : x);
        }, 'green');
      const fullGrade = (d: number) =>
        d >= 1 && sc.usd ? worse(pointGrade(d), sc.cash[d]!) : pointGrade(d);
      const tally = (gs: HealthStatus[]) => ({
        yellowDays: gs.filter((g) => g === 'yellow').length,
        redDays: gs.filter((g) => g === 'red').length,
        dates: gs.length,
      });
      const grades = Array.from({ length: T + 1 }, (_, d) => fullGrade(d));
      const all = tally(grades);
      // PBO: rowsDropped = T - S x floor(T / S); a_(rowsDropped) by its points, then full grades.
      const dropped = T - S * Math.floor(T / S);
      const pbo = tally([
        pointGrade(dropped),
        ...Array.from({ length: T - dropped }, (_, i) => fullGrade(dropped + 1 + i)),
      ]);

      const input = sc.build(false);
      const h = health(input);
      expect(h.dates, `seed ${seed}`).toEqual(Array.from({ length: T + 1 }, (_, d) => day(d)));
      expect(h.grades, `seed ${seed}`).toEqual(grades);

      const opts = { selected, partitions: S };
      const o = run(input.trials, input.cashReturn, opts);
      const g = run(sc.build(true).trials, sc.build(true).cashReturn, opts);
      const expectStat = (
        got: Statistic<object>,
        green: Statistic<object>,
        c: { yellowDays: number; redDays: number; dates: number },
        label: string,
      ) => {
        if (200 * c.redDays > c.dates) {
          expect(got, label).toStrictEqual(dataHealth(c.yellowDays, c.redDays));
        } else {
          expect(got, label).toStrictEqual({
            ok: true,
            value: { ...v(green), yellowDays: c.yellowDays, redDays: c.redDays },
          });
        }
      };
      const label = `seed ${seed} (M ${M}, T ${T}, S ${S}, ${sc.usd ? 'USD' : 'XYZ'})`;
      expectStat(o.effectiveTrials, g.effectiveTrials, all, `${label} N`);
      expectStat(o.deflatedSharpe, g.deflatedSharpe, all, `${label} DSR`);
      if (M < 2) expect(o.overfittingProbability, label).toStrictEqual(plain('tooFewTrials'));
      else expectStat(o.overfittingProbability, g.overfittingProbability, pbo, `${label} PBO`);

      // Counts do not depend on the trials' order or the selected trial.
      const reversed = run([...input.trials].reverse(), input.cashReturn, {
        selected: M - 1 - selected,
        partitions: S,
      });
      const c = (s: Statistic<{ yellowDays: number; redDays: number }>) => (s.ok ? counts(s) : s);
      expect(c(reversed.effectiveTrials), label).toStrictEqual(c(o.effectiveTrials));
      expect(c(reversed.overfittingProbability), label).toStrictEqual(c(o.overfittingProbability));
      const other = run(input.trials, input.cashReturn, { selected: 0, partitions: S });
      expect(c(other.deflatedSharpe), label).toStrictEqual(c(o.deflatedSharpe));
    }
  });

  it('the first unknown point on a common date decides, unknown points elsewhere are cut (60 seeds)', () => {
    for (let seed = 101; seed <= 160; seed++) {
      const sc = scenario(seed);
      const r = rng(seed * 7);
      const { trials, M, T } = sc;
      // Up to 2 unknown points per trial, anywhere in its own range (cut days included).
      const marks: { j: number; d: number; reason: string; date: TradingDate }[] = [];
      const series = trials.map((t, j) => {
        let pts = points(t.returns, {}, -t.lead);
        const n = Math.floor(r() * 3) * (r() < 0.6 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          const d = -t.lead + Math.floor(r() * pts.length);
          if (marks.some((m) => m.j === j && m.d === d)) continue;
          const reason = `t${j} d${d}`;
          const date = day(d - Math.floor(r() * 3));
          marks.push({ j, d, reason, date });
          pts = unknownOn(pts, d, reason, date);
        }
        return trial(pts);
      });
      // Expected: among unknown points on days 0 .. T, the lowest day, then the lowest index.
      const onCommon = marks
        .filter((m) => m.d >= 0 && m.d <= T)
        .sort((a, b) => a.d - b.d || a.j - b.j);
      const label = `seed ${seed} (M ${M}, T ${T}, marks ${JSON.stringify(marks)})`;
      const o = run(series, baseCash(), { selected: sc.selected, partitions: sc.S });
      const first = onCommon[0];
      if (first) {
        const shape = unknownShape(first.date, first.reason);
        expect(o.effectiveTrials, label).toStrictEqual(shape);
        expect(o.deflatedSharpe, label).toStrictEqual(shape);
        expect(o.overfittingProbability, label).toStrictEqual(
          M < 2 ? plain('tooFewTrials') : shape,
        );
      } else {
        // Only cut points are unknown: the same results as the same points without them.
        const inRange = (p: TrialPoint) => p.date >= day(0) && p.date <= day(T);
        const cut = run(
          series.map((s) => trial(s.equity.filter(inRange))),
          baseCash(),
          { selected: sc.selected, partitions: sc.S },
        );
        expect(o, label).toStrictEqual(cut);
      }
    }
  });
});
