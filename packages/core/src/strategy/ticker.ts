// The one grammar of a holding's or operand's ticker (docs/indicators.md "Equity curves",
// "Synthetic leverage"; docs/analytics.md `averageExposure`; spec 2026-11-01 ticker-grammar).
// The schema, the backtest and the metrics read a ticker only through `parseTicker`, so a ticker
// means one thing everywhere, and a malformed one is refused rather than read loosely (Pillar 1:
// `Number('')` is 0, so `X?L=` would otherwise hold X at no leverage).
//
//   ticker  = base | base "?" param *( "&" param )
//   param   = ("L" | "E" | "SW" | "SP") "=" decimal    each key at most once, in any order
//   decimal = ["-"] digits [ "." digits ]    no exponent, no "+", no spaces, no escapes
//   base    = one or more characters, none of them whitespace or ? & = %
//
// L (leverage) is finite and not 0 (L < 0 an inverse fund; requirements 05, C43), 1 when absent.
// E (expense, percent a year) is finite and >= 0; SW (swap multiplier) is finite and >= 0; SP
// (spread, percent a year) is from 0 to 10, and a written SP with L < 0 is refused until the
// testfol check of its sign (requirements 05, a Saku choice). An omitted E, SW or SP stays
// undefined here: the engine model resolves it (`synthetic: testfol`'s defaults, or saku-v0's).
// testfol's FR key is refused, permanently: Saku finances with the cash rate (requirements 05).
// CASH_USD and CASH_BASE take no parameters (they accrue a cash or deposit rate; a leverage or an
// expense on them means nothing defined). The grammar's limits are the same under every model;
// a model that cannot compute a parameter refuses it in the engine.

export const CASH_USD = 'CASH_USD';
/**
 * The base currency's cash, earning its deposit rate (requirements 05 "Cash"; docs/indicators.md
 * "Base-currency cash"). A holding only: it has no bars.
 */
export const CASH_BASE = 'CASH_BASE';
/** Whether the ticker is one of the cash holdings (no bars; no parameters). */
export const isCash = (ticker: string): boolean => ticker === CASH_USD || ticker === CASH_BASE;

const BASE = /^[^\s?&=%]+$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const KEYS = ['L', 'E', 'SW', 'SP'] as const;
/** The written SP's upper bound, percent a year (requirements 05, a Saku choice). */
const SP_MAX = 10;

export interface ParsedTicker {
  base: string;
  /** L: 1 without it. */
  leverage: number;
  /** E, percent a year, as written; undefined without it (the engine model's default). */
  expensePct?: number;
  /** SW, the swap multiplier, as written; undefined without it (the engine model's default). */
  swap?: number;
  /** SP, the spread in percent a year, as written; undefined without it (the model's default). */
  spreadPct?: number;
}

type Read = { ok: true; value: ParsedTicker } | { ok: false; reason: string };

function read(ticker: string): Read {
  const fail = (reason: string): Read => ({ ok: false, reason });
  if (typeof ticker !== 'string' || ticker === '') return fail('a ticker is required');
  const q = ticker.indexOf('?');
  const base = q < 0 ? ticker : ticker.slice(0, q);
  if (!BASE.test(base)) {
    return fail(
      `"${ticker}": the ticker before "?" must be non-empty, without spaces or the characters ? & = %`,
    );
  }
  const parsed: ParsedTicker = { base, leverage: 1 };
  if (q < 0) return { ok: true, value: parsed };
  if (isCash(base)) return fail(`"${ticker}": ${base} takes no parameters`);
  const query = ticker.slice(q + 1);
  const seen = new Set<string>();
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    if (key === 'FR') {
      return fail(
        `"${ticker}": FR (financing rate) is not a Saku parameter: Saku finances with the cash ` +
          'rate; remove FR',
      );
    }
    if (!(KEYS as readonly string[]).includes(key)) {
      return fail(
        `"${ticker}": unknown parameter "${key}"; write the ticker as BASE?L=3&E=0.9 (L, E, SW ` +
          'and SP only)',
      );
    }
    if (seen.has(key)) return fail(`"${ticker}": ${key} is given twice; give it once`);
    seen.add(key);
    const text = eq < 0 ? '' : part.slice(eq + 1);
    if (!DECIMAL.test(text)) {
      return fail(
        `"${ticker}": ${key} must be a plain decimal number such as 3 or 0.9 (no exponent, ` +
          'spaces or escapes)',
      );
    }
    // + 0 turns -0 into 0 (E=-0 is a valid 0 and L=-0 an L of 0, never a negative zero).
    const v = Number(text) + 0;
    if (!Number.isFinite(v)) return fail(`"${ticker}": ${key} is not a finite number`);
    if (key === 'L') {
      if (v === 0) return fail(`"${ticker}": L (leverage) must not be 0`);
      parsed.leverage = v;
    } else if (key === 'E') {
      if (!(v >= 0)) return fail(`"${ticker}": E (expense, percent a year) must be 0 or more`);
      parsed.expensePct = v;
    } else if (key === 'SW') {
      if (!(v >= 0)) return fail(`"${ticker}": SW (swap multiplier) must be 0 or more`);
      parsed.swap = v;
    } else {
      if (!(v >= 0 && v <= SP_MAX)) {
        return fail(`"${ticker}": SP (spread, percent a year) must be from 0 to ${SP_MAX}`);
      }
      parsed.spreadPct = v;
    }
  }
  // Checked after every key, so the order of L and SP does not matter.
  if (parsed.spreadPct !== undefined && parsed.leverage < 0) {
    return fail(
      `"${ticker}": SP cannot be written with L below 0 until testfol's sign of a written SP is ` +
        'checked; remove SP to use the default -0.4',
    );
  }
  return { ok: true, value: parsed };
}

/** Why the ticker is malformed (the grammar above), or undefined when it is well-formed. */
export function tickerProblem(ticker: string): string | undefined {
  const r = read(ticker);
  return r.ok ? undefined : r.reason;
}

/**
 * A holding's ticker read by the grammar above, e.g. `SPY?L=3&E=0.9` (leverage 3, expense 0.9% a
 * year; SW and SP undefined, so the engine model's defaults apply). Throws on a malformed ticker: never a 0 or NaN read silently. A parsed strategy has no
 * malformed ticker (the schema refuses it).
 */
export function parseTicker(ticker: string): ParsedTicker {
  const r = read(ticker);
  if (!r.ok) throw new Error(`Malformed ticker: ${r.reason}.`);
  return r.value;
}
