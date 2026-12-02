// Monte Carlo goal projection (requirements 09 "Monte Carlo goal projection"; docs/analytics.md
// "Statistics", "Monte Carlo goal projection"): the assets' daily bars are resampled jointly with
// the stationary bootstrap, the caller re-runs the strategy on each simulated path, and the
// share of paths reaching the goal is reported with its Wilson interval and end-value ranges.
// float64 analytics: a projection, never a booked amount; amounts carry their currency.
// Data health ("Sample days", "Statistics" "Data health inputs", "Assumed (statistics)" item 11):
// the caller passes every grade (bars, rates, the strategy's start and its strategy-level reds);
// the projection grades no lag itself, it only aggregates them per common date.
import { HEALTH_STATUSES, type HealthStatus, type RawBar, type TradingDate } from '../domain';
import { isTradingDate } from '../time';
import { checkCurrency } from './metrics';
import { DEFAULT_MEAN_BLOCK, createRng, stationaryBootstrap } from './random';

/** A bar of the projection's history with its data health. */
export interface ProjectionBar extends RawBar {
  /** The bar's latest stored grade. Absent: counts as red. Present and not one of the three: throws. */
  health?: HealthStatus;
}

/**
 * One date of the caller's run: its equity (null when unknown, C49, then `unknown` says from
 * when and why), and optionally the weights held at the close (as metrics reads them) and the
 * decision made at the close (target shares by ticker, traded later per the strategy's
 * execution). The look-ahead guard compares all of them on the history dates.
 */
export interface ProjectionPoint {
  date: TradingDate;
  /** null when unknown; then `unknown` is required. */
  equity: number | null;
  unknown?: { date: TradingDate; reason: string };
  weights?: Record<string, number>;
  traded?: boolean;
  decision?: Record<string, number>;
}

/**
 * A rate's grade from its reader: `CASH_USD` green, yellow or red (the worse of its lag grade
 * and any stored grade, computed by the caller); `CASH_BASE` always `'notGraded'` (until C111).
 */
export type RateHealth = HealthStatus | 'notGraded';

/** A rate as known before date's open: undefined when no value is known. */
export type ProjectionRate = (
  date: TradingDate,
) => { value: number; health: RateHealth } | undefined;

/** One series of the projection's history: the currency it is priced in, its bars and calendar. */
export interface ProjectionSeries {
  /** ISO 4217 code (three capital letters). */
  currency: string;
  bars: readonly ProjectionBar[];
  /**
   * Required. The sessions of the series' own calendar from its first bar to h (for an FX series,
   * those of the series it converts). A session with no bar is red on the next common date.
   */
  sessions: readonly TradingDate[];
}

