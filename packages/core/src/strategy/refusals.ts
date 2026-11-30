// What `pnpm strategy check` and registration refuse in a strategy that parses: meanings not
// settled or not built yet, and comparisons that can never change. Refused there and not at parse,
// so a stored version (registered versions are immutable, `parseStoredStrategy`) and a library strategy
// still parse and run as registered (docs/indicators.md "Version freeze": a refusal added later
// applies to new strategies only). Nothing here reads data: each rule is on the definition alone.
//
// Every rule reads an operand's resolved series: an omitted `totalReturn` reads as the strategy's
// engine model reads it (`readsTotalReturn`, `omittedTotalReturn`; requirements 05 "Signals",
// docs/indicators.md "Series" *Omitted*), so under the current model an omitted operand and
// `totalReturn: true` are the same operand, and under a version's `price` reading it is the
// plain price.
//
// The rules, each with its source:
// - fractionalLeverage: under `synthetic: testfol` a holding (an allocation's or the safe state's)
//   with 0 < L < 1 (requirements 05 "Synthetic leverage": refused until a testfol run shows how
//   testfol finances it; the engine refuses it too, ./synthetic). Reported first.
// - C26 interim (decisions log 2026-11-11, C26; docs/indicators.md "Series" and "Fixed levels"):
//   until adjusted series and level factors are built, a total-return price-type value against a
//   fixed level or a percentage (`trPriceAgainstLevel`; the plain one is refused at parse, C18),
//   two different funds' price-type values (`twoFunds`), and a plain price-type value against a
//   total-return one (`plainAgainstTotalReturn`).
// - cashBase: a strategy that may hold CASH_BASE, until the deposit rate it earns before stage D
//   is decided (requirements 05 "Cash", C111; the default there is to refuse, the safe side).
// - account: only `taxable` until account types are checked against the install's tax regime
//   (requirements 05 "YAML"; decisions log 2026-11-18, Saku choices: until built, any account
//   other than `taxable` is refused).
// - The never-change rules (docs/indicators.md "Fixed levels"; requirements 06): the two sides are
//   equal or ordered on every day under today's engine (strict ops, a tie keeps the state, a
//   relative band): the state never changes, or changes at most once. A closed list; other such
//   comparisons are not refused yet (docs/backlog.md). With the upper side U and the lower side D
//   of an ordered pair: `U > D` is true only when strictly above and can turn true at most once (it
//   is never strictly below, and an equal day is a tie); `D > U` (and `U < D`) is never true:
//   false from the first valid day, where a tie is false (requirements 06 "Near-ties").
// - twoLevels: a fixed level on both sides, any values: neither side ever moves. Checked first,
//   then identicalOperands; a comparison refused by either gets none of the rules below.
// - identicalOperands: the same value on both sides (the same indicator, fund, series, length and
//   method): every day is a tie, so the state never changes.
// - ownHighLow (C33, requirements 06; docs/indicators.md `high`, `low`): a fund's price compared
//   with its own N-day high or low. Both include today, so price <= high and price >= low on
//   every day. Delays are not built yet, so there is never a delay between them.
// - smaAgainstHighLow: a fund's N-day SMA against its own high (or low) of length >= N, no delay:
//   the mean of the last N values is never above the maximum of the last M >= N values (never
//   below the minimum).
// - highLowPair: one series' N-day high or low against its own M-day high or low (high against
//   low at any lengths, high against high or low against low at different lengths). A high is
//   never below a low (both include today), and the longer window's high is never below the
//   shorter's (its low never above).
// - drawdownPair: two drawdowns of one series at different lengths (no length counts as the
//   longest). The longer window's maximum is never below the shorter's, so the longer drawdown is
//   never above the shorter.
// - drawdownAgainstReturn: one series' drawdown of length M >= N + 1, or of no length, against its
//   return of length N. The drawdown's window holds v(t-N), the value the return starts from, so
//   the drawdown is never above the return (docs/indicators.md formulas).
// - returnTotalAgainstPlain: one fund's return(N) reading total return against its own return(N)
//   reading the price only, each side as the engine model reads it. Dividends are never negative
//   (docs/data-pipeline.md index formula r(t) = (close + dividend) x split / close(t-1) - 1,
//   against the split-adjusted plain close), so the total return is never below the plain one.
// - volatilityAgainstDrawdown: any volatility against any drawdown (any funds, series, lengths and
//   methods): drawdown <= 0 <= volatility on every day.
// - lengthOne: for these rules an `sma`, `ema`, `high` or `low` of length 1 is read as the price
//   (same fund and series), and a `drawdown` of length 1 as the level 0 (docs/indicators.md
//   formulas, exact in float: sma(1) = v / 1, ema(1) has alpha 2 / (1 + 1) = 1, high(1) = low(1)
//   = v, drawdown(1) = v / v - 1 = 0). When the comparison as written fires none of these rules but
//   the read one does, it is refused as lengthOne (naming each length-1 operand) instead of the
//   rule's own code, whose reason would not match what is written. The read operand keeps
//   `totalReturn` as written (omitted stays omitted, read by the model like any other). The other
//   rules (C26, the points edges, band100) read the operands as written: a drawdown(1) is still a
//   percent-unit operand.
// - drawdownEdge, volatilityEdge: a drawdown is <= 0 and a volatility >= 0, so a drawdown against
//   a level of 0 or above, or a volatility against a level of 0 or below, is never crossed. Either
//   side may hold the level. These are the tolerance 0 parts; the points edges below add t.
// - belowFloor: a drawdown or a return is above -100 (each gives no value when a value it reads is
//   not positive), so against a level of -100 or below it never changes.
// - The points edges (requirements 05 "Tolerance semantics", docs/indicators.md "Fixed levels";
//   decisions log 2026-11-18 points-bands build): under `bands: points` a tolerance t (0
//   included) on a comparison with a percent-unit operand (engine-model POINTS_UNITS) is a band of t percentage
//   points around the level (engine.ts `pointsStep`), from level - t to level + t on the
//   indicator's scale, whichever side holds the level and for either operator. A crossing must
//   clear the edge by more than the tie room w = 1e-9 x max(t, |level|) (at least 1e-9 at an edge
//   of exactly 0), so an edge within w of a bound the indicator never passes makes the state never
//   change, or change at most once: `pointsDrawdownEdge`, a drawdown with level + t >= -w;
//   `pointsVolatilityEdge`, a volatility with level - t <= w; `pointsBelowFloor`, a drawdown or a
//   return with level - t <= -100 + w. Levels and t are summed exactly on each number's shortest
//   round-trip decimal (`exactSign` on `String(x)`, what the canonical registration text
//   stores; a float64 sum could round across the bound), w is computed in float64 and enters the
//   exact sum as its own shortest decimal. Not reported where its tolerance 0 rule
//   (drawdownEdge, volatilityEdge, belowFloor for the same indicator) already refuses the same
//   comparison.
// - pointsBandTooWide (same sources): a drawdown against a drawdown or a return keeps d = left -
//   right within 100 of 0 on one side (a drawdown is in (-100, 0], a return above -100), so a
//   points band of t >= 100 - 1e-7 (100 less the widest tie room there) has an edge that is never
//   crossed. Either side, either operator.
// - relativePercentBand (docs/analytics.md "Parameter sweep"): under `bands: relative` (the legacy
//   model, read only for a stored version or a sweep of one) a tolerance t > 0 on a comparison
//   with a percent-unit operand is refused: such a band was never registrable (it was refused
//   until points bands were built), so a sweep variant writing one is refused too.
// - band100 (docs/indicators.md "compare"): a relative band of 100% or more has an edge at 0 or
//   beyond (ref x (1 - t/100) <= 0 for a positive reference), which a price-type value never
//   crosses. Only on comparisons with no percent-unit operand (the others have points bands).
//
// Not here: the drawdown breaker (C69) and delays have no field in the schema yet, so a strategy
// writing one is refused at parse as an unknown key. C57's buffer limits were settled as no
// refusal (decisions log 2026-11-18, C39 and C57: no tolerance is refused for its reference's
// sign).
import { mayHoldCashBase } from './backtest';
import { NEAR_TIE } from './engine';
import {
  type EngineModel,
  POINTS_UNITS,
  readsTotalReturn,
  requireModel,
  unknownModelValue,
} from './engine-model';
import {
  type Comparison,
  type Operand,
  PERCENTAGES,
  PRICE_LEVELS,
  type Strategy,
  comparisonsOf,
  valueKey,
} from './schema';
import { isFractionalLeverage } from './synthetic';
import { isCash, parseTicker } from './ticker';

