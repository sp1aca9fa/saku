// Reference robustness-lab statistics (docs/analytics.md "Statistics": walk-forward folds,
// parameter sweep, crisis replays, Monte Carlo goal projection; requirements 09), written from
// that text alone with plain loops. It never imports @saku/core.

import type { RefBar } from './index';
import {
  REF_DISPERSION_FLOOR,
  refCheckCurrency,
  refDays,
  refMetrics,
  type RefEquitySample,
  type RefMetric,
} from './metrics';
import {
  REF_DEFAULT_MEAN_BLOCK,
  RefRandom,
  type RefCashReturn,
  type RefCurrencySeries,
  refCheckCash,
  refCheckSameCurrency,
  refCheckEquity,
  refIsRealDate,
  refNearTie,
  refStationaryBootstrap,
  type RefStatistic,
  type RefStatisticReason,
} from './statistics';

const yes = <T>(value: T): RefStatistic<T> => ({ ok: true, value });
const not = <T>(reason: RefStatisticReason): RefStatistic<T> => ({ ok: false, reason });

/** The date `k` calendar days after `date` (UTC midnight arithmetic). */
function addDays(date: string, k: number): string {
  const t = new Date(0);
  t.setUTCFullYear(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8)));
  t.setUTCHours(0, 0, 0, 0);
  t.setUTCDate(t.getUTCDate() + k);
  const y = String(t.getUTCFullYear()).padStart(4, '0');
  const m = String(t.getUTCMonth() + 1).padStart(2, '0');
  const d = String(t.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// ---- Walk-forward folds ----

export interface RefWalkForwardFold {
  /** B_q. */
  start: string;
  /** The date of the fold's last own point; undefined when the fold holds no point. */
  end: string | undefined;
  strategy: RefMetric<number>;
  benchmark: RefMetric<number>;
  beat: boolean | undefined;
}

export interface RefWalkForward {
  folds: RefWalkForwardFold[];
  won: number;
  measured: number;
  /** The common range's first date (t_0). */
  firstDate: string;
  /** The common range's last date (t_(n-1)). */
  lastDate: string;
}

/** The fold's series: the last point dated before `from` (q > 0), then `from <= t < to` (or `<= to`). */
function cutFold(
  list: readonly RefEquitySample[],
  from: string,
  to: string,
  first: boolean,
  last: boolean,
): { series: RefEquitySample[]; own: RefEquitySample[] } {
  const own: RefEquitySample[] = [];
  let before: RefEquitySample | undefined;
  for (const p of list) {
    if (p.date < from) before = p;
    else if (p.date < to || (last && p.date === to)) own.push(p);
  }
  const series = !first && before !== undefined ? [before, ...own] : [...own];
  return { series, own };
}

/**
 * A fold's yearly Sharpe ratio from "Metrics"; a fold whose excess returns r_i - c_i are all
 * within DISPERSION_FLOOR of 0 (cash only there) has Sharpe 0 instead of no dispersion, as PBO
 * step 2. Any other reason of "Metrics" (too short, unknown cash, equity <= 0) stays.
 */
function foldSharpe(
  series: RefEquitySample[],
  currency: string,
  cash: (date: string) => number | undefined,
): RefMetric<number> {
  const m = refMetrics({ currency, points: series, cashReturn: cash }).sharpe;
  if (!m.ok && m.reason !== 'noDispersion') return m;
  let still = true;
  for (let i = 1; i < series.length && still; i++) {
    const r = series[i]!.equity / series[i - 1]!.equity - 1;
    const x = r - (cash(series[i]!.date) as number);
    if (!(Math.abs(x) <= REF_DISPERSION_FLOOR)) still = false;
  }
  return still ? { ok: true, value: 0 } : m;
}

/** Fixed-parameter walk-forward: the yearly Sharpe ratio per fold, strategy against benchmark. */
export function refWalkForward(input: {
  /** The strategy, in `currency`. */
  points: RefCurrencySeries;
  /** The benchmark, in `currency`. */
  benchmark: RefCurrencySeries;
  /** The one currency of both series and of the cash (ISO 4217); required. */
  currency: string;
  /** Required: the Sharpe ratio is excess over the cash return. */
  cashReturn: RefCashReturn;
  folds?: number;
}): RefStatistic<RefWalkForward> {
  refCheckCurrency(input.currency, 'walk-forward');
  for (const [what, s] of [
    ['points', input.points],
    ['benchmark', input.benchmark],
  ] as const) {
    if (s === null || typeof s !== 'object') {
      throw new Error(`reference walk-forward: ${what} must be { currency, equity }`);
    }
    refCheckSameCurrency(what, s.currency, input.currency);
  }
  refCheckCash(input.cashReturn, input.currency);
  refCheckEquity('points', input.points.equity);
  refCheckEquity('benchmark', input.benchmark.equity);
  const wanted = input.folds ?? 10;
  if (!Number.isInteger(wanted) || wanted < 2) {
    throw new Error('reference walk-forward: folds is not an integer >= 2');
  }
  // Dates: both cut to the common range, the later first date to the earlier last date, both
  // included; nothing or one date there is notCovered.
  const allPts = input.points.equity;
  const allBench = input.benchmark.equity;
  if (allPts.length === 0 || allBench.length === 0) return not('notCovered');
  const from = [allPts[0]!.date, allBench[0]!.date].sort()[1]!;
  const to = [allPts[allPts.length - 1]!.date, allBench[allBench.length - 1]!.date].sort()[0]!;
  if (!(from < to)) return not('notCovered');
  const pts = allPts.filter((p) => from <= p.date && p.date <= to);
  const bench = allBench.filter((p) => from <= p.date && p.date <= to);
  // Within the range, every date of either series must be a date of the other (datesDiffer;
  // stricter than "Trials", which only cuts dates outside the first .. last common date, since
  // t_0 and t_(n-1) must be dates of both).
  const ptsDates = new Set(pts.map((p) => p.date));
  const benchDates = new Set(bench.map((p) => p.date));
  for (const p of pts) if (!benchDates.has(p.date)) return not('datesDiffer');
  for (const p of bench) if (!ptsDates.has(p.date)) return not('datesDiffer');
  const t0 = from;
  const D = refDays(t0, to);
  const K = Math.min(wanted, Math.floor(D / 365));
  if (K < 2) return not('tooShort');
  const B: string[] = [];
  for (let q = 0; q <= K; q++) B.push(addDays(t0, Math.floor((q * D) / K)));

  const folds: RefWalkForwardFold[] = [];
  let won = 0;
  let measured = 0;
  for (let q = 0; q < K; q++) {
    const first = q === 0;
    const last = q === K - 1;
    const mine = cutFold(pts, B[q]!, B[q + 1]!, first, last);
    const theirs = cutFold(bench, B[q]!, B[q + 1]!, first, last);
    // The reader is called on its object: a class-based reader keeps its `this`.
    const strategy = foldSharpe(mine.series, input.currency, (d) => input.cashReturn.at(d));
    const benchmark = foldSharpe(theirs.series, input.currency, (d) => input.cashReturn.at(d));
    let beat: boolean | undefined;
    if (strategy.ok && benchmark.ok) {
      measured++;
      beat = strategy.value > benchmark.value && !refNearTie(strategy.value, benchmark.value);
      if (beat) won++;
    }
    const end = mine.own.length > 0 ? mine.own[mine.own.length - 1]!.date : undefined;
    folds.push({ start: B[q]!, end, strategy, benchmark, beat });
  }
  // Nothing measured: no value, with the first fold's reason (its strategy's, else its
  // benchmark's).
  if (measured === 0) {
    const f = folds[0]!;
    if (!f.strategy.ok) return not(f.strategy.reason);
    if (!f.benchmark.ok) return not(f.benchmark.reason);
  }
  return yes({ folds, won, measured, firstDate: from, lastDate: to });
}

// ---- Parameter sweep ----

export type RefPathStep = string | number;

export interface RefSweepParameter {
  /** Paths into the strategy that all take the same value. */
  paths: readonly (readonly RefPathStep[])[];
  /** A non-empty list without repeats. */
  values: readonly unknown[];
}

export interface RefSweepVariant {
  index: number[];
  values: unknown[];
  strategy: unknown;
}

/** Whether `path` already exists in `root` (keys of objects, in-range indexes of arrays). */
function pathExists(root: unknown, path: readonly RefPathStep[]): boolean {
  if (path.length === 0) return false;
  let here: unknown = root;
  for (const step of path) {
    if (Array.isArray(here)) {
      if (typeof step !== 'number' || !Number.isInteger(step) || step < 0) return false;
      if (step >= here.length) return false;
      here = here[step];
    } else if (here !== null && typeof here === 'object') {
      if (typeof step !== 'string' || !Object.prototype.hasOwnProperty.call(here, step)) {
        return false;
      }
      here = (here as Record<string, unknown>)[step];
    } else {
      return false;
    }
  }
  return true;
}

const isPlainRecord = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * A copy of the base with the parse's defaults written in (docs/analytics.md "Parameter sweep",
 * Variants: grid paths are found on the text with the parse's defaults written in wherever the
 * text has that place but leaves the key out, whether or not the text parses; a key written as
 * `null` stays and fails the parse). Today's defaults, as that bullet lists them: `tolerancePct` 0
 * on each comparison (a signal of type `compare` and each member of a signal of type `ensemble`),
 * `costs` {}, `execution` `next_open`, `signals` []. A key reads as left out when its value is
 * undefined (a default fills an undefined input); null or any other written value stays as
 * written. A place the text does not have (a strategy that is not an object, `signals` not a
 * list, a signal or member that is not an object) gets nothing. The caller's text is untouched.
 */