export interface GoalProjectionInput {
  /**
   * By series name, every series the strategy reads or may hold, all ending on the same date
   * (h). A series in a currency other than `currency` needs its FX series named in `fx`; the FX
   * rate is a series here too (each session's rate as known before its open, read by asOf, in
   * `currency`, with `divCash` 0, `splitFactor` 1 and `closeIsSplitAdjusted` true), so a day
   * without its FX bar is not a sample day.
   */
  history: Record<string, ProjectionSeries>;
  /**
   * For each other currency a `history` series is in, the name of its FX series in `history`
   * (base-currency units per one unit of that currency). Omitted when every series is in
   * `currency`. The run converts each future session only with that session's synthesized FX
   * bar, never with a rate read at h or elsewhere (a rule on the caller, docs/analytics.md).
   */
  fx?: Record<string, string>;
  /** The simulated sessions after h, strictly ascending; the last is the goal date. */
  future: readonly TradingDate[];
  /**
   * The caller's strategy run on history plus simulated bars: equity on h and every future
   * session. Return `decision` (and `weights`) too: without them the look-ahead guard sees only
   * equity and misses a one-day look-ahead. `sampled[t]` is the past sample day drawn for
   * `future[t]`, and `rateValues[name][t]` the value `rates[name]` gives for `sampled[t]` (a
   * finite number): the run reads every future rate (cash, a `CASH_BASE` deposit rate) only from
   * there, never from a reader of its own, never the latest rate ("Future cash rate", C41).
   * The equity is in `currency`.
   */
  run: (
    bars: Record<string, RawBar[]>,
    sampled: readonly TradingDate[],
    rateValues: Readonly<Record<string, readonly number[]>>,
  ) => readonly ProjectionPoint[];
  /**
   * Required (`{}` when the run reads none): every interest rate the run reads, keyed `CASH_USD`
   * (the USD cash rate) or `CASH_BASE` (the deposit rate; never FX, which is a series), each as
   * known before a date. Each is read on every common date before any path is drawn: its grade
   * counts there (`CASH_USD` only), and one unknown or not finite on a sample day makes the
   * projection no value (`cashRateMissing`), never 0 and never a throw. Any other key throws.
   */
  rates: Partial<Record<'CASH_USD' | 'CASH_BASE', ProjectionRate>>;
  /** Whether the run's equity is after tax; repeated in the result (labeled before tax if not). */
  afterTax: boolean;
  /**
   * Amount at h's close (>= 0), monthly contribution (>= 0) and goal (> 0), all in `currency`
   * (the base currency, an ISO 4217 code).
   */
  initial: number;
  monthly: number;
  goal: number;
  currency: string;
  /** Required and recorded with the result: the same seed draws the same paths. */
  seed: number;
  paths?: number;
  meanBlock?: number;
  /** The first date a sample day may have. */
  sampleFrom?: TradingDate;
  /** Required: the strategy's grade at h (requirements 04), from the caller. */
  startHealth: HealthStatus;
  /** Required ([] when none): dates up to h with a strategy-level red, strictly ascending. */
  strategyRed: readonly TradingDate[];
}

export interface GoalProjection {
  /** Paths whose value on the goal date is at least the goal. */
  reached: number;
  paths: number;
  probability: number;
  /** Wilson score interval at 95% of the probability (simulation noise only). */
  low: number;
  high: number;
  /** End values at the 5th, 25th, 50th, 75th and 95th percentiles (nearest rank). */
  endValues: { p5: number; p25: number; p50: number; p75: number; p95: number };
  sampleDays: number;
  /** The first and last sample day. */
  sampleStart: TradingDate;
  sampleEnd: TradingDate;
  meanBlock: number;
  seed: number;
  currency: string;
  /** From the input: whether the amounts are after tax (before tax until stage C's engine). */
  afterTax: boolean;
  /** Candidate days graded yellow and red (shown with a warning when not 0). */
  yellowDays: number;
  redDays: number;
  /** The worse of the passed `startHealth` and h's common date's grade (yellow: a warning). */
  startHealth: HealthStatus;
}

/** No value, returned (never thrown), with the fields its reason carries. */
export type ProjectionNoValue =
  | { ok: false; reason: 'tooShort' | 'cashRateMissing' | 'equityNotPositive' }
  | {
      ok: false;
      reason: 'dataHealth';
      yellowDays: number;
      redDays: number;
      startHealth: HealthStatus;
      failed: 'redShare' | 'start';
    }
  | { ok: false; reason: 'equityUnknown'; unknown: { date: TradingDate; reason: string } };

export type ProjectionResult = { ok: true; value: GoalProjection } | ProjectionNoValue;

export const PROJECTION_PATHS = 10_000;
/**
 * A sample shorter than a year of sessions says nothing about a year; one shorter than the
 * horizon also holds fewer distinct stretches than the future needs, so the minimum is
 * max(MIN_SAMPLE_DAYS, future sessions) ("Sample days", the conservative reading until C75).
 */
export const MIN_SAMPLE_DAYS = 252;
/** PhiInv(0.975). */
export const Z95 = 1.959963984540054;
/**
 * More than 0.5% red candidate days is no value (`dataHealth`): `200 x redDays > candidate days`
 * (docs/robustness-score.md D8's limit, a choice, "Sample days").
 */
const RED_SHARE_DIVISOR = 200;
/** The rate keys the run may read ("Input": never FX, which is a series). */
const RATE_KEYS = ['CASH_USD', 'CASH_BASE'] as const;
type RateKey = (typeof RATE_KEYS)[number];

