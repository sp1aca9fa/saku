// Goal projection data health and unknown equity, written blind from docs/analytics.md
// ("Statistics" opening, "Data health inputs", "Monte Carlo goal projection": Input, Sample days,
// Money, Look-ahead guard, Output, Future cash rate; "Assumed (statistics)" items 10 and 11)
// and the spec's Interface. Expected values are derived by hand in the comments.
//
// Fixture calendar: day i of a history of n candidate days is D(i, n) = h - (n - i) calendar
// days, h = 2024-01-31, so day 0 is the first common date (no previous common date: not a
// candidate) and day n is h. With every series on every day, the candidate days are days 1..n
// (n of them) and, all green, every candidate day is a sample day.
import { describe, expect, it } from 'vitest';
import type { HealthStatus, RawBar } from '../domain';
import {
  type GoalProjection,
  type GoalProjectionInput,
  type ProjectionBar,
  type ProjectionPoint,
  type ProjectionRate,
  type ProjectionResult,
  type ProjectionSeries,
  type RateHealth,
  goalProjection,
} from './projection';

const H = '2024-01-31';
const N = 400;
const DAY = 86_400_000;
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const days = (start: string, count: number) =>
  Array.from({ length: count }, (_, i) => addDays(start, i));
const D = (i: number, n = N) => addDays(H, i - n);
const FUTURE = days('2024-02-01', 30);

const bar = (date: string, close: number): ProjectionBar => ({
  date,
  close,
  open: close,
  high: close,
  low: close,
  closeIsSplitAdjusted: false,
  divCash: 0,
  splitFactor: 1,
});

interface SerOpts {
  /** Candidate days (day n is h). */
  n?: number;
  /** First bar's day (may be negative: before another series' first bar). */
  first?: number;
  /** Grade by day; null: the bar has no `health`. Default green. */
  grades?: Record<number, HealthStatus | null>;
  /** Sessions with no bar (missing data). */
  drop?: readonly number[];
  /** Days that are not sessions of this series (an expected closure: no bar, no session). */
  closed?: readonly number[];
}
const ser = ({ n = N, first = 0, grades = {}, drop = [], closed = [] }: SerOpts = {}) => {
  const bars: ProjectionBar[] = [];
  const sessions: string[] = [];
  for (let i = first; i <= n; i++) {
    if (closed.includes(i)) continue;
    sessions.push(D(i, n));
    if (drop.includes(i)) continue;
    const b = bar(D(i, n), 100 * 1.001 ** (i - first));
    const g = i in grades ? grades[i] : 'green';
    if (g !== null && g !== undefined) b.health = g;
    bars.push(b);
  }
  return { currency: 'XYZ', bars, sessions } satisfies ProjectionSeries;
};
const reds = (...ds: number[]) => Object.fromEntries(ds.map((d) => [d, 'red' as const]));

/** Buy and hold of `ticker` from its first bar. */
const hold =
  (ticker: string) =>
  (bars: Record<string, RawBar[]>): ProjectionPoint[] => {
    const b = bars[ticker]!;
    let e = 1;
    return b.map((x, i) => {
      if (i > 0) e *= (x.close + x.divCash) / b[i - 1]!.close;
      return { date: x.date, equity: e };
    });
  };

/** A rate reader: the grade by date (default `dflt`), 'unknown' for no known value. */
const rate =
  (by: Record<string, RateHealth | 'unknown'> = {}, dflt: RateHealth = 'green'): ProjectionRate =>
  (d) => {
    const g = by[d] ?? dflt;
    return g === 'unknown' ? undefined : { value: 0.0001, health: g };
  };

const base = (over: Partial<GoalProjectionInput> = {}): GoalProjectionInput => ({
  history: { X: ser() },
  future: FUTURE,
  run: hold('X'),
  initial: 1000,
  monthly: 0,
  goal: 1000,
  afterTax: false,
  currency: 'XYZ',
  rates: {},
  seed: 1,
  paths: 5,
  startHealth: 'green',
  strategyRed: [],
  ...over,
});
const value = (r: ProjectionResult): GoalProjection => {
  if (!r.ok) throw new Error(`no value: ${JSON.stringify(r)}`);
  return r.value;
};
const dataHealth = (
  yellowDays: number,
  redDays: number,
  startHealth: HealthStatus,
  failed: 'redShare' | 'start',
) => ({ ok: false, reason: 'dataHealth', yellowDays, redDays, startHealth, failed });
const run = (over: Partial<GoalProjectionInput>) => goalProjection(base(over));
const X = (o: SerOpts = {}) => ({ X: ser(o) });

