// The engine model (docs/indicators.md "Version freeze"; requirements 05 "Registering"; decisions
// log 2026-11-18 settle-docs, "Freeze"): which rules the engine computes a strategy with, frozen
// into each registered version so a later engine change reaches only new versions.
//
// Data only (constants and the key-set table); the reading rules are in `./model`. Kept apart so
// a test can replace CURRENT_MODEL here and prove that a stored version without a model reads
// LEGACY_MODEL, never the current one.

/**
 * The values this build computes, per key (docs/indicators.md "Version freeze", "What parse
 * accepts": each value is added with the engine code that computes it; `points` comes with points
 * bands, `testfol` with requirements 05's synthetic formula). A type alias, not an interface, so a
 * strategy holding it stays assignable to `Json`.
 */
export type EngineModel = {
  /**
   * Tolerance bands: `relative` (reference +- |reference| x t/100 on every comparison) or
   * `points` (percentage points on a comparison with a percent-unit operand, relative otherwise;
   * requirements 05 "Tolerance semantics").
   */
  bands: 'relative' | 'points';
  /**
   * Synthetic leverage: `saku-v0` (SW 1, SP 0, E 0 unless written, no -100% day floor) or
   * `testfol` (requirements 05's formula: SW 1.1, SP sgn(L) x 0.4 and E 0.5 x max(0, L - 1) +
   * 0.333 x max(0, -L) unless written, 0 < L < 1 refused, a synthetic day floored at -100%).
   */
  synthetic: 'saku-v0' | 'testfol';
  /** Weights within an allocation: `drift` (they drift until the allocation changes). */
  rebalance: 'drift';
  /** The total-return index: `first-day` (1.0 on the first stored day). */
  totalReturnBasis: 'first-day';
};

export type ModelKey = keyof EngineModel;

/**
 * The one legacy model: what every version stored before the freeze was computed with. Written
 * out on purpose and never derived from CURRENT_MODEL (docs/indicators.md "Version freeze",
 * *Legacy*): relative bands; financing with SW 1 and SP 0, and E 0 unless written; no -100%
 * floor (a day whose growth is at or below 0 fails the run, except the `next_open` open value,
 * which is 0); weights that drift until the allocation changes; the total-return index at 1.0 on
 * the first stored day.
 */
export const LEGACY_MODEL: Readonly<EngineModel> = Object.freeze({
  bands: 'relative',
  synthetic: 'saku-v0',
  rebalance: 'drift',
  totalReturnBasis: 'first-day',
});

/**
 * The model new registrations freeze and drafts run with. A separate constant: it differs from
 * LEGACY_MODEL as each engine change is built (points bands: `bands` is `points`; synthetic-testfol:
 * `synthetic` is `testfol`), and LEGACY_MODEL never changes.
 */
export const CURRENT_MODEL: Readonly<EngineModel> = Object.freeze({
  bands: 'points',
  synthetic: 'testfol',
  rebalance: 'drift',
  totalReturnBasis: 'first-day',
});

/**
 * The percent-unit indicators of `bands: points` (docs/indicators.md "Version freeze", *Points
 * units*; requirements 05 "Tolerance semantics", as testfol in v1): a comparison with one of these
 * on either side has a band in percentage points. Its own list, separate from schema PERCENTAGES
 * (C18's price-against-percentage refusal), so a change to that list never moves a frozen
 * version's bands; an indicator added later is classed when added and never reclassed here.
 */
export const POINTS_UNITS: readonly string[] = Object.freeze(['return', 'volatility', 'drawdown']);

/**
 * Per key: the key set it was added in, its legacy value (read when a stored model lacks it and
 * the version's `model_keys` is below that set) and the values this build computes
 * (docs/indicators.md "Version freeze", *What parse accepts*). Key set 1 is the freeze itself.
 */
export interface ModelKeySpec {
  set: number;
  legacy: string;
  values: readonly string[];
}
export type ModelKeyTable = Readonly<Record<string, ModelKeySpec>>;

export const MODEL_KEY_SETS: ModelKeyTable = Object.freeze({
  // `points` came with points bands: no new key, so key set 1 still (a stored `bands` is read in
  // key set 1 either way).
  bands: Object.freeze({
    set: 1,
    legacy: LEGACY_MODEL.bands,
    values: ['relative', 'points'] as const,
  }),
  // `testfol` came with requirements 05's formula, defaults and floor: same key, key set 1.
  synthetic: Object.freeze({
    set: 1,
    legacy: LEGACY_MODEL.synthetic,
    values: ['saku-v0', 'testfol'] as const,
  }),
  rebalance: Object.freeze({ set: 1, legacy: LEGACY_MODEL.rebalance, values: ['drift'] as const }),
  totalReturnBasis: Object.freeze({
    set: 1,
    legacy: LEGACY_MODEL.totalReturnBasis,
    values: ['first-day'] as const,
  }),
});

/**
 * What registration freezes: CURRENT_MODEL with its key-set number, as one pair (the number
 * stored in `strategy_versions.model_keys`; docs/indicators.md "Version freeze", *Storage*:
 * "registration writes CURRENT's number, 1 when the freeze is built").
 */
export const REGISTRATION_MODEL: Readonly<{ model: Readonly<EngineModel>; modelKeys: number }> =
  Object.freeze({ model: CURRENT_MODEL, modelKeys: 1 });

/**
 * For the exhaustive switch where a model key is read: a value outside the type (a stored text
 * cast past the reader, or a value added to the type without its engine code) throws, never
 * falls back to another rule.
 */
export function unknownModelValue(key: ModelKey, value: never): never {
  throw new Error(
    `The engine model's ${key} is ${JSON.stringify(value)}, which this build does not compute.`,
  );
}

/** The model a strategy carries, or a throw: evaluate and backtest never run without one. */
export function requireModel(s: { model?: EngineModel }, where: string): EngineModel {
  if (s.model === undefined || s.model === null || typeof s.model !== 'object') {
    throw new Error(
      `${where} needs the strategy's engine model (parse it with Strategy or parseStoredStrategy).`,
    );
  }
  return s.model;
}
