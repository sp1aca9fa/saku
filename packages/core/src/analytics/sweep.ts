// Parameter sweep driver (requirements 09 "Parameter stability"; docs/analytics.md "Statistics",
// "Parameter sweep"): the variants of a strategy over a grid, in a fixed order, each validated by
// its base's rules (a stored version's or a draft's, as the caller states) under the base's engine
// model, and run by the caller's function; and a variant's neighbors. A variant that fails
// validation, or that strategy check's comparison refusals refuse under its model, is kept with
// its error (it was tried), never dropped, and the function is not run on it. The function
// returns exactly `{ result }` or `{ error }` (docs/analytics.md "Parameter sweep" Variants): a
// failed run is kept with its `error` and its `strategy`, any other return fails the whole sweep,
// and a throw from the function is never caught.
import { COST_FIELDS } from '../strategy/costs';
import { type Refusal, comparisonRefusalsOf } from '../strategy/refusals';
import { COST_LIMITS, Strategy, parseStoredStrategy } from '../strategy/schema';

export type ParameterPath = readonly (string | number)[];

export interface SweepParameter {
  /** Paths into the strategy that take the parameter's value (each must already exist). */
  paths: readonly ParameterPath[];
  /** The values tried, in order (one step = the previous or next value), without repeats. */
  values: readonly unknown[];
}

/**
 * The base of a sweep and its kind, as the caller states it (never inferred from the model, which
 * a draft and a version registered under the current model share; docs/analytics.md "Parameter
 * sweep" Variants). Each is taken as written: a stored version's `strategy` is the `strategy` of
 * its registration text with `model` as stored (never a parsed copy), with the row's `model_keys`;
 * a draft's is its text.
 */
export type SweepBase =
  { kind: 'stored'; strategy: unknown; modelKeys: number } | { kind: 'draft'; strategy: unknown };

export interface SweepVariant {
  /** The value index of each parameter. */
  index: number[];
  values: unknown[];
  /**
   * The validated variant (kept as validated on a variant whose run failed too, without any cost
   * the run filled), or, in `error`, why it is not a valid strategy, why strategy check refuses
   * it, or why its run failed.
   */
  strategy?: Strategy;
  error?: string;
  /** A variant refused by strategy check: its refusals with their values, for the caller to
   * translate through `strategyCheck` (`error` holds only their paths and codes). */
  refusals?: Refusal[];
}

export interface SweepResult<R> extends SweepVariant {
  /**
   * What the caller's run (signal evaluation, backtest and metrics) returned; undefined for an
   * invalid or refused variant and for a variant whose run failed (its `error`).
   */
  result?: R;
}

/** What the caller's function returns for one variant: exactly one of the two keys. */
export type SweepRun<R> = { result: R } | { error: string };

const describe = (path: ParameterPath) => path.map(String).join('.');

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * A copy of the base text with the parse's defaults written in wherever the text has that place
 * but leaves the key out, whether or not the text parses (docs/analytics.md "Parameter sweep"
 * Variants): `costs` {}, `execution` `next_open` and `signals` [] at the top, `tolerancePct` 0 on
 * each compare signal and each ensemble member. Grid paths are found, and the base's costs read,
 * on this copy; parsing it gives what parsing the text gives. Only a key left out (`undefined`)
 * gets its default, as the parse's `.default()` does: a key written as `null` stays, so a variant
 * that still holds it fails the parse (a sweep path at that key, or at a place that holds it,
 * replaces it), and a grid path inside it does not exist (`locate`). A stored base holding one
 * has already failed its own parse.
 */
function withParseDefaults(text: unknown): unknown {
  const copy = structuredClone(text);
  if (!isRecord(copy)) return copy;
  if (copy.costs === undefined) copy.costs = {};
  if (copy.execution === undefined) copy.execution = 'next_open';
  if (copy.signals === undefined) copy.signals = [];
  if (Array.isArray(copy.signals)) {
    for (const signal of copy.signals) {
      if (!isRecord(signal)) continue;
      if (signal.type === 'compare' && signal.tolerancePct === undefined) signal.tolerancePct = 0;
      if (signal.type === 'ensemble' && Array.isArray(signal.members)) {
        for (const member of signal.members) {
          if (isRecord(member) && member.tolerancePct === undefined) member.tolerancePct = 0;
        }
      }
    }
  }
  return copy;
}

/** The container and key a path ends at; throws when any step does not exist. */
function locate(
  root: unknown,
  path: ParameterPath,
): { parent: Record<string | number, unknown>; key: string | number } {
  if (path.length === 0) throw new Error('sweep: a path is not empty.');
  let node: unknown = root;
  for (let i = 0; i < path.length; i++) {
    const key = path[i]!;
    const exists = Array.isArray(node)
      ? typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < node.length
      : typeof node === 'object' &&
        node !== null &&
        typeof key === 'string' &&
        Object.hasOwn(node, key);
    if (!exists) throw new Error(`sweep: the strategy has no ${describe(path)}.`);
    if (i === path.length - 1) return { parent: node as Record<string | number, unknown>, key };
    node = (node as Record<string | number, unknown>)[key];
  }
  throw new Error('unreachable');
}

