// Synthetic leverage under each engine model's `synthetic` value (requirements 05 "Synthetic
// leverage"; docs/indicators.md "Synthetic leverage", "Version freeze"): which written
// parameters a model computes, and the defaults it gives an omitted E, SW or SP.
//
// - `saku-v0` (the legacy model): SW 1, SP 0, and E 0 unless written. It was frozen before L < 0,
//   SW and SP were readable, so a holding with any of them is refused under it (never computed
//   under a guess).
// - `testfol` (requirements 05): SW 1.1 and SP sgn(L) x 0.4 (percent a year) unless written; E
//   unless written is Saku's reading of testfol's default, 0.5 x max(0, L - 1) + 0.333 x
//   max(0, -L) (percent a year; "for every point" read as linear, 0.333 as quoted). A holding
//   with 0 < L < 1 is refused before computing, until a testfol run shows how testfol finances it.
import { type EngineModel, unknownModelValue } from './engine-model';
import { type ParsedTicker, isCash, parseTicker } from './ticker';

/** A synthetic ticker's parameters with the model's defaults filled in. */
export interface SyntheticParams {
  leverage: number;
  /** E, percent a year. */
  expensePct: number;
  /** SW, the swap multiplier. */
  swap: number;
  /** SP, the spread, percent a year. */
  spreadPct: number;
}

/** testfol's defaults (requirements 05): E as Saku reads testfol's help, SW 1.1, SP sgn(L) x 0.4. */
export function testfolDefaults(leverage: number): Omit<SyntheticParams, 'leverage'> {
  return {
    expensePct: 0.5 * Math.max(0, leverage - 1) + 0.333 * Math.max(0, -leverage),
    swap: 1.1,
    spreadPct: Math.sign(leverage) * 0.4,
  };
}

/** The parameters the model computes the ticker with (written values first, then defaults). */
export function syntheticParams(
  synthetic: EngineModel['synthetic'],
  t: ParsedTicker,
): SyntheticParams {
  switch (synthetic) {
    case 'saku-v0':
      return { leverage: t.leverage, expensePct: t.expensePct ?? 0, swap: 1, spreadPct: 0 };
    case 'testfol': {
      const d = testfolDefaults(t.leverage);
      return {
        leverage: t.leverage,
        expensePct: t.expensePct ?? d.expensePct,
        swap: t.swap ?? d.swap,
        spreadPct: t.spreadPct ?? d.spreadPct,
      };
    }
    default:
      return unknownModelValue('synthetic', synthetic);
  }
}

/** 0 < L < 1: refused under `testfol` (requirements 05) until a testfol run checks it. */
export const isFractionalLeverage = (leverage: number): boolean => leverage > 0 && leverage < 1;

/**
 * Why the model does not compute a holding of this ticker, or undefined when it does. The
 * engine refuses such a holding before computing (backtest and evaluate); strategy check and
 * registration report the `testfol` one first (`strategyRefusals`, `fractionalLeverage`).
 */
export function syntheticProblem(
  synthetic: EngineModel['synthetic'],
  ticker: string,
): string | undefined {
  if (isCash(ticker)) return undefined;
  const t = parseTicker(ticker);
  switch (synthetic) {
    case 'saku-v0':
      if (t.leverage < 0 || t.swap !== undefined || t.spreadPct !== undefined) {
        return (
          `${ticker}: the saku-v0 synthetic model computes neither L below 0 nor a written SW ` +
          'or SP (it was frozen before they were readable)'
        );
      }
      return undefined;
    case 'testfol':
      if (isFractionalLeverage(t.leverage)) {
        return (
          `${ticker}: a leverage between 0 and 1 is refused until a testfol run shows how ` +
          'testfol finances it (requirements 05)'
        );
      }
      return undefined;
    default:
      return unknownModelValue('synthetic', synthetic);
  }
}

/** The first holding of these targets the model does not compute, as an error to throw. */
export function refuseUncomputedHoldings(
  synthetic: EngineModel['synthetic'],
  holdings: readonly { ticker: string }[],
  where: string,
): void {
  for (const h of holdings) {
    const problem = syntheticProblem(synthetic, h.ticker);
    if (problem !== undefined) throw new Error(`${where} refused: ${problem}.`);
  }
}