/** The account type every tax regime defines (requirements 05 "Account type"). */
export const DEFAULT_ACCOUNT = 'taxable';

export type RefusalCode =
  | 'fractionalLeverage'
  | 'trPriceAgainstLevel'
  | 'twoFunds'
  | 'plainAgainstTotalReturn'
  | 'cashBase'
  | 'account'
  | 'twoLevels'
  | 'identicalOperands'
  | 'ownHighLow'
  | 'smaAgainstHighLow'
  | 'highLowPair'
  | 'drawdownPair'
  | 'drawdownAgainstReturn'
  | 'returnTotalAgainstPlain'
  | 'volatilityAgainstDrawdown'
  | 'lengthOne'
  | 'drawdownEdge'
  | 'volatilityEdge'
  | 'belowFloor'
  | 'pointsDrawdownEdge'
  | 'pointsVolatilityEdge'
  | 'pointsBelowFloor'
  | 'pointsBandTooWide'
  | 'relativePercentBand'
  | 'band100';

/** One refusal: its code (the content key under `strategyCheck`), where it is, and its values. */
export interface Refusal {
  code: RefusalCode;
  /** Where in the strategy (as the schema's paths: `signals.0.members.1.left`); [] for the whole. */
  path: (string | number)[];
  values: Record<string, string | number>;
}

