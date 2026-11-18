// Equity curves (requirements 05, execution model): the strategy's daily decisions traded at the
// next open (default), the next close, or the same close (testfol parity only, not achievable).
// float64 analytics; the whole-share option (docs/indicators.md "Whole shares") gives USD amounts
// as float64 estimates. Base currency (docs/indicators.md "Base currency", "Base-currency cash",
// "FX spread"): an optional base-currency series, CASH_BASE and the FX spread on conversions.
import { totalReturn } from '../adjusted';
import type { RawBar, TradingDate } from '../domain';
import type { StrategyDay } from './engine';
import { type EngineModel, requireModel, unknownModelValue } from './engine-model';
import type { Holding, Strategy } from './schema';
import { refuseUncomputedHoldings, syntheticParams } from './synthetic';
import { CASH_BASE, CASH_USD, isCash, parseTicker } from './ticker';

export { CASH_BASE, CASH_USD, isCash, parseTicker };

/**
 * Whether the backtest reads the cash rate for a holding (requirements 05, execution model):
 * CASH_USD accrues it, and any leverage other than 1 pays financing on it (`saku-v0`:
 * (L - 1) x the rate; `testfol`: SW x (L - 1) x (the rate + SP), docs/indicators.md); L 1
 * finances nothing under either model.
 * The one rule; parity's cash health check uses it too. Throws on a malformed ticker
 * (`parseTicker`), which a parsed strategy does not have.
 */
export function readsCashRate(ticker: string): boolean {
  return ticker === CASH_USD || parseTicker(ticker).leverage !== 1;
}

export interface BacktestInput {
  /**
   * The safe state is the decision of a session without an evaluated day (`sessions`); a
   * backtest that meets one without it fails rather than guess.
   */
  strategy: Pick<Strategy, 'execution' | 'costs' | 'model'> &
    Partial<Pick<Strategy, 'safeState' | 'allocations'>>;
  days: StrategyDay[];
  /**
   * Bars sorted by date of every ticker the strategy reads or may hold, its safe state's included
   * (`strategyTickers`). The dates every ticker it may hold has are the sessions (`sessions`).
   */
  bars: Record<string, RawBar[]>;
  /**
   * USD cash rate in percent a year, as known before the date's session (point in time).
   * Undefined when unknown: the backtest then fails only where cash or financing is needed.
   */
  cashRate: (date: TradingDate) => number | undefined;
  /**
   * Whole shares of a starting amount instead of fractional weights (docs/indicators.md "Equity
   * curves", "Whole shares"): a run setting, not part of the strategy. Without it, the fractional
   * results are unchanged.
   */
  wholeShares?: WholeShares;
  /**
   * Reads an omitted slippage or fee as 0 (docs/indicators.md "Equity curves", "Costs"). Only for
   * versions registered before C2 froze the effective costs into them (run as recorded) and
   * testfol parity cases; without it an omitted cost fails ("costs not resolved"). Never for
   * drafts or analytics: resolve with the install's `broker_costs` first.
   */
  omittedCostsAsZero?: boolean;
  /**
   * The install's base currency, an ISO 4217 code (docs/indicators.md "Base currency"). With it the
   * result has the base-currency series (`base`); without it nothing changes, and a strategy that
   * may hold CASH_BASE is refused.
   */
  baseCurrency?: string;
  /**
   * The valuation rate USD to base (base-currency units per USD) for a session, as known before
   * the session opens (read through asOf). Undefined when unknown. Never read with base USD (1).
   */
  fxRate?: (date: TradingDate) => number | undefined;
  /**
   * The base currency's deposit rate in percent a year in force on the date (`depositRateAsOf`).
   * Undefined when unknown: a covered day CASH_BASE is held on then fails, never 0.
   */
  depositRate?: (date: TradingDate) => number | undefined;
}

/** Where a trade executes: the session's open (`next_open`) or its close. */
export type ExecutionPoint = 'open' | 'close';

/** A USD amount, a float64 estimate (docs/indicators.md "Whole shares"). */
export interface UsdAmount {
  amount: number;
  currency: 'USD';
}

export interface WholeShares {
  /** Plain decimal text above 0 (`"1000"`, `"2500.50"`). */
  initialAmount: string;
  /** Only `USD` for now; another currency is refused (base-currency cash and FX come later). */
  currency: string;
}

export interface WholeShareTrade {
  date: TradingDate;
  at: ExecutionPoint;
  /** The value at the execution prices before the trade (V). */
  value: UsdAmount;
  /** Shares of each non-cash ticker of the target after the trade, 0 included. */
  shares: Record<string, number>;
  /** The target's non-cash tickers that got 0 shares (reported, not an error). */
  zeroShares: string[];
  /** Held as CASH_USD until the next trade. */
  residualCash: UsdAmount;
  costs: UsdAmount;
}

export interface WholeShareResult {
  initialAmount: { amount: string; currency: 'USD' };
  trades: WholeShareTrade[];
}

export interface EquityPoint {
  date: TradingDate;
  /** False on a session without an evaluated day: its decision was the safe state. */
  decided: boolean;
  /**
   * Value at the date's close, 1 at the first decision. Null when it cannot be priced: CASH_BASE
   * is held and the session's FX is not usable, or an earlier conversion could not be priced
   * (`unknown`; docs/indicators.md "Base-currency cash").
   */
  equity: number | null;
  /** Why `equity` is null, and the session whose FX was missing. */
  unknown?: { date: TradingDate; reason: string };
  /** Weights held at the close, after any trade that day (empty when `equity` is null). */
  weights: Record<string, number>;
  /** With whole shares only: the value at the date's close (the initial amount until the first trade). */
  value?: UsdAmount;
  traded: boolean;
}

/** A base-currency point (docs/indicators.md "Base currency"): the USD point x the session's FX. */
export interface BasePoint {
  date: TradingDate;
  /** `equity` x FX; null when the session's FX is unknown or invalid. */
  equity: number | null;
  /** With whole shares only: `value` x FX in the base currency; null as `equity`. */
  value?: { amount: number; currency: string } | null;
}

export interface BaseCurrencyResult {
  currency: string;
  /** One per USD point, same dates. */
  points: BasePoint[];
  /** Sessions without an FX rate known before their open: no base value there. */
  unknownFx: TradingDate[];
  /** Sessions whose FX is not finite or not above 0: no base value there. */
  invalidFx: TradingDate[];
}

/** Trades that converted between USD and CASH_BASE (docs/indicators.md "FX spread"). */
export interface Conversions {
  count: number;
  /** FX spread paid, cost / value per trade, summed (also in `costs`). */
  fxSpreadCosts: number;
  /** Tax on currency conversion is not modeled (the tax engine is blocked, C34); displays say so. */
  tax: 'not_applied';
}

