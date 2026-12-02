// Overfitting statistics (requirements 09 "Overfitting statistics"; docs/analytics.md
// "Statistics": "Trials", "Effective number of independent trials", "Deflated Sharpe ratio",
// "Probability of backtest overfitting"). float64 analytics. A doubtful input gives no value
// with a reason; a trial is never dropped (dropping a tried variant understates the selection).
// A cash-only trial (every excess return within DISPERSION_FLOOR of 0) is kept with Sharpe 0 and
// correlation 0 with every other trial (docs/analytics.md "Trials"; robustness score D5 gives it
// M = 0); counting it independent raises N, the conservative side. Data health (docs/analytics.md
// "Trials" "Data health", docs/robustness-score.md D8): red common dates are counted, never cut;
// more than 0.5% red gives no value (`dataHealth`).
import { HEALTH_STATUSES, type HealthStatus, type TradingDate } from '../domain';
import { isTradingDate } from '../time';
import { DISPERSION_FLOOR, type EquitySample, MIN_RETURNS, checkCurrency } from './metrics';
import { normalCdf, normalUpperQuantile } from './normal';
import {
  type Statistic,
  type UnknownEquity,
  nearTie,
  noEquity,
  noHealth,
  noValue,
  ok,
} from './statistic';

/** A series of equity in one currency (ISO 4217, three capital letters). */
export interface CurrencySeries {
  currency: string;
  /** Equity per session, dates strictly ascending, finite. */
  equity: readonly EquitySample[];
}

/** The cash's simple return in one currency over the session ending at the date's close. */
export interface CashReturn {
  currency: string;
  /** Undefined when unknown (never 0, never a guess). */
  at: (date: TradingDate) => number | undefined;
}

/** A trial's equity at one session ("Trials"). */
export interface TrialPoint {
  date: TradingDate;
  /** Finite, or null when unknown ("Metrics" "Unknown equity"); then `unknown` is required. */
  equity: number | null;
  unknown?: UnknownEquity;
  /** The session's D8 grade ("Trials" "Data health"); absent counts as red, never a throw. */
  health?: HealthStatus;
}

/** A trial's equity per session in one currency, dates strictly ascending. */
export interface TrialSeries {
  currency: string;
  equity: readonly TrialPoint[];
}

/**
 * The cash's simple return in `currency` over each step ending on a common date ("Metrics"),
 * undefined when unknown; `rate` and `health` pair as "Trials" "Data health" states: `CASH_USD`
 * grades each common date `a_i` (`i >= 1`) by the worst of the values `at(a_i)` compounds;
 * `CASH_BASE` (an admin setting until stage D, C111) is not graded.
 */
export type TrialCashReturn =
  | {
      currency: 'USD';
      at: (date: TradingDate) => number | undefined;
      rate: 'CASH_USD';
      health: (date: TradingDate) => HealthStatus;
    }
  | {
      currency: string;
      at: (date: TradingDate) => number | undefined;
      rate: 'CASH_BASE';
      health: 'notGraded';
    };

export interface TrialsInput {
  /**
   * ISO 4217 code (three capital letters) of the inputs and the result. Every trial and the cash
   * return must be in it: missing, malformed or another currency throws (docs/analytics.md
   * "Trials"; pillar 1: amounts in different currencies are never compared). The caller converts
   * each trial first, each session with the FX known before its open (asOf, C48).
   */
  currency: string;
  /** Every variant tried, each its equity per session in its currency. */
  trials: readonly TrialSeries[];
  cashReturn: TrialCashReturn;
}

/** Yellow and red common dates counted ("Trials" "Data health"), shown with every result. */
type DayCounts = { yellowDays: number; redDays: number };

export interface AlignedTrials {
  /** The common dates the returns end on (`a_1 .. a_k`). */
  dates: TradingDate[];
  /** Per trial, its daily excess returns on the common dates (`T` each). */
  excess: number[][];
  /** The first and the last common date (`a_0`, `a_k`). */
  firstDate: TradingDate;
  lastDate: TradingDate;
  /** Over `a_0 .. a_k`. */
  yellowDays: number;
  redDays: number;
}

/** The common dates a result covers, shown with it ("Trials": a shorter trial shortens them). */
export interface DateSpan {
  firstDate: TradingDate;
  lastDate: TradingDate;
}