describe('the 0.5% red limit (200 x redDays > candidate days: no value)', () => {
  it('exactly 0.5% red is a value; one more red is dataHealth redShare', () => {
    // 400 candidate days, red on days 100 and 200: 200 x 2 = 400, not greater than 400.
    // Sample days: 400 less days 100, 101, 200, 201 = 396.
    const p = value(run({ history: X({ grades: reds(100, 200) }) }));
    expect(p).toMatchObject({ redDays: 2, yellowDays: 0, sampleDays: 396, startHealth: 'green' });
    // A third red: 600 > 400.
    expect(run({ history: X({ grades: reds(100, 200, 300) }) })).toStrictEqual(
      dataHealth(0, 3, 'green', 'redShare'),
    );
    // One candidate day fewer (399): 2 reds give 400 > 399.
    expect(run({ history: X({ n: 399, grades: reds(100, 200) }) })).toStrictEqual(
      dataHealth(0, 2, 'green', 'redShare'),
    );
  });

  it('redShare wins over a red start; the no value carries the start grade', () => {
    // Reds on 100, 200, 300 and h: 4 red candidate days, 800 > 400; h red.
    expect(run({ history: X({ grades: reds(100, 200, 300, N) }) })).toStrictEqual(
      dataHealth(0, 4, 'red', 'redShare'),
    );
    expect(run({ history: X({ grades: reds(100, 200, 300) }), startHealth: 'red' })).toStrictEqual(
      dataHealth(0, 3, 'red', 'redShare'),
    );
    // A yellow h with a green passed grade: the no value shows yellow (the worse of the two).
    expect(
      run({ history: X({ grades: { ...reds(100, 200, 300), [N]: 'yellow' } }) }),
    ).toStrictEqual(dataHealth(1, 3, 'yellow', 'redShare'));
  });

  it('reds before sampleFrom are not candidate days', () => {
    // sampleFrom = day 101: candidate days 101..400 (300). Reds on 50, 60, 70, 100 are not
    // candidates (counted, 4 x 200 = 800 > 300 would be no value). Day 101's previous common
    // date (100) is red, so 101 is not a sample day: 299 sample days from day 102.
    const p = value(run({ history: X({ grades: reds(50, 60, 70, 100) }), sampleFrom: D(101) }));
    expect(p).toMatchObject({ redDays: 0, yellowDays: 0, sampleDays: 299, sampleStart: D(102) });
  });
});

describe('a red start at h: dataHealth "start", whatever the passed startHealth', () => {
  // Each: 400 candidate days, one red (h): 200 <= 400, so not redShare.
  const start = dataHealth(0, 1, 'red', 'start');

  it('a red bar at h', () => {
    expect(run({ history: X({ grades: reds(N) }) })).toStrictEqual(start);
  });

  it('a red CASH_USD rate at h (its reader at h)', () => {
    expect(run({ rates: { CASH_USD: rate({ [H]: 'red' }) } })).toStrictEqual(start);
  });

  it('h in strategyRed', () => {
    expect(run({ strategyRed: [D(50), H] })).toStrictEqual(dataHealth(0, 2, 'red', 'start'));
    expect(run({ strategyRed: [H] })).toStrictEqual(start);
  });

  it('a missing session carried to h', () => {
    // X's session on day 399 has no bar: red on the next common date, h. Common dates 400
    // (day 399 is not one), candidate days 399, red 1: 200 <= 399.
    expect(run({ history: X({ drop: [N - 1] }) })).toStrictEqual(start);
  });

  it('a red non-common bar carried to h', () => {
    // Y is closed on day 399 (not its session), so day 399 is not common; X's red bar there
    // counts on h.
    const history = { X: ser({ grades: reds(N - 1) }), Y: ser({ closed: [N - 1] }) };
    expect(run({ history })).toStrictEqual(start);
  });

  it('a passed red startHealth with a green h', () => {
    expect(run({ startHealth: 'red' })).toStrictEqual(dataHealth(0, 0, 'red', 'start'));
  });

  it('a passed yellow startHealth with a red h', () => {
    expect(run({ history: X({ grades: reds(N) }), startHealth: 'yellow' })).toStrictEqual(start);
  });
});

