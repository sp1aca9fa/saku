// The trials' data-health helpers (docs/analytics.md "Trials", "Data health"; plan
// data-health-build section 9, K1-K10). Synthetic data; expected values worked out in comments.
import { describe, expect, it } from 'vitest';
import type { HealthStatus, RawBar, TradingDate } from '../domain';
import { type AsOfValue, PointInTime, type Vintage } from '../pointintime';
import { backtest, rateReadDates } from '../strategy/backtest';
import type { StrategyDay } from '../strategy/engine';
import { CURRENT_MODEL } from '../strategy/engine-model';
import { zonedInstant } from '../time';
import {
  type PricedSeriesHealth,
  type TrialPointHealthInput,
  baseCurrencyTrial,
  fxGrade,
  fxStart,
  trialPointHealth,
} from './trial-health';

const at = (d: string, t: string) => zonedInstant(d, t, 'America/New_York');
/** The caller's `cashReadAt`: 09:30 New York. */
const readAt = (d: string) => at(d, '09:30');
const DAY = 86_400_000;
/** Weekdays from 2020-01-01: D[0] is D0, D[1] = D1 = 2020-01-02, D[2] = 2020-01-03, D[3] = 01-06. */
const D: TradingDate[] = [];
for (let t = Date.parse('2020-01-01T00:00:00Z'); D.length < 30; t += DAY) {
  const day = new Date(t).getUTCDay();
  if (day !== 0 && day !== 6) D.push(new Date(t).toISOString().slice(0, 10));
}
/** A calendar from a session list. */
const cal = (list: readonly TradingDate[]) => (from: TradingDate, to: TradingDate) =>
  list.filter((d) => d >= from && d <= to);
const pts = (dates: readonly TradingDate[]) => dates.map((date) => ({ date }));
/** A value of an FX observation, known at `time` (New York) of `knownOn` (default its own date). */
const val = (date: string, value: number, time = '12:00', knownOn = date): Vintage => ({
  date,
  value,
  knownAt: at(knownOn, time),
});
const withdrawal = (date: string, time: string, knownOn = date): Vintage => ({
  date,
  withdrawn: true,
  knownAt: at(knownOn, time),
});
/** A priced series on calendar `list` graded by `grades` (green when not named). */
const series = (
  list: readonly TradingDate[],
  grades: Record<string, HealthStatus | undefined> = {},
  firstBar = list[0]!,
): PricedSeriesHealth => ({
  firstBar,
  between: cal(list),
  grade: (d) => (d in grades ? grades[d] : 'green'),
});
const health = (o: Partial<TrialPointHealthInput>) =>
  trialPointHealth({ dates: [], series: [], strategyRed: [], cashUsd: 'none', fx: 'none', ...o });
const bar = (date: string, close: number): RawBar => ({
  date,
  open: close,
  close,
  closeIsSplitAdjusted: false,
  divCash: 0,
  splitFactor: 1,
});
const day = (date: string, ...tickers: string[]): StrategyDay => ({
  date,
  signals: {},
  allocation: tickers.join('+'),
  holdings: tickers.map((ticker) => ({ ticker, weight: 100 / tickers.length })),
  ties: [],
});
const costs = { slippageBps: 0, feePct: 0, fxSpreadPct: 0 };

describe('PointInTime.firstDate', () => {
  it('is the first stored observation, a withdrawal included; none when empty', () => {
    expect(new PointInTime([val(D[3]!, 1), val(D[2]!, 1)]).firstDate).toBe(D[2]);
    expect(new PointInTime([withdrawal(D[1]!, '12:00'), val(D[2]!, 1)]).firstDate).toBe(D[1]);
    expect(new PointInTime([]).firstDate).toBeUndefined();
  });
});