function withRefParseDefaults(strategy: unknown): unknown {
  const s = structuredClone(strategy);
  if (!isPlainRecord(s)) return s;
  if (s.costs === undefined) s.costs = {};
  if (s.execution === undefined) s.execution = 'next_open';
  if (s.signals === undefined) s.signals = [];
  if (!Array.isArray(s.signals)) return s;
  for (const signal of s.signals as unknown[]) {
    if (!isPlainRecord(signal)) continue;
    if (signal.type === 'compare' && signal.tolerancePct === undefined) signal.tolerancePct = 0;
    if (signal.type === 'ensemble' && Array.isArray(signal.members)) {
      for (const member of signal.members as unknown[]) {
        if (isPlainRecord(member) && member.tolerancePct === undefined) member.tolerancePct = 0;
      }
    }
  }
  return s;
}

function setPath(root: unknown, path: readonly RefPathStep[], value: unknown): void {
  let here = root as Record<string | number, unknown>;
  for (let i = 0; i < path.length - 1; i++)
    here = here[path[i]!] as Record<string | number, unknown>;
  here[path[path.length - 1]!] = structuredClone(value);
}

/**
 * The grid's variants: the Cartesian product, first parameter outermost, last fastest. `base` is
 * taken as written; its paths are found, and each variant made, on a copy with the parse's
 * defaults written in (`withRefParseDefaults`), so a variant holds them too.
 */