describe("the result's startHealth: the worse of the passed one and h's common date grade", () => {
  it('green passed, green h: green', () => {
    expect(value(run({})).startHealth).toBe('green');
  });

  it('yellow passed, green h: yellow', () => {
    expect(value(run({ startHealth: 'yellow' }))).toMatchObject({
      startHealth: 'yellow',
      yellowDays: 0,
    });
  });

  it('green passed, yellow bar at h: yellow (h counted as a yellow candidate day)', () => {
    const p = value(run({ history: X({ grades: { [N]: 'yellow' } }) }));
    expect(p).toMatchObject({ startHealth: 'yellow', yellowDays: 1, redDays: 0, sampleDays: 400 });
  });

  it('green passed, yellow CASH_USD at h: yellow', () => {
    const p = value(run({ rates: { CASH_USD: rate({ [H]: 'yellow' }) } }));
    expect(p).toMatchObject({ startHealth: 'yellow', yellowDays: 1 });
  });

  it('green passed, a yellow non-common bar carried to h: yellow', () => {
    const history = { X: ser({ grades: { [N - 1]: 'yellow' } }), Y: ser({ closed: [N - 1] }) };
    expect(value(run({ history })).startHealth).toBe('yellow');
  });

  it('CASH_BASE (notGraded) leaves h green', () => {
    const p = value(run({ rates: { CASH_BASE: rate({}, 'notGraded') } }));
    expect(p).toMatchObject({ startHealth: 'green', yellowDays: 0, redDays: 0, sampleDays: 400 });
  });
});

describe('red dates and the day after are left out of the sample', () => {
  it('a red date in the middle: neither it nor the next day is ever drawn', () => {
    const sampled = new Set<string>();
    const r = (bars: Record<string, RawBar[]>, s: readonly string[]) => {
      for (const d of s) sampled.add(d);
      return hold('X')(bars);
    };
    // 400 - 2 = 398 sample days.
    const p = value(
      run({ history: X({ grades: reds(100) }), run: r, paths: 20, meanBlock: 50, seed: 4 }),
    );
    expect(p).toMatchObject({ redDays: 1, yellowDays: 0, sampleDays: 398 });
    expect(sampled.has(D(100))).toBe(false);
    expect(sampled.has(D(101))).toBe(false);
    expect(sampled.has(D(0))).toBe(false);
  });

  it('red on day 1: the sample starts on day 3', () => {
    const p = value(run({ history: X({ grades: reds(1) }) }));
    expect(p).toMatchObject({ redDays: 1, sampleDays: 398, sampleStart: D(3), sampleEnd: H });
  });

  it('red on the day before h: the sample ends two days before h', () => {
    const p = value(run({ history: X({ grades: reds(N - 1) }) }));
    expect(p).toMatchObject({
      redDays: 1,
      sampleDays: 398,
      sampleStart: D(1),
      sampleEnd: D(N - 2),
    });
  });

  it('a red first common date is not counted, but the day after it is left out', () => {
    // Day 0 has no previous common date: not a candidate (redDays 0); day 1's previous
    // common date is red, so the sample starts on day 2 (399 sample days).
    const want = { redDays: 0, yellowDays: 0, sampleDays: 399, sampleStart: D(2) };
    expect(value(run({ history: X({ grades: reds(0) }) }))).toMatchObject(want);
    expect(value(run({ rates: { CASH_USD: rate({ [D(0)]: 'red' }) } }))).toMatchObject(want);
    expect(value(run({ strategyRed: [D(0)] }))).toMatchObject(want);
  });

  it('two red days in a row: three days left out', () => {
    const p = value(run({ history: X({ grades: reds(100, 101) }) }));
    expect(p).toMatchObject({ redDays: 2, sampleDays: 397 });
  });

  it('a yellow day stays in the sample and is counted, also the day after a red one', () => {
    expect(value(run({ history: X({ grades: { 100: 'yellow' } }) }))).toMatchObject({
      yellowDays: 1,
      redDays: 0,
      sampleDays: 400,
    });
    // Red 100, yellow 101: 101 is a candidate day (counted yellow) though not a sample day.
    expect(value(run({ history: X({ grades: { 100: 'red', 101: 'yellow' } }) }))).toMatchObject({
      yellowDays: 1,
      redDays: 1,
      sampleDays: 398,
    });
  });
});

