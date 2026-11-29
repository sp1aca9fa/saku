// Data health of the overfitting statistics' trials (docs/analytics.md "Trials", "Data health";
// "Statistics", "Data health inputs"; docs/robustness-score.md D8; requirements 04 "FX grading",
// C49): pure helpers for the caller building the trials. The caller passes its calendars
// (`between`), stored grades, C49 and read instants; no database, no calendar here.
import { HEALTH_STATUSES, type HealthStatus, type TradingDate } from '../domain';
import { type AsOfValue, PointInTime } from '../pointintime';
import { isTradingDate } from '../time';

/** A point of a trial before grading (docs/analytics.md "Trials"; the backtest's point shape). */
export interface TrialEquityPoint {
  date: TradingDate;
  /** Null when unknown: then `unknown` says why ("Metrics" "Unknown equity"). */
  equity: number | null;
  unknown?: { date: TradingDate; reason: string };
}

/** A calendar: its sessions from `from` through `to`, ascending (closures left out). */
export type Between = (from: TradingDate, to: TradingDate) => readonly TradingDate[];

const RANK: Record<HealthStatus, number> = { green: 0, yellow: 1, red: 2 };
const worse = (a: HealthStatus, b: HealthStatus): HealthStatus => (RANK[b] > RANK[a] ? b : a);
// Every refusal here is a caller error ("Statistics", "Caller errors and the order of reasons").
const fail = (message: string): never => {
  throw new Error(message);
};
/** A grade given by the caller: one of the three, else a caller error. */
const checkGrade = (g: unknown, what: string): HealthStatus =>
  (HEALTH_STATUSES as readonly unknown[]).includes(g)
    ? (g as HealthStatus)
    : fail(`${what}: the grade ${JSON.stringify(g)} is not green, yellow or red.`);
/** A bar or CASH_USD grade: none (no canonical bar, no stored grade, no value) counts red. */
const gradeOrRed = (g: unknown, what: string): HealthStatus =>
  g === undefined ? 'red' : checkGrade(g, what);
const checkDate = (d: unknown, what: string): TradingDate =>
  typeof d === 'string' && isTradingDate(d)
    ? d
    : fail(`${what}: ${JSON.stringify(d)} is not a real YYYY-MM-DD date.`);
function checkAscending(dates: unknown, what: string): readonly TradingDate[] {
  if (!Array.isArray(dates)) fail(`${what} is a list of dates.`);
  (dates as unknown[]).forEach((d, i, all) => {
    checkDate(d, what);
    if (i > 0 && (all[i - 1] as string) >= (d as string)) fail(`${what}: not strictly ascending.`);
  });
  return dates as readonly TradingDate[];
}
const checkFunction = (f: unknown, what: string) =>
  typeof f === 'function' || fail(`${what} is not a function.`);
const dateOf = (p: unknown) => (p as { date?: unknown } | undefined)?.date;
const nextDay = (d: TradingDate): TradingDate =>
  new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** A calendar's sessions in `[from, to]`, refusing a list outside it or not ascending. */
function sessions(between: Between, from: TradingDate, to: TradingDate, what: string) {
  if (from > to) return [];
  const out = checkAscending(between(from, to), `${what} (${from} .. ${to})`);
  if (out.some((d) => d < from || d > to)) fail(`${what} (${from} .. ${to}): a date outside it.`);
  return out;
}
/** The read instant of a session: an ISO 8601 instant, compared with `knownAt`. */
function instant(readAt: (s: TradingDate) => string, s: TradingDate): string {
  const at = readAt(s);
  if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) return at;
  return fail(`readAt(${s}) gave ${JSON.stringify(at)}, not an ISO 8601 instant.`);
}
// A PointInTime, never a reader: a refusing reader (C49 red read as none) would move the start.
const checkFx = (fx: unknown, what: string) =>
  fx instanceof PointInTime || fail(`${what}: fx is not a PointInTime.`);