/**
 * Refuses a series or a cash return whose currency is malformed or not `expected` (a caller
 * error: the caller converts to one currency first; docs/analytics.md "Trials").
 */
export function checkSameCurrency(currency: unknown, expected: string, what: string, name: string) {
  checkCurrency(currency, `${name}: ${what}`);
  if (currency !== expected) {
    throw new Error(`${name}: ${what} is in ${String(currency)}, not ${expected}.`);
  }
}

/** Refuses a cash return that is not `{ currency, at }` in `expected` (a caller error). */
export function checkCashReturn(cash: unknown, expected: string, name: string): void {
  if (typeof cash !== 'object' || cash === null) {
    throw new Error(`${name}: cashReturn is required ({ currency, at }).`);
  }
  const c = cash as { currency?: unknown; at?: unknown };
  checkSameCurrency(c.currency, expected, 'cashReturn', name);
  if (typeof c.at !== 'function') throw new Error(`${name}: cashReturn.at is not a function.`);
}

/**
 * Refuses a trials cash return that is not `{ currency, at, rate, health }` in `expected`, paired
 * as `TrialCashReturn` (a caller error, "Trials" "Data health").
 */
export function checkTrialCashReturn(cash: unknown, expected: string, name: string): void {
  checkCashReturn(cash, expected, name);
  const c = cash as { currency: string; rate?: unknown; health?: unknown };
  const usd = c.rate === 'CASH_USD' && c.currency === 'USD' && typeof c.health === 'function';
  const base = c.rate === 'CASH_BASE' && c.currency !== 'USD' && c.health === 'notGraded';
  if (!usd && !base) {
    throw new Error(
      `${name}: cashReturn rate ${String(c.rate)} does not pair with ${c.currency} and its health (CASH_USD: USD, a grade function; CASH_BASE: another currency, 'notGraded').`,
    );
  }
}

const GRADES: readonly unknown[] = HEALTH_STATUSES;
const RANK: Record<HealthStatus, number> = { green: 0, yellow: 1, red: 2 };
const worse = (a: HealthStatus, b: HealthStatus) => (RANK[b] > RANK[a] ? b : a);
const real = (d: unknown) => typeof d === 'string' && isTradingDate(d);

/** A malformed trial series throws ("Caller errors": Q2 of the data-health plan). */
function checkTrialSeries(series: readonly TrialPoint[], name: string): void {
  if (!Array.isArray(series)) throw new Error(`Trials: ${name}: equity is a list.`);
  series.forEach((p, i) => {
    if (typeof p !== 'object' || p === null) throw new Error(`Trials: ${name}: a point is null.`);
    if (!real(p.date)) {
      throw new Error(`Trials: ${name}: ${String(p.date)} is not a YYYY-MM-DD date.`);
    }
    if (i > 0 && p.date <= series[i - 1]!.date) {
      throw new Error(`Trials: ${name}: dates are not strictly ascending at ${p.date}.`);
    }
    const at = `Trials: ${name} on ${p.date}`;
    if (p.equity === null) {
      const u: { date?: unknown; reason?: unknown } | undefined = p.unknown;
      if (typeof u !== 'object' || u === null || !real(u.date)) {
        throw new Error(`${at}: unknown equity needs unknown { date (YYYY-MM-DD), reason }.`);
      }
      if (typeof u.reason !== 'string' || u.reason.length === 0) {
        throw new Error(`${at}: unknown.reason is not a non-empty text.`);
      }
    } else if (typeof p.equity !== 'number' || !Number.isFinite(p.equity)) {
      throw new Error(`${at}: equity is not a finite number or null.`);
    } else if (p.unknown !== undefined) {
      throw new Error(`${at}: a known equity carries no unknown.`);
    }
    if (p.health !== undefined && !GRADES.includes(p.health)) {
      throw new Error(`${at}: health ${String(p.health)} is not green, yellow or red.`);
    }
  });
}

/** A trials input past its caller errors, with the cash return and grades read once. */
interface Prepared {
  /** Per trial, its points by date. */
  trials: readonly Map<TradingDate, TrialPoint>[];
  points: readonly (readonly TrialPoint[])[];
  /** The common dates `a_0 .. a_k`, ascending. */
  common: TradingDate[];
  /** Per common date, the worst point grade (absent: red). */
  pointGrade: HealthStatus[];
  /** Per common date, the cash grade (`CASH_USD`, `i >= 1`, `at(a_i)` known), else undefined. */
  cashGrade: (HealthStatus | undefined)[];
  /** `at(a_i)` for `i = 1 .. k` (index `i - 1`), as read. */
  cash: unknown[];
}