export function refSweepVariants(
  base: unknown,
  grid: readonly RefSweepParameter[],
): RefSweepVariant[] {
  const strategy = withRefParseDefaults(base);
  grid.forEach((param, g) => {
    if (param.paths.length === 0) throw new Error(`reference sweep: parameter ${g} has no path`);
    for (const path of param.paths) {
      if (!pathExists(strategy, path)) {
        throw new Error(`reference sweep: path ${JSON.stringify(path)} is not in the strategy`);
      }
    }
    if (param.values.length === 0) throw new Error(`reference sweep: parameter ${g} has no value`);
    // A path equal to, or a prefix of, a path of another parameter is refused.
    for (let other = 0; other < grid.length; other++) {
      if (other === g) continue;
      for (const a of param.paths) {
        for (const b of grid[other]!.paths) {
          let prefix = a.length <= b.length;
          for (let i = 0; prefix && i < a.length; i++) if (a[i] !== b[i]) prefix = false;
          if (prefix) {
            throw new Error(
              `reference sweep: path ${JSON.stringify(a)} overlaps ${JSON.stringify(b)}`,
            );
          }
        }
      }
    }
    const seen = new Set<string>();
    for (const v of param.values) {
      const key = JSON.stringify(v);
      if (seen.has(key)) throw new Error(`reference sweep: parameter ${g} repeats ${key}`);
      seen.add(key);
    }
  });
  const sizes = grid.map((p) => p.values.length);
  let count = 1;
  for (const s of sizes) count *= s;
  const out: RefSweepVariant[] = [];
  for (let flat = 0; flat < count; flat++) {
    // Mixed-radix digits of `flat`, the last parameter the lowest digit.
    const index: number[] = new Array(grid.length).fill(0);
    let rest = flat;
    for (let g = grid.length - 1; g >= 0; g--) {
      index[g] = rest % sizes[g]!;
      rest = Math.floor(rest / sizes[g]!);
    }
    const values = index.map((v, g) => grid[g]!.values[v]);
    const copy = structuredClone(strategy);
    grid.forEach((param, g) => {
      for (const path of param.paths) setPath(copy, path, values[g]);
    });
    out.push({ index, values, strategy: copy });
  }
  return out;
}

/**
 * One variant (docs/analytics.md "Parameter sweep", Evaluation): its run's result; a failed run,
 * with its error and the strategy as validated (no result); or a variant that failed validation,
 * with its error only.
 */
export type RefSweepEntry<S, R> =
  | { index: number[]; values: unknown[]; strategy: S; error?: undefined; result: R }
  | { index: number[]; values: unknown[]; strategy: S; error: string; result?: undefined }
  | { index: number[]; values: unknown[]; strategy?: undefined; error: string; result?: undefined };