export interface BacktestResult {
  points: EquityPoint[];
  /** Trades after the first entry. */
  switches: number;
  /** Total costs paid, as a share of equity at each trade, summed. */
  costs: number;
  /** With whole shares only: the initial amount and each trade's shares, residual cash and costs. */
  wholeShares?: WholeShareResult;
  /** With `baseCurrency` only: the base-currency series. */
  base?: BaseCurrencyResult;
  /** Only when a trade converted between USD holdings and CASH_BASE. */
  conversions?: Conversions;
  /**
   * `synthetic: testfol` only, and only when there are any: each day a synthetic holding's
   * return was floored at -100% (docs/indicators.md "Synthetic leverage"), in the order met, with
   * the base's return over the floored part from its previous close (to the open for an open
   * value, to the close otherwise).
   */
  floored?: FlooredDay[];
}

/** A synthetic holding floored at -100% on a day (it is 0 from there). */
export interface FlooredDay {
  ticker: string;
  date: TradingDate;
  baseReturn: number;
}

type Segment = 'overnight' | 'intraday' | 'day';

/** One ticker's return over part of a session; dividends and splits go to the overnight holder. */
function assetReturn(prev: RawBar, bar: RawBar, segment: Segment, ticker: string): number {
  const split = bar.closeIsSplitAdjusted ? 1 : bar.splitFactor;
  if (segment === 'day') return ((bar.close + bar.divCash) * split) / prev.close - 1;
  if (bar.open === undefined) throw new Error(`${ticker} has no open on ${bar.date}.`);
  if (segment === 'overnight') return ((bar.open + bar.divCash) * split) / prev.close - 1;
  return bar.close / bar.open - 1;
}

/**
 * A ticker's bars from the previous session to this one (docs/indicators.md "Equity curves",
 * "Returns"): `base` is its bar on the previous session (required: a move before it is unknown),
 * `gap` its bars dated between the two sessions (each on a covered day), `bar` its bar on this
 * session.
 */
interface Span {
  base: RawBar;
  gap: RawBar[];
  bar: RawBar;
}

/**
 * One day's growth of a holding (1 + its return that day), refused when not finite or not above
 * 0: an equity at or below 0 cannot be compounded (docs/indicators.md "Returns").
 */
function growthOf(ticker: string, date: TradingDate, r: number): number {
  const g = 1 + r;
  if (!Number.isFinite(g) || g <= 0) {
    throw new Error(
      `${ticker} on ${date}: growth ${g} (a return of ${r}) leaves nothing to compound; the backtest stops rather than carry a value at or below 0.`,
    );
  }
  return g;
}

const targetWeights = (holdings: Holding[]) =>
  Object.fromEntries(holdings.map((h) => [h.ticker, h.weight / 100]));

/**
 * Two holdings lists are the same position when they list the same tickers at the same weights,
 * in any order (requirements 05 positions; 13 testfol parity: a reorder is no trade, so no
 * switch and no cost). Weights compare exactly. Compared as sorted (ticker, weight) pairs, so a
 * repeated ticker matches only the same repeats: duplicates are never merged into one weight.
 */
export function sameHoldings(a: readonly Holding[], b: readonly Holding[]): boolean {
  if (a.length !== b.length) return false;
  const order = (x: Holding, y: Holding) =>
    x.ticker < y.ticker ? -1 : x.ticker > y.ticker ? 1 : x.weight - y.weight;
  const sa = [...a].sort(order);
  const sb = [...b].sort(order);
  return sa.every((h, i) => h.ticker === sb[i]!.ticker && h.weight === sb[i]!.weight);
}

/**
 * The base tickers of every holding the strategy may take (any allocation's and the safe
 * state's): cash (CASH_USD, CASH_BASE) has no bars (it reads a rate), a synthetic ticker reads its
 * base's bars.
 */
export function heldTickers(holdings: readonly Holding[]): string[] {
  return [
    ...new Set(
      holdings
        .map((h) => h.ticker)
        .filter((t) => !isCash(t))
        .map((t) => parseTicker(t).base),
    ),
  ].sort();
}

/**
 * The sessions an equity curve runs over (docs/indicators.md "Equity curves", "Days without a
 * decision"): every date on which every ticker the strategy may hold (`held`: any allocation's
 * holdings and the safe state's, through their base ticker) has a bar, from the first evaluated
 * date on, and every evaluated day. A session that is not an evaluated day (an operand had no
 * value, or a ticker the signals read had no bar) still counts: the holdings' returns of every
 * session are compounded, never skipped, and its decision is the strategy's safe state, traded
 * like any decision (as the forward record does on a day without a decision). A ticker it may
 * hold without bars fails: callers load every one, the safe state's included.
 */
export function sessions(
  days: StrategyDay[],
  bars: Record<string, RawBar[]>,
  held: readonly string[],
): TradingDate[] {
  if (days.length === 0) return [];
  const first = days.reduce((a, d) => (d.date < a ? d.date : a), days[0]!.date);
  const count = new Map<TradingDate, number>();
  for (const t of held) {
    const list = bars[t];
    if (!list) throw new Error(`No bars for ${t}.`);
    for (const b of list) count.set(b.date, (count.get(b.date) ?? 0) + 1);
  }
  const out = new Set<TradingDate>(days.map((d) => d.date));
  for (const [date, n] of count) if (n === held.length && date >= first) out.add(date);
  return [...out].sort();
}

/** The bookkeeping of an equity curve: fractional weights (default) or whole shares. */
interface Book {
  /** Compounds one part of the session `date` (`Segment`), `prev` the session before, over what is held. */
  grow(prev: TradingDate, date: TradingDate, segment: Segment): void;
  /** Trades to `to` at the session's open or close. */
  trade(to: Holding[], date: TradingDate, at: ExecutionPoint): void;
  /** The point's values at the date's close. */
  close(date: TradingDate): {
    equity: number | null;
    weights: Record<string, number>;
    value?: number;
    unknown?: { date: TradingDate; reason: string };
  };
  costs(): number;
  switches(): number;
  /** Trades that converted between USD and CASH_BASE (fractional book only). */
  conversions?(): Conversions | undefined;
  /**
   * True once the equity reached 0 (fractional book only; docs/indicators.md "Synthetic
   * leverage": a curve whose equity reaches 0 ends at 0 there): no later growth or trade.
   */
  ended?(): boolean;
}

/** A session's FX as a trade or a valuation reads it: a usable rate, or why there is none. */
type FxRead = { fx: number } | { reason: string };

/**
 * The fractional book (docs/indicators.md "Equity curves": weights, costs on turnover; "FX
 * spread": `spreadRate`, fxSpreadPct / 100, on |change in CASH_BASE weight|; undefined when
 * nothing converts: base currency USD, or no CASH_BASE).
 *
 * Without CASH_BASE held (or with base currency USD) it keeps weights and the equity, exactly as
 * before the base-currency layer. While CASH_BASE is held and converts (`base`), it keeps each
 * USD holding's amount (equity units) and CASH_BASE's amount in the base currency, which grows
 * by the deposit rate only; a point is the USD amounts plus that amount / the session's FX, so it
 * needs only its own FX (docs/indicators.md "Base-currency cash").
 */
