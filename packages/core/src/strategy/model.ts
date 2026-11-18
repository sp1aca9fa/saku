// Reading a stored version's engine model (docs/indicators.md "Version freeze", *What parse
// accepts* and *No `model`*; requirements 05 "Registering"; decisions log 2026-11-18
// settle-docs, "Freeze"). The rules, for a version's stored `model` and its `model_keys` (the
// key-set number of the model it was registered under):
// - `model_keys` is a whole number from 0 to the highest key set this build knows; anything else
//   fails (never read as another number).
// - No `model` and `model_keys` 0: LEGACY_MODEL (a version stored before the freeze; no
//   migration). No `model` and `model_keys` 1 or more: fails (registration stored one).
// - A `model` that is not an object, has an unknown key, or a value this build does not compute:
//   fails (that version is skipped and reported, never run under another model).
// - A `model` lacking a key added in key set k: that key's legacy value when `model_keys` < k,
//   else fails.
// - A key added in a key set above the version's `model_keys` cannot have been registered with
//   it: fails (a Saku reading, docs/indicators.md "Version freeze" What parse accepts; refusing
//   never runs a version under a guessed model).
import { type EngineModel, MODEL_KEY_SETS, type ModelKeyTable } from './engine-model';

export interface ModelIssue {
  /** Where, from the stored strategy: `['model', key]`, `['model']`, or `[]` for `model_keys`. */
  path: (string | number)[];
  message: string;
}

/** The highest key set a table knows (the newest `model_keys` a version can carry). */
export function highestKeySet(table: ModelKeyTable = MODEL_KEY_SETS): number {
  return Math.max(0, ...Object.values(table).map((k) => k.set));
}

/** The legacy value of every key the table knows: LEGACY_MODEL's for the build's own keys. */
function legacyOf(table: ModelKeyTable): EngineModel {
  return Object.fromEntries(
    Object.entries(table).map(([key, spec]) => [key, spec.legacy]),
  ) as unknown as EngineModel;
}

/**
 * A stored version's model, or why it does not read. `table` is the key-set table (tests inject
 * one with a later key set; the build's is MODEL_KEY_SETS).
 */
export function readModel(
  raw: unknown,
  modelKeys: number,
  table: ModelKeyTable = MODEL_KEY_SETS,
): { model: EngineModel } | { issues: ModelIssue[] } {
  const highest = highestKeySet(table);
  if (!Number.isInteger(modelKeys) || modelKeys < 0 || modelKeys > highest) {
    return {
      issues: [
        {
          path: [],
          message:
            `model_keys is ${String(modelKeys)}, not a key-set number this build knows ` +
            `(a whole number from 0 to ${highest}); the version is not run under another model`,
        },
      ],
    };
  }
  if (raw === undefined) {
    // A version stored before the freeze: the one legacy model (docs/indicators.md *No `model`*).
    if (modelKeys === 0) return { model: legacyOf(table) };
    return {
      issues: [
        {
          path: ['model'],
          message:
            `no model is stored, but model_keys is ${modelKeys}: a version registered with the ` +
            'freeze stores its model, so this one is not run under another model',
        },
      ],
    };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { issues: [{ path: ['model'], message: 'the model must be an object' }] };
  }
  const given = raw as Record<string, unknown>;
  const issues: ModelIssue[] = [];
  const model: Record<string, string> = {};
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(table, key)) {
      issues.push({ path: ['model', key], message: `unknown model key "${key}"` });
    }
  }
  for (const [key, spec] of Object.entries(table)) {
    if (!Object.hasOwn(given, key)) {
      if (modelKeys < spec.set) model[key] = spec.legacy;
      else {
        issues.push({
          path: ['model', key],
          message:
            `missing: the version's key set (model_keys ${modelKeys}) has "${key}" (added in key ` +
            `set ${spec.set}), so it is not read as its legacy value`,
        });
      }
      continue;
    }
    const value = given[key];
    if (spec.set > modelKeys) {
      issues.push({
        path: ['model', key],
        message:
          `"${key}" was added in key set ${spec.set}, after this version's (model_keys ` +
          `${modelKeys}); a version registered then could not store it`,
      });
      continue;
    }
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      issues.push({
        path: ['model', key],
        message:
          `${JSON.stringify(value)} is not a value this build computes for "${key}" ` +
          `(${spec.values.map((v) => `"${v}"`).join(', ')})`,
      });
      continue;
    }
    model[key] = value;
  }
  if (issues.length) return { issues };
  return { model: model as unknown as EngineModel };
}
