// The reference's own reading of a stored version's engine model, written from
// docs/indicators.md "Version freeze" (*Storage*, *Legacy*, *Current*, *Key sets*, *What parse
// accepts*, *No `model`*) and requirements 05 "Registering". It never imports @saku/core: integrity compares the model
// it reads with core's, so a core fallback to the wrong model shows as a difference.

/** The engine model: the rules a version is computed with. */
export interface RefModel {
  /** `relative`: every band relative; `points`: percentage points with a percent-unit side. */
  bands: 'relative' | 'points';
  /** `saku-v0`: SW 1, SP 0, E 0 unless written, no floor; `testfol`: requirements 05's formula. */
  synthetic: 'saku-v0' | 'testfol';
  rebalance: 'drift';
  totalReturnBasis: 'first-day';
  /**
   * How an indicator operand without `totalReturn` reads (docs/indicators.md "Series"
   * *Omitted*; requirements 05 "Signals"): `price` the plain price, `total-return` the total
   * return. A written value always wins (`refReadsTotalReturn`).
   */
  omittedTotalReturn: 'price' | 'total-return';
}

/**
 * The one legacy definition, written out (docs/indicators.md *Legacy*: "a fixed constant, never
 * derived from the current model").
 */
export const REF_LEGACY: Readonly<RefModel> = Object.freeze({
  bands: 'relative',
  synthetic: 'saku-v0',
  rebalance: 'drift',
  totalReturnBasis: 'first-day',
  // *Legacy*: "an indicator operand without `totalReturn` reads the plain price".
  omittedTotalReturn: 'price',
});

/**
 * The current model, its own constant (equal to the legacy one when the freeze was built; points
 * bands made `bands` `points`, synthetic-testfol `synthetic` `testfol`, totalreturn-default added
 * `omittedTotalReturn` `total-return`, docs/indicators.md *Current*).
 */
export const REF_CURRENT: Readonly<RefModel> = Object.freeze({
  bands: 'points',
  synthetic: 'testfol',
  rebalance: 'drift',
  totalReturnBasis: 'first-day',
  omittedTotalReturn: 'total-return',
});

/**
 * One row per key: [key, the key set it came in, its legacy value, the values computed]
 * (docs/indicators.md *Key sets*: "1: `bands`, `synthetic`, `rebalance`, `totalReturnBasis` (the
 * freeze build); 2: `omittedTotalReturn` (the totalreturn-default build)").
 */
export type RefKeyRow = readonly [key: string, set: number, legacy: string, values: string[]];

export const REF_KEY_ROWS: readonly RefKeyRow[] = [
  // `points` added with points bands, in the same key: still key set 1.
  ['bands', 1, 'relative', ['relative', 'points']],
  // `testfol` added with requirements 05's synthetic formula, in the same key: key set 1.
  ['synthetic', 1, 'saku-v0', ['saku-v0', 'testfol']],
  ['rebalance', 1, 'drift', ['drift']],
  ['totalReturnBasis', 1, 'first-day', ['first-day']],
  // A new key, key set 2: a version with model_keys 0 or 1 stores none and reads `price`
  // (*Key sets*); `total-return` added with requirements 05's default (*What parse accepts*).
  ['omittedTotalReturn', 2, 'price', ['price', 'total-return']],
];

/**
 * A stored model with its version's `model_keys`, or every reason it does not read. `rows`
 * defaults to the build's own key table (tests pass one with a later key set).
 */
export function refReadModel(
  stored: unknown,
  modelKeys: number,
  rows: readonly RefKeyRow[] = REF_KEY_ROWS,
): { model: RefModel } | { errors: string[] } {
  let newest = 0;
  for (const r of rows) newest = Math.max(newest, r[1]);
  // model_keys is a key-set number: a whole number up to the newest set known.
  if (typeof modelKeys !== 'number' || !Number.isSafeInteger(modelKeys)) {
    return { errors: [`reference: model_keys ${String(modelKeys)} is not a whole number`] };
  }
  if (modelKeys < 0 || modelKeys > newest) {
    return { errors: [`reference: model_keys ${modelKeys} is outside 0..${newest}`] };
  }
  // *No `model`*: legacy only for a version stored before the freeze (model_keys 0).
  if (stored === undefined) {
    if (modelKeys > 0) {
      return { errors: [`reference: no model stored with model_keys ${modelKeys}`] };
    }
    const legacy: Record<string, string> = {};
    for (const [key, , value] of rows) legacy[key] = value;
    return { model: legacy as unknown as RefModel };
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
    return { errors: ['reference: the stored model is not an object'] };
  }
  const given = new Map(Object.entries(stored));
  const errors: string[] = [];
  const known = new Set(rows.map((r) => r[0]));
  for (const key of given.keys()) {
    if (!known.has(key)) errors.push(`reference: unknown model key ${key}`);
  }
  const read: Record<string, string> = {};
  for (const [key, set, legacy, values] of rows) {
    const value = given.get(key);
    if (!given.has(key)) {
      // A key the version's key set did not have yet reads its legacy value.
      if (set > modelKeys) read[key] = legacy;
      else errors.push(`reference: model.${key} is missing (key set ${set} <= ${modelKeys})`);
    } else if (set > modelKeys) {
      // Stored with a key its key set could not have had: not read under a guess.
      errors.push(`reference: model.${key} came in key set ${set}, after ${modelKeys}`);
    } else if (typeof value === 'string' && values.indexOf(value) >= 0) {
      read[key] = value;
    } else {
      errors.push(`reference: model.${key} ${JSON.stringify(value)} is not computed`);
    }
  }
  return errors.length > 0 ? { errors } : { model: read as unknown as RefModel };
}

/** A model value the reference does not compute (an exhaustive switch's default): throws. */
export function refUnknownModel(key: string, value: never): never {
  throw new Error(`reference: model.${key} ${JSON.stringify(value)} is not computed`);
}

/** The strategy's model, or a throw: the reference never runs without one. */
export function refModelOf(s: { model?: RefModel }): RefModel {
  const m = s.model;
  if (m === undefined || m === null || typeof m !== 'object') {
    throw new Error('reference: the strategy carries no engine model');
  }
  return m;
}