function fractionalBook(
  /** The model's `rebalance` (docs/indicators.md "Version freeze"): `drift`. */
  rebalance: EngineModel['rebalance'],
  costRate: number,
  /** A holding's return over part of a session; null when the holding is worthless from that open. */
  holdingReturn: (
    ticker: string,
    prev: TradingDate,
    date: TradingDate,
    segment: Segment,
  ) => number | null,
  spreadRate?: number,
  base?: {
    /** The session's FX, or why it is not usable. */
    fx: (date: TradingDate) => FxRead;
    /** CASH_BASE's growth over part of a step in the base currency (the deposit rate only). */
    growth: (prev: TradingDate, date: TradingDate, segment: Segment) => number;
  },
): Book {
  let equity = 1;
  let weights: Record<string, number> = {};
  let costs = 0;
  let switches = 0;
  let converted = 0;
  let spreadCosts = 0;
  /** While CASH_BASE is held (base mode): the USD holdings' amounts and CASH_BASE's in base units. */
  let units: { usd: Record<string, number>; base: number } | undefined;
  /** A trade with CASH_BASE could not be priced: every later point is unknown. */
  let lost: { date: TradingDate; reason: string } | undefined;
  /** The equity reached 0: the curve ends at 0 there (docs/indicators.md "Synthetic leverage"). */
  let ended = false;
  /**
   * A holding's value after part of a session: a holding at 0 stays 0 (it is not grown, so no
   * later return is read for it); a holding worthless from that open is 0.
   */
  const grown = (
    amount: number,
    ticker: string,
    prev: TradingDate,
    date: TradingDate,
    segment: Segment,
  ) => {
    if (amount === 0) return 0;
    const r = holdingReturn(ticker, prev, date, segment);
    return r === null ? 0 : amount * growthOf(ticker, date, r);
  };

  /** Pays the trade's costs on value `value` from `current` weights; the value after them. */
  const pay = (current: Record<string, number>, target: Record<string, number>, value: number) => {
    const tickers = new Set([...Object.keys(current), ...Object.keys(target)]);
    let turnover = 0;
    for (const t of tickers) turnover += Math.abs((target[t] ?? 0) - (current[t] ?? 0));
    let cost = turnover * costRate;
    // The converted part pays the FX spread on top (|change in CASH_BASE weight| x value).
    // Without CASH_BASE before or after, nothing converts: the cost is exactly as before.
    if (spreadRate !== undefined && (CASH_BASE in target || CASH_BASE in current)) {
      const change = Math.abs((target[CASH_BASE] ?? 0) - (current[CASH_BASE] ?? 0));
      if (change > 0) {
        const spread = change * spreadRate;
        cost += spread;
        spreadCosts += spread;
        converted++;
      }
    }
    costs += cost;
    return value * (1 - cost);
  };

  return {
    grow(prev, date, segment) {
      if (lost || ended) return;
      if (units) {
        for (const t of Object.keys(units.usd)) {
          units.usd[t] = grown(units.usd[t]!, t, prev, date, segment);
        }
        units.base *= base!.growth(prev, date, segment);
        if (units.base === 0 && Object.values(units.usd).every((v) => v === 0)) {
          units = undefined;
          equity = 0;
          weights = {};
          ended = true;
        }
        return;
      }
      const entries = Object.entries(weights);
      if (entries.length === 0) return;
      // `drift`: each holding grows by its own return and the weights follow, until the
      // allocation changes (a trade); no other rebalancing rule is built yet.
      switch (rebalance) {
        case 'drift':
          break;
        default:
          unknownModelValue('rebalance', rebalance);
      }
      let total = 0;
      const next: Record<string, number> = {};
      for (const [ticker, w] of entries) {
        next[ticker] = grown(w, ticker, prev, date, segment);
        total += next[ticker];
      }
      if (total === 0) {
        // Every holding is worthless: the curve ends at 0 here.
        equity = 0;
        weights = {};
        ended = true;
        return;
      }
      equity *= total;
      weights = Object.fromEntries(Object.entries(next).map(([t, v]) => [t, v / total]));
    },
    trade(to, date) {
      if (ended) return;
      const entered = units !== undefined || Object.keys(weights).length > 0;
      const target = targetWeights(to);
      if (lost) {
        // The amounts are unknown, but what is held is not: a later change still counts as a
        // switch (docs/indicators.md "Base-currency cash"). `weights` then only says what is held.
        if (entered) switches++;
        weights = target;
        return;
      }
      if (!base || (!units && !(CASH_BASE in target))) {
        // No CASH_BASE before or after (or nothing converts): as before the base-currency layer.
        equity = pay(weights, target, equity);
        if (entered) switches++;
        weights = target;
        return;
      }
      // CASH_BASE held or targeted: the trade values and converts at the session's FX.
      if (entered) switches++;
      const read = base.fx(date);
      if (!('fx' in read)) {
        lost = {
          date,
          reason: `a trade with ${CASH_BASE} on ${date} could not be priced (${read.reason}); the position is unknown from then on`,
        };
        units = undefined;
        // Only what is held, for counting later switches (never valued: every close is null).
        weights = target;
        return;
      }
      let value = equity;
      let current = weights;
      if (units) {
        const baseUsd = units.base / read.fx;
        value = baseUsd;
        for (const v of Object.values(units.usd)) value += v;
        current = Object.fromEntries([
          ...Object.entries(units.usd).map(([t, v]) => [t, v / value]),
          [CASH_BASE, baseUsd / value],
        ]);
      }
      const after = pay(current, target, value);
      if (CASH_BASE in target) {
        const usd: Record<string, number> = {};
        for (const [t, w] of Object.entries(target)) if (t !== CASH_BASE) usd[t] = after * w;
        units = { usd, base: after * target[CASH_BASE]! * read.fx };
        weights = {};
      } else {
        units = undefined;
        equity = after;
        weights = target;
      }
    },
    close(date) {
      if (lost) return { equity: null, weights: {}, unknown: lost };
      if (!units) return { equity, weights: { ...weights } };
      const read = base!.fx(date);
      if (!('fx' in read))
        return { equity: null, weights: {}, unknown: { date, reason: read.reason } };
      const baseUsd = units.base / read.fx;
      let value = baseUsd;
      for (const v of Object.values(units.usd)) value += v;
      const shares = Object.fromEntries([
        ...Object.entries(units.usd).map(([t, v]) => [t, v / value]),
        [CASH_BASE, baseUsd / value],
      ]);
      return { equity: value, weights: shares };
    },
    costs: () => costs,
    switches: () => switches,
    ended: () => ended,
    conversions: () =>
      converted > 0
        ? { count: converted, fxSpreadCosts: spreadCosts, tax: 'not_applied' as const }
        : undefined,
  };
}

/** Plain decimal text: digits, optionally a point and digits (no sign, exponent or spaces). */
const DECIMAL_TEXT = /^\d+(\.\d+)?$/;