type Indicator = Extract<Operand, { indicator: string }>;

const isIndicator = (o: Operand): o is Indicator => 'indicator' in o;
const isLevel = (o: Operand): o is { threshold: number } => 'threshold' in o;
const isPriceType = (o: Operand): o is Indicator =>
  isIndicator(o) && PRICE_LEVELS.includes(o.indicator);
const isPercent = (o: Operand): o is Indicator =>
  isIndicator(o) && PERCENTAGES.includes(o.indicator);
/** A percent-unit operand of `bands: points` (its own set, never schema PERCENTAGES). */
const isPointsUnit = (o: Operand): o is Indicator =>
  isIndicator(o) && POINTS_UNITS.includes(o.indicator);
const lengthOf = (o: Indicator): number | undefined => ('length' in o ? o.length : undefined);

/** Each comparison of the strategy with its path (a compare signal, or an ensemble's members). */
function comparisonsWithPaths(s: Strategy): { c: Comparison; path: (string | number)[] }[] {
  return s.signals.flatMap((x, i) =>
    x.type === 'compare'
      ? [{ c: x as Comparison, path: ['signals', i] }]
      : comparisonsOf(x).map((c, j) => ({ c, path: ['signals', i, 'members', j] })),
  );
}

/** A never-change rule that fired: its code and values (where it is: the comparison). */
type Found = { code: RefusalCode; values: Refusal['values'] };

/** Indicators that equal the price on every day at length 1 (sma, ema, high, low). */
const PRICE_AT_ONE: readonly string[] = ['sma', 'ema', 'high', 'low'];

/**
 * An operand as the never-change rules read it (header, lengthOne): a length-1 `sma`, `ema`,
 * `high` or `low` is the price of the same fund and series, a length-1 `drawdown` the level 0.
 * Any other operand is returned as it is (the same object).
 */
function readAtLengthOne(o: Operand): Operand {
  if (!isIndicator(o) || lengthOf(o) !== 1) return o;
  if (PRICE_AT_ONE.includes(o.indicator)) {
    return o.totalReturn === undefined
      ? { indicator: 'price', ticker: o.ticker }
      : { indicator: 'price', ticker: o.ticker, totalReturn: o.totalReturn };
  }
  if (o.indicator === 'drawdown') return { threshold: 0 };
  return o;
}

/**
 * The never-change rules (header) on one pair of operands, in rule order. `twoLevels` and
 * `identicalOperands` come alone.
 */