describe('missing, ungraded and non-common data', () => {
  it('a bar without health is red', () => {
    const p = value(run({ history: X({ grades: { 100: null } }) }));
    expect(p).toMatchObject({ redDays: 1, sampleDays: 398 });
  });

  it('a session with no bar is red on the next common date; a closure is not', () => {
    // Session 150 without a bar: common dates 400, candidates 399; 151 red (counted), 151
    // and 152 left out: 397 sample days.
    expect(value(run({ history: X({ drop: [150] }) }))).toMatchObject({
      redDays: 1,
      sampleDays: 397,
    });
    // Not a session (closure): 399 sample days, nothing red.
    expect(value(run({ history: X({ closed: [150] }) }))).toMatchObject({
      redDays: 0,
      sampleDays: 399,
    });
  });

  it('a non-common bar counts on the next common date, the worst grade counting', () => {
    // Y closed on 150, X has a bar there: day 150 is not common. Common dates 400,
    // candidates 399; day 151 is already not a sample day (X's previous bar is 150, not the
    // previous common date): 398 sample days with X's bar green.
    const two = (x: SerOpts, y: SerOpts = {}) => ({
      X: ser(x),
      Y: ser({ closed: [150], ...y }),
    });
    expect(value(run({ history: two({}) }))).toMatchObject({
      redDays: 0,
      yellowDays: 0,
      sampleDays: 398,
    });
    // Red at 150: 151 red, 152 left out too: 397.
    expect(value(run({ history: two({ grades: reds(150) }) }))).toMatchObject({
      redDays: 1,
      yellowDays: 0,
      sampleDays: 397,
    });
    // Without health at 150: red as well.
    expect(value(run({ history: two({ grades: { 150: null } }) }))).toMatchObject({
      redDays: 1,
      sampleDays: 397,
    });
    // Yellow at 150: 151 yellow.
    expect(value(run({ history: two({ grades: { 150: 'yellow' } }) }))).toMatchObject({
      redDays: 0,
      yellowDays: 1,
      sampleDays: 398,
    });
    // Red at 150 and Y yellow on 151: the worst (red) counts.
    expect(
      value(run({ history: two({ grades: reds(150) }, { grades: { 151: 'yellow' } }) })),
    ).toMatchObject({ redDays: 1, yellowDays: 0, sampleDays: 397 });
  });

  it('strategyRed on a common date, and on a non-common one (next common date)', () => {
    expect(value(run({ strategyRed: [D(100)] }))).toMatchObject({ redDays: 1, sampleDays: 398 });
    // X closed on 150 (399 sample days without reds); strategyRed 150 counts on 151.
    expect(value(run({ history: X({ closed: [150] }), strategyRed: [D(150)] }))).toMatchObject({
      redDays: 1,
      sampleDays: 397,
    });
  });

  it('nothing before the first common date is counted', () => {
    // X starts on day -10, Y on day 0: the first common date is day 0. A red, ungraded or
    // missing X day, or a strategyRed date, before it is not carried to day 0, so day 1 stays
    // a sample day: 400 sample days from day 1.
    const want = { redDays: 0, yellowDays: 0, sampleDays: 400, sampleStart: D(1) };
    const y = ser();
    const cases: GoalProjectionInput[] = [
      base({ history: { X: ser({ first: -10, grades: reds(-1) }), Y: y } }),
      base({ history: { X: ser({ first: -10, grades: { [-5]: null } }), Y: y } }),
      base({ history: { X: ser({ first: -10, drop: [-1] }), Y: y } }),
      base({ history: { X: ser({ first: -10 }), Y: y }, strategyRed: [D(-1)] }),
    ];
    for (const c of cases) expect(value(goalProjection(c))).toMatchObject(want);
  });
});