/** The initial amount of a whole-share run, or a refusal with the reason. */
function wholeSharesAmount(ws: WholeShares): number {
  if (ws.currency !== 'USD') {
    throw new Error(
      `Whole shares in ${JSON.stringify(ws.currency)} are refused: only USD for now (base-currency cash and FX come later).`,
    );
  }
  if (typeof ws.initialAmount !== 'string' || !DECIMAL_TEXT.test(ws.initialAmount)) {
    throw new Error(
      `Whole shares: the initial amount ${JSON.stringify(ws.initialAmount)} is not plain decimal text.`,
    );
  }
  const amount = Number(ws.initialAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Whole shares: the initial amount must be above 0 (${ws.initialAmount}).`);
  }
  return amount;
}

/**
 * Relative distance within which a split's share product counts as the whole number (float noise
 * and split ratios given to a few decimals); also the residual cash's allowance below 0.
 */
const NEAR_WHOLE = 1e-9;
/**
 * Relative distance within which a sizing quotient counts as the whole number: float noise only
 * (a few ulps, about 1e-16), 1000 times below the residual's allowance (`NEAR_WHOLE`), so a snap
 * never spends more than float noise and never trips the residual check.
 */
const SIZING_NOISE = 1e-12;

const usd = (amount: number): UsdAmount => ({ amount, currency: 'USD' });

/**
 * The whole-share book (docs/indicators.md "Equity curves", "Whole shares"; requirements 05
 * "Execution model", small amounts): whole share counts and a USD residual cash, sized at each
 * trade on a budget that sets the sale cost of everything held aside first, so the residual
 * never goes below 0. Float64 amounts (estimates).
 */
function wholeBook(deps: {
  initial: number;
  costRate: number;
  cashDay: (date: TradingDate) => number;
  barOn: (ticker: string, date: TradingDate) => RawBar;
  span: (ticker: string, prev: TradingDate, date: TradingDate) => Span;
  covered: (prev: TradingDate, date: TradingDate) => TradingDate[];
}): Book & { trades: WholeShareTrade[] } {
  const { initial, costRate: c } = deps;
  let shares = new Map<string, number>();
  let cash = initial;
  let entered = false;
  let costs = 0;
  let switches = 0;
  const trades: WholeShareTrade[] = [];
  const price = (ticker: string, date: TradingDate, at: ExecutionPoint): number => {
    const bar = deps.barOn(ticker, date);
    const p = at === 'open' ? bar.open : bar.close;
    if (p === undefined) throw new Error(`${ticker} has no open on ${date}.`);
    return p;
  };

  return {
    trades,
    grow(prev, date, segment) {
      if (!entered || segment === 'intraday') return;
      // Each held ticker's bars over the step, by date: its gap bars at their close, the
      // session's bar at the part's end price (the open for the night, the close for the day).
      const byDay = new Map<TradingDate, [string, RawBar, number][]>();
      for (const ticker of shares.keys()) {
        const { gap, bar } = deps.span(ticker, prev, date);
        const end = segment === 'overnight' ? bar.open : bar.close;
        if (end === undefined) throw new Error(`${ticker} has no open on ${date}.`);
        for (const [b, p] of [...gap.map((m) => [m, m.close] as const), [bar, end] as const]) {
          byDay.set(b.date, [...(byDay.get(b.date) ?? []), [ticker, b, p]]);
        }
      }
      for (const day of deps.covered(prev, date)) {
        // The residual earns the day's cash rate, like CASH_USD; read only while the cash at the
        // start of the day is above 0 (before that day's dividend or fraction arrives).
        if (cash > 0) cash *= 1 + deps.cashDay(day);
        // Ex-date: split first (a fraction paid as cash), then the dividend on the shares kept.
        for (const [ticker, b, p] of byDay.get(day) ?? []) {
          const n = shares.get(ticker)!;
          const split = n * b.splitFactor;
          const whole = Math.round(split);
          const snapped = Math.abs(split - whole) <= NEAR_WHOLE * Math.abs(split);
          const kept = snapped ? whole : Math.floor(split);
          if (!snapped) cash += (split - kept) * p;
          cash += kept * b.divCash;
          shares.set(ticker, kept);
        }
        byDay.delete(day);
      }
      if (byDay.size > 0) {
        throw new Error(`Bars on ${[...byDay.keys()].join(', ')} fall on no covered day.`);
      }
      shares = new Map([...shares].filter(([, n]) => n > 0));
    },
    trade(to, date, at) {
      const target = new Map<string, number>();
      for (const h of to) {
        // An assertion: a ticker listed twice is refused up front (backtest); a Map would
        // otherwise keep one of its weights silently.
        if (target.has(h.ticker)) {
          throw new Error(`${h.ticker} is listed twice in the holdings traded on ${date}.`);
        }
        target.set(h.ticker, h.weight);
      }
      const tickers = [...new Set([...shares.keys(), ...target.keys()])]
        .filter((t) => t !== CASH_USD)
        .sort();
      const prices = new Map(tickers.map((t) => [t, price(t, date, at)]));
      for (const [t, p] of prices) {
        if (!(p > 0) || !Number.isFinite(p)) {
          throw new Error(
            `${t} is priced ${p} at the ${at} of ${date}: whole shares cannot be bought or sold.`,
          );
        }
      }
      let held = 0;
      for (const [t, n] of shares) held += n * prices.get(t)!;
      const value = cash + held;
      const budget = value - c * held;
      const next = new Map<string, number>();
      const zeroShares: string[] = [];
      for (const [t, w] of target) {
        if (t === CASH_USD) continue;
        // x = (weight x B) / (100 x p x (1 + c)); within 1e-12 (relative, float noise only) of a
        // whole number it is that number (58 x 100 / 200 must give 29, not 28.999...), then floor.
        const x = (w * budget) / (100 * prices.get(t)! * (1 + c));
        const near = Math.round(x);
        const n = Math.max(
          0,
          Math.floor(Math.abs(x - near) <= SIZING_NOISE * Math.abs(x) ? near : x),
        );
        next.set(t, n);
        if (n === 0) zeroShares.push(t);
      }
      let traded = 0;
      for (const t of tickers) {
        traded += Math.abs((next.get(t) ?? 0) - (shares.get(t) ?? 0)) * prices.get(t)!;
      }
      let bought = 0;
      for (const [t, n] of next) bought += n * prices.get(t)!;
      const cost = c * traded;
      let residual = value - bought - cost;
      if (residual < 0) {
        // Exact arithmetic keeps it at 0 or above (docs/indicators.md "Whole shares"), up to the
        // sizing's snap (at most 1e-12 x B) and float noise; below 0 by more than 1e-9 x V is a
        // fault, never a silent clamp.
        if (residual < -NEAR_WHOLE * value) {
          throw new Error(`Whole shares on ${date}: the residual cash ${residual} is below 0.`);
        }
        residual = 0;
      }
      shares = new Map([...next].filter(([, n]) => n > 0));
      cash = residual;
      costs += cost / value;
      if (entered) switches++;
      entered = true;
      trades.push({
        date,
        at,
        value: usd(value),
        shares: Object.fromEntries(next),
        zeroShares,
        residualCash: usd(residual),
        costs: usd(cost),
      });
    },
    close(date) {
      if (!entered) return { equity: 1, weights: {}, value: initial };
      let value = cash;
      const parts: [string, number][] = [];
      for (const [t, n] of shares) {
        const v = n * deps.barOn(t, date).close;
        parts.push([t, v]);
        value += v;
      }
      if (cash > 0) parts.push([CASH_USD, cash]);
      return {
        equity: value / initial,
        weights: Object.fromEntries(parts.map(([t, v]) => [t, v / value])),
        value,
      };
    },
    costs: () => costs,
    switches: () => switches,
  };
}

/**
 * What a backtest may hold, as base tickers: every allocation and the safe state (the strategy's
 * own lists), and what the days hold (for a caller passing days only).
 */
function holdableOf(input: Pick<BacktestInput, 'strategy' | 'days'>): string[] {
  return heldTickers([
    ...(input.strategy.allocations ?? []).flatMap((a) => a.holdings),
    ...(input.strategy.safeState?.holdings ?? []),
    ...input.days.flatMap((d) => d.holdings),
  ]);
}

/**
 * Covered days (docs/indicators.md "Equity curves", "Returns"): for a step from session `prev`
 * to session `date`, the dates strictly between them on which any ticker the strategy may hold
 * (`holdable`, base tickers) has a bar, then `date` itself.
 */
function coveredDays(
  holdable: readonly string[],
  bars: Record<string, RawBar[]>,
): (prev: TradingDate, date: TradingDate) => TradingDate[] {
  const dates = [...new Set(holdable.flatMap((t) => (bars[t] ?? []).map((b) => b.date)))].sort();
  return (prev, date) => {
    let lo = 0;
    let hi = dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid]! <= prev) lo = mid + 1;
      else hi = mid;
    }
    const out: TradingDate[] = [];
    for (let j = lo; j < dates.length && dates[j]! < date; j++) out.push(dates[j]!);
    out.push(date);
    return out;
  };
}

/**
 * Every date a backtest of these inputs may read the cash rate on (for grading it; requirements
 * 04, data health wherever a number is computed): each session after the first and each covered
 * day between two sessions, in date order. Cash, financing and the whole-share residual read the
 * rate on these days only.
 */
export function rateReadDates(
  input: Pick<BacktestInput, 'strategy' | 'days' | 'bars'>,
): TradingDate[] {
  const holdable = holdableOf(input);
  const all = sessions(input.days, input.bars, holdable);
  const covered = coveredDays(holdable, input.bars);
  const out: TradingDate[] = [];
  for (let i = 1; i < all.length; i++) out.push(...covered(all[i - 1]!, all[i]!));
  return out;
}

/**
 * Whether the strategy may hold CASH_BASE (any allocation's or the safe state's holdings): its
 * backtest then needs the base currency, the deposit rate and, unless the base currency is USD,
 * the FX rate (docs/indicators.md "Base-currency cash").
 */
export function mayHoldCashBase(
  strategy: Partial<Pick<Strategy, 'safeState' | 'allocations'>>,
): boolean {
  return allHoldings({ strategy, days: [] }).some((h) => h.ticker === CASH_BASE);
}

/** An ISO 4217 code as the base currency is given: three capital letters. */
const CURRENCY_CODE = /^[A-Z]{3}$/;

/** Every holding a backtest of these inputs may take: allocations, the safe state and the days. */
function allHoldings(input: {
  strategy: Partial<Pick<Strategy, 'safeState' | 'allocations'>>;
  days: readonly StrategyDay[];
}): Holding[] {
  return [
    ...(input.strategy.allocations ?? []).flatMap((a) => a.holdings),
    ...(input.strategy.safeState?.holdings ?? []),
    ...input.days.flatMap((d) => d.holdings),
  ];
}

export function backtest(input: BacktestInput): BacktestResult {
  const { strategy } = input;
  // The version's frozen model (or a draft's current one): synthetic leverage and rebalancing.
  const model = requireModel(strategy, 'backtest');
  const baseCurrency = input.baseCurrency;
  if (baseCurrency !== undefined && !CURRENCY_CODE.test(baseCurrency)) {
    throw new Error(
      `The base currency ${JSON.stringify(baseCurrency)} is not an ISO 4217 code (three capital letters).`,
    );
  }
  // CASH_BASE (docs/indicators.md "Base-currency cash") needs the base currency, and converts
  // (FX and the FX spread) unless the base currency is USD.
  const holdsBase = allHoldings(input).some((h) => h.ticker === CASH_BASE);
  if (holdsBase && baseCurrency === undefined) {
    throw new Error(
      `${CASH_BASE} needs the base currency: the strategy may hold it and no base currency is given.`,
    );
  }
  const converts = holdsBase && baseCurrency !== 'USD';
  // An omitted cost is unknown, not 0, unless the caller says so (stored pre-C2 versions, parity).
  // The FX spread is read only where a trade can convert.
  if (input.omittedCostsAsZero !== true) {
    for (const field of [
      'slippageBps',
      'feePct',
      ...(converts ? (['fxSpreadPct'] as const) : []),
    ] as const) {
      if (strategy.costs[field] === undefined) {
        throw new Error(
          `costs not resolved: ${field}; resolve with the install's broker_costs first`,
        );
      }
    }
  }
  // A holding the model does not compute (`saku-v0`: L < 0, a written SW or SP; `testfol`:
  // 0 < L < 1) is refused before anything is computed (requirements 05, ./synthetic).
  refuseUncomputedHoldings(model.synthetic, allHoldings(input), 'The backtest');
  const decided = new Map(input.days.map((d) => [d.date, d]));
  const holdable = holdableOf(input);
  const initial = input.wholeShares && wholeSharesAmount(input.wholeShares);
  const days = sessions(input.days, input.bars, holdable).map((date) => {
    const day = decided.get(date);
    if (day) return { date, holdings: day.holdings, decided: true };
    if (!strategy.safeState) {
      throw new Error(`${date} has no decision and the strategy no safe state to take.`);
    }
    return { date, holdings: strategy.safeState.holdings, decided: false };
  });
  const costRate = (strategy.costs.slippageBps ?? 0) / 10_000 + (strategy.costs.feePct ?? 0) / 100;
  const index = new Map<string, Map<TradingDate, number>>();
  const positionOf = (ticker: string, date: TradingDate): [RawBar[], number | undefined] => {
    const list = input.bars[ticker];
    if (!list) throw new Error(`No bars for ${ticker}.`);
    let byDate = index.get(ticker);
    if (!byDate) {
      byDate = new Map(list.map((b, i) => [b.date, i]));
      index.set(ticker, byDate);
    }
    return [list, byDate.get(date)];
  };
  const span = (ticker: string, prev: TradingDate, date: TradingDate): Span => {
    const [list, i] = positionOf(ticker, date);
    if (i === undefined) throw new Error(`${ticker} has no bar on ${date}.`);
    const [, k] = positionOf(ticker, prev);
    if (k === undefined || k >= i) {
      throw new Error(
        `${ticker} has no bar on ${prev}, the session before ${date}: its move from there is unknown.`,
      );
    }
    return { base: list[k]!, gap: list.slice(k + 1, i), bar: list[i]! };
  };
  const covered = coveredDays(holdable, input.bars);
  const barOn = (ticker: string, date: TradingDate): RawBar => {
    const [list, i] = positionOf(ticker, date);
    if (i === undefined) throw new Error(`${ticker} has no bar on ${date}.`);
    return list[i]!;
  };
  const cashDay = (date: TradingDate) => {
    const rate = input.cashRate(date);
    if (rate === undefined) throw new Error(`No cash rate known for ${date}.`);
    return rate / 100 / 252;
  };
  // CASH_BASE's day: the deposit rate in force on the date / 100 / 252, as CASH_USD's.
  const depositDay = (date: TradingDate) => {
    const rate = input.depositRate?.(date);
    if (rate === undefined) {
      throw new Error(`No deposit rate known for ${date}: ${CASH_BASE} is held (never 0).`);
    }
    if (!Number.isFinite(rate)) {
      throw new Error(`The deposit rate for ${date} is ${rate}, not a finite number.`);
    }
    return rate / 100 / 252;
  };
  /** The session's FX as CASH_BASE needs it: known, finite and above 0, or why it is not. */
  const fxOf = (date: TradingDate): FxRead => {
    const fx = input.fxRate?.(date);
    if (fx === undefined) return { reason: `no FX rate (USD${baseCurrency}) known for ${date}` };
    if (!Number.isFinite(fx) || fx <= 0) {
      return { reason: `the FX rate (USD${baseCurrency}) for ${date} is ${fx}, not above 0` };
    }
    return { fx };
  };
  /** CASH_BASE's growth over part of a step: the deposit rate per covered day, in date order. */
  const depositGrowth = (prev: TradingDate, date: TradingDate, segment: Segment): number => {
    if (segment === 'intraday') return 1;
    let growth = 1;
    for (const d of covered(prev, date)) growth *= growthOf(CASH_BASE, d, depositDay(d));
    return growth;
  };
  // One covered day of a holding (requirements 05: synthetic leverage is daily), by the model's
  // `synthetic` (docs/indicators.md "Version freeze"; parameters and defaults in ./synthetic):
  // - `saku-v0`: L x the base's return that day, minus (L - 1) x that day's cash rate / 100 / 252
  //   and E / 100 / 252 (SW 1, SP 0, E 0 unless written); no -100% floor (a day whose growth is
  //   at or below 0 fails the run, except the open value under `next_open`, which is 0).
  // - `testfol`: L x r - SW x (L - 1) x (cash rate + SP) / 100 / 252 - E / 100 / 252 (cash rate,
  //   SP and E in percent a year), floored at -100% (`floors`, below).
  // A plain ticker (L 1, nothing written) is its base return to the bit under both: no financing
  // (L - 1 is 0 and the rate is not read) and E 0.
  const synthetic = model.synthetic;
  const dayReturn = (
    ticker: string,
    t: ReturnType<typeof parseTicker>,
    r: number,
    date: TradingDate,
  ): number => {
    switch (synthetic) {
      case 'saku-v0': {
        const lr = t.leverage * r;
        const financing = readsCashRate(ticker) ? (t.leverage - 1) * cashDay(date) : 0;
        return lr - financing - (t.expensePct ?? 0) / 100 / 252;
      }
      case 'testfol': {
        const p = syntheticParams(synthetic, t);
        const financing = readsCashRate(ticker)
          ? p.swap * (p.leverage - 1) * (cashDay(date) + p.spreadPct / 100 / 252)
          : 0;
        return p.leverage * r - financing - p.expensePct / 100 / 252;
      }
      default:
        return unknownModelValue('synthetic', synthetic);
    }
  };
  /**
   * The -100% floor (docs/indicators.md "Synthetic leverage"): only under `testfol`. A synthetic
   * holding whose day return (or `next_open` open value) is at or below -100% is 0 from there,
   * and the day is listed (`floored`). Only a finite synthetic return from a base return that is
   * finite and above -100% is floored; anything else fails the run (bad data, never a wipe-out).
   */
  const floors = ((): boolean => {
    switch (synthetic) {
      case 'saku-v0':
        return false;
      case 'testfol':
        return true;
      default:
        return unknownModelValue('synthetic', synthetic);
    }
  })();
  const floored: FlooredDay[] = [];
  const flooredSeen = new Set<string>();
  const floor = (ticker: string, date: TradingDate, baseReturn: number) => {
    const key = `${ticker}\u0000${date}`;
    if (flooredSeen.has(key)) return;
    flooredSeen.add(key);
    floored.push({ ticker, date, baseReturn });
  };
  /** Under `testfol`: a base return a synthetic holding is computed from, refused unless usable. */
  const usableBase = (ticker: string, base: string, date: TradingDate, r: number) => {
    if (floors && !(Number.isFinite(r) && r > -1)) {
      throw new Error(
        `${base} on ${date}: a return of ${r} is not above -100%; ${ticker} is not floored on bad data, the backtest stops.`,
      );
    }
  };
  /** Under `testfol`: a synthetic value that is not a number fails, never floored. */
  const finiteSynthetic = (ticker: string, date: TradingDate, v: number, what: string) => {
    if (!Number.isFinite(v)) {
      throw new Error(`${ticker} on ${date}: ${what} ${v} is not a number; the backtest stops.`);
    }
  };
  /**
   * A synthetic ticker's value at the open of `date` per 1 at the close before, and at the close
   * (docs/indicators.md "Synthetic leverage", with `next_open` a daily-reset fund): 1 + the daily
   * formula on the night's base return (the base's previous bar's close to this open, with the
   * ex-date dividend and split), and on the session's close-to-close base return. The previous
   * bar is the base's last stored bar before `date`, whatever session it is on (a ticker bought
   * at this open need not have a bar on the session before; a held one is checked by `span`).
   */
  const syntheticSession = (
    ticker: string,
    t: ReturnType<typeof parseTicker>,
    date: TradingDate,
  ) => {
    const [list, i] = positionOf(t.base, date);
    if (i === undefined) throw new Error(`${t.base} has no bar on ${date}.`);
    if (i === 0) {
      throw new Error(`${t.base} has no bar before ${date}: ${ticker}'s night move is unknown.`);
    }
    const last = list[i - 1]!;
    const bar = list[i]!;
    // An open of 0, below 0 or not a number is bad data, never a fund worth 0 (fault, not floor).
    if (bar.open === undefined || !Number.isFinite(bar.open) || !(bar.open > 0)) {
      throw new Error(`${t.base} has no usable open on ${date}.`);
    }
    const night = assetReturn(last, bar, 'overnight', t.base);
    const day = assetReturn(last, bar, 'day', t.base);
    usableBase(ticker, t.base, date, night);
    usableBase(ticker, t.base, date, day);
    return {
      open: 1 + dayReturn(ticker, t, night, date),
      close: 1 + dayReturn(ticker, t, day, date),
      night,
      day,
    };
  };
  /** An open value at or below 0 (`next_open`): the holding is 0 from that open. */
  const deadAtOpen = (ticker: string, t: ReturnType<typeof parseTicker>, date: TradingDate) =>
    syntheticSession(ticker, t, date).open <= 0;
  /** A ticker with parameters (`X?L=3`): synthetic, built from its base's returns. */
  const isSynthetic = (ticker: string, t: ReturnType<typeof parseTicker>) => ticker !== t.base;
  /**
   * A holding's return over part of the session `date`, `prev` the session before. Without a
   * gap, one day as before (to the bit); over a gap, the covered days compound in date order,
   * each with its own rate; a ticker without a bar on a covered day has a 0 return there.
   *
   * Split at the open (`next_open`, docs/indicators.md "Synthetic leverage"): a synthetic
   * ticker's night is its value at the open (Vo) less 1, its day (close value) / Vo - 1, so the
   * session compounds exactly to the daily formula. A Vo at or below 0 is 0 (null: the book
   * holds it at 0 from then on), on every `next_open` session, traded or not: from the overnight
   * part, from a whole session without a trade (its open is checked first), and for a holding
   * bought at that open (testfol's -100% floor semantics: no failure, the rest continues). A
   * plain ticker keeps open-to-close for the day part.
   */
  const holdingReturn = (
    ticker: string,
    prev: TradingDate,
    date: TradingDate,
    segment: Segment,
  ): number | null => {
    if (segment === 'intraday') {
      if (isCash(ticker)) return 0;
      const t = parseTicker(ticker);
      if (!isSynthetic(ticker, t)) {
        const bar = barOn(t.base, date);
        return assetReturn(bar, bar, 'intraday', t.base);
      }
      const v = syntheticSession(ticker, t, date);
      if (!Number.isFinite(v.open)) {
        throw new Error(`${ticker} is worth ${v.open} at the open of ${date}: not a number.`);
      }
      // Bought at an open where it is worth 0 or less: 0 from that open.
      if (v.open <= 0) {
        if (floors) floor(ticker, date, v.night);
        return null;
      }
      if (floors) {
        // testfol: the open-to-close part floored too (a close value at or below 0 is 0).
        finiteSynthetic(ticker, date, v.close, 'the close value');
        if (v.close <= 0) {
          floor(ticker, date, v.day);
          return null;
        }
      }
      return v.close / v.open - 1;
    }
    const days = covered(prev, date);
    if (ticker === CASH_USD) {
      if (days.length === 1) return cashDay(date);
      let growth = 1;
      for (const d of days) growth *= growthOf(ticker, d, cashDay(d));
      return growth - 1;
    }
    if (ticker === CASH_BASE) {
      // Only with base USD (no FX): the deposit rate per covered day. A converting CASH_BASE is
      // held in base units by the book (`depositGrowth`, valued at each session's FX).
      if (converts) throw new Error(`${CASH_BASE} in base units is grown by the book.`);
      let growth = 1;
      for (const d of days) growth *= growthOf(ticker, d, depositDay(d));
      return growth - 1;
    }
    const t = parseTicker(ticker);
    const s = span(t.base, prev, date);
    // The session's open (synthetic, `next_open`): an open value at or below 0 is 0. In the
    // overnight part the night's return is that open value less 1; a whole session without a
    // trade checks its open value first, after the covered days before it.
    const openCheck = segment === 'day' && strategy.execution === 'next_open';
    const worthless = (d: TradingDate, r: number) =>
      d === date &&
      isSynthetic(ticker, t) &&
      (segment === 'overnight'
        ? Number.isFinite(r) && 1 + r <= 0
        : openCheck && deadAtOpen(ticker, t, date));
    const synth = isSynthetic(ticker, t);
    /**
     * One covered day `d` with the base's return `r` on it: the day return, or null when the
     * holding is 0 from there. Under `testfol` a synthetic holding is floored at -100% on every
     * covered day, and on an untraded `next_open` session its open value is floored first, then
     * the session's day (docs/indicators.md "Synthetic leverage"); `saku-v0` only zeroes the
     * `next_open` open value.
     */
    const oneDay = (d: TradingDate, r: number): number | null => {
      if (!(floors && synth)) {
        const dr = dayReturn(ticker, t, r, d);
        return worthless(d, dr) ? null : dr;
      }
      usableBase(ticker, t.base, d, r);
      if (d === date && openCheck) {
        const v = syntheticSession(ticker, t, date);
        finiteSynthetic(ticker, date, v.open, 'the open value');
        if (v.open <= 0) {
          floor(ticker, date, v.night);
          return null;
        }
      }
      const dr = dayReturn(ticker, t, r, d);
      finiteSynthetic(ticker, d, dr, 'the day return');
      if (1 + dr <= 0) {
        floor(ticker, d, r);
        return null;
      }
      return dr;
    };
    if (days.length === 1) {
      if (s.gap.length > 0)
        throw new Error(`${t.base} has a bar on no covered day before ${date}.`);
      return oneDay(date, assetReturn(s.base, s.bar, segment, t.base));
    }
    let growth = 1;
    let last = s.base;
    let g = 0;
    for (const d of days) {
      let r = 0;
      if (d === date) r = assetReturn(last, s.bar, segment, t.base);
      else if (s.gap[g]?.date === d) {
        r = totalReturn(last, s.gap[g]!);
        last = s.gap[g++]!;
      }
      const dr = oneDay(d, r);
      if (dr === null) return null;
      growth *= growthOf(ticker, d, dr);
    }
    if (g !== s.gap.length)
      throw new Error(`${t.base} has a bar on no covered day before ${date}.`);
    return growth - 1;
  };

  let whole: ReturnType<typeof wholeBook> | undefined;
  if (initial !== undefined) {
    // Assumed (spec 2026-11-02 base-currency): a base-currency residual next to the USD one would
    // need its own sizing, conversion and FX rules; refused rather than modeled.
    if (holdsBase) {
      throw new Error(
        `Whole shares are refused with ${CASH_BASE}: a base-currency cash balance is not modeled with whole shares yet.`,
      );
    }
    // A synthetic ticker has no traded price: one built from its returns would depend on the
    // backtest's start date, so its share counts would mean nothing.
    const synthetic = allHoldings(input).find(
      (h) => h.ticker !== CASH_USD && h.ticker !== parseTicker(h.ticker).base,
    );
    if (synthetic) {
      throw new Error(
        `Whole shares are refused with a synthetic ticker (${synthetic.ticker}): it has no traded price, so its share count would depend on the backtest's start date.`,
      );
    }
    // One share count per ticker: a target listing one twice is refused before anything runs.
    for (const target of [
      ...(strategy.allocations ?? []).map((a) => a.holdings),
      ...(strategy.safeState ? [strategy.safeState.holdings] : []),
      ...input.days.map((d) => d.holdings),
    ]) {
      const twice = target.find((h, i) => target.findIndex((x) => x.ticker === h.ticker) !== i);
      if (twice) throw new Error(`Whole shares: ${twice.ticker} is listed twice in one target.`);
    }
    // Prices as traded: a share count on today's split basis is not one anyone held.
    for (const base of holdable) {
      if (input.bars[base]!.some((b) => b.closeIsSplitAdjusted)) {
        throw new Error(`Whole shares need prices as traded: ${base}'s bars are split-adjusted.`);
      }
    }
    // Below 1 the budget (value - c x held) stays above 0, so the residual cannot go below 0.
    if (!(costRate >= 0 && costRate < 1)) {
      throw new Error(`Whole shares need a cost rate from 0 to below 100% (${costRate}).`);
    }
    // `drift` (docs/indicators.md "Version freeze"): share counts are kept until the allocation
    // changes, so the weights drift; no other rebalancing rule is built yet.
    const rebalance = model.rebalance;
    switch (rebalance) {
      case 'drift':
        break;
      default:
        unknownModelValue('rebalance', rebalance);
    }
    if (days.length > 0) {
      whole = wholeBook({ initial, costRate, cashDay, barOn, span, covered });
    }
  }
  // Only a strategy that may convert reads the FX spread (an omitted one is 0 only for callers
  // that read omitted costs as 0).
  const spreadRate = converts ? (strategy.costs.fxSpreadPct ?? 0) / 100 : undefined;
  const book: Book =
    whole ??
    fractionalBook(
      model.rebalance,
      costRate,
      holdingReturn,
      spreadRate,
      converts ? { fx: fxOf, growth: depositGrowth } : undefined,
    );

  const points: EquityPoint[] = [];
  const pushPoint = (date: TradingDate, isDecided: boolean, traded: boolean) => {
    const c = book.close(date);
    points.push({
      date,
      decided: isDecided,
      equity: c.equity,
      ...(c.unknown && { unknown: c.unknown }),
      weights: c.weights,
      ...(c.value !== undefined && { value: usd(c.value) }),
      traded,
    });
  };

  // `pending`: holdings decided at a close, waiting for their execution time.
  let pending: Holding[] | undefined;
  let held: Holding[] | undefined;
  days.forEach((day, i) => {
    let traded = false;
    // A curve whose equity reached 0 ends at 0 there: one point per session, no trade.
    if (book.ended?.()) {
      pushPoint(day.date, day.decided, false);
      return;
    }
    if (i > 0) {
      const prev = days[i - 1]!.date;
      if (strategy.execution === 'next_open' && pending) {
        book.grow(prev, day.date, 'overnight');
        // Worthless at the open: nothing is left to trade.
        if (!book.ended?.()) {
          book.trade(pending, day.date, 'open');
          held = pending;
          pending = undefined;
          traded = true;
          book.grow(prev, day.date, 'intraday');
        }
      } else {
        book.grow(prev, day.date, 'day');
        if (strategy.execution === 'next_close' && pending && !book.ended?.()) {
          book.trade(pending, day.date, 'close');
          held = pending;
          pending = undefined;
          traded = true;
        }
      }
    }
    const wanted = pending ?? held;
    if (!wanted || !sameHoldings(wanted, day.holdings)) {
      if (strategy.execution === 'same_close') {
        book.trade(day.holdings, day.date, 'close');
        held = day.holdings;
        traded = true;
      } else {
        pending = held && sameHoldings(held, day.holdings) ? undefined : day.holdings;
      }
    }
    pushPoint(day.date, day.decided, traded);
  });
  const conversions = book.conversions?.();
  return {
    points,
    switches: book.switches(),
    costs: book.costs(),
    ...(input.wholeShares && {
      wholeShares: {
        initialAmount: { amount: input.wholeShares.initialAmount, currency: 'USD' as const },
        trades: whole?.trades ?? [],
      },
    }),
    ...(baseCurrency !== undefined && { base: baseSeries(points, baseCurrency, input.fxRate) }),
    ...(conversions && { conversions }),
    ...(floored.length > 0 && { floored }),
  };
}