/**
 * Every caller error of a trials input, before any no-value reason ("Caller errors"): the common
 * dates are computed and `at` and the cash grade read here for every `a_i` (`i >= 1`), the grade
 * only where `at(a_i)` is known (Q1), so a bad grade throws first.
 */
function prepare(input: TrialsInput): Prepared {
  checkCurrency(input.currency, 'Trials');
  if (!Array.isArray(input.trials)) throw new Error('Trials: trials is a list.');
  input.trials.forEach((t, j) => {
    if (typeof t !== 'object' || t === null)
      throw new Error(`Trials: trial ${j} is not { currency, equity }.`);
    checkSameCurrency(t.currency, input.currency, `trial ${j}`, 'Trials');
    checkTrialSeries(t.equity, `trial ${j}`);
  });
  const c = input.cashReturn;
  checkTrialCashReturn(c, input.currency, 'Trials');
  const points: readonly (readonly TrialPoint[])[] = input.trials.map((t) => t.equity);
  const count = new Map<TradingDate, number>();
  for (const t of points) for (const p of t) count.set(p.date, (count.get(p.date) ?? 0) + 1);
  const common = [...count]
    .filter(([, n]) => n === points.length)
    .map(([d]) => d)
    .sort();
  const cash: unknown[] = common.slice(1).map((d) => c.at(d));
  const cashGrade = common.map((d, i) => {
    const r = cash[i - 1];
    if (i === 0 || c.rate !== 'CASH_USD' || typeof r !== 'number' || !Number.isFinite(r)) {
      return undefined;
    }
    const g: unknown = c.health(d);
    if (!GRADES.includes(g)) {
      throw new Error(`Trials: cashReturn.health(${d}) is ${String(g)}, not green, yellow or red.`);
    }
    return g as HealthStatus;
  });
  const trials = points.map((t) => new Map(t.map((q) => [q.date, q])));
  const pointGrade = common.map((d) =>
    trials.reduce<HealthStatus>((g, m) => worse(g, m.get(d)!.health ?? 'red'), 'green'),
  );
  return { trials, points, common, pointGrade, cashGrade, cash };
}

/** The grade of `a_i`: its points, and its cash grade when `i > from` (D8 per common date). */
const gradeOf = (p: Prepared, i: number, from: number): HealthStatus => {
  const c = i > from ? p.cashGrade[i] : undefined;
  return c === undefined ? p.pointGrade[i]! : worse(p.pointGrade[i]!, c);
};

/**
 * Yellow and red dates over `a_from .. a_k`, the cash grade from `a_(from + 1)` on (for PBO the
 * step ending on `a_(rowsDropped)` is dropped); `failed` when `200 x redDays` is greater than the
 * dates counted (more than 0.5%, D8, R8).
 */
function countDays(p: Prepared, from: number): DayCounts & { failed: boolean } {
  let yellowDays = 0;
  let redDays = 0;
  for (let i = from; i < p.common.length; i++) {
    const g = gradeOf(p, i, from);
    if (g === 'red') redDays++;
    else if (g === 'yellow') yellowDays++;
  }
  return { yellowDays, redDays, failed: 200 * redDays > p.common.length - from };
}

/** The common dates `a_0 .. a_k` (as `overfitting` computes them) and each one's grade. */
export function commonDateHealth(input: TrialsInput): {
  dates: TradingDate[];
  grades: HealthStatus[];
} {
  const p = prepare(input);
  return { dates: p.common, grades: p.common.map((_, i) => gradeOf(p, i, 0)) };
}

const mean = (x: readonly number[]) => {
  let s = 0;
  for (const v of x) s += v;
  return s / x.length;
};
const sampleSd = (x: readonly number[]) => {
  const m = mean(x);
  let s = 0;
  for (const v of x) s += (v - m) ** 2;
  return Math.sqrt(s / (x.length - 1));
};

/**
 * Cash only: every excess return within DISPERSION_FLOOR of 0 (and at least one return: a trial
 * with none is not known to be cash only).
 */