/** The last date every series has (none shared: undefined). */
function lastSharedDate(series: unknown): TradingDate | undefined {
  if (!Array.isArray(series) || series.length === 0)
    fail('fxStart: usdSeries is a non-empty list.');
  const sets = (series as unknown[]).map((s, j) => {
    if (!Array.isArray(s)) fail(`fxStart: usdSeries ${j} is not a list of points.`);
    return new Set(checkAscending((s as unknown[]).map(dateOf), `fxStart: usdSeries ${j}`));
  });
  return [...sets[0]!].reverse().find((d) => sets.every((s) => s.has(d)));
}

export interface FxStartInput {
  /** The USD<base> FX series with every stored vintage (the primary FX source's). */
  fx: PointInTime;
  /** The NYSE calendar. */
  between: Between;
  /** Each trial's USD series after the caller's cut (a walk-forward: strategy and benchmark). */
  usdSeries: readonly (readonly { date: TradingDate }[])[];
  /** The instant a session's conversion reads FX (the caller's `cashReadAt`, 09:30 New York). */
  readAt: (session: TradingDate) => string;
}

/**
 * The FX start (docs/analytics.md "Trials", "Data health"): the first NYSE session from the FX
 * series' first stored observation through the last date every USD series has (a value first
 * given later is not looked at: no look-ahead) for which `asOf` at its read instant gives a
 * value; any value, a red one or one not finite or not above 0 included. Never `firstKnown`.
 * Undefined: no FX start (a base other than USD then grades every session). Not for base USD.
 */
export function fxStart(o: FxStartInput): TradingDate | undefined {
  checkFx(o.fx, 'fxStart');
  checkFunction(o.between, 'fxStart: between');
  checkFunction(o.readAt, 'fxStart: readAt');
  const last = lastSharedDate(o.usdSeries);
  const first = o.fx.firstDate;
  if (last === undefined || first === undefined) return undefined;
  return sessions(o.between, first, last, 'fxStart: between').find(
    (s) => o.fx.asOf(s, instant(o.readAt, s)) !== undefined,
  );
}

export interface FxGradeInput {
  fx: PointInTime;
  /** `fxStart`'s result (undefined: no FX start, every session graded). */
  start: TradingDate | undefined;
  readAt: (session: TradingDate) => string;
  /**
   * The caller's C49 grade of a usable value read for a session (its lag at that open and its
   * cross-check). One C49 in the code: core does not rebuild it.
   */
  c49: (session: TradingDate, read: AsOfValue) => HealthStatus;
}

/**
 * A session's FX grade (docs/analytics.md "Trials", "Data health"): none before the FX start;
 * from it on red when `asOf` gives none (a choice, the conservative side) or a value not finite
 * or not above 0 (docs/indicators.md "Unusable FX"), else C49's. For a base-currency series, and
 * a USD trial that may hold CASH_BASE with a base other than USD (held that day or not).
 */
export function fxGrade(o: FxGradeInput): (session: TradingDate) => HealthStatus | undefined {
  checkFx(o.fx, 'fxGrade');
  if (o.start !== undefined) checkDate(o.start, 'fxGrade: start');
  checkFunction(o.readAt, 'fxGrade: readAt');
  checkFunction(o.c49, 'fxGrade: c49');
  return (session) => {
    checkDate(session, 'fxGrade: session');
    if (o.start !== undefined && session < o.start) return undefined;
    const read = o.fx.asOf(session, instant(o.readAt, session));
    if (read === undefined || !Number.isFinite(read.value) || read.value <= 0) return 'red';
    return checkGrade(o.c49(session, read), `fxGrade: c49(${session})`);
  };
}

/** A priced series a trial reads or may hold (a synthetic ticker by its base ticker's bars). */
export interface PricedSeriesHealth {
  /** Its first bar's date: sessions before it are not graded. */
  firstBar: TradingDate;
  /** The series' own calendar: a closure is expected, never graded. */
  between: Between;
  /** The latest stored grade of its bar; undefined (no canonical bar or no grade) counts red. */
  grade: (session: TradingDate) => HealthStatus | undefined;
}