function neverChanges(left: Operand, right: Operand, model: EngineModel): Found[] {
  if (isLevel(left) && isLevel(right)) {
    return [{ code: 'twoLevels', values: { left: left.threshold, right: right.threshold } }];
  }
  if (valueKey(left, model) === valueKey(right, model)) {
    return [{ code: 'identicalOperands', values: {} }];
  }
  const out: Found[] = [];
  const add = (code: RefusalCode, values: Refusal['values'] = {}) => out.push({ code, values });
  // Same series: one fund, and both on its price or both on its total return (as the model reads
  // each). A mixed pair is
  // refused above (C26 interim); its values are not bounded today, since the stored index starts
  // at 1.0; once C26 is built the total-return series, ending at today's price, is never above the
  // price, so the pair is to stay refused as ordered (docs/backlog.md).
  const sameSeries = (a: Indicator, b: Indicator) =>
    a.ticker === b.ticker && readsTotalReturn(a, model) === readsTotalReturn(b, model);
  const is = (o: Operand, indicator: string): o is Indicator =>
    isIndicator(o) && o.indicator === indicator;
  const isBound = (o: Operand): o is Indicator => is(o, 'high') || is(o, 'low');
  /** The pair with `first` on one side and a `second` on the other, in that order. */
  const pair = (
    first: string,
    second: (o: Operand) => o is Indicator,
    series = sameSeries,
  ): [Indicator, Indicator] | undefined => {
    if (is(left, first) && second(right) && series(left, right)) return [left, right];
    if (is(right, first) && second(left) && series(right, left)) return [right, left];
    return undefined;
  };

  const priceBound = pair('price', isBound);
  if (priceBound) {
    const [, b] = priceBound;
    add('ownHighLow', { ticker: b.ticker, bound: b.indicator, length: lengthOf(b) ?? '' });
  }
  const smaBound = pair('sma', isBound);
  if (smaBound && (lengthOf(smaBound[1]) ?? 0) >= (lengthOf(smaBound[0]) ?? Infinity)) {
    const [a, b] = smaBound;
    add('smaAgainstHighLow', {
      ticker: a.ticker,
      length: lengthOf(a) ?? '',
      bound: b.indicator,
      boundLength: lengthOf(b) ?? '',
    });
  }
  if (isBound(left) && isBound(right) && sameSeries(left, right)) {
    add('highLowPair', {
      ticker: left.ticker,
      left: left.indicator,
      leftLength: lengthOf(left) ?? '',
      right: right.indicator,
      rightLength: lengthOf(right) ?? '',
    });
  }
  // Two drawdowns of one series: not identical (above), so their lengths differ.
  if (is(left, 'drawdown') && is(right, 'drawdown') && sameSeries(left, right)) {
    add('drawdownPair', { ticker: left.ticker });
  }
  const isReturn = (o: Operand): o is Indicator => is(o, 'return');
  const ddReturn = pair('drawdown', isReturn);
  if (ddReturn) {
    const [d, r] = ddReturn;
    const n = lengthOf(r) ?? Infinity;
    const m = lengthOf(d);
    if (m === undefined || m >= n + 1) {
      add('drawdownAgainstReturn', { ticker: d.ticker, returnLength: lengthOf(r) ?? '' });
    }
  }
  // One fund's total return against its own plain return of the same length (not identical, so
  // the series differ).
  const sameFundAndLength = (a: Indicator, b: Indicator) =>
    a.ticker === b.ticker && lengthOf(a) === lengthOf(b);
  const returns = pair('return', isReturn, sameFundAndLength);
  if (returns && readsTotalReturn(returns[0], model) !== readsTotalReturn(returns[1], model)) {
    add('returnTotalAgainstPlain', {
      ticker: returns[0].ticker,
      length: lengthOf(returns[0]) ?? '',
    });
  }
  const isDrawdown = (o: Operand): o is Indicator => is(o, 'drawdown');
  const volDd = pair('volatility', isDrawdown, () => true);
  if (volDd) {
    add('volatilityAgainstDrawdown', { volatility: volDd[0].ticker, drawdown: volDd[1].ticker });
  }

  const against = (indicator: string): number | undefined => {
    if (is(left, indicator) && isLevel(right)) return right.threshold;
    if (is(right, indicator) && isLevel(left)) return left.threshold;
    return undefined;
  };
  const dd = against('drawdown');
  if (dd !== undefined && dd >= 0) add('drawdownEdge', { level: dd });
  const vol = against('volatility');
  if (vol !== undefined && vol <= 0) add('volatilityEdge', { level: vol });
  for (const indicator of ['drawdown', 'return']) {
    const floor = against(indicator);
    if (floor !== undefined && floor <= -100) add('belowFloor', { indicator, level: floor });
  }
  return out;
}