/** What the caller's run of one valid variant returns: exactly one of the two keys. */
export type RefSweepRun<R> = { result: R } | { error: string };

/**
 * The run's return read by the rule of docs/analytics.md "Parameter sweep" (Variants): `{ result }`
 * with `result` not undefined, or `{ error }` with `error` a non-empty string, and no other key.
 * An own key counts whatever its value, so `{ result, error: undefined }` is two keys. Anything
 * else is the caller's fault and throws, failing the whole sweep.
 */
function readRun<R>(out: unknown, at: number[]): { result: R } | { error: string } {
  const where = `reference sweep: variant ${JSON.stringify(at)}`;
  if (out === null || typeof out !== 'object' || Array.isArray(out)) {
    throw new Error(`${where}: the run returned ${String(out)}, not { result } or { error }`);
  }
  const keys = Reflect.ownKeys(out);
  if (keys.length !== 1) {
    throw new Error(`${where}: the run returned ${keys.length} keys, not { result } or { error }`);
  }
  const value: unknown = (out as Record<PropertyKey, unknown>)[keys[0]!];
  if (keys[0] === 'result') {
    if (value === undefined) throw new Error(`${where}: the run's result is undefined`);
    return { result: value as R };
  }
  if (keys[0] === 'error') {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${where}: the run's error is not a non-empty string`);
    }
    return { error: value };
  }
  throw new Error(`${where}: the run returned key ${String(keys[0])}, not result or error`);
}

/**
 * The sweep driver (docs/analytics.md "Parameter sweep", Variants and Evaluation): every variant
 * validated by the caller's `validate` (a failing one is kept with its error and never run), every
 * valid one run by the caller's `evaluate`, in variant order. A run returning `{ error }` is that
 * variant's failure: kept with its error and its strategy as validated, no result, and the later
 * variants still run. A malformed return throws; nothing is caught, so a throw from `validate` or
 * `evaluate` fails the whole sweep. No cost logic: filling costs is the caller's run.
 * `evaluate` gets a deep copy (`structuredClone`) of the validated strategy, so whatever the run
 * changes in it, nested fields included, the kept `strategy` stays as validated (a retest hashes
 * the same rules).
 */
export function refSweep<S, R>(
  strategy: unknown,
  grid: readonly RefSweepParameter[],
  validate: (s: unknown) => { ok: true; strategy: S } | { ok: false; error: string },
  evaluate: (s: S) => RefSweepRun<R>,
): RefSweepEntry<S, R>[] {
  return refSweepVariants(strategy, grid).map((v): RefSweepEntry<S, R> => {
    const checked = validate(v.strategy);
    if (!checked.ok) return { index: v.index, values: v.values, error: checked.error };
    const run = readRun<R>(evaluate(structuredClone(checked.strategy)), v.index);
    if ('error' in run) {
      return { index: v.index, values: v.values, strategy: checked.strategy, error: run.error };
    }
    return { index: v.index, values: v.values, strategy: checked.strategy, result: run.result };
  });
}

/** Grid points one step away in exactly one parameter: by parameter, previous before next. */
export function refNeighbors(sizes: readonly number[], index: readonly number[]): number[][] {
  const out: number[][] = [];
  for (let g = 0; g < sizes.length; g++) {
    for (const step of [-1, 1]) {
      const v = index[g]! + step;
      if (v < 0 || v >= sizes[g]!) continue;
      const n = [...index];
      n[g] = v;
      out.push(n);
    }
  }
  return out;
}

// ---- Crisis replays ----

export interface RefCrisisWindow {
  id: string;
  /** Peak close. */
  start: string;
  /** Trough close. */
  end: string;
  /** Where the dates come from (shown from the data). */
  source: string;
}

export interface RefReplay {
  maxDrawdown: number;
  return: number;
}

export interface RefCrisisResult {
  windows: (RefCrisisWindow & {
    strategy: RefStatistic<RefReplay>;
    benchmark: RefStatistic<RefReplay>;
    shallower: boolean | undefined;
  })[];
  covered: number;
  shallower: number;
}

function replay(list: readonly RefEquitySample[], w: RefCrisisWindow): RefStatistic<RefReplay> {
  const hasBefore = list.some((p) => p.date <= w.start);
  const hasAfter = list.some((p) => p.date >= w.end);
  if (!hasBefore || !hasAfter) return not('notCovered');
  let from = -1;
  let to = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i]!.date <= w.start) from = i;
    if (list[i]!.date <= w.end) to = i;
  }
  const series = list.slice(from, to + 1);
  if (series.some((p) => p.equity <= 0)) return not('equityNotPositive');
  let worst = 0;
  for (let i = 0; i < series.length; i++) {
    let peak = series[0]!.equity;
    for (let j = 1; j <= i; j++) peak = Math.max(peak, series[j]!.equity);
    worst = Math.min(worst, series[i]!.equity / peak - 1);
  }
  return yes({
    maxDrawdown: worst,
    return: series[series.length - 1]!.equity / series[0]!.equity - 1,
  });
}