export function isCashOnly(x: readonly number[]): boolean {
  return x.length > 0 && x.every((v) => Math.abs(v) <= DISPERSION_FLOOR);
}

/**
 * No spread to divide by: fewer than 2 returns or a sample sd at or below DISPERSION_FLOOR, unless
 * cash only (robustness score D5: otherwise a spread at or below the floor is insufficient data).
 */
const noSpread = (x: readonly number[]) =>
  !isCashOnly(x) && !(x.length >= 2 && sampleSd(x) > DISPERSION_FLOOR);

/** The reasons every result from trials shares, in order, through `tooShort` ("Trials"). */
function sharedReason(p: Prepared): Statistic<never> | undefined {
  const { trials, points, common } = p;
  if (trials.length === 0) return noValue('tooFewTrials');
  // The first unknown point on a common date: the earliest date, then the lowest trial index
  // ("Data health inputs", a choice), its own `unknown` passed through.
  for (const d of common) {
    for (const m of trials) {
      const q = m.get(d)!;
      if (q.equity === null) return noEquity(q.unknown!);
    }
  }
  // `null <= 0` is true in JavaScript: an unknown point is never "not positive", and one before or
  // after the common dates is only cut.
  if (points.some((t) => t.some((q) => q.equity !== null && q.equity <= 0))) {
    return noValue('equityNotPositive');
  }
  // A trial's own date strictly between two consecutive common dates: its return over that step
  // spans two of its sessions and another trial's one, so the rows would not compare.
  if (common.length >= 2) {
    const first = common[0]!;
    const last = common.at(-1)!;
    const shared = new Set(common);
    for (const t of points) {
      if (t.some((q) => q.date > first && q.date < last && !shared.has(q.date))) {
        return noValue('datesDiffer');
      }
    }
  }
  if (common.length - 1 < MIN_RETURNS) return noValue('tooShort');
  return undefined;
}

/** The reasons after `dataHealth` (`cashRateMissing`, `noDispersion`; every common date), else the rows. */
function excessRows(p: Prepared): Statistic<number[][]> {
  const { trials, common } = p;
  const cash: number[] = [];
  for (const c of p.cash) {
    if (typeof c !== 'number' || !Number.isFinite(c)) return noValue('cashRateMissing');
    cash.push(c);
  }
  const excess = trials.map((at) => {
    const e = (i: number) => at.get(common[i]!)!.equity as number;
    const x: number[] = [];
    for (let i = 1; i < common.length; i++) x.push(e(i) / e(i - 1) - 1 - cash[i - 1]!);
    return x;
  });
  if (excess.some(noSpread)) return noValue('noDispersion');
  return ok(excess);
}

/** Every trial's daily excess returns over the dates all trials have ("Trials"). */
export function alignTrials(input: TrialsInput): Statistic<AlignedTrials> {
  const p = prepare(input);
  const early = sharedReason(p);
  if (early) return early;
  const days = countDays(p, 0);
  if (days.failed) return noHealth(days);
  const rows = excessRows(p);
  if (!rows.ok) return rows;
  const { common } = p;
  return ok({
    dates: common.slice(1),
    excess: rows.value,
    firstDate: common[0]!,
    lastDate: common.at(-1)!,
    yellowDays: days.yellowDays,
    redDays: days.redDays,
  });
}

/** Refuses a malformed returns matrix (a caller error, not a data state). */
function checkMatrix(excess: readonly (readonly number[])[]): void {
  const T = excess[0]?.length ?? 0;
  for (const x of excess) {
    if (x.length !== T) throw new Error('Trials: every trial has the same number of returns.');
    if (x.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new Error('Trials: a return is not a finite number.');
    }
  }
}

/** Daily Sharpe ratio (not annualized): mean / sample sd; 0 for a cash-only trial. */
export function dailySharpe(x: readonly number[]): number {
  return isCashOnly(x) ? 0 : mean(x) / sampleSd(x);
}

export interface EffectiveTrials {
  /** N, real, 1 <= N <= M. */
  effective: number;
  /** M, the trials tried. */
  trials: number;
  /** The average pairwise correlation clamped to [0, 1]; undefined for one trial. */
  averageCorrelation: number | undefined;
  returns: number;
  /** Fewer rows than pairs (T < M (M - 1) / 2): N = M, shown with the result. */
  fewRows: boolean;
}