/**
 * The base-currency series (docs/indicators.md "Base currency"): each point's equity (and whole-
 * share value) x the session's FX, known before its open. Unknown or invalid FX gives that point
 * no base value (null), listed; it never fails the run (FX health affects only base-currency
 * valuation). With base USD the FX is 1 and the series equals the USD one.
 */
function baseSeries(
  points: readonly EquityPoint[],
  currency: string,
  fxRate: BacktestInput['fxRate'],
): BaseCurrencyResult {
  const unknownFx: TradingDate[] = [];
  const invalidFx: TradingDate[] = [];
  const out: BasePoint[] = points.map((p) => {
    let fx: number | undefined = 1;
    if (currency !== 'USD') {
      fx = fxRate?.(p.date);
      if (fx === undefined) unknownFx.push(p.date);
      else if (!Number.isFinite(fx) || fx <= 0) {
        invalidFx.push(p.date);
        fx = undefined;
      }
    }
    if (fx === undefined || p.equity === null) {
      return { date: p.date, equity: null, ...(p.value && { value: null }) };
    }
    return {
      date: p.date,
      equity: p.equity * fx,
      ...(p.value && { value: { amount: p.value.amount * fx, currency } }),
    };
  });
  return { currency, points: out, unknownFx, invalidFx };
}

