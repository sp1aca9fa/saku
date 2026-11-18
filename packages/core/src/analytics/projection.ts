// Monte Carlo goal projection (requirements 09 "Monte Carlo goal projection"; docs/analytics.md
// "Statistics", "Monte Carlo goal projection"): the assets' daily bars are resampled jointly with
// the stationary bootstrap, the caller re-runs the strategy on each simulated path, and the
// share of paths reaching the goal is reported with its Wilson interval and end-value ranges.
// float64 analytics: a projection, never a booked amount; amounts carry their currency.
import type { RawBar, TradingDate } from '../domain';
import { isTradingDate } from '../time';
import type { MetricsPoint } from './metrics';
import { checkCurrency } from './overfitting';
import { DEFAULT_MEAN_BLOCK, createRng, stationaryBootstrap } from './random';
import { type Statistic, noValue, ok } from './statistic';

/**
 * One date of the caller's run: its equity, and optionally the weights held at the close (as
 * metrics reads them) and the decision made at the close (target shares by ticker, traded later
 * per the strategy's execution). The look-ahead guard compares all three on the history dates.
 */
export interface ProjectionPoint extends MetricsPoint {
  decision?: Record<string, number>;
}

/** A rate the run reads, as known before a date (asOf); undefined when unknown. */
export type ProjectionRate = (date: TradingDate) => number | undefined;

/** One series of the projection's history: the currency it is priced in and its raw bars. */
export interface ProjectionSeries {
  /** ISO 4217 code (three capital letters). */
  currency: string;
  bars: readonly RawBar[];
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
   * Required (`{}` when the run reads none): every interest rate the run reads, by name (the
   * cash rate, a `CASH_BASE` deposit rate; never FX, which is a series), each as known before a
   * date. Each is read on every sample day before any path is drawn; one unknown or not finite
   * makes the projection no value (`cashRateMissing`), never 0 and never a throw.
   */
  rates: Record<string, ProjectionRate>;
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
}

export const PROJECTION_PATHS = 10_000;
/**
 * A sample shorter than a year of sessions says nothing about a year; one shorter than the
 * horizon also holds fewer distinct stretches than the future needs, so the minimum is
 * max(MIN_SAMPLE_DAYS, future sessions) ("Sample days", the conservative reading until C75).
 */
export const MIN_SAMPLE_DAYS = 252;
/** PhiInv(0.975). */
export const Z95 = 1.959963984540054;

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
    if (typeof rate !== 'function') {
      throw new Error(`goalProjection: the rate ${name} is not a reader.`);
    }
  }
  checkFx(input);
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
 * Every rate's value on every sample day ("Future cash rate"), or undefined when any is unknown
 * or not finite (`cashRateMissing`: never 0, never a throw).
 */
function rateValuesByDay(
  rates: GoalProjectionInput['rates'],
  days: readonly TradingDate[],
): Record<string, number[]> | undefined {
  const out: Record<string, number[]> = {};
  for (const [name, rate] of Object.entries(rates)) {
    const values: number[] = [];
    for (const d of days) {
      const r = rate(d);
      if (typeof r !== 'number' || !Number.isFinite(r)) return undefined;
      values.push(r);
    }
    out[name] = values;
  }
  return out;
}

/** The sample days ("Sample days"): every series has them, and its own previous bar is the previous common date. */
function sample(input: GoalProjectionInput, names: readonly string[]) {
  const index = names.map((n) => new Map(input.history[n]!.bars.map((b, i) => [b.date, i])));
  const common = [...index[0]!.keys()].filter((d) => index.every((m) => m.has(d)));
  const days: TradingDate[] = [];
  const rows: Relative[][] = [];
  for (let j = 1; j < common.length; j++) {
    const d = common[j]!;
    if (input.sampleFrom !== undefined && d < input.sampleFrom) continue;
    const row: Relative[] = [];
    let usable = true;
    names.forEach((n, s) => {
      const bars = input.history[n]!.bars;
      const i = index[s]!.get(d)!;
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
      days.push(d);
      rows.push(row);
    }
  }
  return { days, rows };
}

const monthOf = (date: TradingDate) => date.slice(0, 7);

/** Exactly the same shares (same tickers, values compared with ===), or both absent. */
function sameShares(a: Record<string, number> | undefined, b: Record<string, number> | undefined) {
  if (a === undefined || b === undefined) return a === b;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** One history date of the run is the same on two paths (the look-ahead guard). */
const samePoint = (a: ProjectionPoint, b: ProjectionPoint) =>
  a.date === b.date &&
  a.equity === b.equity &&
  sameShares(a.weights, b.weights) &&
  sameShares(a.decision, b.decision);

/** The nearest-rank percentile: the ceil(q x n / 100)-th smallest. */
function nearestRank(sorted: readonly number[], q: number): number {
  const k = Math.floor((q * sorted.length + 99) / 100);
  return sorted[Math.max(1, k) - 1]!;
}

/**
 * The probability of reaching `goal` by the last future session, with contributions, over
 * bootstrapped paths (path p draws from the generator seeded with (seed, p)).
 */
export function goalProjection(input: GoalProjectionInput): Statistic<GoalProjection> {
  checkInput(input);
  const paths = input.paths ?? PROJECTION_PATHS;
  const meanBlock = input.meanBlock ?? DEFAULT_MEAN_BLOCK;
  const names = Object.keys(input.history).sort();
  const { days, rows } = sample(input, names);
  const L = input.future.length;
  if (days.length < Math.max(MIN_SAMPLE_DAYS, L)) return noValue('tooShort');
  // Checked before any path is drawn, so the answer does not depend on the seed.
  const byDay = rateValuesByDay(input.rates, days);
  if (byDay === undefined) return noValue('cashRateMissing');
  const h = input.history[names[0]!]!.bars.at(-1)!.date;
  const ends: number[] = [];
  let reached = 0;
  let firstPast: readonly ProjectionPoint[] = [];
  // The equity at h is the same on every path (the look-ahead guard); its no-value reason is
  // returned only after every path has run, so a caller error on a later path throws first.
  let notPositiveAtH = false;
  for (let p = 0; p < paths; p++) {
    const draw = stationaryBootstrap(createRng(input.seed, p), days.length, L, meanBlock);
    const bars: Record<string, RawBar[]> = {};
    names.forEach((n, s) => {
      const history = input.history[n]!.bars;
      const adjusted = history.at(-1)!.closeIsSplitAdjusted;
      let P = history.at(-1)!.close;
      const synthetic: RawBar[] = draw.map((i, t) => {
        const r = rows[i]![s]!;
        const scale = (v: number | undefined) => (v === undefined ? undefined : v * P);
        const bar: RawBar = {
          date: input.future[t]!,
          close: r.c * P,
          closeIsSplitAdjusted: adjusted,
          divCash: r.y * P,
          splitFactor: 1,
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
    const equity = new Map(output.map((e) => [e.date, e.equity]));
    // Look-ahead guard: the run's past (dates up to h) must not change with the simulated future.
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
    const at = (date: TradingDate) => {
      const e = equity.get(date);
      if (typeof e !== 'number' || !Number.isFinite(e)) {
        throw new Error(`goalProjection: the run has no finite equity on ${date}.`);
      }
      return e;
    };
    // A session missing from the run, or a non-finite equity, is a caller error and throws
    // before the no-value reason of an equity at h <= 0.
    const future = input.future.map(at);
    let previous = at(h);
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
  if (notPositiveAtH) return noValue('equityNotPositive');
  const sorted = [...ends].sort((a, b) => a - b);
  const { low, high } = wilson95(reached, paths);
  return ok({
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
  });
}