describe('K1: the FX start and FX grades (docs-5 examples-1)', () => {
  const S = ['1998-12-30', '1998-12-31', '1999-01-04', '1999-01-05', '1999-01-06'];
  // FX dated 12-31, 01-04, 01-05, each known at 09:31 of its date: one minute after its read.
  const fx = new PointInTime([
    val('1998-12-31', 0.86, '09:31'),
    val('1999-01-04', 0.85, '09:31'),
    val('1999-01-05', 0.84, '09:31'),
  ]);
  const fxRate = (d: string) => fx.asOf(d, readAt(d))?.value;

  it('starts on 1999-01-04 and grades [g, g, y, y, y] with c49 yellow (one source)', () => {
    const calls: { from: string; to: string }[] = [];
    const between = (from: string, to: string) => (calls.push({ from, to }), cal(S)(from, to));
    // 12-31 at 09:30: its own value is not known yet (09:31) and nothing earlier is stored.
    const start = fxStart({ fx, between, usdSeries: [pts(S)], readAt });
    expect(start).toBe('1999-01-04');
    // Core calls the calendar from the FX series' first observation through the shared last date.
    expect(calls).toEqual([{ from: '1998-12-31', to: '1999-01-06' }]);
    const reads: [string, string][] = [];
    const c49 = (s: string, r: AsOfValue): HealthStatus => (reads.push([s, r.date]), 'yellow');
    const grade = fxGrade({ fx, start, readAt, c49 });
    expect(S.map(grade)).toEqual([undefined, undefined, 'yellow', 'yellow', 'yellow']);
    expect(reads).toEqual([
      ['1999-01-04', '1998-12-31'],
      ['1999-01-05', '1999-01-04'],
      ['1999-01-06', '1999-01-05'],
    ]);
    // The USD trial holding SPY (bars green) that may hold CASH_BASE: its session's FX grade.
    expect(health({ dates: S, series: [series(S)], fx: grade })).toEqual([
      'green',
      'green',
      'yellow',
      'yellow',
      'yellow',
    ]);
  });

  const run = (first: string) =>
    backtest({
      strategy: {
        model: CURRENT_MODEL,
        execution: 'next_open',
        costs,
        safeState: { holdings: [{ ticker: 'CASH_BASE', weight: 100 }] },
      },
      days: S.map((d, i) => day(d, i === 0 ? first : 'SPY')),
      bars: { SPY: S.map((d, i) => bar(d, 100 + i)) },
      cashRate: () => 0,
      baseCurrency: 'EUR',
      fxRate,
      depositRate: () => 0,
    });

  it('the base-currency trial: SPY points from the start, each known', () => {
    const r = run('SPY');
    const trial = baseCurrencyTrial({
      usd: r.points,
      base: r.base!.points,
      baseCurrency: 'EUR',
      fxStart: '1999-01-04',
      fxRate,
    });
    expect(trial).toEqual(r.base!.points.slice(2).map((p) => ({ date: p.date, equity: p.equity })));
    expect(trial.every((p) => typeof p.equity === 'number')).toBe(true);
  });

  it('a CASH_BASE trade on 1998-12-31 (FX unknown): every point from it on is unknown', () => {
    // Decided on 12-30, traded at the 12-31 open: no FX known then, so the position is unknown.
    const r = run('CASH_BASE');
    expect(r.points.map((p) => p.unknown?.date)).toEqual([
      undefined,
      ...S.slice(1).map(() => S[1]),
    ]);
    const trial = baseCurrencyTrial({
      usd: r.points,
      base: r.base!.points,
      baseCurrency: 'EUR',
      fxStart: '1999-01-04',
      fxRate,
    });
    expect(trial.map((p) => p.date)).toEqual(S.slice(2));
    for (const p of trial) {
      expect(p.equity).toBeNull();
      expect(p.unknown).toEqual(r.points[1]!.unknown);
      expect(p.unknown!.reason).toMatch(/a trade with CASH_BASE on 1998-12-31 could not be priced/);
    }
  });
});