const RANK: Record<HealthStatus, number> = { green: 0, yellow: 1, red: 2 };
const worse = (a: HealthStatus, b: HealthStatus): HealthStatus => (RANK[b] > RANK[a] ? b : a);
const isHealth = (v: unknown): v is HealthStatus =>
  (HEALTH_STATUSES as readonly unknown[]).includes(v);
const isDate = (v: unknown): v is TradingDate => typeof v === 'string' && isTradingDate(v);

/** Wilson score interval at 95% for `k` successes in `n` trials (Wilson 1927). */
export function wilson95(k: number, n: number): { low: number; high: number } {
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(k) || k < 0 || k > n) {
    throw new Error('wilson95: k and n are integers, 0 <= k <= n, n >= 1.');
  }
  const p = k / n;
  const z2 = Z95 * Z95;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (Z95 / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  // At k = 0 and k = n the exact bounds are 0 and 1; rounding is not left to decide them.
  return {
    low: k === 0 ? 0 : Math.max(0, center - half),
    high: k === n ? 1 : Math.min(1, center + half),
  };
}

/** One sampled day of one series, relative to its previous close. */
interface Relative {
  c: number;
  o: number | undefined;
  hi: number | undefined;
  lo: number | undefined;
  y: number;
}

const finitePositive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const finiteOrMissing = (v: unknown) =>
  v === undefined || (typeof v === 'number' && Number.isFinite(v));

function checkInput(input: GoalProjectionInput): void {
  checkCurrency(input.currency, 'goalProjection');
  if (typeof input.history !== 'object' || input.history === null) {
    throw new Error('goalProjection: history is an object of series.');
  }
  const names = Object.keys(input.history);
  if (names.length === 0) throw new Error('goalProjection: no series in the history.');
  let end: TradingDate | undefined;
  for (const name of names) {
    const series = input.history[name]!;
    if (typeof series !== 'object' || series === null || !Array.isArray(series.bars)) {
      throw new Error(`goalProjection: ${name} is not { currency, bars }.`);
    }
    checkCurrency(series.currency, `goalProjection: ${name}`);
    const bars = series.bars;
    if (bars.length === 0) throw new Error(`goalProjection: ${name} has no bars.`);
    bars.forEach((b, i) => {
      if (typeof b.date !== 'string' || !isTradingDate(b.date)) {
        throw new Error(`goalProjection: ${name}: ${String(b.date)} is not a YYYY-MM-DD date.`);
      }
      if (i > 0 && b.date <= bars[i - 1]!.date) {
        throw new Error(`goalProjection: ${name}: dates are not strictly ascending at ${b.date}.`);
      }
      if (!finitePositive(b.close) || !finitePositive(b.splitFactor)) {
        throw new Error(`goalProjection: ${name}: close or split on ${b.date} is not positive.`);
      }
      if (
        typeof b.closeIsSplitAdjusted !== 'boolean' ||
        !(typeof b.divCash === 'number' && Number.isFinite(b.divCash) && b.divCash >= 0) ||
        !finiteOrMissing(b.open) ||
        !finiteOrMissing(b.high) ||
        !finiteOrMissing(b.low)
      ) {
        throw new Error(`goalProjection: ${name}: a field on ${b.date} is not a finite number.`);
      }
      // Absent counts as red (never a throw); present, it is one of the three.
      if (b.health !== undefined && !isHealth(b.health)) {
        throw new Error(
          `goalProjection: ${name}: the health on ${b.date} is not green, yellow or red.`,
        );
      }
    });
    const last = bars.at(-1)!.date;
    if (end !== undefined && last !== end) {
      throw new Error('goalProjection: every series ends on the same date.');
    }
    end = last;
  }
  const { future } = input;
  if (future.length === 0) throw new Error('goalProjection: no future session.');
  future.forEach((d, i) => {
    if (typeof d !== 'string' || !isTradingDate(d)) {
      throw new Error(`goalProjection: ${String(d)} is not a YYYY-MM-DD date.`);
    }
    if (d <= (i === 0 ? end! : future[i - 1]!)) {
      throw new Error(`goalProjection: future sessions are strictly ascending after ${end}.`);
    }
  });
  const amount = (v: number, name: string, positive: boolean) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (positive && v === 0)) {
      throw new Error(`goalProjection: ${name} is a finite number ${positive ? '> 0' : '>= 0'}.`);
    }
  };
  amount(input.initial, 'initial', false);
  amount(input.monthly, 'monthly', false);
  amount(input.goal, 'goal', true);
  const paths = input.paths ?? PROJECTION_PATHS;
  if (!Number.isInteger(paths) || paths < 1 || paths > 4_294_967_296) {
    throw new Error('goalProjection: paths is an integer in 1 .. 2^32.');
  }
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed >= 4_294_967_296) {
    throw new Error('goalProjection: the seed is an integer in 0 .. 2^32 - 1.');
  }
  const meanBlock = input.meanBlock ?? DEFAULT_MEAN_BLOCK;
  if (typeof meanBlock !== 'number' || !Number.isFinite(meanBlock) || meanBlock < 1) {
    throw new Error('goalProjection: meanBlock is a number >= 1.');
  }
  if (input.sampleFrom !== undefined && !isTradingDate(input.sampleFrom)) {
    throw new Error('goalProjection: sampleFrom is a YYYY-MM-DD date.');
  }
  if (typeof input.afterTax !== 'boolean') {
    throw new Error('goalProjection: afterTax is required (true or false).');
  }
  if (typeof input.rates !== 'object' || input.rates === null) {
    throw new Error('goalProjection: rates is required (an object of rate readers, {} when none).');
  }
  for (const [name, rate] of Object.entries(input.rates)) {
    if (!(RATE_KEYS as readonly string[]).includes(name)) {
      throw new Error(`goalProjection: the rate key ${name} is not CASH_USD or CASH_BASE.`);
    }
    if (typeof rate !== 'function') {
      throw new Error(`goalProjection: the rate ${name} is not a reader.`);
    }
  }
  checkFx(input);
  const h = end!;
  for (const name of names) checkSessions(name, input.history[name]!, h);
  if (!isHealth(input.startHealth)) {
    throw new Error('goalProjection: startHealth is required (green, yellow or red).');
  }
  const red = input.strategyRed;
  if (!Array.isArray(red)) {
    throw new Error('goalProjection: strategyRed is required (an array of dates, [] when none).');
  }
  red.forEach((d: unknown, i) => {
    if (!isDate(d)) throw new Error(`goalProjection: strategyRed: ${String(d)} is not a date.`);
    if (i > 0 && d <= red[i - 1]!) {
      throw new Error(`goalProjection: strategyRed is not strictly ascending at ${d}.`);
    }
    if (d > h) throw new Error(`goalProjection: strategyRed holds ${d}, after the start ${h}.`);
  });
}

