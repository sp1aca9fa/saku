// Overfitting statistics (requirements 09 "Overfitting statistics"; docs/analytics.md
// "Statistics": "Trials", "Effective number of independent trials", "Deflated Sharpe ratio",
// "Probability of backtest overfitting"). float64 analytics. A doubtful input gives no value
// with a reason; a trial is never dropped (dropping a tried variant understates the selection).
// A cash-only trial (every excess return within DISPERSION_FLOOR of 0) is kept with Sharpe 0 and
// correlation 0 with every other trial (docs/analytics.md "Trials"; robustness score D5 gives it
// M = 0); counting it independent raises N, the conservative side.
import type { TradingDate } from '../domain';
import { DISPERSION_FLOOR, type EquitySample, MIN_RETURNS, checkSeries } from './metrics';
import { normalCdf, normalUpperQuantile } from './normal';
import { type Statistic, nearTie, noValue, ok } from './statistic';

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

export interface TrialsInput {
  /**
   * ISO 4217 code (three capital letters) of the inputs and the result. Every trial and the cash
   * return must be in it: missing, malformed or another currency throws (docs/analytics.md
   * "Trials"; pillar 1: amounts in different currencies are never compared). The caller converts
   * each trial first, each session with the FX known before its open (asOf, C48).
   */
  currency: string;
  /** Every variant tried, each its equity per session in its currency. */
  trials: readonly CurrencySeries[];
  /** The cash's simple return in `currency` over each session ("Metrics"). */
  cashReturn: CashReturn;
}

export interface AlignedTrials {
  /** The common dates the returns end on (`a_1 .. a_k`). */
  dates: TradingDate[];
  /** Per trial, its daily excess returns on the common dates (`T` each). */
  excess: number[][];
  /** The first and the last common date (`a_0`, `a_k`). */
  firstDate: TradingDate;
  lastDate: TradingDate;
}

/** The common dates a result covers, shown with it ("Trials": a shorter trial shortens them). */
export interface DateSpan {
  firstDate: TradingDate;
  lastDate: TradingDate;
}

/** An ISO 4217 code as the inputs give it: three capital letters. */
const CURRENCY_CODE = /^[A-Z]{3}$/;

/** Refuses a missing or malformed currency (a caller error, not a data state). */
export function checkCurrency(currency: unknown, name: string): void {
  if (typeof currency !== 'string' || !CURRENCY_CODE.test(currency)) {
    throw new Error(
      `${name}: the currency ${JSON.stringify(currency)} is not an ISO 4217 code (three capital letters).`,
    );
  }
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

/** Every caller error of a trials input, before any no-value reason ("Caller errors"). */
function checkTrials(input: TrialsInput): void {
  checkCurrency(input.currency, 'Trials');
  if (!Array.isArray(input.trials)) throw new Error('Trials: trials is a list.');
  input.trials.forEach((t, j) => {
    if (typeof t !== 'object' || t === null)
      throw new Error(`Trials: trial ${j} is not { currency, equity }.`);
    checkSameCurrency(t.currency, input.currency, `trial ${j}`, 'Trials');
    checkSeries(t.equity, `trial ${j}`);
  });
  checkCashReturn(input.cashReturn, input.currency, 'Trials');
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

/** Every trial's daily excess returns over the dates all trials have ("Trials"). */
export function alignTrials(input: TrialsInput): Statistic<AlignedTrials> {
  checkTrials(input);
  const trials = input.trials.map((t) => t.equity);
  if (trials.length === 0) return noValue('tooFewTrials');
  if (trials.some((t) => t.some((p) => p.equity <= 0))) return noValue('equityNotPositive');
  const count = new Map<TradingDate, number>();
  for (const t of trials) for (const p of t) count.set(p.date, (count.get(p.date) ?? 0) + 1);
  const common = [...count]
    .filter(([, n]) => n === trials.length)
    .map(([d]) => d)
    .sort();
  // A trial's own date strictly between two consecutive common dates: its return over that step
  // spans two of its sessions and another trial's one, so the rows would not compare.
  if (common.length >= 2) {
    const first = common[0]!;
    const last = common.at(-1)!;
    const shared = new Set(common);
    for (const t of trials) {
      if (t.some((p) => p.date > first && p.date < last && !shared.has(p.date))) {
        return noValue('datesDiffer');
      }
    }
  }
  if (common.length - 1 < MIN_RETURNS) return noValue('tooShort');
  const cash: number[] = [];
  for (const d of common.slice(1)) {
    const c = input.cashReturn.at(d);
    if (typeof c !== 'number' || !Number.isFinite(c)) return noValue('cashRateMissing');
    cash.push(c);
  }
  const excess = trials.map((t) => {
    const at = new Map(t.map((p) => [p.date, p.equity]));
    const x: number[] = [];
    for (let i = 1; i < common.length; i++) {
      x.push(at.get(common[i]!)! / at.get(common[i - 1]!)! - 1 - cash[i - 1]!);
    }
    return x;
  });
  if (excess.some(noSpread)) return noValue('noDispersion');
  return ok({ dates: common.slice(1), excess, firstDate: common[0]!, lastDate: common.at(-1)! });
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

/** Each value carries the common dates it covers (`firstDate`, `lastDate`). */
export interface Overfitting {
  effectiveTrials: Statistic<EffectiveTrials & DateSpan>;
  deflatedSharpe: Statistic<DeflatedSharpe & DateSpan>;
  overfittingProbability: Statistic<BacktestOverfitting & DateSpan>;
}

/** The overfitting statistics of trial `selected` among every trial tried. */
export function overfitting(
  input: TrialsInput & { selected: number; partitions?: number },
): Overfitting {
  // Caller errors throw before any no-value reason (docs/analytics.md "Caller errors and the
  // order of reasons"): a malformed series, `selected` outside 0..M-1 (so no trial throws), and
  // partitions odd or below 2; a missing or malformed currency, or a trial or the cash return in
  // another currency.
  checkTrials(input);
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
  const aligned = alignTrials(input);
  if (!aligned.ok) {
    const reason = noValue<never>(aligned.reason);
    return {
      effectiveTrials: reason,
      deflatedSharpe: reason,
      overfittingProbability: pboTooFew ?? reason,
    };
  }
  const { excess, dates, firstDate, lastDate } = aligned.value;
  const dated = <T>(s: Statistic<T>): Statistic<T & DateSpan> =>
    s.ok ? ok({ ...s.value, firstDate, lastDate }) : noValue(s.reason);
  const pbo = backtestOverfitting(excess, partitions);
  // PBO's rows start after the dropped oldest rows: its first date is a_(rowsDropped), the start
  // of the first row used (row i runs from a_i to a_(i+1); dates[i] is a_(i+1)).
  const pboDated: Statistic<BacktestOverfitting & DateSpan> = pbo.ok
    ? ok({
        ...pbo.value,
        firstDate: pbo.value.rowsDropped === 0 ? firstDate : dates[pbo.value.rowsDropped - 1]!,
        lastDate,
      })
    : noValue(pbo.reason);
  return {
    effectiveTrials: dated(effectiveTrials(excess)),
    deflatedSharpe: dated(deflatedSharpe(excess, input.selected)),
    overfittingProbability: pboTooFew ?? pboDated,
  };
}