function checkGrid(strategy: unknown, grid: readonly SweepParameter[]): void {
  for (const p of grid) {
    if (p.paths.length === 0) throw new Error('sweep: a parameter has at least one path.');
    if (p.values.length === 0) throw new Error('sweep: a parameter has at least one value.');
    // Compared as written: an operand without `totalReturn` and one with `totalReturn: true` are
    // two values here, though they read the same series under the current model (one of the
    // closed list of reads of the field as written, docs/indicators.md "Series" *Omitted*;
    // docs/analytics.md "Parameter sweep" Grid).
    const seen = new Set(p.values.map((v) => JSON.stringify(v)));
    if (seen.size !== p.values.length) {
      throw new Error(`sweep: ${describe(p.paths[0]!)} lists a value twice.`);
    }
    for (const path of p.paths) {
      // The strategy carries its engine model, but the model is not a parameter: a variant keeps
      // the base's (docs/indicators.md "Version freeze").
      if (path[0] === 'model') {
        throw new Error('sweep: the engine model is not a parameter (version freeze)');
      }
      locate(strategy, path);
    }
  }
  // Two parameters setting the same place (equal paths, or one inside the other) would let the
  // later one silently win: refused.
  const prefix = (a: ParameterPath, b: ParameterPath) =>
    a.length <= b.length && a.every((k, i) => k === b[i]);
  grid.forEach((p, k) => {
    grid.forEach((q, l) => {
      if (l <= k) return;
      for (const a of p.paths) {
        for (const b of q.paths) {
          if (prefix(a, b) || prefix(b, a)) {
            throw new Error(
              `sweep: ${describe(a)} and ${describe(b)} set the same place in two parameters.`,
            );
          }
        }
      }
    });
  });
}

type Issue = { path: PropertyKey[]; message: string };

const issueText = (issues: readonly Issue[]) =>
  issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ');

/**
 * The cost rules of a stored version's variant (docs/analytics.md "Parameter sweep" Variants,
 * stored rules): each cost the variant holds, whichever path set it, meets today's limits
 * (`COST_LIMITS`) unless the base holds that cost with the same value; a cost the base holds and
 * the variant leaves out is an error at `costs.<cost>` (a choice, the conservative side: a stored
 * version keeps the costs it was registered with). A cost both leave out stays out (the caller
 * resolves it from its one reading of `broker_costs`, never 0). A value the stored parse refuses
 * (not a number, below 0) is left to its issue.
 */