describe('K3: the FX start counts any value; the base point names its FX', () => {
  const S = D.slice(1, 4); // D1, D2, D3
  const usd = S.map((date, i) => ({ date, equity: 1 + i / 100 }));
  // Each first value is on D1, known at 12:00 (after D1's open, before D2's); a usable D2 value.
  const make = (first: number, extra: Vintage[] = []) =>
    new PointInTime([val(D[1]!, first), val(D[2]!, 0.9), ...extra]);
  const read = (fx: PointInTime) => (d: string) => fx.asOf(d, readAt(d))?.value;
  const startOf = (fx: PointInTime) => fxStart({ fx, between: cal(D), usdSeries: [usd], readAt });
  const green = () => 'green' as const;
  // As the backtest gives it: no base value where the FX is unusable.
  const baseOf = (rate: (d: string) => number | undefined) =>
    usd.map((p) => {
      const fx = rate(p.date);
      return { date: p.date, equity: fx !== undefined && fx > 0 ? p.equity * fx : null };
    });

  it.each([
    [0, '0'],
    [Number.NaN, 'NaN'],
  ])('a first value %s: start D2, red, unknown point with its value', (v, text) => {
    const fx = make(v);
    const start = startOf(fx);
    expect(start).toBe(D[2]);
    expect(fxGrade({ fx, start, readAt, c49: green })(D[2]!)).toBe('red');
    const trial = baseCurrencyTrial({
      usd,
      base: baseOf(read(fx)),
      baseCurrency: 'EUR',
      fxStart: start,
      fxRate: read(fx),
    });
    expect(trial).toEqual([
      {
        date: D[2],
        equity: null,
        unknown: {
          date: D[2],
          reason: `the FX rate (USDEUR) for 2020-01-03 is ${text}, not above 0`,
        },
      },
      { date: D[3], equity: 1.02 * 0.9 },
    ]);
  });

  it('a C49-red first value: start D2, red; the refusing reader gives "no FX rate known"', () => {
    const fx = make(1.1);
    const c49 = (_: string, r: AsOfValue): HealthStatus => (r.date === D[1] ? 'red' : 'green');
    const grade = fxGrade({ fx, start: startOf(fx), readAt, c49 });
    expect(startOf(fx)).toBe(D[2]);
    expect([grade(D[1]!), grade(D[2]!), grade(D[3]!)]).toEqual([undefined, 'red', 'green']);
    const refusing = (d: string) => (grade(d) === 'red' ? undefined : read(fx)(d));
    const o = { usd, base: baseOf(refusing), baseCurrency: 'EUR', fxStart: D[2] };
    expect(baseCurrencyTrial({ ...o, fxRate: refusing })[0]).toEqual({
      date: D[2],
      equity: null,
      unknown: { date: D[2], reason: 'no FX rate (USDEUR) known for 2020-01-03' },
    });
    // A null base point whose reader gives a usable value: the inputs disagree.
    expect(() => baseCurrencyTrial({ ...o, fxRate: read(fx) })).toThrow(/usable/);
    // A base value where the reader gives none: they disagree too.
    expect(() => baseCurrencyTrial({ ...o, base: baseOf(read(fx)), fxRate: refusing })).toThrow(
      /disagrees/,
    );
  });

  it('a first value withdrawn before D2 opens moves the start; after it opens, not', () => {
    expect(startOf(make(1.1, [withdrawal(D[1]!, '20:00')]))).toBe(D[3]);
    expect(startOf(make(1.1, [withdrawal(D[1]!, '10:00', D[2])]))).toBe(D[2]);
  });
});

describe('K4: withdrawals after the start', () => {
  // D1's value known after D1's open; D2 .. D(n+1) each a value withdrawn before the next open.
  const make = (n: number, extra: Vintage[] = []) =>
    new PointInTime([
      val(D[1]!, 1.1),
      ...D.slice(2, 2 + n).flatMap((d) => [val(d, 1.2), withdrawal(d, '20:00')]),
      ...extra,
    ]);
  const S = D.slice(1, 15); // D1 .. D14
  const grades = (fx: PointInTime) => {
    const start = fxStart({ fx, between: cal(D), usdSeries: [pts(S)], readAt });
    expect(start).toBe(D[2]);
    return S.map(fxGrade({ fx, start, readAt, c49: () => 'yellow' }));
  };

  it('10 withdrawals: from D12 none is read (red) until a new value', () => {
    const g = grades(make(10, [val(D[13]!, 1.3)]));
    // D1 no grade; D2 .. D11 read D1's value (c49 decides); D12, D13 none; D14 reads D13.
    expect(g).toEqual([undefined, ...Array(10).fill('yellow'), 'red', 'red', 'yellow']);
  });

  it("9 withdrawals: D1's value is still read and c49 decides", () => {
    expect(grades(make(9))).toEqual([undefined, ...Array(13).fill('yellow')]);
  });
});