/**
 * Effective number of independent trials, N = rho + (1 - rho) M, rho the average pairwise
 * Pearson correlation of the trials' returns, clamped to [0, 1]. A common approximation under a
 * constant average correlation (Bailey and López de Prado 2014, "The Deflated Sharpe Ratio",
 * Appendix A.3, Eq. (9); C42; docs/analytics.md "Effective number of independent trials"). No
 * trial: `tooFewTrials`; a trial without swings (its correlation undefined): `noDispersion`,
 * except a cash-only trial (correlation 0 with every other trial). With fewer rows than pairs
 * (T < M (M - 1) / 2) the average correlation is poorly estimated (the paper: "Estimating an
 * average correlation is then pointless"), so N = M there, with `fewRows`.
 */
export function effectiveTrials(
  excess: readonly (readonly number[])[],
): Statistic<EffectiveTrials> {
  checkMatrix(excess);
  const M = excess.length;
  if (M === 0) return noValue('tooFewTrials');
  if (excess.some(noSpread)) return noValue('noDispersion');
  const T = excess[0]!.length;
  if (M === 1) {
    return ok({
      effective: 1,
      trials: 1,
      averageCorrelation: undefined,
      returns: T,
      fewRows: false,
    });
  }
  const cash = excess.map(isCashOnly);
  const centered = excess.map((x) => {
    const m = mean(x);
    return x.map((v) => v - m);
  });
  const norms = centered.map((d) => Math.sqrt(d.reduce((s, v) => s + v * v, 0)));
  let sum = 0;
  let pairs = 0;
  for (let j = 0; j < M; j++) {
    for (let l = j + 1; l < M; l++) {
      pairs++;
      // A pair with a cash-only trial counts 0 ("Trials").
      if (cash[j] || cash[l]) continue;
      let cov = 0;
      const a = centered[j]!;
      const b = centered[l]!;
      for (let i = 0; i < T; i++) cov += a[i]! * b[i]!;
      sum += Math.min(1, Math.max(-1, cov / (norms[j]! * norms[l]!)));
    }
  }
  const rho = Math.min(1, Math.max(0, sum / pairs));
  const fewRows = T < (M * (M - 1)) / 2;
  return ok({
    effective: fewRows ? M : rho + (1 - rho) * M,
    trials: M,
    averageCorrelation: rho,
    returns: T,
    fewRows,
  });
}

/** Euler-Mascheroni constant. */
export const EULER_GAMMA = 0.5772156649015329;

/**
 * Expected maximum daily Sharpe of N independent trials without skill (Bailey and Lopez de Prado
 * 2014): sqrt(V) x ((1 - gamma) PhiInv(1 - 1/N) + gamma PhiInv(1 - 1/(N e))), 0 for N = 1, and
 * floored at 0 (the approximation turns negative for N just above 1; the true maximum is >= 0).
 */
export function expectedMaxSharpe(trialSharpeVariance: number, effective: number): number {
  if (!Number.isFinite(effective) || effective < 1) {
    throw new Error('expectedMaxSharpe: the effective number of trials is >= 1.');
  }
  if (!Number.isFinite(trialSharpeVariance) || trialSharpeVariance < 0) {
    throw new Error('expectedMaxSharpe: the variance of the trial Sharpes is >= 0.');
  }
  if (effective === 1) return 0;
  const z =
    (1 - EULER_GAMMA) * normalUpperQuantile(1 / effective) +
    EULER_GAMMA * normalUpperQuantile(1 / (effective * Math.E));
  return Math.max(0, Math.sqrt(trialSharpeVariance) * z);
}

export interface DeflatedSharpeMoments {
  /** The selected trial's daily Sharpe. */
  sharpe: number;
  /** Its number of returns T. */
  returns: number;
  /** Skewness g3 and kurtosis g4 (not excess; 3 for a normal distribution). */
  skewness: number;
  kurtosis: number;
  /** Sample variance of all trials' daily Sharpes (unused when N = 1). */
  trialSharpeVariance: number;
  /** N, the effective number of independent trials. */
  effectiveTrials: number;
}

export interface DeflatedSharpe {
  /** The probability that the true Sharpe is above the expected maximum of N unskilled trials. */
  probability: number;
  /** Daily Sharpe of the selected trial. */
  sharpe: number;
  /** SR0, the expected maximum daily Sharpe of N trials without skill. */
  expectedMaxSharpe: number;
  skewness: number;
  kurtosis: number;
  returns: number;
  effectiveTrials: number;
}