describe('rate grades', () => {
  it('a yellow CASH_USD makes its date yellow; a red one red', () => {
    expect(value(run({ rates: { CASH_USD: rate({ [D(100)]: 'yellow' }) } }))).toMatchObject({
      yellowDays: 1,
      redDays: 0,
      sampleDays: 400,
    });
    expect(value(run({ rates: { CASH_USD: rate({ [D(100)]: 'red' }) } }))).toMatchObject({
      yellowDays: 0,
      redDays: 1,
      sampleDays: 398,
    });
  });

  it('CASH_BASE is not graded', () => {
    const rates = { CASH_USD: rate(), CASH_BASE: rate({}, 'notGraded') };
    expect(value(run({ rates, history: X({ grades: { 50: 'yellow' } }) }))).toMatchObject({
      yellowDays: 1,
      redDays: 0,
      sampleDays: 400,
      startHealth: 'green',
    });
  });

  it('an unknown rate grades nothing; it is cashRateMissing only on a sample day', () => {
    // Unknown on 101, the day after a red bar (100): not a sample day, not red itself.
    const after = { CASH_USD: rate({ [D(101)]: 'unknown' }) };
    expect(value(run({ rates: after, history: X({ grades: reds(100) }) }))).toMatchObject({
      redDays: 1,
      yellowDays: 0,
      sampleDays: 398,
    });
    // Unknown on the first common date (not a candidate): day 1 stays in the sample.
    expect(value(run({ rates: { CASH_USD: rate({ [D(0)]: 'unknown' }) } }))).toMatchObject({
      redDays: 0,
      sampleDays: 400,
      sampleStart: D(1),
    });
    // Unknown at h: h is a sample day, not red: cashRateMissing, not dataHealth.
    const missing = { ok: false, reason: 'cashRateMissing' };
    expect(run({ rates: { CASH_USD: rate({ [H]: 'unknown' }) } })).toStrictEqual(missing);
    expect(run({ rates: { CASH_USD: rate({ [D(200)]: 'unknown' }) } })).toStrictEqual(missing);
    expect(run({ rates: { CASH_BASE: rate({ [D(200)]: 'unknown' }, 'notGraded') } })).toStrictEqual(
      missing,
    );
  });

  it('a value that is not finite reads as unknown', () => {
    const nan: ProjectionRate = (d) => ({
      value: d === D(200) ? Number.NaN : 0.0001,
      health: 'green',
    });
    expect(run({ rates: { CASH_USD: nan } })).toStrictEqual({
      ok: false,
      reason: 'cashRateMissing',
    });
  });
});

describe('synthesized bars and rate values', () => {
  it("each synthesized bar carries its sampled day's common-date grade; rateValues are numbers", () => {
    // n = 300, X all green, Y yellow on days divisible by 3, CASH_USD yellow on days divisible
    // by 5 (value i x 1e-6 on day i). Candidate days 1..300: yellow = 100 + 60 - 20 = 140
    // (inclusion-exclusion), none red. h (day 300) is yellow, so startHealth is yellow.
    // DOC-AMBIGUOUS: "each synthesized bar carries its sampled day's grade" names no field and
    // `run` is typed with RawBar; read as the bar's `health` (ProjectionBar's field), on every
    // series' synthesized bar (the common date's grade, not the series' own bar's). Other
    // reading: a grade passed some other way, not observable through the Interface.
    const n = 300;
    const index = new Map(Array.from({ length: n + 1 }, (_, i) => [D(i, n), i]));
    const yGrades = Object.fromEntries(
      Array.from({ length: n + 1 }, (_, i) => [i, i % 3 === 0 ? 'yellow' : 'green']),
    ) as Record<number, HealthStatus>;
    const cash: ProjectionRate = (d) => {
      const i = index.get(d);
      if (i === undefined) return { value: 0.0001, health: 'green' };
      return { value: i * 1e-6, health: i % 5 === 0 ? 'yellow' : 'green' };
    };
    const seen: {
      bars: Record<string, RawBar[]>;
      sampled: readonly string[];
      rv: Readonly<Record<string, readonly number[]>>;
    }[] = [];
    const r = (
      bars: Record<string, RawBar[]>,
      sampled: readonly string[],
      rv: Readonly<Record<string, readonly number[]>>,
    ) => {
      seen.push({ bars, sampled, rv });
      return hold('X')(bars);
    };
    const p = value(
      run({
        history: { X: ser({ n }), Y: ser({ n, grades: yGrades }) },
        rates: { CASH_USD: cash },
        run: r,
        paths: 8,
        seed: 3,
        meanBlock: 5,
      }),
    );
    expect(p).toMatchObject({
      yellowDays: 140,
      redDays: 0,
      sampleDays: 300,
      startHealth: 'yellow',
    });
    expect(seen).toHaveLength(8);
    let yellows = 0;
    for (const { bars, sampled, rv } of seen) {
      expect(sampled).toHaveLength(FUTURE.length);
      FUTURE.forEach((f, t) => {
        const i = index.get(sampled[t]!)!;
        const want = i % 3 === 0 || i % 5 === 0 ? 'yellow' : 'green';
        if (want === 'yellow') yellows++;
        for (const name of ['X', 'Y']) {
          const b = bars[name]!.find((x) => x.date === f) as ProjectionBar | undefined;
          expect(b?.health).toBe(want);
        }
        expect(rv.CASH_USD![t]).toBe(i * 1e-6);
        expect(typeof rv.CASH_USD![t]).toBe('number');
      });
    }
    // The fixture exercises both grades (about 140/300 of the draws are yellow).
    expect(yellows).toBeGreaterThan(0);
    expect(yellows).toBeLessThan(8 * FUTURE.length);
  });
});