describe('K5: the FX start never looks past the shared last date', () => {
  const fx = new PointInTime([val(D[10]!, 1.1)]); // known after D10's open, before D11's
  const start = (...usdSeries: TradingDate[][]) =>
    fxStart({ fx, between: cal(D), usdSeries: usdSeries.map(pts), readAt });

  it('series ending on D10 and D12: no start; both on D12: D11', () => {
    expect(start(D.slice(1, 11), D.slice(1, 13))).toBeUndefined();
    expect(start(D.slice(1, 13), D.slice(1, 11))).toBeUndefined();
    expect(start(D.slice(1, 13), D.slice(1, 13))).toBe(D[11]);
    // No shared date: no start.
    expect(start(D.slice(1, 3), D.slice(3, 6))).toBeUndefined();
  });
});

describe('K6: no FX value at all, and base USD', () => {
  const S = D.slice(1, 4);
  const usd = S.map((date) => ({ date, equity: 1 }));

  it('no start, every session red, every point unknown from the first USD session', () => {
    for (const fx of [new PointInTime([]), new PointInTime([withdrawal(D[1]!, '08:00')])]) {
      const start = fxStart({ fx, between: cal(D), usdSeries: [usd], readAt });
      expect(start).toBeUndefined();
      expect(S.map(fxGrade({ fx, start, readAt, c49: () => 'green' }))).toEqual([
        'red',
        'red',
        'red',
      ]);
    }
    const base = S.map((date) => ({ date, equity: null }));
    expect(
      baseCurrencyTrial({ usd, base, baseCurrency: 'EUR', fxStart: undefined, fxRate: () => 1 }),
    ).toEqual(
      S.map((date) => ({
        date,
        equity: null,
        unknown: { date, reason: `no FX rate (USDEUR) known for ${date}` },
      })),
    );
  });

  it("base USD: fx 'none' grades as without FX; the trial is the USD points", () => {
    expect(health({ dates: S, series: [series(D, { [D[2]!]: 'yellow' })] })).toEqual([
      'green',
      'yellow',
      'green',
    ]);
    const unknown = { date: D[1]!, reason: 'r' };
    const points = [{ date: D[1]!, equity: null, unknown }, ...usd.slice(1)];
    expect(baseCurrencyTrial({ usd: points, baseCurrency: 'USD', fxStart: undefined })).toEqual(
      points,
    );
    expect(() => baseCurrencyTrial({ usd, baseCurrency: 'USD', fxStart: D[1] })).toThrow(
      /no FX start/,
    );
  });
});

describe('K7: calendars are checked; bars before the first bar are not graded', () => {
  const S = D.slice(1, 5);

  it('refuses a calendar giving a date outside the range or not ascending', () => {
    const outside = { ...series(D), between: () => [D[0]!] };
    expect(() => health({ dates: S, series: [outside] })).toThrow(/outside/);
    const unsorted = { ...series(D), between: () => [D[2]!, D[1]!] };
    expect(() => health({ dates: S, series: [unsorted] })).toThrow(/ascending/);
    const fx = new PointInTime([val(D[1]!, 1)]);
    for (const between of [() => [D[0]!], () => [D[3]!, D[2]!]]) {
      expect(() => fxStart({ fx, between, usdSeries: [pts(S)], readAt })).toThrow();
    }
  });

  it('grades a series from its first bar on', () => {
    const red = Object.fromEntries(D.map((d) => [d, 'red' as const]));
    const calls: string[] = [];
    const s = { ...series(D, red, D[3]), grade: (d: string) => (calls.push(d), 'red' as const) };
    expect(health({ dates: S, series: [s] })).toEqual(['green', 'green', 'red', 'red']);
    expect(calls).toEqual([D[3], D[4]]);
  });
});