/** The deflated Sharpe ratio from the selected trial's moments (the paper's formula). */
export function deflatedSharpeFromMoments(m: DeflatedSharpeMoments): Statistic<DeflatedSharpe> {
  for (const [k, v] of Object.entries(m)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`deflatedSharpe: ${k} is not a finite number.`);
    }
  }
  if (m.returns < 2) return noValue('tooShort');
  const sr0 = expectedMaxSharpe(m.trialSharpeVariance, m.effectiveTrials);
  const square = 1 - m.skewness * m.sharpe + ((m.kurtosis - 1) / 4) * m.sharpe * m.sharpe;
  if (!(square > DISPERSION_FLOOR)) return noValue('noDispersion');
  const z = ((m.sharpe - sr0) * Math.sqrt(m.returns - 1)) / Math.sqrt(square);
  return ok({
    probability: normalCdf(z),
    sharpe: m.sharpe,
    expectedMaxSharpe: sr0,
    skewness: m.skewness,
    kurtosis: m.kurtosis,
    returns: m.returns,
    effectiveTrials: m.effectiveTrials,
  });
}

/** Population skewness m3 / m2^1.5 and kurtosis m4 / m2^2 (central moments divided by T). */
export function moments(x: readonly number[]): { skewness: number; kurtosis: number } {
  const m = mean(x);
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of x) {
    const d = v - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= x.length;
  m3 /= x.length;
  m4 /= x.length;
  return { skewness: m3 / m2 ** 1.5, kurtosis: m4 / (m2 * m2) };
}

/** Sample variance (n - 1). */
const sampleVariance = (x: readonly number[]) => {
  const m = mean(x);
  let s = 0;
  for (const v of x) s += (v - m) ** 2;
  return s / (x.length - 1);
};

/**
 * The deflated Sharpe ratio of trial `selected` among the aligned trials (Bailey and Lopez de
 * Prado 2014), with N their effective number and V the sample variance of their daily Sharpes.
 * With cash-only trials (Sharpe 0), V is the larger of the variance with and without their zeros
 * (a larger V raises SR0, the conservative side; without them it needs 2 trials). A selected
 * cash-only trial has no DSR (`noDispersion`: its skewness and kurtosis are 0 / 0).
 */
export function deflatedSharpe(
  excess: readonly (readonly number[])[],
  selected: number,
): Statistic<DeflatedSharpe> {
  checkMatrix(excess);
  if (!Number.isInteger(selected) || selected < 0 || selected >= excess.length) {
    throw new Error(`deflatedSharpe: no trial ${selected}.`);
  }
  const x = excess[selected]!;
  if (x.length < MIN_RETURNS) return noValue('tooShort');
  if (excess.some(noSpread) || isCashOnly(x)) return noValue('noDispersion');
  const sharpes = excess.map(dailySharpe);
  const n = effectiveTrials(excess);
  if (!n.ok) return n;
  const effective = n.value.effective;
  const { skewness, kurtosis } = moments(x);
  let variance = 0;
  if (sharpes.length > 1) {
    variance = sampleVariance(sharpes);
    const others = sharpes.filter((_, j) => !isCashOnly(excess[j]!));
    if (others.length > 1) variance = Math.max(variance, sampleVariance(others));
  }
  return deflatedSharpeFromMoments({
    sharpe: sharpes[selected]!,
    returns: x.length,
    skewness,
    kurtosis,
    trialSharpeVariance: variance,
    effectiveTrials: effective,
  });
}

export interface BacktestOverfitting {
  /** Share of the splits where the in-sample best is at or below the out-of-sample median. */
  pbo: number;
  combinations: number;
  trials: number;
  partitions: number;
  rowsUsed: number;
  /** The oldest rows left over by the equal blocks. */
  rowsDropped: number;
}

/** The default number of partitions S (the paper's example). */
export const PBO_PARTITIONS = 16;

/** Every choice of k of 0 .. n-1, in lexicographic order. */
function* combinations(n: number, k: number): Generator<number[]> {
  const c = Array.from({ length: k }, (_, i) => i);
  for (;;) {
    yield c.slice();
    let i = k - 1;
    while (i >= 0 && c[i] === n - k + i) i--;
    if (i < 0) return;
    c[i]!++;
    for (let j = i + 1; j < k; j++) c[j] = c[j - 1]! + 1;
  }
}