function storedCostIssues(variant: unknown, base: Strategy['costs']): Issue[] {
  if (!isRecord(variant)) return [];
  const costs = variant.costs === undefined ? {} : variant.costs;
  if (!isRecord(costs)) return [];
  const out: Issue[] = [];
  for (const field of COST_FIELDS) {
    const value = costs[field];
    if (value === undefined) {
      if (base[field] !== undefined) {
        out.push({
          path: ['costs', field],
          message:
            'the stored version holds this cost, and a variant of it keeps the costs it was ' +
            'registered with: give it a value',
        });
      }
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
    if (value === base[field]) continue;
    const limit = COST_LIMITS[field].safeParse(value);
    if (!limit.success) {
      for (const i of limit.error.issues) {
        out.push({ path: ['costs', field, ...i.path], message: i.message });
      }
    }
  }
  return out;
}

/**
 * Every variant of the grid: the Cartesian product, first parameter outermost, last varying
 * fastest; each the base with its paths set, then validated by the base's rules under the base's
 * engine model (docs/analytics.md "Parameter sweep" Variants), then checked by strategy check's
 * comparison refusals. A stored base that does not parse under its `model_keys` refuses the sweep
 * with the parse reason (no variant: a version that does not parse is never run). A draft base is
 * not validated itself; only its variants are.
 */
export function sweepVariants(base: SweepBase, grid: readonly SweepParameter[]): SweepVariant[] {
  let baseCosts: Strategy['costs'] = {};
  if (base.kind === 'stored') {
    const parsed = parseStoredStrategy(base.strategy, base.modelKeys);
    if (!parsed.success) {
      throw new Error(
        `sweep: the stored version does not parse under model_keys ${String(base.modelKeys)} ` +
          `(${issueText(parsed.error.issues)}).`,
      );
    }
    baseCosts = parsed.data.costs;
  }
  const filled = withParseDefaults(base.strategy);
  checkGrid(filled, grid);
  /**
   * The variant validated by the base's rules: a stored version's (`parseStoredStrategy` under its
   * `model_keys`, so its model as stored, and the stored cost rules) or a draft's (`Strategy`:
   * the current model, every cost within today's limits, the base's own included).
   */
  const validate = (copy: unknown): { strategy: Strategy } | { error: string } => {
    if (base.kind === 'draft') {
      const parsed = Strategy.safeParse(copy);
      return parsed.success ? { strategy: parsed.data } : { error: issueText(parsed.error.issues) };
    }
    const parsed = parseStoredStrategy(copy, base.modelKeys);
    const issues = [
      ...(parsed.success ? [] : parsed.error.issues),
      ...storedCostIssues(copy, baseCosts),
    ];
    if (issues.length > 0 || !parsed.success) return { error: issueText(issues) };
    return { strategy: parsed.data };
  };
  const out: SweepVariant[] = [];
  const index = grid.map(() => 0);
  for (;;) {
    const values = grid.map((p, k) => p.values[index[k]!]);
    // The variant keeps the base's engine model (docs/indicators.md "Version freeze"): a sweep
    // measures the parameters, not a change of model. A stored base's `model` stays in the text
    // as stored and is read by its `model_keys`; a draft runs with the current model.
    const copy = structuredClone(filled);
    grid.forEach((p, k) => {
      for (const path of p.paths) {
        const { parent, key } = locate(copy, path);
        parent[key] = structuredClone(values[k]);
      }
    });
    const checked = validate(copy);
    if ('error' in checked) {
      out.push({ index: [...index], values, error: checked.error });
    } else {
      // Each variant is also checked by strategy check's comparison refusals ("Fixed levels" and
      // the band rules, not the registration-only account and CASH_BASE gates) read under its
      // model (docs/analytics.md "Parameter sweep"): a refused variant is kept with its refusals
      // as its error (paths and codes) and in `refusals` (with their values, which the caller
      // translates through `strategyCheck`).
      const variant = checked.strategy;
      const refusals = comparisonRefusalsOf(variant);
      out.push(
        refusals.length === 0
          ? { index: [...index], values, strategy: variant }
          : {
              index: [...index],
              values,
              refusals,
              error: refusals
                .map((r) =>
                  r.path.length
                    ? `${r.path.map(String).join('.')}: refused (${r.code})`
                    : `refused (${r.code})`,
                )
                .join('; '),
            },
      );
    }
    let k = grid.length - 1;
    while (k >= 0 && index[k] === grid[k]!.values.length - 1) {
      index[k] = 0;
      k--;
    }
    if (k < 0) return out;
    index[k]!++;
  }
}

/**
 * The function's return read by the rule (docs/analytics.md "Parameter sweep" Variants): exactly
 * one own key, `result` (not undefined) or `error` (a non-empty string). An own key counts
 * whatever its value, so `{ result, error: undefined }` is two keys. Anything else is the
 * caller's fault and throws, failing the whole sweep.
 */
function readRun<R>(run: unknown, index: readonly number[]): SweepRun<R> {
  const where = `sweep: the run of variant [${index.join(', ')}]`;
  if (!isRecord(run)) {
    throw new Error(`${where} returned ${String(run)}, not { result } or { error }.`);
  }
  const keys = Reflect.ownKeys(run);
  if (keys.length === 1 && keys[0] === 'result' && run.result !== undefined) {
    return { result: run.result as R };
  }
  if (
    keys.length === 1 &&
    keys[0] === 'error' &&
    typeof run.error === 'string' &&
    run.error.length > 0
  ) {
    return { error: run.error };
  }
  throw new Error(
    `${where} returned keys [${keys.map(String).join(', ')}]: it returns exactly { result } ` +
      '(not undefined) or { error } (a non-empty string).',
  );
}

/**
 * Runs the caller's function on every valid variant, in variant order: the variant's run is its
 * signal evaluation, backtest and metrics (docs/analytics.md "Parameter sweep" Variants,
 * Evaluation). The function returns `{ result }` or `{ error }` (`readRun`): a failed run keeps
 * the variant's `strategy` with its `error` and no `result` (so a retest hashes the same rules),
 * and the other variants still run. Nothing is caught: a throw from the function fails the
 * whole sweep. A variant that fails validation is kept with its error and never run.
 */
export function sweep<R>(
  base: SweepBase,
  grid: readonly SweepParameter[],
  evaluate: (variant: Strategy, index: readonly number[]) => SweepRun<R>,
): SweepResult<R>[] {
  return sweepVariants(base, grid).map((v): SweepResult<R> => {
    if (!v.strategy) return v;
    // The function gets a deep copy of the variant (`structuredClone`) and a copy of its index,
    // so what it changes (a cost it fills, a nested field, the index) never reaches the kept
    // `strategy` and `index`, which stay as validated (docs/analytics.md "Parameter sweep"
    // Variants).
    const run = readRun<R>(evaluate(structuredClone(v.strategy), [...v.index]), v.index);
    return 'error' in run ? { ...v, error: run.error } : { ...v, result: run.result };
  });
}

/**
 * The grid points one step away in exactly one parameter: by parameter, the previous value
 * before the next.
 */
export function neighbors(index: readonly number[], grid: readonly SweepParameter[]): number[][] {
  if (
    index.length !== grid.length ||
    index.some((v, k) => !Number.isInteger(v) || v < 0 || v >= grid[k]!.values.length)
  ) {
    throw new Error('neighbors: the index is not a point of the grid.');
  }
  const out: number[][] = [];
  index.forEach((v, k) => {
    for (const step of [-1, 1]) {
      const w = v + step;
      if (w < 0 || w >= grid[k]!.values.length) continue;
      const n = [...index];
      n[k] = w;
      out.push(n);
    }
  });
  return out;
}
