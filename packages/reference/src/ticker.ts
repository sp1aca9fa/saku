// The one ticker grammar (docs/indicators.md "Synthetic leverage"), read independently of
// packages/core: `BASE` or `BASE?k=v[&k=v...]`, k one of `L`, `E`, `SW`, `SP`, each at most once,
// any order; v a plain decimal `-?digits[.digits]` (no exponent, `+`, spaces, hex or URL
// escapes). L finite and not 0 (1 without it); E finite and >= 0; SW finite and >= 0; SP from 0
// to 10 and never written with L < 0. E, SW and SP stay undefined when not written (the engine
// model gives their defaults). `FR` and any other key are unreadable. BASE non-empty, without
// whitespace or `? & = %`; `CASH_USD` and `CASH_BASE` take no parameters. Anything else is
// unreadable (undefined).

export interface RefTicker {
  base: string;
  L: number;
  E?: number;
  SW?: number;
  SP?: number;
}

const BASE = /^[^\s?&=%]+$/;
const PAIR = /^(L|E|SW|SP)=(-?\d+(\.\d+)?)$/;

/** The ticker's base, L and the written E, SW and SP, or undefined outside the grammar. */
export function refParseTicker(ticker: string): RefTicker | undefined {
  const q = ticker.indexOf('?');
  const base = q < 0 ? ticker : ticker.slice(0, q);
  if (!BASE.test(base)) return undefined;
  if (q < 0) return { base, L: 1 };
  if (base === 'CASH_USD' || base === 'CASH_BASE') return undefined;
  const parts = ticker.slice(q + 1).split('&');
  if (parts.length > 4) return undefined;
  const seen: Record<string, number> = {};
  for (const part of parts) {
    const m = PAIR.exec(part);
    if (!m) return undefined;
    const key = m[1]!;
    if (key in seen) return undefined;
    seen[key] = Number(m[2]);
  }
  const L = seen.L ?? 1;
  if (!Number.isFinite(L) || L === 0) return undefined;
  const out: RefTicker = { base, L };
  if ('E' in seen) {
    if (!Number.isFinite(seen.E) || !(seen.E! >= 0)) return undefined;
    out.E = seen.E! + 0;
  }
  if ('SW' in seen) {
    if (!Number.isFinite(seen.SW) || !(seen.SW! >= 0)) return undefined;
    out.SW = seen.SW! + 0;
  }
  if ('SP' in seen) {
    if (!(seen.SP! >= 0 && seen.SP! <= 10)) return undefined;
    if (L < 0) return undefined;
    out.SP = seen.SP! + 0;
  }
  return out;
}