/**
 * Probability of backtest overfitting by combinatorially symmetric cross-validation (Bailey,
 * Borwein, Lopez de Prado and Zhu 2017), metric the daily Sharpe from block sums, mid-ranks and
 * the near-tie rule for ties. A cash-only trial (over all its rows) has Sharpe 0 in every set,
 * and a trial whose returns are all within DISPERSION_FLOOR of 0 in one set has Sharpe 0 there.
 */
export function backtestOverfitting(
  excess: readonly (readonly number[])[],
  partitions = PBO_PARTITIONS,
): Statistic<BacktestOverfitting> {
  checkMatrix(excess);
  if (!Number.isInteger(partitions) || partitions < 2 || partitions % 2 !== 0) {
    throw new Error('backtestOverfitting: the partitions are an even integer >= 2.');
  }
  const M = excess.length;
  if (M < 2) return noValue('tooFewTrials');
  const S = partitions;
  const T = excess[0]!.length;
  const b = Math.floor(T / S);
  if ((S / 2) * b < MIN_RETURNS) return noValue('tooShort');
  const dropped = T - S * b;
  const cash = excess.map(isCashOnly);
  // s1[j][k], s2[j][k]: sums of trial j's returns and squares over block k, in row order;
  // still[j][k]: every return of the block within DISPERSION_FLOOR of 0 (cash only there).
  const s1: number[][] = [];
  const s2: number[][] = [];
  const still: boolean[][] = [];
  for (const x of excess) {
    const a: number[] = [];
    const q: number[] = [];
    const z: boolean[] = [];
    for (let k = 0; k < S; k++) {
      let sum = 0;
      let squares = 0;
      let flat = true;
      for (let i = dropped + k * b; i < dropped + (k + 1) * b; i++) {
        sum += x[i]!;
        squares += x[i]! * x[i]!;
        if (Math.abs(x[i]!) > DISPERSION_FLOOR) flat = false;
      }
      a.push(sum);
      q.push(squares);
      z.push(flat);
    }
    s1.push(a);
    s2.push(q);
    still.push(z);
  }
  // The floor scales with the returns' size: for a constant return the subtraction leaves only
  // rounding, growing with the rows (about m x 1e-16 of S2 / m: 4e-13 at m = 4,000), which a
  // fixed floor would read as a spread. 1e-9 leaves a wide margin; a real spread below about
  // 3e-5 of the mean return (a daily Sharpe above about 30,000) is lost, none is invented.
  const floor2 = DISPERSION_FLOOR * DISPERSION_FLOOR;
  /** Each trial's Sharpe over the blocks (ascending); undefined when any has no dispersion. */
  const sharpesOver = (blocks: readonly number[]): number[] | undefined => {
    const m = blocks.length * b;
    const out: number[] = [];
    for (let j = 0; j < M; j++) {
      // Cash only over all rows, or over every block of this set (cash only there): Sharpe 0,
      // before the variance floor (docs/analytics.md PBO step 2; D5 gives cash only M = 0, a
      // choice: no value would drop the PBO of every strategy in cash through half the blocks).
      if (cash[j] || blocks.every((k) => still[j]![k])) {
        out.push(0);
        continue;
      }
      let S1 = 0;
      let S2 = 0;
      for (const k of blocks) {
        S1 += s1[j]![k]!;
        S2 += s2[j]![k]!;
      }
      const variance = (S2 - (S1 * S1) / m) / (m - 1);
      if (!(variance > Math.max(floor2, (1e-9 * S2) / m))) return undefined;
      out.push(S1 / m / Math.sqrt(variance));
    }
    return out;
  };
  let total = 0;
  let overfit = 0;
  for (const chosen of combinations(S, S / 2)) {
    const rest: number[] = [];
    for (let k = 0, i = 0; k < S; k++) {
      if (chosen[i] === k) i++;
      else rest.push(k);
    }
    const inSample = sharpesOver(chosen);
    const outOfSample = sharpesOver(rest);
    if (!inSample || !outOfSample) return noValue('noDispersion');
    let best = inSample[0]!;
    for (const v of inSample) if (v > best) best = v;
    const star = inSample.findIndex((v) => nearTie(v, best));
    const v = outOfSample[star]!;
    let less = 0;
    let tied = 0;
    for (const w of outOfSample) {
      if (nearTie(w, v)) tied++;
      else if (w < v) less++;
    }
    const w = (less + (tied + 1) / 2) / (M + 1);
    if (Math.log(w / (1 - w)) <= 0) overfit++;
    total++;
  }
  return ok({
    pbo: overfit / total,
    combinations: total,
    trials: M,
    partitions: S,
    rowsUsed: S * b,
    rowsDropped: dropped,
  });
}