/**
 * A series' `sessions` ("Input"; "Statistics", caller errors): an array of real dates, strictly
 * ascending, none before the series' first bar or after h, holding every bar's date (a bar is on
 * a session of its own calendar).
 */
function checkSessions(name: string, series: ProjectionSeries, h: TradingDate): void {
  const sessions = series.sessions;
  if (!Array.isArray(sessions)) {
    throw new Error(`goalProjection: ${name}: sessions is required (an array of dates).`);
  }
  sessions.forEach((d: unknown, i) => {
    if (!isDate(d)) throw new Error(`goalProjection: ${name}: session ${String(d)} is not a date.`);
    if (i > 0 && d <= sessions[i - 1]!) {
      throw new Error(`goalProjection: ${name}: sessions are not strictly ascending at ${d}.`);
    }
  });
  const bars = series.bars;
  if (sessions.length > 0 && (sessions[0]! < bars[0]!.date || sessions.at(-1)! > h)) {
    throw new Error(`goalProjection: ${name}: a session is before its first bar or after ${h}.`);
  }
  let k = 0;
  for (const b of bars) {
    while (k < sessions.length && sessions[k]! < b.date) k++;
    if (sessions[k] !== b.date) {
      throw new Error(`goalProjection: ${name}: the bar on ${b.date} is not one of its sessions.`);
    }
  }
}

/**
 * The FX rules ("Monte Carlo goal projection", Input): every series is in `currency` or has an
 * FX series in `fx`; an `fx` key is another well-formed currency; an `fx` series is in
 * `history`, in `currency`, named for one currency only, and every bar of it has `divCash` 0,
 * `splitFactor` 1 and `closeIsSplitAdjusted` true (a rate as known before the open, read by
 * asOf). Anything else is a caller error.
 */