describe('K8: point grades over the sessions since the previous point', () => {
  const P = [D[1]!, D[2]!, D[4]!]; // points D1, D2, D4: none on D3
  const g = (
    grades: Record<string, HealthStatus | undefined>,
    o: Partial<TrialPointHealthInput> = {},
  ) => health({ dates: P, series: [series(D.slice(0, 6), grades)], ...o });

  it('warm-up, carried sessions, a bar red on its own point only', () => {
    expect(g({ [D[0]!]: 'red' })).toEqual(['green', 'green', 'green']);
    expect(g({ [D[3]!]: 'red' })).toEqual(['green', 'green', 'red']);
    expect(g({ [D[3]!]: undefined })).toEqual(['green', 'green', 'red']);
    expect(g({ [D[2]!]: 'red' })).toEqual(['green', 'red', 'green']);
    expect(g({ [D[3]!]: 'yellow' })).toEqual(['green', 'green', 'yellow']);
  });

  it('a closure is never graded', () => {
    const calls: string[] = [];
    const closed = {
      ...series(D.filter((d) => d !== D[3])),
      grade: (d: string) => (calls.push(d), 'red' as const),
    };
    expect(health({ dates: P, series: [closed] })).toEqual(['red', 'red', 'red']);
    expect(calls).toEqual([D[1], D[2], D[4]]);
  });

  it('a strategy-level red makes its own point red; on a date without a point it throws', () => {
    expect(g({}, { strategyRed: [D[2]!] })).toEqual(['green', 'red', 'green']);
    expect(g({}, { strategyRed: [D[0]!, D[9]!] })).toEqual(['green', 'green', 'green']);
    expect(() => g({}, { strategyRed: [D[3]!] })).toThrow(/without a point/);
  });

  it('refuses a grade that is not one of the three; the worst of every series', () => {
    expect(() => g({ [D[2]!]: 'orange' as HealthStatus })).toThrow(/not green, yellow or red/);
    const two = [
      series(D, { [D[2]!]: 'yellow' }),
      series(D, { [D[2]!]: 'red', [D[4]!]: 'yellow' }),
    ];
    expect(health({ dates: P, series: two })).toEqual(['green', 'red', 'yellow']);
  });
});

describe('K9: CASH_USD values from core rateReadDates', () => {
  // X trades D1 .. D5, Y skips D3: the sessions are D1, D2, D4, D5, and D3 is covered (X's bar).
  const X = D.slice(1, 6);
  const Y = X.filter((d) => d !== D[3]);
  const input = {
    strategy: { model: CURRENT_MODEL, execution: 'next_open' as const, costs },
    days: Y.map((d) => day(d, 'X', 'Y')),
    bars: { X: X.map((d) => bar(d, 100)), Y: Y.map((d) => bar(d, 100)) },
  };
  const readDates = rateReadDates(input);
  const cash = (grades: Record<string, HealthStatus | undefined>, calls: string[] = []) => ({
    readDates,
    grade: (d: string) => (calls.push(d), d in grades ? grades[d] : 'green'),
  });

  it('reads D2, D3, D4, D5, each given to exactly one point', () => {
    expect(readDates).toEqual([D[2], D[3], D[4], D[5]]);
    const calls: string[] = [];
    expect(health({ dates: Y, cashUsd: cash({ [D[3]!]: 'red' }, calls) })).toEqual([
      'green',
      'green',
      'red',
      'green',
    ]);
    expect(calls).toEqual([D[2], D[3], D[4], D[5]]);
    // No value is read for the backtest's first session, so it has no cash grade.
    expect(health({ dates: Y, cashUsd: cash({ [D[1]!]: 'red', [D[3]!]: undefined }) })).toEqual([
      'green',
      'green',
      'red',
      'green',
    ]);
  });

  it('the first point: covered days before it ignored, its own date graded', () => {
    const later = [D[4]!, D[5]!];
    expect(health({ dates: later, cashUsd: cash({ [D[3]!]: 'red' }) })).toEqual(['green', 'green']);
    expect(health({ dates: later, cashUsd: cash({ [D[4]!]: 'red' }) })).toEqual(['red', 'green']);
  });

  it('worst of bars, cash and FX', () => {
    const o = { dates: Y, series: [series(X, { [D[2]!]: 'yellow' })] };
    expect(health({ ...o, cashUsd: cash({}) })).toEqual(['green', 'yellow', 'green', 'green']);
    expect(health({ ...o, cashUsd: cash({ [D[2]!]: 'red' }) })).toEqual([
      'green',
      'red',
      'green',
      'green',
    ]);
    const fx = (d: string) => (d === D[1] ? undefined : d === D[5] ? 'yellow' : 'green');
    expect(health({ ...o, cashUsd: cash({}), fx })).toEqual(['green', 'yellow', 'green', 'yellow']);
    expect(() => health({ ...o, fx: () => 'Green' as HealthStatus })).toThrow(/not green/);
    expect(() =>
      health({ dates: Y, cashUsd: { readDates: [D[3]!, D[2]!], grade: () => 'green' } }),
    ).toThrow(/ascending/);
  });
});