/**
 * Each value carries the common dates it covers (`firstDate`, `lastDate`) and its yellow and red
 * days over them ("Trials" "Data health"; PBO over the dates its rows use).
 */
export interface Overfitting {
  effectiveTrials: Statistic<EffectiveTrials & DateSpan & { yellowDays: number; redDays: number }>;
  deflatedSharpe: Statistic<DeflatedSharpe & DateSpan & { yellowDays: number; redDays: number }>;
  overfittingProbability: Statistic<
    BacktestOverfitting & DateSpan & { yellowDays: number; redDays: number }
  >;
}

/** The overfitting statistics of trial `selected` among every trial tried. */
export function overfitting(
  input: TrialsInput & { selected: number; partitions?: number },
): Overfitting {
  // Caller errors throw before any no-value reason (docs/analytics.md "Caller errors and the
  // order of reasons"): a malformed series, `selected` outside 0..M-1 (so no trial throws), and
  // partitions odd or below 2; a missing or malformed currency, or a trial or the cash return in
  // another currency; a malformed point, health, cash pairing or cash grade.
  const p = prepare(input);
  if (
    !Number.isInteger(input.selected) ||
    input.selected < 0 ||
    input.selected >= input.trials.length
  ) {
    throw new Error(`overfitting: no trial ${input.selected}.`);
  }
  const partitions = input.partitions ?? PBO_PARTITIONS;
  if (!Number.isInteger(partitions) || partitions < 2 || partitions % 2 !== 0) {
    throw new Error('backtestOverfitting: the partitions are an even integer >= 2.');
  }
  // PBO compares at least 2 trials: fewer is `tooFewTrials` before any per-trial reason.
  const pboTooFew = input.trials.length < 2 ? noValue<never>('tooFewTrials') : undefined;
  const early = sharedReason(p);
  if (early) {
    return {
      effectiveTrials: early,
      deflatedSharpe: early,
      overfittingProbability: pboTooFew ?? early,
    };
  }
  const { common } = p;
  const firstDate = common[0]!;
  const lastDate = common.at(-1)!;
  // PBO counts the dates its rows use, a_(rowsDropped) .. a_k, with b = floor(T / S) and the drop
  // defined before its block check (Q6: with b = 0, a_k alone); the others a_0 .. a_k. Each no
  // value is passed through whole (its counts or its point kept).
  const T = common.length - 1;
  const dropped = T - partitions * Math.floor(T / partitions);
  const all = countDays(p, 0);
  const pboDays = countDays(p, dropped);
  const rows = excessRows(p);
  const head = (d: { failed: boolean } & DayCounts) =>
    d.failed ? noHealth<never>(d) : rows.ok ? undefined : rows;
  const excess = rows.ok ? rows.value : [];
  const days = { yellowDays: all.yellowDays, redDays: all.redDays };
  const dated = <V>(s: Statistic<V>): Statistic<V & DateSpan & DayCounts> =>
    s.ok ? ok({ ...s.value, firstDate, lastDate, ...days }) : s;
  const pbo = (): Statistic<BacktestOverfitting & DateSpan & DayCounts> => {
    const s = backtestOverfitting(excess, partitions);
    // PBO's first date is a_(rowsDropped), the start of the first row used (row i runs from a_i
    // to a_(i+1)).
    if (!s.ok) return s;
    const { yellowDays, redDays } = pboDays;
    const firstUsed = common[s.value.rowsDropped]!;
    return ok({ ...s.value, firstDate: firstUsed, lastDate, yellowDays, redDays });
  };
  return {
    effectiveTrials: head(all) ?? dated(effectiveTrials(excess)),
    deflatedSharpe: head(all) ?? dated(deflatedSharpe(excess, input.selected)),
    overfittingProbability: pboTooFew ?? head(pboDays) ?? pbo(),
  };
}