/** Each crisis window replayed on the strategy and the benchmark. */
export function refCrisisReplays(input: {
  /** The strategy, in `currency`. */
  strategy: RefCurrencySeries;
  /** The benchmark, in `currency`. */
  benchmark: RefCurrencySeries;
  /** The one currency of both series (ISO 4217); required, another one throws. */
  currency: string;
  /** Required input data; there is no built-in list. */
  windows: readonly RefCrisisWindow[];
}): RefStatistic<RefCrisisResult> {
  refCheckCurrency(input.currency, 'crisis');
  for (const [what, s] of [
    ['strategy', input.strategy],
    ['benchmark', input.benchmark],
  ] as const) {
    if (s === null || typeof s !== 'object') {
      throw new Error(`reference crisis: ${what} must be { currency, equity }`);
    }
    refCheckSameCurrency(what, s.currency, input.currency);
    refCheckEquity(what, s.equity);
  }
  const windows = input.windows;
  if (!Array.isArray(windows)) throw new Error('reference crisis: windows are required');
  const ids = new Set<string>();
  for (const w of windows) {
    if (typeof w.id !== 'string' || w.id === '' || ids.has(w.id)) {
      throw new Error(`reference crisis: window id ${JSON.stringify(w.id)} is empty or repeated`);
    }
    ids.add(w.id);
    if (!refIsRealDate(w.start) || !refIsRealDate(w.end) || !(w.start < w.end)) {
      throw new Error(`reference crisis: window ${w.id} has no real start before its end`);
    }
    if (typeof w.source !== 'string') {
      throw new Error(`reference crisis: window ${w.id} has no source`);
    }
  }
  let covered = 0;
  let shallowerCount = 0;
  const out: RefCrisisResult['windows'] = [];
  for (const w of windows) {
    const s = replay(input.strategy.equity, w);
    const b = replay(input.benchmark.equity, w);
    let shallower: boolean | undefined;
    if (s.ok && b.ok) {
      covered++;
      shallower =
        s.value.maxDrawdown > b.value.maxDrawdown &&
        !refNearTie(s.value.maxDrawdown, b.value.maxDrawdown);
      if (shallower) shallowerCount++;
    }
    out.push({ ...w, strategy: s, benchmark: b, shallower });
  }
  // Nothing covered: no value, the first window's reason (its strategy's, else its
  // benchmark's), `notCovered` for an empty list.
  if (covered === 0) {
    if (out.length === 0) return not('notCovered');
    const w = out[0]!;
    if (!w.strategy.ok) return not(w.strategy.reason);
    if (!w.benchmark.ok) return not(w.benchmark.reason);
  }
  return yes({ windows: out, covered, shallower: shallowerCount });
}

// ---- Monte Carlo goal projection ----

/** One date of the run's output. */
export interface RefProjectionSample {
  date: string;
  equity: number;
  /** Weights held at the date's close (as in "Metrics"). */
  weights?: Record<string, number>;
  /** The decision made at the date's close: target shares by ticker. */
  decision?: Record<string, number>;
}