describe('K10: every input is said, never assumed', () => {
  const full: TrialPointHealthInput = {
    dates: [D[1]!],
    series: [],
    strategyRed: [],
    cashUsd: 'none',
    fx: 'none',
  };

  it("throws on a missing field; accepts 'none'", () => {
    expect(trialPointHealth(full)).toEqual(['green']);
    for (const k of ['dates', 'series', 'strategyRed', 'cashUsd', 'fx'] as const) {
      expect(() => trialPointHealth({ ...full, [k]: undefined })).toThrow(`${k} is required`);
    }
    expect(() => trialPointHealth({ ...full, cashUsd: 'None' as 'none' })).toThrow(/cashUsd/);
    expect(() => trialPointHealth({ ...full, fx: 'NONE' as 'none' })).toThrow(/fx/);
    expect(() => trialPointHealth({ ...full, dates: [D[2]!, D[1]!] })).toThrow(/ascending/);
    expect(() => trialPointHealth({ ...full, dates: ['2020-02-30'] })).toThrow(/real/);
  });

  it('refuses a reader for fx, a bad grade, read instant or currency, mismatched series', () => {
    const fx = new PointInTime([val(D[1]!, 1)]);
    const reader = { asOf: fx.asOf.bind(fx), firstDate: D[1] } as unknown as PointInTime;
    expect(() => fxStart({ fx: reader, between: cal(D), usdSeries: [pts(D)], readAt })).toThrow(
      /not a PointInTime/,
    );
    expect(() => fxGrade({ fx: reader, start: undefined, readAt, c49: () => 'green' })).toThrow();
    expect(() => fxStart({ fx, between: cal(D), usdSeries: [], readAt })).toThrow(/non-empty/);
    const bad = fxGrade({ fx, start: D[2], readAt, c49: () => 'orange' as HealthStatus });
    expect(() => bad(D[2]!)).toThrow(/not green/);
    const noon = fxGrade({ fx, start: D[2], readAt: () => 'noon', c49: () => 'green' });
    expect(() => noon(D[2]!)).toThrow(/ISO 8601/);
    const usd = [{ date: D[1]!, equity: 1 }];
    const o = { usd, base: [{ date: D[1]!, equity: 1 }], fxStart: D[1], fxRate: () => 1 };
    expect(baseCurrencyTrial({ ...o, baseCurrency: 'EUR' })).toEqual(usd);
    expect(() => baseCurrencyTrial({ ...o, baseCurrency: 'eur' })).toThrow(/ISO 4217/);
    expect(() => baseCurrencyTrial({ ...o, baseCurrency: 'EUR', base: [] })).toThrow(/one point/);
    expect(() => baseCurrencyTrial({ ...o, baseCurrency: 'EUR', fxRate: undefined })).toThrow();
    const nullWithout = [{ date: D[1]!, equity: null }];
    expect(() => baseCurrencyTrial({ ...o, usd: nullWithout, baseCurrency: 'EUR' })).toThrow(
      /bad USD point/,
    );
  });
});