/**
 * A finite number's shortest round-trip decimal text (what a strategy file holds once read, and
 * what the canonical registration text writes) as an exact m x 10^e, m a whole number.
 */
function exactDecimal(x: number): { m: bigint; e: number } {
  const parts = Number.isFinite(x)
    ? /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))
    : null;
  if (!parts) throw new Error(`Not a finite decimal: ${String(x)}.`);
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = parts;
  return { m: BigInt(`${sign}${whole}${fraction}`), e: Number(exponent) - fraction.length };
}

/** The sign of the exact sum of the numbers' written decimals (never a float64 sum). */
function exactSign(...xs: number[]): -1 | 0 | 1 {
  const ds = xs.map(exactDecimal);
  const e = Math.min(...ds.map((d) => d.e));
  const sum = ds.reduce((acc, d) => acc + d.m * 10n ** BigInt(d.e - e), 0n);
  return sum > 0n ? 1 : sum < 0n ? -1 : 0;
}

/** The tie room of a points band at an edge (engine.ts `pointsStep`), in float64. */
function tieRoom(t: number, level: number, edgeIsZero: boolean): number {
  const w = NEAR_TIE * Math.max(t, Math.abs(level));
  return edgeIsZero ? Math.max(w, NEAR_TIE) : w;
}

/**
 * The points edges and pointsBandTooWide (header) of one comparison with a tolerance t (0 included) under
 * `bands: points`, as written (either side may hold the level). `plain` is what the never-change
 * rules found, so a comparison its tolerance 0 rule refuses is not reported twice.
 */
function pointsEdges(left: Operand, right: Operand, t: number, plain: Found[]): Found[] {
  const out: Found[] = [];
  const levelAgainst = (indicator: string): number | undefined => {
    if (isIndicator(left) && left.indicator === indicator && isLevel(right)) return right.threshold;
    if (isIndicator(right) && right.indicator === indicator && isLevel(left)) return left.threshold;
    return undefined;
  };
  const has = (code: RefusalCode, indicator?: string) =>
    plain.some(
      (f) => f.code === code && (indicator === undefined || f.values.indicator === indicator),
    );
  const dd = levelAgainst('drawdown');
  if (dd !== undefined && !has('drawdownEdge')) {
    // The upper edge level + t, refused when level + t + w >= 0.
    const w = tieRoom(t, dd, exactSign(dd, t) === 0);
    if (exactSign(dd, t, w) >= 0) {
      out.push({ code: 'pointsDrawdownEdge', values: { level: dd, tolerance: t } });
    }
  }
  const vol = levelAgainst('volatility');
  if (vol !== undefined && !has('volatilityEdge')) {
    // The lower edge level - t, refused when level - t - w <= 0.
    const w = tieRoom(t, vol, exactSign(vol, -t) === 0);
    if (exactSign(vol, -t, -w) <= 0) {
      out.push({ code: 'pointsVolatilityEdge', values: { level: vol, tolerance: t } });
    }
  }
  for (const indicator of ['drawdown', 'return']) {
    const level = levelAgainst(indicator);
    if (level === undefined || has('belowFloor', indicator)) continue;
    // The lower edge level - t, refused when level - t + 100 - w <= 0.
    const w = tieRoom(t, level, exactSign(level, -t) === 0);
    if (exactSign(level, -t, 100, -w) <= 0) {
      out.push({ code: 'pointsBelowFloor', values: { indicator, level, tolerance: t } });
    }
  }
  const bounded = (a: Operand, b: Operand) =>
    isIndicator(a) &&
    a.indicator === 'drawdown' &&
    isIndicator(b) &&
    (b.indicator === 'drawdown' || b.indicator === 'return');
  if ((bounded(left, right) || bounded(right, left)) && exactSign(t, -100, 1e-7) >= 0) {
    out.push({ code: 'pointsBandTooWide', values: { tolerance: t } });
  }
  return out;
}