describe('unknown equity (equityUnknown)', () => {
  /** Points from `from` on are unknown with one cause, as a red FX day leaves later values. */
  const unknownFrom = (pts: ProjectionPoint[], from: string, reason: string): ProjectionPoint[] => {
    const unknown = { date: from, reason };
    return pts.map((p) => (p.date >= from ? { date: p.date, equity: null, unknown } : p));
  };
  /**
   * A run whose path k is changed by `edit[k]`. The path index is read as the call order of
   * `run` (path j runs as the j-th call), as the existing projection tests read it; `run` is
   * not told its path index.
   */
  const byPath = (edit: Record<number, (pts: ProjectionPoint[]) => ProjectionPoint[]>) => {
    let calls = 0;
    const r = (bars: Record<string, RawBar[]>) => {
      const k = calls++;
      const pts = hold('X')(bars);
      return edit[k] ? edit[k](pts) : pts;
    };
    return { r, calls: () => calls };
  };

  it("at h: no value carrying the point's unknown, after every path ran", () => {
    let calls = 0;
    const r = (bars: Record<string, RawBar[]>) => {
      calls++;
      return unknownFrom(hold('X')(bars), H, 'fx red');
    };
    expect(run({ run: r, paths: 4 })).toStrictEqual({
      ok: false,
      reason: 'equityUnknown',
      unknown: { date: H, reason: 'fx red' },
    });
    expect(calls).toBe(4);
  });

  it('on a future session: the first by date, then the lowest path index', () => {
    // Paths 1 (from future[5]), 2 (future[10]), 3 and 4 (both from future[3]): future[3] is
    // the earliest date; of paths 3 and 4, path 3.
    const { r, calls } = byPath({
      1: (pts) => unknownFrom(pts, FUTURE[5]!, 'p1'),
      2: (pts) => unknownFrom(pts, FUTURE[10]!, 'p2'),
      3: (pts) => unknownFrom(pts, FUTURE[3]!, 'p3'),
      4: (pts) => unknownFrom(pts, FUTURE[3]!, 'p4'),
    });
    expect(run({ run: r, paths: 6 })).toStrictEqual({
      ok: false,
      reason: 'equityUnknown',
      unknown: { date: FUTURE[3], reason: 'p3' },
    });
    expect(calls()).toBe(6);
  });

  it('an unknown point before h is allowed', () => {
    const r = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((p) =>
        p.date === D(N - 1)
          ? { date: p.date, equity: null, unknown: { date: p.date, reason: 'x' } }
          : p,
      );
    expect(run({ run: r }).ok).toBe(true);
  });

  it('a caller error on a later path throws first', () => {
    const at0 = (pts: ProjectionPoint[]) => unknownFrom(pts, FUTURE[2]!, 'p0');
    // Path 2: a finite equity with unknown present.
    const bad = byPath({
      0: at0,
      2: (pts) =>
        pts.map((p) =>
          p.date === FUTURE[7] ? { ...p, unknown: { date: p.date, reason: 'r' } } : p,
        ),
    });
    expect(() => run({ run: bad.r, paths: 4 })).toThrow();
    // Path 2: a future session missing.
    const missing = byPath({ 0: at0, 2: (pts) => pts.slice(0, -1) });
    expect(() => run({ run: missing.r, paths: 4 })).toThrow();
    // Path 3: its past changes (the look-ahead guard).
    const past = byPath({
      0: at0,
      3: (pts) =>
        pts.map((p) => (p.date === D(200) ? { ...p, equity: (p.equity as number) * 2 } : p)),
    });
    expect(() => run({ run: past.r, paths: 4 })).toThrow();
  });

  it('the look-ahead guard compares an unknown point by its unknown date and reason', () => {
    // Path 1's point at h is unknown for another reason than path 0's: the past changed.
    const reasons = byPath({
      0: (pts) => unknownFrom(pts, H, 'a'),
      1: (pts) => unknownFrom(pts, H, 'b'),
    });
    expect(() => run({ run: reasons.r, paths: 3 })).toThrow();
    // Path 1 unknown at h where path 0 is known.
    const known = byPath({ 1: (pts) => unknownFrom(pts, H, 'b') });
    expect(() => run({ run: known.r, paths: 3 })).toThrow();
  });

  it('is checked before equityNotPositive', () => {
    // Equity 0 everywhere (not positive at h) and unknown from future[3] on path 1.
    const { r } = byPath({
      0: (pts) => pts.map((p) => ({ ...p, equity: 0 })),
      1: (pts) =>
        unknownFrom(
          pts.map((p) => ({ ...p, equity: 0 })),
          FUTURE[3]!,
          'p1',
        ),
      2: (pts) => pts.map((p) => ({ ...p, equity: 0 })),
    });
    expect(run({ run: r, paths: 3 })).toStrictEqual({
      ok: false,
      reason: 'equityUnknown',
      unknown: { date: FUTURE[3], reason: 'p1' },
    });
  });
});