function checkFx(input: GoalProjectionInput): void {
  // Only an omitted fx means none; null is a caller error (the check below), as in the reference.
  const fx = input.fx === undefined ? {} : input.fx;
  if (typeof fx !== 'object' || fx === null) {
    throw new Error('goalProjection: fx is an object of FX series names by currency.');
  }
  const used = new Set<string>();
  for (const [code, name] of Object.entries(fx)) {
    checkCurrency(code, 'goalProjection: an fx key');
    if (code === input.currency) {
      throw new Error(`goalProjection: fx names a series for ${code}, the base currency.`);
    }
    if (typeof name !== 'string' || !Object.hasOwn(input.history, name)) {
      throw new Error(
        `goalProjection: the fx series ${String(name)} for ${code} is not in history.`,
      );
    }
    if (used.has(name)) {
      throw new Error(`goalProjection: the fx series ${name} is named for two currencies.`);
    }
    used.add(name);
    const series = input.history[name]!;
    if (series.currency !== input.currency) {
      throw new Error(
        `goalProjection: the fx series ${name} is in ${series.currency}, not ${input.currency}.`,
      );
    }
    for (const b of series.bars) {
      if (b.divCash !== 0 || b.splitFactor !== 1 || b.closeIsSplitAdjusted !== true) {
        throw new Error(
          `goalProjection: the fx series ${name} on ${b.date} has a dividend, a split or a close not split-adjusted.`,
        );
      }
    }
  }
  for (const [name, series] of Object.entries(input.history)) {
    if (series.currency !== input.currency && !Object.hasOwn(fx, series.currency)) {
      throw new Error(
        `goalProjection: ${name} is in ${series.currency}, not ${input.currency}, and fx names no series for it.`,
      );
    }
  }
}

/**
 * One rate read ("Sample days"): undefined when no value is known before the date's open (or the
 * value is not finite: unknown, never 0), else the finite value and its grade. A return that is
 * neither undefined nor an object with a `health`, a `CASH_USD` grade other than green, yellow
 * or red, or a `CASH_BASE` grade other than `'notGraded'` is a caller error. The grade is checked
 * before the value is read.
 */