/** The refusals of one comparison under the strategy's engine model, in rule order. */
function comparisonRefusals(
  c: Comparison,
  path: (string | number)[],
  model: EngineModel,
): Refusal[] {
  const out: Refusal[] = [];
  const add = (code: RefusalCode, values: Refusal['values'] = {}, at = path) =>
    out.push({ code, path: at, values });
  const sides = [
    ['left', c.left],
    ['right', c.right],
  ] as const;
  const { left, right } = c;
  const either = (f: (a: Operand, b: Operand) => boolean) => f(left, right) || f(right, left);
  const total = (o: Indicator) => readsTotalReturn(o, model);

  // C26 interim.
  if (either((a, b) => isPriceType(a) && total(a) && (isLevel(b) || isPercent(b)))) {
    add('trPriceAgainstLevel');
  }
  if (isPriceType(left) && isPriceType(right)) {
    if (left.ticker !== right.ticker) add('twoFunds', { left: left.ticker, right: right.ticker });
    if (total(left) !== total(right)) add('plainAgainstTotalReturn');
  }

  // Comparisons that never change: as written, else as read at length 1 (lengthOne).
  const written = neverChanges(left, right, model);
  for (const f of written) add(f.code, f.values);
  if (written.some((f) => f.code === 'twoLevels' || f.code === 'identicalOperands')) return out;
  if (
    written.length === 0 &&
    neverChanges(readAtLengthOne(left), readAtLengthOne(right), model).length
  ) {
    for (const [side, o] of sides) {
      if (readAtLengthOne(o) !== o && isIndicator(o)) {
        add('lengthOne', { ticker: o.ticker, indicator: o.indicator }, [...path, side]);
      }
    }
  }

  // The band rules, by the model's band mode (docs/indicators.md "Version freeze").
  const t = c.tolerancePct;
  const percentOperand = isPointsUnit(left) || isPointsUnit(right);
  const bands = model.bands;
  if (percentOperand) {
    switch (bands) {
      case 'points':
        // At any t, 0 included: at t 0 the tie room alone can keep an edge from being crossed.
        for (const f of pointsEdges(left, right, t, written)) add(f.code, f.values);
        break;
      case 'relative':
        if (t > 0) add('relativePercentBand', { tolerance: t });
        break;
      default:
        unknownModelValue('bands', bands);
    }
  }
  if (!percentOperand && t >= 100) add('band100', { tolerance: t });
  return out;
}

/**
 * Every refusal of a parsed strategy (none: check and registration may go on to their other
 * rules), read under the engine model it carries (a parsed draft or file carries CURRENT_MODEL,
 * so check and registration read points bands; a sweep variant carries its base's). Pure: the
 * same definition always gives the same list, in file order.
 */
export function strategyRefusals(s: Strategy): Refusal[] {
  const out: Refusal[] = [...fractionalLeverageOf(s)];
  if (s.account !== DEFAULT_ACCOUNT) {
    out.push({ code: 'account', path: ['account'], values: { account: s.account } });
  }
  if (mayHoldCashBase(s)) out.push({ code: 'cashBase', path: [], values: {} });
  out.push(...comparisonRefusalsOf(s));
  return out;
}

/** `fractionalLeverage` (header): each holding with 0 < L < 1 under `synthetic: testfol`. */
function fractionalLeverageOf(s: Strategy): Refusal[] {
  const synthetic = requireModel(s, 'strategyRefusals').synthetic;
  switch (synthetic) {
    case 'saku-v0':
      return [];
    case 'testfol':
      break;
    default:
      return unknownModelValue('synthetic', synthetic);
  }
  const targets: { holdings: Strategy['safeState']['holdings']; path: (string | number)[] }[] = [
    ...s.allocations.map((a, i) => ({ holdings: a.holdings, path: ['allocations', i] })),
    { holdings: s.safeState.holdings, path: ['safeState'] },
  ];
  return targets.flatMap(({ holdings, path }) =>
    holdings.flatMap((h, j): Refusal[] =>
      !isCash(h.ticker) && isFractionalLeverage(parseTicker(h.ticker).leverage)
        ? [
            {
              code: 'fractionalLeverage',
              path: [...path, 'holdings', j, 'ticker'],
              values: { ticker: h.ticker },
            },
          ]
        : [],
    ),
  );
}

/**
 * Only the comparison refusals of a parsed strategy ("Fixed levels" and the band rules, read under
 * the engine model it carries), without the registration-only gates (account, cashBase): what a
 * sweep variant is checked by (docs/analytics.md "Parameter sweep"). In file order.
 */
export function comparisonRefusalsOf(s: Strategy): Refusal[] {
  const model = requireModel(s, 'comparisonRefusalsOf');
  return comparisonsWithPaths(s).flatMap(({ c, path }) => comparisonRefusals(c, path, model));
}