/** A point with a value (`equity` not null). */
export type PricedPoint = EquityPoint & { equity: number };

/**
 * The points as priced points, for a reader that needs every value (summary, metrics), or a
 * failure naming the first point without one: never skipped, never read as 0.
 */
export function pricedPoints(points: readonly EquityPoint[]): PricedPoint[] {
  const missing = points.find((p) => p.equity === null);
  if (missing) {
    throw new Error(
      `The equity of ${missing.date} is unknown (${missing.unknown?.reason ?? 'no reason given'}).`,
    );
  }
  return points as PricedPoint[];
}

/**
 * Compound annual growth over calendar time, and the deepest fall from a previous peak. With
 * fewer than 2 priced points, or on a wiped-out curve (a point's equity at or below 0), neither
 * is known: undefined, never 0 and never -100% (docs/analytics.md: no number for input too short
 * to give one; item 13: a wiped-out curve gives no metric).
 */
export function summary(points: EquityPoint[]): {
  cagr: number | undefined;
  maxDrawdown: number | undefined;
} {
  const known = pricedPoints(points);
  if (known.length < 2 || known.some((p) => !(p.equity > 0))) {
    return { cagr: undefined, maxDrawdown: undefined };
  }
  const first = known[0]!;
  const last = known.at(-1)!;
  const years = (Date.parse(last.date) - Date.parse(first.date)) / (365.25 * 86_400_000);
  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of known) {
    peak = Math.max(peak, p.equity);
    maxDrawdown = Math.min(maxDrawdown, p.equity / peak - 1);
  }
  return { cagr: (last.equity / first.equity) ** (1 / years) - 1, maxDrawdown };
}