function readRate(
  key: RateKey,
  rate: ProjectionRate,
  date: TradingDate,
): { value: number; health: RateHealth } | undefined {
  const r: unknown = rate(date);
  if (r === undefined) return undefined;
  if (typeof r !== 'object' || r === null || !('health' in r)) {
    throw new Error(
      `goalProjection: the rate ${key} on ${date} is not undefined or { value, health }.`,
    );
  }
  const { health, value } = r as { health: unknown; value: unknown };
  const allowed = key === 'CASH_USD' ? isHealth(health) : health === 'notGraded';
  if (!allowed) {
    throw new Error(
      `goalProjection: the rate ${key} on ${date} has the health ${String(health)} (${key === 'CASH_USD' ? 'green, yellow or red' : "'notGraded'"}).`,
    );
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return { value, health: health as RateHealth };
}

/**
 * The grade of every common date (the dates every series has a bar on), and every rate read on
 * each ("Sample days", item 11). A common date is the worst of: each series' bar on it (an absent
 * health red); each `CASH_USD` value read for it (an unknown value grades nothing; `CASH_BASE` is
 * not graded until C111); and, counted on the next common date, what falls after the previous
 * common date through it: a series' bar on a date that is not common (its own grade), a session
 * with no bar (red) and a `strategyRed` date (red). Anything before the first common date is not
 * counted (warm-up). The caller computes every grade (lags, C49, strategy-level reds).
 */
function grading(
  input: GoalProjectionInput,
  names: readonly string[],
  index: readonly Map<TradingDate, number>[],
) {
  const common = [...index[0]!.keys()].filter((d) => index.every((m) => m.has(d)));
  const grades: HealthStatus[] = common.map(() => 'green');
  /** The first common date at or after `d`; undefined before the first common date. */
  const place = (d: TradingDate): number | undefined => {
    if (d < common[0]!) return undefined;
    let lo = 0;
    let hi = common.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (common[mid]! < d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const count = (d: TradingDate, g: HealthStatus) => {
    const j = place(d);
    if (j !== undefined) grades[j] = worse(grades[j]!, g);
  };
  names.forEach((n, s) => {
    const series = input.history[n]!;
    for (const b of series.bars) count(b.date, b.health ?? 'red');
    for (const d of series.sessions) if (!index[s]!.has(d)) count(d, 'red');
  });
  for (const d of input.strategyRed) count(d, 'red');
  const rateValues: Partial<Record<RateKey, (number | undefined)[]>> = {};
  for (const [key, rate] of Object.entries(input.rates) as [RateKey, ProjectionRate][]) {
    rateValues[key] = common.map((d, j) => {
      const r = readRate(key, rate, d);
      if (r !== undefined && r.health !== 'notGraded') grades[j] = worse(grades[j]!, r.health);
      return r?.value;
    });
  }
  return { common, grades, rateValues };
}

/**
 * The sample days ("Sample days"): candidate days (common dates >= sampleFrom with a previous
 * common date) that are not red, whose previous common date is not red, and where every series'
 * own previous bar is the previous common date (no skipped bar, so no dividend or split is lost).
 */
function sample(
  input: GoalProjectionInput,
  names: readonly string[],
  index: readonly Map<TradingDate, number>[],
  common: readonly TradingDate[],
  grades: readonly HealthStatus[],
  candidates: readonly number[],
) {
  const at: number[] = [];
  const rows: Relative[][] = [];
  for (const j of candidates) {
    if (grades[j] === 'red' || grades[j - 1] === 'red') continue;
    const row: Relative[] = [];
    let usable = true;
    names.forEach((n, s) => {
      const bars = input.history[n]!.bars;
      const i = index[s]!.get(common[j]!)!;
      if (i === 0 || bars[i - 1]!.date !== common[j - 1]) {
        usable = false;
        return;
      }
      const b = bars[i]!;
      const prev = bars[i - 1]!.close;
      const k = b.closeIsSplitAdjusted ? 1 : b.splitFactor;
      const rel = (v: number | undefined) => (v === undefined ? undefined : (v * k) / prev);
      row.push({
        c: (b.close * k) / prev,
        o: rel(b.open),
        hi: rel(b.high),
        lo: rel(b.low),
        y: (b.divCash * k) / prev,
      });
    });
    if (usable) {
      at.push(j);
      rows.push(row);
    }
  }
  return { at, rows };
}

const monthOf = (date: TradingDate) => date.slice(0, 7);

/** Exactly the same shares (same tickers, values compared with ===), or both absent. */
function sameShares(a: Record<string, number> | undefined, b: Record<string, number> | undefined) {
  if (a === undefined || b === undefined) return a === b;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** The same unknown (date and reason), or both known. */
const sameUnknown = (a: ProjectionPoint['unknown'], b: ProjectionPoint['unknown']) =>
  a === undefined || b === undefined ? a === b : a.date === b.date && a.reason === b.reason;

/** One history date of the run is the same on two paths (the look-ahead guard; null === null). */
const samePoint = (a: ProjectionPoint, b: ProjectionPoint) =>
  a.date === b.date &&
  a.equity === b.equity &&
  sameUnknown(a.unknown, b.unknown) &&
  sameShares(a.weights, b.weights) &&
  sameShares(a.decision, b.decision);

/**
 * A run point's equity is a finite number without `unknown`, or null with `unknown`: an object
 * with a `YYYY-MM-DD` date and a string reason ("Money", C49). Anything else is a caller error.
 */
function checkPoint(e: ProjectionPoint): void {
  if (e.equity === null) {
    const u: unknown = e.unknown;
    if (
      typeof u !== 'object' ||
      u === null ||
      !isDate((u as { date: unknown }).date) ||
      typeof (u as { reason: unknown }).reason !== 'string'
    ) {
      throw new Error(
        `goalProjection: the run's unknown equity on ${String(e.date)} has no { date, reason }.`,
      );
    }
  } else if (typeof e.equity !== 'number' || !Number.isFinite(e.equity)) {
    throw new Error(
      `goalProjection: the run's equity on ${String(e.date)} is not a finite number or null.`,
    );
  } else if (e.unknown !== undefined) {
    throw new Error(`goalProjection: the run's equity on ${String(e.date)} is known and unknown.`);
  }
}

/** The nearest-rank percentile: the ceil(q x n / 100)-th smallest. */
function nearestRank(sorted: readonly number[], q: number): number {
  const k = Math.floor((q * sorted.length + 99) / 100);
  return sorted[Math.max(1, k) - 1]!;
}

/**
 * The probability of reaching `goal` by the last future session, with contributions, over
 * bootstrapped paths (path p draws from the generator seeded with (seed, p)).
 *
 * Order of reasons ("Sample days"): `tooShort` on the candidate days, `dataHealth` (`redShare`
 * first, then `start`), `tooShort` on the sample days left, `cashRateMissing`, `equityUnknown`,
 * `equityNotPositive`. Every caller error throws before any of them (the last two only after
 * every path ran, so a caller error on a later path throws first).
 */
export function goalProjection(input: GoalProjectionInput): ProjectionResult {
  checkInput(input);
  const paths = input.paths ?? PROJECTION_PATHS;
  const meanBlock = input.meanBlock ?? DEFAULT_MEAN_BLOCK;
  const names = Object.keys(input.history).sort();
  const index = names.map((n) => new Map(input.history[n]!.bars.map((b, i) => [b.date, i])));
  // Every rate is read on every common date here, so a malformed reader throws before any no value.
  const { common, grades, rateValues: rateAt } = grading(input, names, index);
  const L = input.future.length;
  const minimum = Math.max(MIN_SAMPLE_DAYS, L);
  const candidates: number[] = [];
  for (let j = 1; j < common.length; j++) {
    if (input.sampleFrom === undefined || common[j]! >= input.sampleFrom) candidates.push(j);
  }
  if (candidates.length < minimum) return { ok: false, reason: 'tooShort' };
  const redDays = candidates.filter((j) => grades[j] === 'red').length;
  const yellowDays = candidates.filter((j) => grades[j] === 'yellow').length;
  // h is the last common date (every series ends on it). Its grade raises the passed one, so a
  // red there is no value and a yellow there is shown, whatever startHealth says (item 11).
  const startHealth = worse(input.startHealth, grades.at(-1)!);
  if (RED_SHARE_DIVISOR * redDays > candidates.length) {
    return {
      ok: false,
      reason: 'dataHealth',
      yellowDays,
      redDays,
      startHealth,
      failed: 'redShare',
    };
  }
  if (startHealth === 'red') {
    return { ok: false, reason: 'dataHealth', yellowDays, redDays, startHealth, failed: 'start' };
  }
  const { at, rows } = sample(input, names, index, common, grades, candidates);
  if (at.length < minimum) return { ok: false, reason: 'tooShort' };
  // Checked before any path is drawn, so the answer does not depend on the seed.
  const byDay: Record<string, number[]> = {};
  for (const [key, values] of Object.entries(rateAt)) {
    const known: number[] = [];
    for (const j of at) {
      const value = values[j];
      if (value === undefined) return { ok: false, reason: 'cashRateMissing' };
      known.push(value);
    }
    byDay[key] = known;
  }
  const days = at.map((j) => common[j]!);
  // A sample day and the common date before it are never red: its grade is green or yellow.
  const dayHealth = at.map((j) => grades[j]!);
  const h = common.at(-1)!;
  const ends: number[] = [];
  let reached = 0;
  let firstPast: readonly ProjectionPoint[] = [];
  // The equity at h is the same on every path (the look-ahead guard); its no-value reason is
  // returned only after every path has run, so a caller error on a later path throws first.
  let notPositiveAtH = false;
  // The first unknown point at h or later: the earliest by date, then the lowest path index.
  let firstUnknown: ProjectionPoint | undefined;
  for (let p = 0; p < paths; p++) {
    const draw = stationaryBootstrap(createRng(input.seed, p), days.length, L, meanBlock);
    const bars: Record<string, RawBar[]> = {};
    names.forEach((n, s) => {
      const history = input.history[n]!.bars;
      const adjusted = history.at(-1)!.closeIsSplitAdjusted;
      let P = history.at(-1)!.close;
      const synthetic: ProjectionBar[] = draw.map((i, t) => {
        const r = rows[i]![s]!;
        const scale = (v: number | undefined) => (v === undefined ? undefined : v * P);
        // Each synthesized bar carries its sampled day's grade (the common date's, item 11).
        const bar: ProjectionBar = {
          date: input.future[t]!,
          close: r.c * P,
          closeIsSplitAdjusted: adjusted,
          divCash: r.y * P,
          splitFactor: 1,
          health: dayHealth[i]!,
        };
        const open = scale(r.o);
        const high = scale(r.hi);
        const low = scale(r.lo);
        if (open !== undefined) bar.open = open;
        if (high !== undefined) bar.high = high;
        if (low !== undefined) bar.low = low;
        P = bar.close;
        return bar;
      });
      bars[n] = [...history, ...synthetic];
    });
    const rateValues: Record<string, number[]> = {};
    for (const [name, values] of Object.entries(byDay))
      rateValues[name] = draw.map((i) => values[i]!);
    const output = input.run(
      bars,
      draw.map((i) => days[i]!),
      rateValues,
    );
    for (const e of output) checkPoint(e);
    const byDate = new Map(output.map((e) => [e.date, e]));
    // Look-ahead guard: the run's past (dates up to h, an unknown point included, as null with
    // its unknown date and reason) must not change with the simulated future.
    const past = output.filter((e) => e.date <= h);
    if (p === 0) firstPast = past;
    else if (
      past.length !== firstPast.length ||
      past.some((e, i) => !samePoint(e, firstPast[i]!))
    ) {
      throw new Error(
        `goalProjection: path ${p} changes the run's equity, weights or decisions on or before ${h}: the run reads simulated bars before they happen.`,
      );
    }
    const pointOn = (date: TradingDate) => {
      const e = byDate.get(date);
      if (e === undefined) {
        throw new Error(`goalProjection: the run has no finite equity on ${date} (no point).`);
      }
      return e;
    };
    // A session missing from the run is a caller error and throws before any no-value reason.
    const points = [pointOn(h), ...input.future.map(pointOn)];
    // An unknown equity at h or later is no value (equityUnknown, C49), returned after every
    // path ran; one before h is allowed (the money starts at h). Points are in date order, so
    // the first null is this path's earliest; on an equal date the lower path, seen first, stays.
    const unknownHere = points.find((e) => e.equity === null);
    if (unknownHere !== undefined) {
      if (firstUnknown === undefined || unknownHere.date < firstUnknown.date) {
        firstUnknown = unknownHere;
      }
      continue;
    }
    const future = points.slice(1).map((e) => e.equity!);
    let previous = points[0]!.equity!;
    if (previous <= 0) {
      notPositiveAtH = true;
      continue;
    }
    let wealth = input.initial;
    let lost = false;
    let month = monthOf(h);
    for (const [i, f] of input.future.entries()) {
      const e = future[i]!;
      if (!lost) {
        if (e <= 0) {
          lost = true;
          wealth = 0;
        } else {
          wealth = (wealth * e) / previous + (monthOf(f) !== month ? input.monthly : 0);
          previous = e;
        }
      }
      month = monthOf(f);
    }
    ends.push(wealth);
    if (!lost && wealth >= input.goal) reached++;
  }
  if (firstUnknown !== undefined) {
    return { ok: false, reason: 'equityUnknown', unknown: firstUnknown.unknown! };
  }
  if (notPositiveAtH) return { ok: false, reason: 'equityNotPositive' };
  const sorted = [...ends].sort((a, b) => a - b);
  const { low, high } = wilson95(reached, paths);
  return {
    ok: true,
    value: {
      reached,
      paths,
      probability: reached / paths,
      low,
      high,
      endValues: {
        p5: nearestRank(sorted, 5),
        p25: nearestRank(sorted, 25),
        p50: nearestRank(sorted, 50),
        p75: nearestRank(sorted, 75),
        p95: nearestRank(sorted, 95),
      },
      sampleDays: days.length,
      sampleStart: days[0]!,
      sampleEnd: days.at(-1)!,
      meanBlock,
      seed: input.seed,
      currency: input.currency,
      afterTax: input.afterTax,
      yellowDays,
      redDays,
      startHealth,
    },
  };
}