/** The same tickers with the same shares (`===`), or absent on both. */
function sameShares(
  a: Record<string, number> | undefined,
  b: Record<string, number> | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export interface RefProjectionInput {
  /** Every series by name: its ISO 4217 currency and raw bars, all ending on the same date h. */
  history: Record<string, { currency: string; bars: readonly RefBar[] }>;
  /**
   * For each other currency a series is in, the name of its FX series in `history` (itself in
   * `currency`; bars with divCash 0, splitFactor 1, closeIsSplitAdjusted true).
   */
  fx?: Record<string, string>;
  /** The simulated sessions after h, strictly ascending; the last is the goal date. */
  future: readonly string[];
  /**
   * The caller's run: equity on h and every future session, optionally weights and decisions.
   * `sampled[i]` is the past day drawn for future session i; `rateValues[name][i]` is
   * `rates[name]` read for `sampled[i]`, the only place the run takes a future rate from.
   */
  run: (
    bars: Record<string, RefBar[]>,
    sampled: readonly string[],
    rateValues: Readonly<Record<string, readonly number[]>>,
  ) => readonly RefProjectionSample[];
  /** Required ({} when none): each interest rate the run reads, as known before a date. */
  rates: Record<string, (date: string) => number | undefined>;
  /** From the caller: is the run after tax? Repeated in the result. */
  afterTax: boolean;
  initial: number;
  monthly: number;
  goal: number;
  currency: string;
  paths?: number;
  meanBlock?: number;
  seed: number;
  sampleFrom?: string;
}

export interface RefProjection {
  reached: number;
  paths: number;
  probability: number;
  /** Wilson score interval at 95%. */
  low: number;
  high: number;
  /** End values at the 5th .. 95th percentiles (nearest rank). */
  endValues: { p5: number; p25: number; p50: number; p75: number; p95: number };
  sampleDays: number;
  sampleStart: string;
  sampleEnd: string;
  meanBlock: number;
  seed: number;
  currency: string;
  afterTax: boolean;
}

export const REF_WILSON_Z = 1.959963984540054;

/** Wilson score interval at 95% for `reached` of `P`, clamped to [0, 1]. */
export function refWilson(reached: number, P: number): { low: number; high: number } {
  const z = REF_WILSON_Z;
  const p = reached / P;
  const center = (p + (z * z) / (2 * P)) / (1 + (z * z) / P);
  const half = (z / (1 + (z * z) / P)) * Math.sqrt((p * (1 - p)) / P + (z * z) / (4 * P * P));
  // Exact at the ends: low = 0 when none reached, high = 1 when all did (not left to rounding).
  return {
    low: reached === 0 ? 0 : Math.max(0, center - half),
    high: reached === P ? 1 : Math.min(1, center + half),
  };
}

interface Relative {
  c: number;
  o: number | undefined;
  hi: number | undefined;
  lo: number | undefined;
  y: number;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function checkProjection(input: RefProjectionInput): string {
  refCheckCurrency(input.currency, 'projection');
  if (input.history === null || typeof input.history !== 'object') {
    throw new Error('reference projection: history');
  }
  const ids = Object.keys(input.history);
  if (ids.length === 0) throw new Error('reference projection: no history series');
  let h: string | undefined;
  for (const id of ids) {
    const series = input.history[id];
    if (series === null || typeof series !== 'object' || !Array.isArray(series.bars)) {
      throw new Error(`reference projection: ${id} must be { currency, bars }`);
    }
    refCheckCurrency(series.currency, `projection series ${id}`);
    const bars = series.bars;
    if (bars.length === 0) throw new Error(`reference projection: ${id} has no bar`);
    bars.forEach((bar, i) => {
      if (!refIsRealDate(bar.date)) throw new Error(`reference projection: ${id}[${i}] date`);
      if (i > 0 && !(bars[i - 1]!.date < bar.date)) {
        throw new Error(`reference projection: ${id} dates are not strictly ascending`);
      }
      if (!finite(bar.close) || bar.close <= 0) {
        throw new Error(`reference projection: ${id} close on ${bar.date} is not positive`);
      }
      if (!finite(bar.splitFactor) || bar.splitFactor <= 0) {
        throw new Error(`reference projection: ${id} split factor on ${bar.date} is not positive`);
      }
      if (!finite(bar.divCash) || bar.divCash < 0) {
        throw new Error(`reference projection: ${id} dividend on ${bar.date} is not finite >= 0`);
      }
      for (const f of [bar.open, bar.high, bar.low]) {
        if (f !== undefined && !finite(f)) {
          throw new Error(
            `reference projection: ${id} open, high or low on ${bar.date} not finite`,
          );
        }
      }
      if (typeof bar.closeIsSplitAdjusted !== 'boolean') {
        throw new Error(`reference projection: ${id} closeIsSplitAdjusted is not a boolean`);
      }
    });
    const end = bars[bars.length - 1]!.date;
    if (h === undefined) h = end;
    else if (end !== h) throw new Error('reference projection: series end on different dates');
  }
  if (input.future.length === 0) throw new Error('reference projection: no future session');
  input.future.forEach((d, i) => {
    const before = i === 0 ? h! : input.future[i - 1]!;
    if (!refIsRealDate(d) || !(before < d)) {
      throw new Error(`reference projection: future dates are not real and ascending after h`);
    }
  });
  if (!finite(input.initial) || input.initial < 0) throw new Error('reference projection: initial');
  if (!finite(input.monthly) || input.monthly < 0) throw new Error('reference projection: monthly');
  if (!finite(input.goal) || input.goal <= 0) throw new Error('reference projection: goal');
  const paths = input.paths ?? 10000;
  if (!Number.isInteger(paths) || paths < 1 || paths > 4294967296) {
    throw new Error('reference projection: paths');
  }
  const meanBlock = input.meanBlock ?? REF_DEFAULT_MEAN_BLOCK;
  if (!finite(meanBlock) || meanBlock < 1) throw new Error('reference projection: meanBlock');
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 4294967295) {
    throw new Error('reference projection: seed is not an integer in 0 .. 2^32 - 1');
  }
  if (input.sampleFrom !== undefined && !refIsRealDate(input.sampleFrom)) {
    throw new Error('reference projection: sampleFrom is not a real date');
  }
  if (input.afterTax !== true && input.afterTax !== false) {
    throw new Error('reference projection: afterTax must be given');
  }
  if (input.rates === undefined || input.rates === null || typeof input.rates !== 'object') {
    throw new Error('reference projection: rates');
  }
  for (const k of Object.keys(input.rates)) {
    if (typeof input.rates[k] !== 'function') throw new Error(`reference projection: rate ${k}`);
  }
  // FX: every series in the base currency or with an FX series named for its currency; each
  // named FX series in history, in the base currency, for one currency only, and every bar a
  // rate (no dividend, no split, close split-adjusted).
  const fx = input.fx === undefined ? {} : input.fx;
  if (fx === null || typeof fx !== 'object') throw new Error('reference projection: fx');
  const named: string[] = [];
  for (const code of Object.keys(fx)) {
    refCheckCurrency(code, 'projection fx key');
    if (code === input.currency) throw new Error('reference projection: fx key is the base');
    const id = fx[code];
    if (typeof id !== 'string' || !ids.includes(id)) {
      throw new Error(`reference projection: fx series for ${code} is not in history`);
    }
    if (named.includes(id)) throw new Error(`reference projection: fx series ${id} named twice`);
    named.push(id);
    if (input.history[id]!.currency !== input.currency) {
      throw new Error(`reference projection: fx series ${id} is not in the base currency`);
    }
    for (const bar of input.history[id]!.bars) {
      if (bar.divCash !== 0) throw new Error(`reference projection: fx ${id} dividend`);
      if (bar.splitFactor !== 1) throw new Error(`reference projection: fx ${id} split`);
      if (bar.closeIsSplitAdjusted !== true) {
        throw new Error(`reference projection: fx ${id} close not split-adjusted`);
      }
    }
  }
  for (const id of ids) {
    const c = input.history[id]!.currency;
    if (c !== input.currency && !Object.keys(fx).includes(c)) {
      throw new Error(`reference projection: ${id} is in ${c} with no fx series`);
    }
  }
  return h!;
}

/** The probability of reaching `goal` by the last future session, from bootstrapped paths. */
export function refGoalProjection(input: RefProjectionInput): RefStatistic<RefProjection> {
  const h = checkProjection(input);
  const paths = input.paths ?? 10000;
  const meanBlock = input.meanBlock ?? REF_DEFAULT_MEAN_BLOCK;
  const ids = Object.keys(input.history);

  // Sample days: common dates d >= sampleFrom whose every series' previous bar is dated the
  // previous common date.
  const sets = ids.map((id) => new Set(input.history[id]!.bars.map((b) => b.date)));
  const common = input.history[ids[0]!]!.bars.map((b) => b.date).filter((d) =>
    sets.every((s) => s.has(d)),
  );
  const sampleDates: string[] = [];
  const relatives: Record<string, Relative>[] = [];
  for (let k = 1; k < common.length; k++) {
    const d = common[k]!;
    if (input.sampleFrom !== undefined && d < input.sampleFrom) continue;
    const day: Record<string, Relative> = {};
    let whole = true;
    for (const id of ids) {
      const bars = input.history[id]!.bars;
      const at = bars.findIndex((b) => b.date === d);
      if (at < 1 || bars[at - 1]!.date !== common[k - 1]) {
        whole = false;
        break;
      }
      const bar = bars[at]!;
      const p = bars[at - 1]!;
      const f = bar.closeIsSplitAdjusted ? 1 : bar.splitFactor;
      day[id] = {
        c: (bar.close * f) / p.close,
        o: bar.open === undefined ? undefined : (bar.open * f) / p.close,
        hi: bar.high === undefined ? undefined : (bar.high * f) / p.close,
        lo: bar.low === undefined ? undefined : (bar.low * f) / p.close,
        y: (bar.divCash * f) / p.close,
      };
    }
    if (!whole) continue;
    sampleDates.push(d);
    relatives.push(day);
  }
  const L = input.future.length;
  // At least a year and at least the horizon.
  if (sampleDates.length < Math.max(252, L)) return not('tooShort');
  // Every rate the run reads must be known on every sample day, whatever the seed draws.
  const known: Record<string, number[]> = {};
  for (const k of Object.keys(input.rates)) {
    known[k] = [];
    for (const d of sampleDates) {
      const r = input.rates[k]!(d);
      if (!finite(r)) return not('cashRateMissing');
      known[k]!.push(r);
    }
  }

  const ends: number[] = [];
  let reached = 0;
  let pastOfPath0: RefProjectionSample[] = [];
  let notPositiveAtH = false;
  for (let path = 0; path < paths; path++) {
    const rng = new RefRandom(input.seed, path);
    const draws = refStationaryBootstrap(rng, sampleDates.length, L, meanBlock);
    const bars: Record<string, RefBar[]> = {};
    for (const id of ids) {
      const real = input.history[id]!.bars;
      const list: RefBar[] = real.map((b) => ({ ...b }));
      const adjusted = real[real.length - 1]!.closeIsSplitAdjusted;
      let P = real[real.length - 1]!.close;
      for (let i = 0; i < L; i++) {
        const r = relatives[draws[i]!]![id]!;
        const bar: RefBar = {
          date: input.future[i]!,
          close: r.c * P,
          divCash: r.y * P,
          splitFactor: 1,
          closeIsSplitAdjusted: adjusted,
        };
        if (r.o !== undefined) bar.open = r.o * P;
        if (r.hi !== undefined) bar.high = r.hi * P;
        if (r.lo !== undefined) bar.low = r.lo * P;
        list.push(bar);
        P = bar.close;
      }
      bars[id] = list;
    }

    const rateValues: Record<string, number[]> = {};
    for (const k of Object.keys(known)) {
      rateValues[k] = [];
      for (let i = 0; i < L; i++) rateValues[k]!.push(known[k]![draws[i]!]!);
    }
    const out = input.run(
      bars,
      draws.map((i) => sampleDates[i]!),
      rateValues,
    );
    // Look-ahead guard: the output up to h (the real history), its dates, equities, weights and
    // decisions, is path 0's on every path.
    const past = out.filter((x) => x.date <= h);
    if (path === 0) pastOfPath0 = past;
    else {
      const same =
        past.length === pastOfPath0.length &&
        past.every((x, i) => {
          const y = pastOfPath0[i]!;
          return (
            x.date === y.date &&
            x.equity === y.equity &&
            sameShares(x.weights, y.weights) &&
            sameShares(x.decision, y.decision)
          );
        });
      if (!same) {
        throw new Error(
          `reference projection: the run's output up to ${h} differs on path ${path} (look-ahead)`,
        );
      }
    }
    const equityOn = new Map<string, number>();
    for (const s of out) equityOn.set(s.date, s.equity);
    const sessions = [h, ...input.future];
    const e: number[] = [];
    for (const d of sessions) {
      const v = equityOn.get(d);
      if (v === undefined) throw new Error(`reference projection: the run has no equity on ${d}`);
      if (!finite(v)) throw new Error(`reference projection: the run's equity on ${d} not finite`);
      e.push(v);
    }
    // The equity at h is the same on every path (the guard above); its no-value reason waits
    // until every path ran, so a caller error on a later path still throws first.
    if (e[0]! <= 0) {
      notPositiveAtH = true;
      continue;
    }

    let W = input.initial;
    let lost = false;
    for (let i = 1; i < sessions.length; i++) {
      if (lost) continue;
      if (e[i]! <= 0) {
        lost = true;
        W = 0;
        continue;
      }
      const C = sessions[i]!.slice(0, 7) !== sessions[i - 1]!.slice(0, 7) ? input.monthly : 0;
      W = (W * e[i]!) / e[i - 1]! + C;
    }
    if (lost) W = 0;
    ends.push(W);
    if (!lost && W >= input.goal) reached++;
  }

  if (notPositiveAtH) return not('equityNotPositive');
  const sorted = [...ends].sort((a, b) => a - b);
  const nearestRank = (q: number) => sorted[Math.floor((q * paths + 99) / 100) - 1]!;
  const { low, high } = refWilson(reached, paths);
  return yes({
    reached,
    paths,
    probability: reached / paths,
    low,
    high,
    endValues: {
      p5: nearestRank(5),
      p25: nearestRank(25),
      p50: nearestRank(50),
      p75: nearestRank(75),
      p95: nearestRank(95),
    },
    sampleDays: sampleDates.length,
    sampleStart: sampleDates[0]!,
    sampleEnd: sampleDates[sampleDates.length - 1]!,
    meanBlock,
    seed: input.seed,
    currency: input.currency,
    afterTax: input.afterTax,
  });
}