describe('order of reasons', () => {
  const tooShort = { ok: false, reason: 'tooShort' };

  it('tooShort on candidate days comes before dataHealth', () => {
    // 251 candidate days < 252, with a red share and a red start.
    expect(
      run({ history: X({ n: 251, grades: reds(100, 200, 251) }), startHealth: 'red' }),
    ).toStrictEqual(tooShort);
    // 300 candidate days < 301 future sessions.
    expect(
      run({ history: X({ n: 300, grades: reds(300) }), future: days('2024-02-01', 301) }),
    ).toStrictEqual(tooShort);
  });

  it('dataHealth comes before tooShort on the sample days left', () => {
    // 253 candidate days, red on 100: 200 <= 253; sample days 253 - 2 = 251 < 252.
    const history = X({ n: 253, grades: reds(100) });
    expect(run({ history })).toStrictEqual(tooShort);
    expect(run({ history, startHealth: 'red' })).toStrictEqual(dataHealth(0, 1, 'red', 'start'));
    // Reds 100 and 200: 400 > 253 (sample days left would be 249).
    expect(run({ history: X({ n: 253, grades: reds(100, 200) }) })).toStrictEqual(
      dataHealth(0, 2, 'green', 'redShare'),
    );
  });

  it('tooShort on the sample days left comes before cashRateMissing', () => {
    const history = X({ n: 253, grades: reds(100) });
    const rates = { CASH_USD: rate({ [D(200, 253)]: 'unknown' }) };
    expect(run({ history, rates })).toStrictEqual(tooShort);
  });

  it('dataHealth comes before cashRateMissing', () => {
    const rates = { CASH_USD: rate({ [D(50)]: 'unknown' }) };
    expect(run({ history: X({ grades: reds(100, 200, 300) }), rates })).toStrictEqual(
      dataHealth(0, 3, 'green', 'redShare'),
    );
    expect(run({ rates, startHealth: 'red' })).toStrictEqual(dataHealth(0, 0, 'red', 'start'));
  });

  it('dataHealth returns before any path runs', () => {
    let calls = 0;
    const r = (bars: Record<string, RawBar[]>) => {
      calls++;
      return hold('X')(bars);
    };
    expect(run({ run: r, history: X({ grades: reds(100, 200, 300) }) })).toStrictEqual(
      dataHealth(0, 3, 'green', 'redShare'),
    );
    expect(run({ run: r, startHealth: 'red' })).toStrictEqual(dataHealth(0, 0, 'red', 'start'));
    expect(calls).toBe(0);
  });

  it('cashRateMissing comes before equityUnknown (no path runs)', () => {
    let calls = 0;
    const r = (bars: Record<string, RawBar[]>) => {
      calls++;
      const unknown = { date: H, reason: 'x' };
      return hold('X')(bars).map((p) =>
        p.date >= H ? { date: p.date, equity: null, unknown } : p,
      );
    };
    const rates = { CASH_USD: rate({ [D(50)]: 'unknown' }) };
    expect(run({ run: r, rates })).toStrictEqual({ ok: false, reason: 'cashRateMissing' });
    expect(calls).toBe(0);
  });
});