export interface TrialPointHealthInput {
  /** The trial's point dates, strictly ascending. */
  dates: readonly TradingDate[];
  series: readonly PricedSeriesHealth[];
  /** Sessions with a strategy-level red (requirements 04 rules 2 and 6, computed now). */
  strategyRed: readonly TradingDate[];
  /** A trial that reads or may hold CASH_USD: core `rateReadDates`, each value's grade (none: red). */
  cashUsd:
    | { readDates: readonly TradingDate[]; grade: (d: TradingDate) => HealthStatus | undefined }
    | 'none';
  /** The FX grade of the value graded for a point (`fxGrade`); 'none': base USD, or no FX read. */
  fx: ((date: TradingDate) => HealthStatus | undefined) | 'none';
}

/**
 * Each point's grade, the worst of (docs/analytics.md "Trials", "Data health"; D8): each series'
 * sessions after the previous point through its date, from the series' first bar on (a missing
 * or red session without a point is carried to the next one, the conservative side; the first
 * point: its own session only, earlier ones are warm-up); a strategy-level red on its date (one
 * inside the trial's range on a date without a point throws; outside it, warm-up, ignored); the
 * CASH_USD values read in `(previous point, date]` (the first point: only one read for its own
 * date); its FX grade. The lookback never extends a red (D8). 'none' is said, never assumed.
 */
export function trialPointHealth(o: TrialPointHealthInput): HealthStatus[] {
  const what = 'trialPointHealth:';
  for (const k of ['dates', 'series', 'strategyRed', 'cashUsd', 'fx'] as const) {
    if (o?.[k] === undefined) fail(`${what} ${k} is required.`);
  }
  const dates = checkAscending(o.dates, `${what} dates`);
  if (!Array.isArray(o.series)) fail(`${what} series is a list.`);
  o.series.forEach((s, j) => {
    checkDate(s?.firstBar, `${what} series ${j} firstBar`);
    checkFunction(s.between, `${what} series ${j} between`);
    checkFunction(s.grade, `${what} series ${j} grade`);
  });
  if (!Array.isArray(o.strategyRed)) fail(`${what} strategyRed is a list.`);
  const red = new Set<TradingDate>();
  for (const d of o.strategyRed) {
    checkDate(d, `${what} strategyRed`);
    if (dates.length === 0 || d < dates[0]! || d > dates.at(-1)!) continue;
    if (!dates.includes(d)) fail(`${what} a strategy-level red on ${d}, a date without a point.`);
    red.add(d);
  }
  const cash = o.cashUsd;
  let reads: readonly TradingDate[] = [];
  if (cash !== 'none') {
    if (typeof cash !== 'object' || cash === null) fail(`${what} cashUsd is an object or 'none'.`);
    reads = checkAscending(cash.readDates, `${what} cashUsd.readDates`);
    checkFunction(cash.grade, `${what} cashUsd.grade`);
  }
  if (o.fx !== 'none') checkFunction(o.fx, `${what} fx (a function or 'none')`);
  let k = 0; // the next read date not yet given to a point
  return dates.map((date, i) => {
    const from = i === 0 ? date : nextDay(dates[i - 1]!);
    let g: HealthStatus = 'green';
    o.series.forEach((s, j) => {
      const start = s.firstBar > from ? s.firstBar : from;
      for (const d of sessions(s.between, start, date, `${what} series ${j} between`)) {
        g = worse(g, gradeOrRed(s.grade(d), `${what} series ${j} grade(${d})`));
      }
    });
    if (red.has(date)) g = 'red';
    if (cash !== 'none') {
      // Days covered before the first point are warm-up (none on the backtest's first session).
      if (i === 0) while (k < reads.length && reads[k]! < date) k++;
      for (; k < reads.length && reads[k]! <= date; k++) {
        g = worse(g, gradeOrRed(cash.grade(reads[k]!), `${what} cashUsd grade(${reads[k]})`));
      }
    }
    const f = o.fx === 'none' ? undefined : o.fx(date);
    return f === undefined ? g : worse(g, checkGrade(f, `${what} fx(${date})`));
  });
}