describe('caller errors (throws)', () => {
  const throws = (over: Partial<GoalProjectionInput>) => expect(() => run(over)).toThrow();

  it('startHealth missing or not one of the three', () => {
    for (const s of [undefined, null, 'orange', 'Green', 1]) throws({ startHealth: s as never });
  });

  it('strategyRed malformed', () => {
    for (const s of [undefined, null, 'x', D(5)]) throws({ strategyRed: s as never });
    throws({ strategyRed: ['x'] });
    throws({ strategyRed: ['2024/01/05'] });
    throws({ strategyRed: [D(5), D(5)] });
    throws({ strategyRed: [D(6), D(5)] });
    throws({ strategyRed: [D(N + 1)] });
  });

  it('sessions malformed', () => {
    const s = ser();
    const with_ = (sessions: unknown) => ({ X: { ...s, sessions } as never });
    throws({ history: { X: { currency: 'XYZ', bars: s.bars } as never } });
    throws({ history: with_(undefined) });
    throws({ history: with_('x') });
    throws({ history: with_(s.sessions.map((d, i) => (i === 50 ? 'x' : d))) });
    throws({ history: with_(s.sessions.map((d, i) => (i === 50 ? s.sessions[49] : d))) });
    throws({
      history: with_(
        s.sessions.map((d, i) => (i === 50 ? s.sessions[51] : i === 51 ? s.sessions[50] : d)),
      ),
    });
    throws({ history: with_([D(-1), ...s.sessions]) });
    throws({ history: with_([...s.sessions, D(N + 1)]) });
    // DOC-AMBIGUOUS: the doc's caller errors list `sessions` "lacking a bar's date" (a bar on
    // a date that is not one of its series' sessions); the spec's Interface list leaves it
    // out. Read as the doc says: it throws.
    throws({ history: with_(s.sessions.filter((d) => d !== D(150))) });
  });

  it('a bar health present and not one of the three', () => {
    for (const g of ['orange', 'Green', 'notGraded']) {
      const s = ser();
      throws({
        history: {
          X: { ...s, bars: s.bars.map((b, i) => (i === 100 ? { ...b, health: g as never } : b)) },
        },
      });
    }
  });

  it('a rates key other than CASH_USD or CASH_BASE', () => {
    throws({ rates: { cash: rate() } as never });
    throws({ rates: { CASH_USD: rate(), FX: rate() } as never });
  });

  it("a reader's return neither undefined nor an object with a health", () => {
    for (const bad of [0.0001, null, { value: 0.0001 }, 'x']) {
      throws({ rates: { CASH_USD: (() => bad) as never } });
    }
  });

  it('a CASH_USD health other than green, yellow or red; a CASH_BASE one other than notGraded', () => {
    for (const h of ['notGraded', 'orange']) throws({ rates: { CASH_USD: rate({}, h as never) } });
    for (const h of ['green', 'yellow', 'red', 'orange']) {
      throws({ rates: { CASH_BASE: rate({}, h as never) } });
    }
    // The health is checked before the value is read as unknown.
    throws({ rates: { CASH_USD: () => ({ value: Number.NaN, health: 'orange' as never }) } });
  });

  it('a run point: equity neither finite nor null, null without unknown, finite with unknown', () => {
    const at = (edit: (p: ProjectionPoint) => unknown) => (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((p) => (p.date === FUTURE[4] ? (edit(p) as ProjectionPoint) : p));
    const bads: ((p: ProjectionPoint) => unknown)[] = [
      (p) => ({ ...p, equity: Number.NaN }),
      (p) => ({ ...p, equity: Number.POSITIVE_INFINITY }),
      (p) => ({ ...p, equity: undefined }),
      (p) => ({ ...p, equity: '1' }),
      (p) => ({ date: p.date, equity: null }),
      (p) => ({ date: p.date, equity: null, unknown: 'r' }),
      (p) => ({ date: p.date, equity: null, unknown: { date: 'x', reason: 'r' } }),
      (p) => ({ date: p.date, equity: null, unknown: { date: p.date, reason: 3 } }),
      (p) => ({ date: p.date, equity: null, unknown: { reason: 'r' } }),
      (p) => ({ ...p, unknown: { date: p.date, reason: 'r' } }),
    ];
    for (const b of bads) throws({ run: at(b) });
    // The same at h.
    const atH = (bars: Record<string, RawBar[]>) =>
      hold('X')(bars).map((p) => (p.date === H ? { date: p.date, equity: null } : p));
    throws({ run: atH as never });
  });
});