export interface BaseCurrencyTrialInput {
  /** The backtest's USD points (EquityPoint), strictly ascending. */
  usd: readonly TrialEquityPoint[];
  /** The backtest's base-currency points (`base.points`), one per USD point; unread with USD. */
  base?: readonly { date: TradingDate; equity: number | null }[];
  baseCurrency: string;
  /** `fxStart`'s result; undefined with base USD (no FX series) or with no FX start. */
  fxStart: TradingDate | undefined;
  /** The reader the backtest ran with (one refusing a C49 red value); unread with base USD. */
  fxRate?: (date: TradingDate) => number | undefined;
}

/**
 * A base-currency trial (docs/analytics.md "Trials"; docs/indicators.md "Base-currency series",
 * "Unusable FX"). Base USD: the USD points. Else with an FX start, the points from it on, none
 * dropped: a null base point takes the USD point's `unknown` when the USD equity is null, else
 * names its FX ("no FX rate (USD<base>) known for D", "the FX rate (USD<base>) for D is v, not
 * above 0"). No FX start: every point unknown with the first text (`equityUnknown`, not
 * `tooShort`). Inputs that disagree (a null base point with a usable FX; a base value without a
 * USD one or with an unusable FX) throw.
 */
export function baseCurrencyTrial(o: BaseCurrencyTrialInput): TrialEquityPoint[] {
  const cur = o.baseCurrency;
  const what = 'baseCurrencyTrial:';
  if (typeof cur !== 'string' || !/^[A-Z]{3}$/.test(cur)) fail(`${what} ${cur} is not ISO 4217.`);
  if (!Array.isArray(o.usd)) fail(`${what} usd is a list of points.`);
  checkAscending(o.usd.map(dateOf), `${what} usd`);
  const usd = o.usd.map((p): TrialEquityPoint => {
    const { date, equity, unknown: u } = p;
    if (typeof equity === 'number' && u === undefined) return { date, equity };
    if (equity !== null || typeof u?.reason !== 'string') fail(`${what} bad USD point ${date}.`);
    return { date, equity: null, unknown: { date: u!.date, reason: u!.reason } };
  });
  if (cur === 'USD')
    return o.fxStart === undefined ? usd : fail(`${what} base USD has no FX start.`);
  const { base, fxRate } = o;
  const same = (b: { date?: unknown } | undefined, i: number) => b?.date === usd[i]!.date;
  if (!Array.isArray(base) || base.length !== usd.length || !base.every(same))
    fail(`${what} base is one point per USD point, on the same dates.`);
  checkFunction(fxRate, `${what} fxRate`);
  const noRate = (d: TradingDate) => ({ date: d, reason: `no FX rate (USD${cur}) known for ${d}` });
  if (o.fxStart === undefined)
    return usd.map((p) => ({ date: p.date, equity: null, unknown: noRate(p.date) }));
  const start = checkDate(o.fxStart, `${what} fxStart`);
  const out: TrialEquityPoint[] = [];
  usd.forEach((p, i) => {
    if (p.date < start) return;
    const b = base![i]!;
    const fx = fxRate!(p.date);
    const usable = fx !== undefined && Number.isFinite(fx) && fx > 0;
    if (b.equity !== null) {
      if (p.equity === null || !usable || typeof b.equity !== 'number') {
        fail(`${what} the base value on ${p.date} disagrees with its USD point or its FX.`);
      }
      out.push({ date: p.date, equity: b.equity });
    } else if (p.equity === null) out.push(p);
    else if (usable) fail(`${what} no base value on ${p.date}, but its FX ${fx} is usable.`);
    else if (fx === undefined) out.push({ date: p.date, equity: null, unknown: noRate(p.date) });
    else {
      const reason = `the FX rate (USD${cur}) for ${p.date} is ${fx}, not above 0`;
      out.push({ date: p.date, equity: null, unknown: { date: p.date, reason } });
    }
  });
  return out;
}
