// Core statistics against the independent reference (requirements 13; docs/analytics.md
// "Statistics") on seeded random inputs: the random numbers and bootstrap draws are bit-exact,
// Phi and PhiInv agree within the contract's accuracy, and every statistic has the same value or
// no value, the same reason, the same throw on refused input, and values within 1e-9 relative
// (1e-12 absolute near 0). Where they disagree, find the root cause against the doc; never copy
// one into the other.
import {
  RefRandom,
  refAlignedExcessReturns,
  refCrisisReplays,
  refDeflatedSharpe,
  refDeflatedSharpeFromMoments,
  refEffectiveTrials,
  refEffectiveTrialsOfTrials,
  refGoalProjection,
  refNearTie,
  refNeighbors,
  refPbo,
  refPhi,
  refPhiInv,
  refSplitMix64,
  refStationaryBootstrap,
  refSweep,
  refWalkForward,
  refWilson,
} from '@saku/reference';
import type { RefProjectionInput } from '@saku/reference';
import { describe, expect, it } from 'vitest';
import crisisTemplate from '../../../../templates/crises/us-equity.json';
import type { RawBar } from '../domain';
import { comparisonRefusalsOf } from '../strategy/refusals';
import { Strategy } from '../strategy/schema';
import type { EquitySample } from './metrics';
import { normalCdf, normalQuantile } from './normal';
import {
  alignTrials,
  deflatedSharpeFromMoments,
  effectiveTrials,
  isCashOnly,
  overfitting,
} from './overfitting';
import { type CrisisWindow, crisisReplays, walkForward } from './periods';
import type { Statistic } from './statistic';
import {
  type GoalProjectionInput,
  type ProjectionPoint,
  type ProjectionRate,
  type ProjectionSeries,
  goalProjection,
  wilson95,
} from './projection';
import { Rng, createRng, splitMix64, stationaryBootstrap } from './random';
import { nearTie } from './statistic';
import { type SweepParameter, neighbors, sweep } from './sweep';

/** Every trial in XYZ (the made-up currency of these tests), every point green. */
const tr = (ts: readonly (readonly EquitySample[])[], currency = 'XYZ') =>
  ts.map((equity) => ({
    currency,
    equity: equity.map((p) => ({ ...p, health: 'green' as const })),
  }));
/** A series in XYZ. */
const cs = (equity: readonly EquitySample[], currency = 'XYZ') => ({ currency, equity });
/** The cash return in XYZ, not graded (`CASH_BASE`; walk-forward readers ignore both fields). */
const cr = (at: (date: string) => number | undefined, currency = 'XYZ') => ({
  currency,
  at,
  rate: 'CASH_BASE' as const,
  health: 'notGraded' as const,
});
/** Trials input both sides take: every point green, the cash not graded. */
type GreenTrials = {
  currency: string;
  trials: ReturnType<typeof tr>;
  cashReturn: ReturnType<typeof cr>;
};
/**
 * A core result from trials without the counts the reference has not built yet (data-health-build
 * chunk 3). On green trials both are 0; counts other than 0 are kept, so the keys differ and the
 * comparison fails.
 */
const green = (s: Statistic<object>): unknown => {
  if (!s.ok) return s;
  const { yellowDays, redDays, ...rest } = s.value as Record<string, unknown>;
  return yellowDays === 0 && redDays === 0 ? { ok: true, value: rest } : s;
};
/**
 * A projection series graded all green, its calendar its bars' dates (no missing session): the
 * core vs reference comparison runs on all-green inputs (the reference has no data health yet).
 */
const greenSeries = (currency: string, bars: readonly RawBar[]): ProjectionSeries => ({
  currency,
  bars: bars.map((b) => ({ ...b, health: 'green' as const })),
  sessions: bars.map((b) => b.date),
});
/** Every projection series in XYZ, all green. */
const xyz = (h: Record<string, readonly RawBar[]>, currency = 'XYZ') =>
  Object.fromEntries(Object.entries(h).map(([k, bars]) => [k, greenSeries(currency, bars)]));
/** A green `CASH_USD` reader from a value function (undefined: unknown). */
const usdRate =
  (f: (d: string) => number | undefined): ProjectionRate =>
  (d) => {
    const value = f(d);
    return value === undefined ? undefined : { value, health: 'green' };
  };
/** A `CASH_BASE` reader (never graded) from a value function. */
const baseRate =
  (f: (d: string) => number): ProjectionRate =>
  (d) => ({ value: f(d), health: 'notGraded' });

/**
 * The core projection input as the reference's, which keeps today's input and has no data health
 * (a later task): series without `sessions` and bar `health`, each rate reader mapped to its
 * value, no `startHealth` or `strategyRed`. Anything malformed passes through unchanged, so the
 * reference sees the same fault.
 */
function asRef(x: GoalProjectionInput): RefProjectionInput {
  const history =
    typeof x.history === 'object' && x.history !== null
      ? Object.fromEntries(
          Object.entries(x.history).map(([k, s]) => {
            if (typeof s !== 'object' || s === null || !Array.isArray(s.bars)) return [k, s];
            const bars = s.bars.map(({ health: _health, ...b }) => b);
            return [k, { currency: s.currency, bars }];
          }),
        )
      : x.history;
  const rates =
    typeof x.rates === 'object' && x.rates !== null
      ? Object.fromEntries(
          Object.entries(x.rates).map(([k, r]) =>
            typeof r === 'function' ? [k, (d: string) => r(d)?.value] : [k, r],
          ),
        )
      : x.rates;
  const { startHealth: _startHealth, strategyRed: _strategyRed, ...rest } = x;
  return { ...rest, history, rates } as unknown as RefProjectionInput;
}

/** The core projection's result without the fields the reference does not have yet. */
function coreProjection(x: GoalProjectionInput): unknown {
  const r = goalProjection(x);
  if (!r.ok) return r;
  const { yellowDays: _yellow, redDays: _red, startHealth: _start, ...value } = r.value;
  return { ok: true, value };
}

/** A small seeded generator (mulberry32) for the inputs, so failures reproduce. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rnd = () => number;
const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const gauss = (rnd: Rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const word = (rnd: Rnd) => Math.floor(rnd() * 4294967296);

const DAY_MS = 86_400_000;
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Session-like dates: mostly a day or a weekend apart, sometimes a gap of weeks. */
function sessions(rnd: Rnd, start: string, n: number, longGaps = false): string[] {
  const out: string[] = [];
  let d = start;
  for (let i = 0; i < n; i++) {
    out.push(d);
    const u = rnd();
    const step =
      u < 0.6
        ? 1
        : u < 0.95
          ? 2 + Math.floor(rnd() * 3)
          : longGaps && u > 0.997
            ? 380 + Math.floor(rnd() * 300)
            : 8 + Math.floor(rnd() * 30);
    d = addDays(d, step);
  }
  return out;
}

/** Close to a fixed tolerance: `rel` relative, `abs` absolute near 0. */
function close(a: number, b: number, rel = 1e-9, abs = 1e-12): boolean {
  if (Object.is(a, b)) return true;
  return Math.abs(a - b) <= Math.max(rel * Math.max(Math.abs(a), Math.abs(b)), abs);
}

/** The first difference between a core and a reference value, or undefined (keys compared too). */
function diff(a: unknown, b: unknown, path: string): string | undefined {
  if (typeof a === 'number' && typeof b === 'number') {
    return close(a, b) ? undefined : `${path}: core ${a}, reference ${b}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array on one side only`;
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.join() !== kb.join()) return `${path}: keys core [${ka}], reference [${kb}]`;
    for (const k of ka) {
      const d = diff(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
        `${path}.${k}`,
      );
      if (d) return d;
    }
    return undefined;
  }
  return Object.is(a, b) ? undefined : `${path}: core ${String(a)}, reference ${String(b)}`;
}

type Outcome = { threw: true; error: string } | { threw: false; value: unknown };
const attempt = (f: () => unknown): Outcome => {
  try {
    return { threw: false, value: f() };
  } catch (e) {
    return { threw: true, error: String(e) };
  }
};

/** Same throw-or-result; on results, the first value that differs. */
function compare(core: () => unknown, ref: () => unknown, label: string): string | undefined {
  const c = attempt(core);
  const r = attempt(ref);
  if (c.threw || r.threw) {
    if (c.threw && r.threw) return undefined;
    return `${label}: throws: core ${c.threw ? c.error : 'no'}, reference ${r.threw ? r.error : 'no'}`;
  }
  return diff(c.value, r.value, label);
}
const agree = (core: () => unknown, ref: () => unknown, label: string) =>
  expect(compare(core, ref, label)).toBeUndefined();
const bothThrow = (core: () => unknown, ref: () => unknown, label: string) => {
  expect(core, `${label} (core)`).toThrow();
  expect(ref, `${label} (reference)`).toThrow();
};

// ---- Random numbers ----

describe('random numbers: core vs reference, bit-exact', () => {
  it('SplitMix64 from random 64-bit starts', () => {
    const rnd = random(101);
    for (let c = 0; c < 200; c++) {
      const x = (BigInt(word(rnd)) << 32n) | BigInt(word(rnd));
      const ref = refSplitMix64(x, 4);
      let state = x;
      for (let k = 0; k < 4; k++) {
        const s = splitMix64(state);
        expect(s.output, `x = ${x}, output ${k}`).toBe(ref[k]);
        state = s.next;
      }
    }
  });

  it('seeded generators draw the same outputs, floats and integers in any interleaving', () => {
    const rnd = random(102);
    const seeds: [number, number][] = [
      [0, 0],
      [42, 0],
      [42, 7],
      [4294967295, 4294967295],
      [0, 4294967295],
    ];
    for (let c = 0; c < 200; c++) seeds.push([word(rnd), rnd() < 0.3 ? 0 : word(rnd)]);
    const ns = [1, 2, 3, 10, 252, 2 ** 31, 2 ** 31 + 1, 3 * 2 ** 30, 4294967295, 4294967296];
    for (const [seed, stream] of seeds) {
      const core = createRng(seed, stream);
      const ref = new RefRandom(seed, stream);
      for (let k = 0; k < 300; k++) {
        const u = rnd();
        const at = `seed ${seed}, stream ${stream}, draw ${k}`;
        if (u < 0.3) expect(core.next(), at).toBe(ref.next());
        else if (u < 0.6) expect(core.float(), at).toBe(ref.float());
        else {
          const n = rnd() < 0.5 ? pick(rnd, ns) : 1 + Math.floor(rnd() * 4294967296);
          expect(core.int(n), `${at}, int(${n})`).toBe(ref.int(n));
        }
      }
    }
  });

  it('a generator from an explicit state', () => {
    const rnd = random(103);
    const states: [number, number, number, number][] = [[1, 2, 3, 4]];
    for (let c = 0; c < 100; c++) states.push([word(rnd), word(rnd), word(rnd), word(rnd)]);
    for (const s of states) {
      const core = new Rng(s);
      const ref = RefRandom.fromState(...s);
      for (let k = 0; k < 100; k++) expect(core.next(), `state ${s}`).toBe(ref.next());
    }
  });

  it('refuses the same seeds, streams and ranges', () => {
    for (const bad of [-1, 4294967296, 1.5, Number.NaN, Infinity]) {
      bothThrow(
        () => createRng(bad),
        () => new RefRandom(bad),
        `seed ${bad}`,
      );
      bothThrow(
        () => createRng(1, bad),
        () => new RefRandom(1, bad),
        `stream ${bad}`,
      );
    }
    for (const n of [0, -1, 1.5, 4294967297, Number.NaN, Infinity]) {
      bothThrow(
        () => createRng(1).int(n),
        () => new RefRandom(1).int(n),
        `int(${n})`,
      );
    }
  });
});

describe('stationary bootstrap: core vs reference, bit-exact', () => {
  it('the same day indexes and the generator left in the same state', () => {
    const rnd = random(104);
    for (let c = 0; c < 400; c++) {
      const seed = word(rnd);
      const stream = Math.floor(rnd() * 50);
      const n = pick(rnd, [1, 2, 3, 7, 252, 253, 1000, 5003]);
      const L = pick(rnd, [0, 1, 2, 30, 252, 600]);
      const meanBlock = pick(rnd, [1, 1.0000001, 1.5, 5, 20, 63.7, 1e6]);
      const core = createRng(seed, stream);
      const ref = new RefRandom(seed, stream);
      const at = `seed ${seed}, n ${n}, L ${L}, meanBlock ${meanBlock}`;
      expect(stationaryBootstrap(core, n, L, meanBlock), at).toEqual(
        refStationaryBootstrap(ref, n, L, meanBlock),
      );
      expect(core.next(), at).toBe(ref.next());
    }
  });

  it('refuses the same sample sizes, lengths and block lengths', () => {
    const cases: [number, number, number][] = [
      [0, 5, 20],
      [1.5, 5, 20],
      [-1, 5, 20],
      [10, -1, 20],
      [10, 1.5, 20],
      [10, 5, 0.5],
      [10, 5, 0],
      [10, 5, Number.NaN],
      [10, 5, Infinity],
    ];
    for (const [n, L, mb] of cases) {
      bothThrow(
        () => stationaryBootstrap(createRng(3), n, L, mb),
        () => refStationaryBootstrap(new RefRandom(3), n, L, mb),
        `n ${n}, L ${L}, meanBlock ${mb}`,
      );
    }
  });
});

// ---- Normal distribution ----

describe('normal distribution: core vs reference', () => {
  // The contract's accuracy: 1e-13 relative for |z| <= 8, 1e-11 for |z| <= 37.
  const tolerance = (z: number) => (Math.abs(z) <= 8 ? 1e-13 : 1e-11);

  it('Phi within the contract accuracy', () => {
    const rnd = random(105);
    const zs = [0, -0, 1, -1, 0.3, -0.3, 0.999999, 1.000001, -1.000001, 8, -8, 20, -20, 37, -37];
    for (let c = 0; c < 3000; c++) zs.push((rnd() * 2 - 1) * pick(rnd, [1, 2, 8, 37]));
    for (const z of zs) {
      expect(close(normalCdf(z), refPhi(z), tolerance(z), 0), `Phi(${z})`).toBe(true);
    }
    expect(normalCdf(-Infinity)).toBe(refPhi(-Infinity));
    expect(normalCdf(Infinity)).toBe(refPhi(Infinity));
  });

  it('PhiInv within the contract accuracy, on p in [1e-300, 1 - 1e-16]', () => {
    const rnd = random(106);
    const ps = [1e-300, 1e-100, 1e-16, 0.01, 0.025, 0.1, 0.3, 0.5, 0.7, 0.975, 0.99, 1 - 1e-16];
    for (let c = 0; c < 1500; c++) {
      const u = rnd();
      ps.push(u < 0.4 ? rnd() : u < 0.7 ? 10 ** (-300 * rnd()) : 1 - 10 ** (-16 * rnd()));
    }
    for (const p of ps) {
      const a = normalQuantile(p);
      const b = refPhiInv(p);
      // Near p = 0.5 the quantile is near 0, where a relative bound would ask for more than the
      // input carries: an absolute 1e-15 there (the spacing of p around 0.5 is 1.1e-16).
      expect(close(a, b, tolerance(a), 1e-15), `PhiInv(${p}): core ${a}, reference ${b}`).toBe(
        true,
      );
    }
    expect(normalQuantile(0)).toBe(refPhiInv(0));
    expect(normalQuantile(1)).toBe(refPhiInv(1));
    expect(normalQuantile(0.5)).toBe(refPhiInv(0.5));
  });

  it('PhiInv refuses p outside [0, 1] and NaN', () => {
    for (const p of [-1e-300, -0.5, 1 + 1e-15, 2, Number.NaN]) {
      bothThrow(
        () => normalQuantile(p),
        () => refPhiInv(p),
        `PhiInv(${p})`,
      );
    }
  });
});

// ---- Trials: effective number, DSR, PBO ----

type TrialMode = 'walk' | 'correlated' | 'copy' | 'scaled' | 'negative' | 'flat' | 'cashOnly';
type TrialFault =
  'none' | 'wiped' | 'extraInside' | 'extraOutside' | 'missingDate' | 'cashGap' | 'cashNaN';

interface TrialsCase {
  input: GreenTrials;
  selected: number;
  partitions: number;
}

/** M trials on shared session dates, some near copies, some without swings, with rare faults. */
function buildTrials(seed: number): TrialsCase {
  const rnd = random(seed);
  const M = pick(rnd, [0, 1, 2, 2, 3, 3, 4, 5, 7]);
  const n = 1 + pick(rnd, [0, 1, 5, 19, 20, 21, 40, 63, 100, 160, 330, 700]);
  const dates = sessions(rnd, addDays('2015-01-02', Math.floor(rnd() * 500)), n);
  const cashBy = new Map<string, number>(dates.map((d) => [d, 0.00008 + 0.00006 * rnd()]));
  const fault = pick<TrialFault>(rnd, [
    'none',
    'none',
    'none',
    'none',
    'none',
    'none',
    'wiped',
    'extraInside',
    'extraOutside',
    'missingDate',
    'cashGap',
    'cashNaN',
  ]);
  const common = dates.map(() => 0.0003 + 0.01 * gauss(rnd));
  const walk = (returns: number[], start: number) => {
    let v = start;
    return dates.map((date, i) => {
      if (i > 0) v *= 1 + returns[i]! + cashBy.get(date)!;
      return { date, equity: v };
    });
  };
  const trials: EquitySample[][] = [];
  for (let j = 0; j < M; j++) {
    const mode = pick<TrialMode>(rnd, [
      'walk',
      'walk',
      'correlated',
      'correlated',
      'correlated',
      'copy',
      'scaled',
      'negative',
      ...(rnd() < 0.3 ? (['flat', 'cashOnly'] as const) : []),
    ]);
    const start = 1 + rnd() * 999;
    const rho = rnd();
    if (mode === 'walk') {
      trials.push(
        walk(
          dates.map(() => 0.0002 + 0.012 * gauss(rnd)),
          start,
        ),
      );
    } else if (mode === 'correlated') {
      const r = common.map((c) => rho * c + Math.sqrt(1 - rho * rho) * 0.01 * gauss(rnd));
      trials.push(walk(r, start));
    } else if (mode === 'copy' && j > 0) {
      trials.push(trials[0]!.map((p) => ({ ...p })));
    } else if (mode === 'scaled' && j > 0) {
      trials.push(trials[0]!.map((p) => ({ date: p.date, equity: p.equity * 3 })));
    } else if (mode === 'negative') {
      trials.push(
        walk(
          common.map((c) => -0.5 * c),
          start,
        ),
      );
    } else if (mode === 'flat') {
      trials.push(dates.map((date) => ({ date, equity: start })));
    } else if (mode === 'cashOnly') {
      trials.push(
        walk(
          dates.map(() => 0),
          start,
        ),
      );
    } else {
      trials.push(walk(common, start));
    }
  }
  if (M > 0 && fault !== 'none') {
    const j = Math.floor(rnd() * M);
    const t = trials[j]!;
    const i = Math.floor(rnd() * t.length);
    if (fault === 'wiped') t[i]!.equity = rnd() < 0.5 ? 0 : -1;
    else if (fault === 'missingDate' && t.length > 2)
      t.splice(1 + Math.floor(rnd() * (t.length - 2)), 1);
    else if (fault === 'extraInside' && t.length > 2) {
      // A date between two sessions that only this trial has (inside the common range).
      const k = 1 + Math.floor(rnd() * (t.length - 2));
      const gap = addDays(t[k - 1]!.date, 1);
      if (gap < t[k]!.date) t.splice(k, 0, { date: gap, equity: t[k - 1]!.equity * 1.001 });
    } else if (fault === 'extraOutside' && t.length > 0) {
      t.unshift({ date: addDays(t[0]!.date, -3), equity: t[0]!.equity * 0.99 });
      t.push({ date: addDays(t.at(-1)!.date, 2), equity: t.at(-1)!.equity * 1.01 });
    } else if (fault === 'cashGap') cashBy.delete(dates[1 + Math.floor(rnd() * (n - 1))] ?? '');
    else if (fault === 'cashNaN') cashBy.set(dates.at(-1)!, Number.NaN);
  }
  return {
    input: { currency: 'XYZ', trials: tr(trials), cashReturn: cr((d) => cashBy.get(d)) },
    selected: M === 0 ? 0 : Math.floor(rnd() * M),
    partitions: pick(rnd, [2, 4, 4, 6, 8, 8, 10, 16]),
  };
}

/** The overfitting statistics of one case, core and reference, compared one by one. */
function compareTrials(c: TrialsCase, label: string): string | undefined {
  const core = () => overfitting({ ...c.input, selected: c.selected, partitions: c.partitions });
  const dsr = compare(
    () => green(core().deflatedSharpe),
    () => refDeflatedSharpe({ ...c.input, selected: c.selected }),
    `${label} deflatedSharpe`,
  );
  // No trial: both throw on `selected` (compared above). The reference's effective trials and
  // PBO of trials take no `selected`, so they have nothing to compare there.
  if (c.input.trials.length === 0) return dsr;
  return (
    dsr ??
    compare(
      () => green(core().effectiveTrials),
      () => refEffectiveTrialsOfTrials(c.input),
      `${label} effectiveTrials`,
    ) ??
    compare(
      () => green(core().overfittingProbability),
      () => refPbo({ ...c.input, partitions: c.partitions }),
      `${label} overfittingProbability`,
    )
  );
}

describe('overfitting statistics: core vs reference', () => {
  it('agree on random trials (value or no value, reason, values within 1e-9)', () => {
    const reasons = new Map<string, number>();
    for (let seed = 1; seed <= 400; seed++) {
      const c = buildTrials(seed);
      const d = compareTrials(c, `seed ${seed}`);
      if (d) throw new Error(d);
      // No trial: both throw (compared above), so no reasons to count.
      if (c.input.trials.length === 0) continue;
      const r = overfitting({ ...c.input, selected: c.selected, partitions: c.partitions });
      for (const s of Object.values(r)) {
        const key = s.ok ? 'ok' : s.reason;
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
      }
      if (r.effectiveTrials.ok) {
        const key = r.effectiveTrials.value.fewRows ? 'fewRows' : 'manyRows';
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
        const a = alignTrials(c.input);
        if (a.ok && a.value.excess.some(isCashOnly) && r.overfittingProbability.ok) {
          reasons.set('cashOnlyValue', (reasons.get('cashOnlyValue') ?? 0) + 1);
        }
      }
    }
    // The random inputs reach every outcome the trials can have.
    for (const k of [
      'ok',
      'tooFewTrials',
      'equityNotPositive',
      'datesDiffer',
      'tooShort',
      'cashRateMissing',
      'noDispersion',
      'fewRows',
      'manyRows',
      'cashOnlyValue',
    ]) {
      expect(reasons.get(k) ?? 0, k).toBeGreaterThan(0);
    }
  }, 120_000);

  it('tied trials: copies and scaled copies (rho 1, N 1, tied Sharpes)', () => {
    const rnd = random(201);
    const dates = sessions(rnd, '2018-01-02', 400);
    let v = 100;
    const a = dates.map((date, i) => {
      if (i > 0) v *= 1 + 0.0004 + 0.01 * gauss(rnd);
      return { date, equity: v };
    });
    const cash = () => 0.0001;
    for (const trials of [
      [a, a],
      [a, a, a, a],
      [a, a.map((p) => ({ date: p.date, equity: p.equity * 7 }))],
    ]) {
      for (const partitions of [2, 8, 16]) {
        const c: TrialsCase = {
          input: { currency: 'XYZ', trials: tr(trials), cashReturn: cr(cash) },
          selected: 1,
          partitions,
        };
        expect(compareTrials(c, `${trials.length} copies, S ${partitions}`)).toBeUndefined();
      }
    }
    const r = overfitting({
      currency: 'XYZ',
      trials: tr([a, a]),
      cashReturn: cr(cash),
      selected: 0,
    });
    expect(r.effectiveTrials.ok && r.effectiveTrials.value.effective).toBe(1);
    // Every split ranks the tied copies at the median: lambda = 0 counts as overfit.
    expect(r.overfittingProbability.ok && r.overfittingProbability.value.pbo).toBe(1);
  });

  it('flat trials have no dispersion; trials growing at the cash rate are cash only', () => {
    const dates = sessions(random(202), '2018-01-02', 120);
    const cash = () => 0.0001;
    const flat = dates.map((date) => ({ date, equity: 50 }));
    let v = 10;
    const atCash = dates.map((date, i) => {
      if (i > 0) v *= 1.0001;
      return { date, equity: v };
    });
    let w = 10;
    const rnd = random(203);
    const walk = dates.map((date, i) => {
      if (i > 0) w *= 1 + 0.01 * gauss(rnd);
      return { date, equity: w };
    });
    // Flat equity earns -cash a day (a constant, no swing): noDispersion wherever it is; a
    // selected cash-only trial has no DSR either.
    for (const trials of [[flat], [atCash], [walk, flat], [atCash, walk], [flat, walk]]) {
      const c: TrialsCase = {
        input: { currency: 'XYZ', trials: tr(trials), cashReturn: cr(cash) },
        selected: 0,
        partitions: 4,
      };
      expect(compareTrials(c, 'no dispersion')).toBeUndefined();
      expect(overfitting({ ...c.input, selected: 0 }).deflatedSharpe).toEqual({
        ok: false,
        reason: 'noDispersion',
      });
    }
    // Earning the cash: kept with Sharpe 0 and correlation 0, so the walk's DSR, N = 2 and PBO
    // have values, the same in core and reference.
    for (const partitions of [2, 4, 8]) {
      const c: TrialsCase = {
        input: { currency: 'XYZ', trials: tr([walk, atCash, walk]), cashReturn: cr(cash) },
        selected: 0,
        partitions,
      };
      expect(compareTrials(c, `cash only, S ${partitions}`)).toBeUndefined();
      const r = overfitting({ ...c.input, selected: 0, partitions });
      // Pairs: (walk, walk) 1, the two with the cash-only trial 0: rho = 1/3, N = 7/3.
      expect(r.effectiveTrials.ok && r.effectiveTrials.value.effective).toBeCloseTo(7 / 3, 12);
      expect(r.deflatedSharpe.ok && r.overfittingProbability.ok).toBe(true);
    }
  });

  it('date gaps: a date inside the common range on one trial only is datesDiffer; outside it is cut', () => {
    const rnd = random(204);
    const dates = sessions(rnd, '2019-01-02', 200).filter((_, i) => i % 2 === 0);
    const mk = (ds: string[]) => {
      let v = 10;
      return ds.map((date, i) => {
        if (i > 0) v *= 1 + 0.01 * gauss(rnd);
        return { date, equity: v };
      });
    };
    const a = mk(dates);
    const inside = mk([...dates, addDays(dates[50]!, 1)].sort());
    const before = mk([addDays(dates[0]!, -1), ...dates]);
    const after = mk([...dates, addDays(dates.at(-1)!, 1)]);
    const cash = () => 0.0001;
    for (const trials of [
      [a, inside],
      [inside, a],
      [a, before],
      [after, a],
      [a, before, after],
    ]) {
      expect(
        compareTrials(
          {
            input: { currency: 'XYZ', trials: tr(trials), cashReturn: cr(cash) },
            selected: 0,
            partitions: 4,
          },
          'gaps',
        ),
      ).toBeUndefined();
    }
    expect(
      overfitting({ currency: 'XYZ', trials: tr([a, inside]), cashReturn: cr(cash), selected: 0 })
        .deflatedSharpe,
    ).toEqual({ ok: false, reason: 'datesDiffer' });
    expect(
      overfitting({
        currency: 'XYZ',
        trials: tr([a, before, after]),
        cashReturn: cr(cash),
        selected: 0,
      }).deflatedSharpe.ok,
    ).toBe(true);
  });

  it('the PBO dispersion floor: clearly above and clearly below 1e-9 x S2 / m', () => {
    // x = c + eps x noise: within a set var / (S2 / m) is about (eps / c)^2 x var(noise), so
    // eps / c = 1e-4 (ratio about 1e-8, ten times above the floor) and 1e-5.5 (about 1e-11,
    // a hundred times below) leave no doubt; the trials' own sd stays far above 1e-12.
    for (const [ratio, expected] of [
      [1e-4, true],
      [10 ** -5.5, false],
    ] as const) {
      for (let seed = 0; seed < 6; seed++) {
        const rnd = random(300 + seed);
        const dates = sessions(rnd, '2016-01-04', 1 + 16 * 40);
        const cash = () => 0.00005;
        const trials = [0, 1, 2].map(() => {
          const c = 0.001 * (1 + rnd());
          let v = 100;
          return dates.map((date, i) => {
            if (i > 0) v *= 1 + c + c * ratio * gauss(rnd) + 0.00005;
            return { date, equity: v };
          });
        });
        // A walk beside them, so only the constant-like trials sit near the floor.
        let w = 100;
        trials.push(
          dates.map((date, i) => {
            if (i > 0) w *= 1 + 0.01 * gauss(rnd);
            return { date, equity: w };
          }),
        );
        const c: TrialsCase = {
          input: { currency: 'XYZ', trials: tr(trials), cashReturn: cr(cash) },
          selected: 0,
          partitions: 16,
        };
        expect(compareTrials(c, `floor ratio ${ratio}, seed ${seed}`)).toBeUndefined();
        expect(overfitting({ ...c.input, selected: 0 }).overfittingProbability.ok).toBe(expected);
      }
    }
  });

  it('effective trials from a returns matrix (empty, one return, unequal rows, non-finite)', () => {
    const rnd = random(205);
    for (let c = 0; c < 300; c++) {
      const M = pick(rnd, [0, 1, 2, 3, 6]);
      const T = pick(rnd, [0, 1, 2, 3, 20, 200]);
      const base = Array.from({ length: T }, () => gauss(rnd) * 0.01);
      const rows = Array.from({ length: M }, () => {
        const u = rnd();
        if (u < 0.1) return base.map(() => 0.0004);
        if (u < 0.3) return [...base];
        if (u < 0.4) return base.map((x) => -x);
        return base.map((x) => (rnd() < 0.5 ? x : 0) + 0.01 * gauss(rnd));
      });
      if (M > 0 && rnd() < 0.05) rows[0] = rows[0]!.slice(1);
      if (M > 0 && T > 0 && rnd() < 0.05) rows[0]![0] = pick(rnd, [Number.NaN, Infinity]);
      agree(
        () => effectiveTrials(rows),
        () => refEffectiveTrials(rows),
        `matrix case ${c}`,
      );
    }
  });

  it('the deflated Sharpe ratio from its moments, the paper example included', () => {
    const rnd = random(206);
    const cases = [
      {
        sharpe: 2.5 / Math.sqrt(250),
        returns: 1250,
        skewness: -3,
        kurtosis: 10,
        variance: 0.5 / 250,
        N: 100,
      },
    ];
    for (let c = 0; c < 500; c++) {
      const skewness = (rnd() * 2 - 1) * 2;
      cases.push({
        sharpe: (rnd() * 2 - 1) * 0.3,
        returns: pick(rnd, [20, 21, 250, 1250, 5000]),
        skewness,
        kurtosis: skewness * skewness + 1 + rnd() * 20,
        variance: pick(rnd, [0, 1e-6, 0.002, 0.03]),
        N: pick(rnd, [1, 1 + 1e-9, 1.1, 1.3, 1.5, 2, 7.3, 100, 1000]),
      });
    }
    for (const m of cases) {
      const core = deflatedSharpeFromMoments({
        sharpe: m.sharpe,
        returns: m.returns,
        skewness: m.skewness,
        kurtosis: m.kurtosis,
        trialSharpeVariance: m.variance,
        effectiveTrials: m.N,
      });
      const ref = refDeflatedSharpeFromMoments({
        sharpe: m.sharpe,
        returns: m.returns,
        skewness: m.skewness,
        kurtosis: m.kurtosis,
        sharpeVariance: m.variance,
        effectiveTrials: m.N,
      });
      expect(core.ok, JSON.stringify(m)).toBe(ref.ok);
      if (core.ok && ref.ok) {
        const at = JSON.stringify(m);
        expect(close(core.value.probability, ref.value.probability), at).toBe(true);
        expect(close(core.value.expectedMaxSharpe, ref.value.expectedMaxSharpe), at).toBe(true);
      } else if (!core.ok && !ref.ok) expect(core.reason).toBe(ref.reason);
    }
    const paper = deflatedSharpeFromMoments({
      sharpe: 2.5 / Math.sqrt(250),
      returns: 1250,
      skewness: -3,
      kurtosis: 10,
      trialSharpeVariance: 0.5 / 250,
      effectiveTrials: 100,
    });
    expect(paper.ok && paper.value.probability).toBeCloseTo(0.9004, 4);
  });

  it('refuses the same selected trials and partitions', () => {
    const rnd = random(207);
    const dates = sessions(rnd, '2018-01-02', 60);
    const walk = () => {
      let v = 10;
      return dates.map((date, i) => {
        if (i > 0) v *= 1 + 0.01 * gauss(rnd);
        return { date, equity: v };
      });
    };
    const trials: GreenTrials = {
      currency: 'XYZ',
      trials: tr([walk(), walk(), walk()]),
      cashReturn: cr(() => 0.0001),
    };
    const M = trials.trials.length;
    for (const selected of [-1, M, 0.5, Number.NaN]) {
      bothThrow(
        () => overfitting({ ...trials, selected }),
        () => refDeflatedSharpe({ ...trials, selected }),
        `selected ${selected}`,
      );
    }
    for (const partitions of [0, 1, 3, -2, 2.5, Number.NaN]) {
      bothThrow(
        () => overfitting({ ...trials, selected: 0, partitions }),
        () => refPbo({ ...trials, partitions }),
        `partitions ${partitions}`,
      );
    }
    // A malformed equity series is refused before any no-value reason.
    for (const bad of [
      [{ date: '2021-02-29', equity: 1 }],
      [{ date: '2021-01-04', equity: Number.NaN }],
      [
        { date: '2021-01-05', equity: 1 },
        { date: '2021-01-04', equity: 1 },
      ],
    ]) {
      const input = {
        currency: 'XYZ',
        trials: [...trials.trials, ...tr([bad])],
        cashReturn: trials.cashReturn,
      };
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refDeflatedSharpe({ ...input, selected: 0 }),
        `bad series ${JSON.stringify(bad)}`,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refPbo(input),
        `bad series ${JSON.stringify(bad)} (PBO)`,
      );
    }
  });
});

// ---- Walk-forward folds ----

/** A strategy series, a benchmark on partly other dates (some before and after), and the cash. */
/**
 * A random strategy and benchmark. `sameDates` (walk-forward): the benchmark has the strategy's
 * dates (session-like, with gaps), sometimes extended before or after (only cut), and in about
 * one case in five one date dropped or one added inside (datesDiffer).
 */
function buildPeriods(seed: number, sameDates = false) {
  const rnd = random(seed);
  const n = pick(rnd, [0, 1, 2, 30, 300, 600, 900, 1500, 2600]);
  const dates = sessions(rnd, addDays('1999-06-01', Math.floor(rnd() * 4000)), n, rnd() < 0.3);
  const mode = pick(rnd, ['walk', 'walk', 'walk', 'flat', 'wiped', 'same']);
  let v = 1 + rnd() * 99;
  const points = dates.map((date, i) => {
    if (i > 0 && mode !== 'flat') v *= Math.max(0.5, 1 + 0.0003 + 0.012 * gauss(rnd));
    return { date, equity: v };
  });
  if (mode === 'wiped' && n > 0) points[Math.floor(rnd() * n)]!.equity = rnd() < 0.5 ? 0 : -2;
  const keep = pick(rnd, [1, 0.97, 0.6]);
  const set = new Set<string>();
  const extendBefore = rnd() < 0.3 && n > 0;
  const extendAfter = rnd() < 0.3 && n > 0;
  if (extendBefore) for (let k = 1; k <= 40; k++) set.add(addDays(dates[0]!, -2 * k));
  if (sameDates) {
    for (const d of dates) set.add(d);
    // The benchmark may also start later or end earlier, so the strategy is cut too.
    if (n > 80 && !extendBefore && rnd() < 0.3) for (const d of dates.slice(0, 40)) set.delete(d);
    if (n > 80 && !extendAfter && rnd() < 0.3) for (const d of dates.slice(-40)) set.delete(d);
    const u = rnd();
    const inside = dates[1 + Math.floor(rnd() * Math.max(1, n - 2))];
    if (u < 0.1 && inside !== undefined && n > 2) set.delete(inside);
    else if (u < 0.2 && inside !== undefined && !set.has(addDays(inside, 1))) {
      set.add(addDays(inside, 1));
    }
  } else {
    for (const d of dates) {
      if (rnd() < keep) set.add(d);
      if (rnd() < 0.05) set.add(addDays(d, 1));
    }
  }
  if (extendAfter) for (let k = 1; k <= 400; k++) set.add(addDays(dates.at(-1)!, 2 * k));
  const benchDates = [...set].sort();
  let b = 50 + rnd() * 50;
  const at = new Map(points.map((p) => [p.date, p.equity]));
  const benchmark = benchDates.map((date) => {
    if (mode === 'same' && at.has(date)) b = at.get(date)!;
    else b *= Math.max(0.5, 1 + 0.0002 + 0.01 * gauss(rnd));
    return { date, equity: b };
  });
  const cashMode = pick(rnd, ['full', 'full', 'full', 'gap', 'none']);
  const gapDate = dates[Math.floor(rnd() * Math.max(1, n))];
  const cashReturn = (d: string) =>
    cashMode === 'none' || (cashMode === 'gap' && d === gapDate) ? undefined : 0.0001;
  return {
    rnd,
    points,
    benchmark,
    cashReturn,
    extendAfter,
    folds: pick(rnd, [2, 3, 5, 10, 10, 12]),
  };
}

/** A strategy and a benchmark on the same 1,500 sessions from 2010 (about six years). */
const valueOf = <T>(s: Statistic<T>): T => {
  if (!s.ok) throw new Error(`no value: ${s.reason}`);
  return s.value;
};

function twoSeries(seed: number) {
  const rnd = random(seed);
  const dates = sessions(rnd, '2010-01-04', 1500);
  let a = 10;
  let b = 10;
  const points = dates.map((date, i) => {
    if (i > 0) a *= 1 + 0.0004 + 0.01 * gauss(rnd);
    return { date, equity: a };
  });
  const benchmark = dates.map((date, i) => {
    if (i > 0) b *= 1 + 0.0003 + 0.01 * gauss(rnd);
    return { date, equity: b };
  });
  return { points, benchmark };
}

describe('walk-forward folds: core vs reference', () => {
  it("a benchmark point after the strategy's last date is in no fold (same period for both)", () => {
    const rnd = random(1300);
    const dates = sessions(rnd, '2012-01-03', 1200);
    let v = 10;
    const points = dates.map((date, i) => {
      if (i > 0) v *= 1 + 0.0003 + 0.01 * gauss(rnd);
      return { date, equity: v };
    });
    let b = 10;
    const benchmark = [...dates, ...sessions(rnd, addDays(dates.at(-1)!, 1), 200)].map(
      (date, i) => {
        if (i > 0) b *= 1 + 0.0002 + 0.01 * gauss(rnd);
        return { date, equity: b };
      },
    );
    const cut = benchmark.filter((p) => p.date <= dates.at(-1)!);
    const input = {
      currency: 'XYZ',
      points: cs(points),
      benchmark: cs(benchmark),
      cashReturn: cr(() => 0.0001),
      folds: 4,
    };
    agree(
      () => walkForward(input),
      () => refWalkForward(input),
      'benchmark past the end',
    );
    expect(walkForward(input)).toEqual(walkForward({ ...input, benchmark: cs(cut) }));
  });

  it('a class-based cash reader keeps its `this` on both', () => {
    class Cash {
      readonly currency = 'XYZ';
      private readonly perDay = 0.00008;
      at(_d: string): number | undefined {
        return this.perDay;
      }
    }
    const rnd = random(1310);
    const dates = sessions(rnd, '2010-01-04', 1500);
    let a = 10;
    let b = 10;
    const points = dates.map((date, i) => {
      if (i > 0) a *= 1 + 0.0004 + 0.01 * gauss(rnd);
      return { date, equity: a };
    });
    const benchmark = dates.map((date, i) => {
      if (i > 0) b *= 1 + 0.0003 + 0.01 * gauss(rnd);
      return { date, equity: b };
    });
    const input = { currency: 'XYZ', points: cs(points), benchmark: cs(benchmark), folds: 4 };
    agree(
      () => walkForward({ ...input, cashReturn: new Cash() }),
      () => refWalkForward({ ...input, cashReturn: new Cash() }),
      'class-based cash',
    );
    expect(walkForward({ ...input, cashReturn: new Cash() }).ok).toBe(true);
    expect(walkForward({ ...input, cashReturn: new Cash() })).toEqual(
      walkForward({ ...input, cashReturn: cr(() => 0.00008) }),
    );
  });

  it('agree on random series with gaps and cut ends (folds, reasons, Sharpe ratios within 1e-9)', () => {
    let measured = 0;
    let differ = 0;
    let cut = 0;
    let strategyCut = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const c = buildPeriods(1000 + seed, true);
      const input = {
        currency: 'XYZ',
        points: cs(c.points),
        benchmark: cs(c.benchmark),
        cashReturn: cr(c.cashReturn),
        folds: c.folds,
      };
      const d = compare(
        () => walkForward(input),
        () => refWalkForward(input),
        `seed ${1000 + seed}`,
      );
      if (d) throw new Error(d);
      const r = walkForward(input);
      if (r.ok) measured++;
      if (!r.ok && r.reason === 'datesDiffer') differ++;
      if (r.ok && r.value.lastDate < c.benchmark.at(-1)!.date) cut++;
      if (
        r.ok &&
        (r.value.firstDate > c.points[0]!.date || r.value.lastDate < c.points.at(-1)!.date)
      )
        strategyCut++;
    }
    expect(measured).toBeGreaterThan(30);
    expect(differ).toBeGreaterThan(5);
    expect(cut).toBeGreaterThan(5);
    expect(strategyCut).toBeGreaterThan(5);
  });

  it('agree on series whose dates differ anywhere (mostly datesDiffer, never a guess)', () => {
    const reasons = new Set<string>();
    for (let seed = 1; seed <= 150; seed++) {
      const c = buildPeriods(1500 + seed);
      const input = {
        currency: 'XYZ',
        points: cs(c.points),
        benchmark: cs(c.benchmark),
        cashReturn: cr(c.cashReturn),
        folds: c.folds,
      };
      const d = compare(
        () => walkForward(input),
        () => refWalkForward(input),
        `seed ${1500 + seed}`,
      );
      if (d) throw new Error(d);
      const r = walkForward(input);
      reasons.add(r.ok ? 'value' : r.reason);
    }
    expect(reasons).toContain('datesDiffer');
    expect(reasons).toContain('notCovered');
  });

  it("agree on the cash per step: unknown or not finite at a fold's first step is no value", () => {
    const c = twoSeries(1250);
    const w = valueOf(
      walkForward({
        currency: 'XYZ',
        points: cs(c.points),
        benchmark: cs(c.benchmark),
        cashReturn: cr(() => 0.0001),
        folds: 3,
      }),
    );
    const dates = c.points.map((p) => p.date);
    // A fold's first own date ends the step from the previous fold's last point.
    const firstOwn = dates.find((d) => d >= w.folds[1]!.start)!;
    for (const at of [dates[1]!, firstOwn, dates[Math.floor(dates.length * 0.8)]!]) {
      for (const bad of [undefined, Number.NaN, Infinity]) {
        const input = {
          currency: 'XYZ',
          points: cs(c.points),
          benchmark: cs(c.benchmark),
          cashReturn: cr((d) => (d === at ? bad : 0.0001)),
          folds: 3,
        };
        agree(
          () => walkForward(input),
          () => refWalkForward(input),
          `cash ${String(bad)} at ${at}`,
        );
        const r = valueOf(walkForward(input));
        expect(
          r.folds.filter((f) => !f.strategy.ok && f.strategy.reason === 'cashRateMissing'),
        ).toHaveLength(1);
      }
    }
  });

  it('both refuse a point without a value (equity null), in either series', () => {
    const c = twoSeries(1260);
    const ok = { currency: 'XYZ', cashReturn: cr(() => 0.0001), folds: 3 };
    const hole = (s: readonly EquitySample[]) =>
      s.map((p, i) =>
        i === Math.floor(s.length / 2) ? { date: p.date, equity: null } : p,
      ) as EquitySample[];
    for (const [label, input] of [
      ['points', { ...ok, points: cs(hole(c.points)), benchmark: cs(c.benchmark) }],
      ['benchmark', { ...ok, points: cs(c.points), benchmark: cs(hole(c.benchmark)) }],
    ] as const) {
      bothThrow(
        () => walkForward(input),
        () => refWalkForward(input),
        `null equity in ${label}`,
      );
    }
  });

  it('refuses the same malformed series and fold counts', () => {
    const c = buildPeriods(1200);
    const ok = {
      currency: 'XYZ',
      points: cs(c.points),
      benchmark: cs(c.benchmark),
      cashReturn: cr(c.cashReturn),
    };
    for (const folds of [0, 1.5, -2, Number.NaN]) {
      bothThrow(
        () => walkForward({ ...ok, folds }),
        () => refWalkForward({ ...ok, folds }),
        `folds ${folds}`,
      );
    }
    const bad = [{ date: '2020-13-01', equity: 1 }];
    bothThrow(
      () => walkForward({ ...ok, benchmark: cs(bad) }),
      () => refWalkForward({ ...ok, benchmark: cs(bad) }),
      'bad benchmark',
    );
    for (const currency of [undefined, '', 'xyz', 'XY', 'XYZW']) {
      const input = { ...ok, currency } as never;
      bothThrow(
        () => walkForward(input),
        () => refWalkForward(input),
        `currency ${String(currency)}`,
      );
    }
  });
});

// ---- Crisis replays ----

const TEMPLATE = crisisTemplate as CrisisWindow[];

describe('crisis replays: core vs reference', () => {
  it('agree on the template windows and random windows', () => {
    let covered = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const c = buildPeriods(2000 + seed);
      const all = [...c.points, ...c.benchmark].map((p) => p.date).sort();
      const windows: CrisisWindow[] = TEMPLATE.filter(() => c.rnd() < 0.7);
      const extra = Math.floor(c.rnd() * 5);
      for (let k = 0; k < extra && all.length > 0; k++) {
        const start = c.rnd() < 0.8 ? pick(c.rnd, all) : addDays(all[0]!, -10);
        const end =
          c.rnd() < 0.8 ? addDays(start, 1 + Math.floor(c.rnd() * 300)) : pick(c.rnd, all);
        if (start < end) windows.push({ id: `w${k}`, start, end, source: 'made up' });
      }
      const input = { currency: 'XYZ', points: cs(c.points), benchmark: cs(c.benchmark), windows };
      const d = compare(
        () => crisisReplays(input),
        () => refCrisisReplays({ ...input, strategy: input.points }),
        `seed ${2000 + seed}`,
      );
      if (d) throw new Error(d);
      const r = crisisReplays(input);
      if (r.ok) covered += r.value.covered;
    }
    expect(covered).toBeGreaterThan(50);
  });

  it('flat series tie (never shallower); an empty list is notCovered', () => {
    const dates = sessions(random(2400), '2007-01-03', 900);
    const flat = dates.map((date) => ({ date, equity: 10 }));
    const flat2 = dates.map((date) => ({ date, equity: 99 }));
    for (const windows of [TEMPLATE, []]) {
      const input = { currency: 'XYZ', benchmark: cs(flat2), windows };
      agree(
        () => crisisReplays({ ...input, points: cs(flat) }),
        () => refCrisisReplays({ ...input, strategy: cs(flat) }),
        `flat, ${windows.length} windows`,
      );
    }
  });

  it('refuses the same malformed windows', () => {
    const c = buildPeriods(2500);
    const w = TEMPLATE[0]!;
    for (const windows of [
      [w, w],
      [{ ...w, start: w.end, end: w.start }],
      [{ ...w, end: w.start }],
      [{ ...w, start: '2001-02-29' }],
      [{ ...w, id: '' }],
      [{ ...w, source: undefined as unknown as string }],
      undefined as unknown as CrisisWindow[],
    ]) {
      const input = { currency: 'XYZ', benchmark: cs(c.benchmark), windows };
      bothThrow(
        () => crisisReplays({ ...input, points: cs(c.points) }),
        () => refCrisisReplays({ ...input, strategy: cs(c.points) }),
        JSON.stringify(windows),
      );
    }
  });

  it('refuse the same currencies: another, malformed or missing (even with nothing covered)', () => {
    const c = buildPeriods(2600);
    const cases: [string, unknown, unknown, unknown, readonly CrisisWindow[]][] = [
      ['strategy in ABC', 'XYZ', cs(c.points, 'ABC'), cs(c.benchmark), TEMPLATE],
      ['benchmark in ABC', 'XYZ', cs(c.points), cs(c.benchmark, 'ABC'), TEMPLATE],
      ['malformed benchmark currency', 'XYZ', cs(c.points), cs(c.benchmark, 'abc'), TEMPLATE],
      ['bare strategy series', 'XYZ', c.points, cs(c.benchmark), TEMPLATE],
      ['no input currency', undefined, cs(c.points), cs(c.benchmark), TEMPLATE],
      ['malformed input currency', 'XYZW', cs(c.points), cs(c.benchmark), TEMPLATE],
      ['empty list, benchmark in ABC', 'XYZ', cs(c.points), cs([], 'ABC'), []],
    ];
    for (const [label, currency, points, benchmark, windows] of cases) {
      bothThrow(
        () => crisisReplays({ currency, points, benchmark, windows } as never),
        () => refCrisisReplays({ currency, strategy: points, benchmark, windows } as never),
        label,
      );
    }
    // The same currency computes the same as before the check (core vs reference agree).
    const ok = { currency: 'XYZ', benchmark: cs(c.benchmark), windows: TEMPLATE };
    agree(
      () => crisisReplays({ ...ok, points: cs(c.points) }),
      () => refCrisisReplays({ ...ok, strategy: cs(c.points) }),
      'same currency',
    );
  });
});

// ---- Parameter sweep ----

/**
 * The base as a draft's text, raw (docs/analytics.md "Parameter sweep" Variants: a draft's base is
 * its text, taken as written). It leaves out keys the parse fills with a default (`costs`,
 * `execution`, `tolerancePct` on `calm` and on each member of `vote`), so core and the reference
 * each write the defaults in on their own before finding the grid's paths.
 */
const SWEEP_TEXT = {
  name: 'Trend',
  account: 'taxable',
  safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [
    {
      id: 'up',
      type: 'compare',
      left: { indicator: 'price', ticker: 'X', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'X', length: 200, totalReturn: true },
      tolerancePct: 1,
    },
    {
      id: 'calm',
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'X', length: 20, totalReturn: false },
      op: '<',
      right: { threshold: 30 },
    },
    {
      id: 'vote',
      type: 'ensemble',
      threshold: 0.5,
      members: [
        {
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length: 50, totalReturn: true },
        },
        {
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length: 100, totalReturn: true },
        },
      ],
    },
  ],
  allocations: [
    {
      name: 'In',
      when: { all: ['up', 'calm', 'vote'] },
      holdings: [{ ticker: 'X', weight: 100 }],
    },
    { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
};

const SWEEP_PARAMETERS: SweepParameter[] = [
  { paths: [['signals', 0, 'right', 'length']], values: [50, 100, 150, 200, -5] },
  { paths: [['signals', 0, 'tolerancePct']], values: [0, 1, 2] },
  {
    paths: [
      ['signals', 1, 'left', 'length'],
      ['signals', 1, 'right', 'threshold'],
    ],
    values: [10, 20, 'x'],
  },
  { paths: [['allocations', 0, 'holdings', 0, 'ticker']], values: ['X', 'Y'] },
  { paths: [['name']], values: ['A', ''] },
  // A points band of 31 on `volatility < 30` (or 10, 20) has its lower edge at 0 or below: the
  // variant is refused by strategy check (pointsVolatilityEdge) and kept with its error. This
  // path and the next three exist only with the parse's defaults written in (SWEEP_TEXT).
  { paths: [['signals', 1, 'tolerancePct']], values: [0, 31] },
  { paths: [['signals', 2, 'members', 1, 'tolerancePct']], values: [0, 2] },
  { paths: [['costs']], values: [{}, { slippageBps: 5, feePct: 0.1 }] },
  { paths: [['execution']], values: ['next_open', 'next_close'] },
];

describe('parameter sweep: core vs reference', () => {
  // A draft's variant is validated by the draft rules (`Strategy`, the current model) and is
  // checked by strategy check's comparison refusals under that model (docs/analytics.md "Parameter
  // sweep" Variants). The reference driver takes validation as the caller's function, so the
  // harness supplies core's parse and refusals.
  const validate = (s: unknown) => {
    const r = Strategy.safeParse(s);
    if (!r.success) return { ok: false as const, error: 'invalid' };
    return comparisonRefusalsOf(r.data).length === 0
      ? { ok: true as const, strategy: r.data }
      : { ok: false as const, error: 'refused' };
  };
  /**
   * A cheap run that depends on the whole variant, failing a fixed subset (a variant holding Y)
   * as `{ error }`: the failure rule of docs/analytics.md "Parameter sweep" Variants.
   */
  const evaluate = (s: Strategy) =>
    s.allocations[0]!.holdings[0]!.ticker === 'Y'
      ? { error: 'run failed: Y' }
      : { result: JSON.stringify(s).length };
  const DRAFT_BASE = { kind: 'draft', strategy: SWEEP_TEXT } as const;
  const shape = (
    rows: {
      index: number[];
      values: unknown[];
      strategy?: unknown;
      error?: unknown;
      result?: unknown;
    }[],
  ) =>
    rows.map((r) => ({
      index: r.index,
      values: r.values,
      strategy: r.strategy,
      // A validation failure (no strategy): its text differs by design (the harness's `validate`).
      invalid: r.error !== undefined && r.strategy === undefined,
      // A failed run keeps its strategy and the run's own error.
      runError: r.strategy !== undefined ? r.error : undefined,
      result: r.result,
    }));

  it('the same variants in the same order, invalid ones kept, the same neighbors', () => {
    const rnd = random(3000);
    let failed = 0;
    for (let c = 0; c < 60; c++) {
      const grid = SWEEP_PARAMETERS.filter(() => rnd() < 0.5).map((p) => ({
        paths: p.paths,
        values: p.values.filter(() => rnd() < 0.8),
      }));
      if (grid.some((p) => p.values.length === 0)) continue;
      const core = sweep(DRAFT_BASE, grid, evaluate);
      const ref = refSweep(SWEEP_TEXT, grid, validate, evaluate);
      expect(shape(core), `grid ${JSON.stringify(grid)}`).toEqual(shape(ref));
      failed += core.filter((v) => v.strategy !== undefined && v.error !== undefined).length;
      const sizes = grid.map((p) => p.values.length);
      for (const v of core) {
        expect(neighbors(v.index, grid)).toEqual(refNeighbors(sizes, v.index));
      }
    }
    // The grids reach failed runs (a variant holding Y).
    expect(failed).toBeGreaterThan(0);
  });

  it('the base text parses and leaves the defaulted keys out', () => {
    // Guards the comparison above: with these keys written in, a missing defaults rule in either
    // side would go unseen.
    expect(Strategy.safeParse(SWEEP_TEXT).success).toBe(true);
    for (const key of ['costs', 'execution']) expect(key in SWEEP_TEXT).toBe(false);
    expect('tolerancePct' in SWEEP_TEXT.signals[1]!).toBe(false);
    for (const m of SWEEP_TEXT.signals[2]!.members!) expect('tolerancePct' in m).toBe(false);
  });

  // docs/analytics.md "Parameter sweep" Variants: a key written as `null` stays and fails the
  // parse; its path is found, since the text has the key.
  it('a key written as null stays, in both', () => {
    const text = structuredClone(SWEEP_TEXT) as unknown as {
      costs?: unknown;
      signals: Record<string, unknown>[];
    };
    text.signals[1]!.tolerancePct = null;
    text.costs = null;
    const base = { kind: 'draft', strategy: text } as const;
    const grids: SweepParameter[][] = [
      // Every variant sets both null keys: all parse.
      [
        { paths: [['signals', 1, 'tolerancePct']], values: [0, 5] },
        { paths: [['costs']], values: [{}] },
      ],
      // One null key kept (costs, then the tolerance): no variant parses.
      [{ paths: [['signals', 1, 'tolerancePct']], values: [0, 1] }],
      [{ paths: [['costs']], values: [{}] }],
    ];
    const invalid: number[] = [];
    for (const grid of grids) {
      const core = sweep(base, grid, evaluate);
      const ref = refSweep(text, grid, validate, evaluate);
      expect(shape(core), JSON.stringify(grid)).toEqual(shape(ref));
      invalid.push(shape(core).filter((r) => r.invalid).length);
    }
    expect(invalid).toEqual([0, 2, 1]);
  });

  it('a base that leaves out signals: signals [] is found and swept, in both', () => {
    const { signals: _signals, allocations: _allocations, ...rest } = SWEEP_TEXT;
    const text = {
      ...rest,
      allocations: [{ name: 'All', holdings: [{ ticker: 'X', weight: 100 }] }],
    };
    const grid: SweepParameter[] = [
      { paths: [['signals']], values: [[], [SWEEP_TEXT.signals[1]]] },
    ];
    const core = sweep({ kind: 'draft', strategy: text }, grid, evaluate);
    const ref = refSweep(text, grid, validate, evaluate);
    expect(shape(core)).toEqual(shape(ref));
    expect(core.map((v) => v.strategy !== undefined)).toEqual([true, true]);
  });

  it('refuses the same grids: missing paths, overlaps, repeats, empty lists', () => {
    const L = ['signals', 0, 'right', 'length'];
    for (const grid of [
      [{ paths: [['signals', 0, 'right', 'lenght']], values: [1] }],
      [{ paths: [['signals', 5, 'right']], values: [1] }],
      [{ paths: [['signals', '0', 'right']], values: [1] }],
      [{ paths: [[]], values: [1] }],
      [{ paths: [], values: [1] }],
      [{ paths: [L], values: [] }],
      [{ paths: [L], values: [1, 2, 1] }],
      [
        { paths: [L], values: [1] },
        { paths: [L], values: [2] },
      ],
      [
        { paths: [['signals', 0, 'right']], values: [{}] },
        { paths: [L], values: [2] },
      ],
      [
        { paths: [L], values: [2] },
        { paths: [['signals', 0]], values: [{}] },
      ],
    ] as SweepParameter[][]) {
      bothThrow(
        () => sweep(DRAFT_BASE, grid, evaluate),
        () => refSweep(SWEEP_TEXT, grid, validate, evaluate),
        JSON.stringify(grid),
      );
    }
  });

  // docs/analytics.md "Parameter sweep" Variants: the run returns exactly `{ result }` (not
  // undefined) or `{ error }` (a non-empty string); any other return fails the whole sweep.
  it('throws on the same run returns', () => {
    const grid: SweepParameter[] = [
      { paths: [['allocations', 0, 'holdings', 0, 'ticker']], values: ['X', 'Y'] },
    ];
    for (const bad of [
      {},
      { result: 1, error: 'x' },
      { error: '' },
      { result: undefined },
      { result: 1, extra: 1 },
    ]) {
      const run = (s: Strategy) =>
        (s.allocations[0]!.holdings[0]!.ticker === 'Y' ? bad : { result: 1 }) as {
          result: number;
        };
      bothThrow(
        () => sweep(DRAFT_BASE, grid, run),
        () => refSweep(SWEEP_TEXT, grid, validate, run),
        JSON.stringify(bad),
      );
    }
  });
});

// ---- Monte Carlo goal projection ----

/** Raw bars of a few series ending on one date, with gaps, splits, dividends, missing fields. */
function buildHistory(rnd: Rnd, count: number, sessionsCount: number) {
  const names = ['B', 'A', 'C'].slice(0, count);
  const dates = sessions(rnd, '2021-01-04', sessionsCount);
  const history: Record<string, RawBar[]> = {};
  for (const name of names) {
    const adjusted = rnd() < 0.5;
    let close = 20 + rnd() * 200;
    const bars: RawBar[] = [];
    dates.forEach((date, i) => {
      // A series missing a session (not the last): that day and the next are no sample day.
      if (i > 0 && i < dates.length - 1 && rnd() < 0.01) return;
      const split = !adjusted && i > 0 && rnd() < 0.004 ? pick(rnd, [2, 3, 0.5]) : 1;
      close = (close * Math.max(0.6, 1 + 0.0003 + 0.015 * gauss(rnd))) / split;
      const bar: RawBar = {
        date,
        close,
        closeIsSplitAdjusted: adjusted,
        divCash: rnd() < 0.02 ? close * 0.01 : 0,
        splitFactor: split,
      };
      if (rnd() < 0.95) {
        bar.open = close * (1 + 0.003 * gauss(rnd));
        bar.high = Math.max(close, bar.open) * (1 + 0.004 * rnd());
        bar.low = Math.min(close, bar.open) * (1 - 0.004 * rnd());
      }
      bars.push(bar);
    });
    history[name] = bars;
  }
  return { history, dates };
}

/**
 * A cheap deterministic strategy run: each series' daily total return, an equal-weight position
 * in the series whose close is above its 5-bar mean (decided at a close, held from the next day,
 * with `leverage`), equity from the first series' date `from` on. Series in sorted order, so the
 * run does not depend on the record's key order.
 */
function trendRun(leverage: number, from: string, peek: 'none' | 'equity' | 'decision' = 'none') {
  return (bars: Record<string, readonly RawBar[]>): ProjectionPoint[] => {
    const names = Object.keys(bars).sort();
    const first = bars[names[0]!]!;
    const byDate = names.map((n) => new Map(bars[n]!.map((b, i) => [b.date, i])));
    const out: ProjectionPoint[] = [];
    let equity = 1;
    let held: Record<string, number> = {};
    for (let t = 0; t < first.length; t++) {
      const date = first[t]!.date;
      if (date < from) continue;
      if (out.length > 0) {
        let r = 0;
        names.forEach((n, s) => {
          const i = byDate[s]!.get(date);
          const w = held[n] ?? 0;
          if (i === undefined || i === 0 || w === 0) return;
          const b = bars[n]![i]!;
          const k = b.closeIsSplitAdjusted ? 1 : b.splitFactor;
          r += w * (((b.close + b.divCash) * k) / bars[n]![i - 1]!.close - 1);
        });
        equity *= 1 + leverage * r;
      }
      const decision: Record<string, number> = {};
      names.forEach((n, s) => {
        let i = byDate[s]!.get(date);
        if (i === undefined) return;
        // A run that reads tomorrow's bar (the look-ahead the guard is there to catch).
        if (peek === 'decision' && i + 1 < bars[n]!.length) i++;
        const list = bars[n]!;
        const from = Math.max(0, i - 4);
        let sum = 0;
        for (let j = from; j <= i; j++) sum += list[j]!.close;
        if (list[i]!.close > sum / (i - from + 1)) decision[n] = 1 / names.length;
      });
      const peeked =
        peek === 'equity' && t + 2 < first.length ? first[t + 2]!.close / first[t]!.close : 1;
      out.push({ date, equity: equity * peeked, weights: { ...held }, decision });
      held = decision;
    }
    return out;
  };
}

describe('goal projection: core vs reference', () => {
  function buildProjection(seed: number): GoalProjectionInput {
    const rnd = random(seed);
    const { history, dates } = buildHistory(
      rnd,
      pick(rnd, [1, 2, 3]),
      pick(rnd, [200, 260, 300, 420]),
    );
    const h = dates.at(-1)!;
    const future = sessions(rnd, addDays(h, 1 + Math.floor(rnd() * 3)), pick(rnd, [1, 2, 25, 70]));
    const input: GoalProjectionInput = {
      history: xyz(history),
      future,
      rates: {},
      run: trendRun(pick(rnd, [1, 1, 2, 40]), dates.at(-pick(rnd, [1, 5, 30]))!),
      initial: pick(rnd, [0, 1000, 25000.5]),
      monthly: pick(rnd, [0, 0, 100, 750.25]),
      goal: pick(rnd, [1, 1000, 1100, 30000, 1e9]),
      afterTax: seed % 2 === 0,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: rnd() < 0.2 ? pick(rnd, [0, 4294967295]) : word(rnd),
      paths: pick(rnd, [1, 2, 7, 20, 40]),
      meanBlock: pick(rnd, [1, 1.5, 5, 20, 300]),
    };
    if (rnd() < 0.3) input.sampleFrom = dates[Math.floor(rnd() * 120)]!;
    if (rnd() < 0.5) {
      // A cash rate the run earns on each future session: the rate of the sampled day.
      const hole = rnd() < 0.3 ? dates[Math.floor(rnd() * dates.length)]! : undefined;
      const cash = (d: string) => (d === hole ? undefined : 0.00002 * (Number(d.slice(8)) % 7));
      input.rates = { CASH_USD: usdRate(cash) };
      input.run = cashOnTop(input.run, future.length);
    }
    return input;
  }

  /**
   * The run's future equity grown by the cash rate of each session's sampled day, read only from
   * the rate values it is given (`rateValues.CASH_USD[t]`).
   */
  function cashOnTop(run: GoalProjectionInput['run'], horizon: number): GoalProjectionInput['run'] {
    return (bars, sampled, rateValues) => {
      const out = run(bars, sampled, rateValues);
      const first = out.length - horizon;
      let k = 1;
      return out.map((p, i) => {
        if (i >= first) k *= 1 + rateValues.CASH_USD![i - first]!;
        return { ...p, equity: (p.equity as number) * k };
      });
    };
  }

  it('agree on random histories, futures and runs (draws, money, interval, percentiles)', () => {
    let measured = 0;
    let reached = 0;
    let missed = 0;
    let withRates = 0;
    let rateMissing = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const input = buildProjection(4000 + seed);
      const d = compare(
        () => coreProjection(input),
        () => refGoalProjection(asRef(input)),
        `seed ${4000 + seed}`,
      );
      if (d) throw new Error(d);
      const r = goalProjection(input);
      if (!r.ok && r.reason === 'cashRateMissing') rateMissing++;
      if (r.ok) {
        if (Object.keys(input.rates).length > 0) withRates++;
        measured++;
        reached += r.value.reached;
        missed += r.value.paths - r.value.reached;
      }
    }
    expect(measured).toBeGreaterThan(40);
    expect(reached).toBeGreaterThan(0);
    expect(missed).toBeGreaterThan(0);
    expect(withRates).toBeGreaterThan(0);
    expect(rateMissing).toBeGreaterThan(0);
  }, 60_000);

  it('the same no-value reasons: a short sample, an equity at the start <= 0', () => {
    const rnd = random(4500);
    const { history, dates } = buildHistory(rnd, 2, 300);
    const base: GoalProjectionInput = {
      history: xyz(history),
      rates: {},
      future: sessions(rnd, addDays(dates.at(-1)!, 1), 30),
      run: trendRun(1, dates.at(-10)!),
      initial: 1000,
      monthly: 10,
      goal: 1000,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 9,
      paths: 5,
    };
    const cases: GoalProjectionInput[] = [
      { ...base, sampleFrom: dates[100]! },
      { ...base, history: xyz({ A: history.A!.slice(-200) }) },
      {
        ...base,
        run: (b) =>
          trendRun(1, dates.at(-10)!)(b).map((p) => ({ ...p, equity: (p.equity as number) - 1 })),
      },
      {
        ...base,
        run: (b) =>
          trendRun(1, dates.at(-10)!)(b).map((p) => ({ ...p, equity: -(p.equity as number) })),
      },
    ];
    for (const [k, input] of cases.entries()) {
      const r = goalProjection(input);
      expect(r.ok, `case ${k}`).toBe(false);
      agree(
        () => coreProjection(input),
        () => refGoalProjection(asRef(input)),
        `case ${k}`,
      );
    }
  });

  it('a moving FX rate converted by the run: core and reference agree, and with the pre-converted input', () => {
    const rnd = random(4700);
    const dates = sessions(rnd, '2015-02-02', 320);
    let x = 40;
    let f = 0.9;
    const xd: RawBar[] = [];
    const fxBars: RawBar[] = [];
    dates.forEach((date, i) => {
      if (i > 0) {
        x *= 1 + 0.0004 + 0.012 * gauss(rnd);
        f *= 1 + 0.006 * gauss(rnd);
      }
      const divCash = i > 0 && i % 40 === 0 ? 0.25 : 0;
      xd.push({
        date,
        close: x,
        high: x * 1.01,
        divCash,
        splitFactor: 1,
        closeIsSplitAdjusted: true,
      });
      fxBars.push({ date, close: f, divCash: 0, splitFactor: 1, closeIsSplitAdjusted: true });
    });
    const conv = xd.map((b, i) => {
      const r = fxBars[i]!.close;
      return { ...b, close: b.close * r, high: b.high! * r, divCash: b.divCash * r };
    });
    // e_t = e_(t-1) (X_t close + X_t dividend) / X_(t-1) close x F_t / F_(t-1).
    const holdIn =
      (fxName?: string) =>
      (bars: Record<string, RawBar[]>): ProjectionPoint[] => {
        const b = bars.X!;
        const F = fxName === undefined ? undefined : bars[fxName]!;
        const rate = (i: number) => (F === undefined ? 1 : F[i]!.close);
        let e = 1;
        return b.map((p, i) => {
          if (i > 0) e *= ((p.close + p.divCash) / b[i - 1]!.close) * (rate(i) / rate(i - 1));
          return { date: p.date, equity: e };
        });
      };
    const common = {
      future: sessions(rnd, addDays(dates.at(-1)!, 1), 45),
      rates: {},
      initial: 5000,
      monthly: 200,
      goal: 5600,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 99,
      paths: 60,
      meanBlock: 6,
    };
    const converting: GoalProjectionInput = {
      ...common,
      history: { X: greenSeries('USD', xd), FX: greenSeries('XYZ', fxBars) },
      fx: { USD: 'FX' },
      run: holdIn('FX'),
    };
    const pre: GoalProjectionInput = { ...common, history: xyz({ X: conv }), run: holdIn() };
    agree(
      () => coreProjection(converting),
      () => refGoalProjection(asRef(converting)),
      'converting with FX bars',
    );
    // The same values as the pre-converted input, within the 1e-9 of compare().
    agree(
      () => coreProjection(converting),
      () => refGoalProjection(asRef(pre)),
      'converting vs pre-converted',
    );
    expect(goalProjection(converting).ok).toBe(true);
    // fx: null is refused by both, even when every series is in the base.
    bothThrow(
      () => coreProjection({ ...pre, fx: null as never }),
      () => refGoalProjection(asRef({ ...pre, fx: null as never })),
      'fx null',
    );
  });

  it('a wiped-out path is lost, on both', () => {
    const rnd = random(4600);
    const { history, dates } = buildHistory(rnd, 1, 300);
    const input: GoalProjectionInput = {
      history: xyz(history),
      rates: {},
      future: sessions(rnd, addDays(dates.at(-1)!, 1), 120),
      run: trendRun(80, dates.at(-3)!),
      initial: 1000,
      monthly: 500,
      goal: 1,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 12,
      paths: 30,
      meanBlock: 3,
    };
    const r = goalProjection(input);
    expect(r.ok && r.value.reached < r.value.paths && r.value.endValues.p5).toBe(0);
    agree(
      () => coreProjection(input),
      () => refGoalProjection(asRef(input)),
      'wiped out',
    );
  });

  it('the look-ahead guard refuses the same runs (equity two days ahead, decision one day ahead)', () => {
    const rnd = random(4700);
    const { history, dates } = buildHistory(rnd, 2, 300);
    const base: GoalProjectionInput = {
      history: xyz(history),
      rates: {},
      future: sessions(rnd, addDays(dates.at(-1)!, 1), 20),
      run: trendRun(1, dates.at(-10)!),
      initial: 1000,
      monthly: 0,
      goal: 1000,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 3,
      paths: 6,
    };
    for (const peek of ['equity', 'decision'] as const) {
      const input = { ...base, run: trendRun(1, dates.at(-10)!, peek) };
      bothThrow(
        () => coreProjection(input),
        () => refGoalProjection(asRef(input)),
        `peek ${peek}`,
      );
    }
  });

  it('refuses the same malformed inputs', () => {
    const rnd = random(4800);
    const { history, dates } = buildHistory(rnd, 2, 300);
    const h = dates.at(-1)!;
    const base = (): GoalProjectionInput => ({
      history: xyz(structuredClone(history)),
      rates: {},
      future: sessions(random(4801), addDays(h, 1), 20),
      run: trendRun(1, dates.at(-10)!),
      initial: 1000,
      monthly: 0,
      goal: 1000,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 3,
      paths: 4,
    });
    const bar = (x: GoalProjectionInput, i: number) => x.history.A!.bars[i] as RawBar;
    const faults: ((x: GoalProjectionInput) => void)[] = [
      (x) => (x.history = {}),
      (x) => (x.history.A = { ...x.history.A!, bars: [] }),
      (x) => (bar(x, 5).date = '2021-02-30'),
      (x) => (bar(x, 5).date = bar(x, 4).date),
      (x) => (bar(x, 5).close = 0),
      (x) => (bar(x, 5).close = Number.NaN),
      (x) => (bar(x, 5).splitFactor = 0),
      (x) => (bar(x, 5).divCash = Number.NaN),
      (x) => (bar(x, 5).open = Infinity),
      (x) => (bar(x, 5).low = Number.NaN),
      (x) => (x.history.A = { ...x.history.A!, bars: x.history.A!.bars.slice(0, -1) }),
      (x) => (x.future = []),
      (x) => (x.future = [h, ...x.future]),
      (x) => (x.future = [x.future[1]!, x.future[0]!, ...x.future.slice(2)]),
      (x) => (x.future = [...x.future, '2099-02-29']),
      (x) => (x.initial = -1),
      (x) => (x.monthly = Number.NaN),
      (x) => (x.goal = 0),
      (x) => (x.goal = Infinity),
      (x) => (x.currency = ''),
      (x) => (x.seed = -1),
      (x) => (x.seed = 4294967296),
      (x) => (x.seed = 1.5),
      (x) => (x.paths = 0),
      (x) => (x.paths = 2.5),
      (x) => (x.meanBlock = 0.5),
      (x) => (x.meanBlock = Number.NaN),
      (x) => (x.sampleFrom = '2021-13-01'),
      (x) => ((x as { afterTax: unknown }).afterTax = undefined),
      (x) => ((x as { afterTax: unknown }).afterTax = 'true'),
      (x) => (x.rates = { CASH_USD: 0.01 as never }),
      (x) => (x.rates = null as never),
      (x) => (x.run = (b) => trendRun(1, dates.at(-10)!)(b).slice(0, -1)),
      (x) =>
        (x.run = (b) =>
          trendRun(
            1,
            dates.at(-10)!,
          )(b).map((p, i) => (i === 12 ? { ...p, equity: Number.NaN } : p))),
    ];
    for (const [k, fault] of faults.entries()) {
      const input = base();
      fault(input);
      bothThrow(
        () => coreProjection(input),
        () => refGoalProjection(asRef(input)),
        `fault ${k}`,
      );
    }
  });
});

// ---- Wilson interval and the near-tie rule ----

describe('Wilson interval and near ties: core vs reference', () => {
  it('Wilson at 95% for every k of small n and random k of large n', () => {
    const rnd = random(5000);
    const cases: [number, number][] = [];
    for (let n = 1; n <= 120; n++) for (let k = 0; k <= n; k++) cases.push([k, n]);
    for (const n of [999, 1000, 10_000, 1_000_000]) {
      for (const k of [0, 1, 2, n - 1, n, Math.floor(n / 2)]) cases.push([k, n]);
      for (let c = 0; c < 50; c++) cases.push([Math.floor(rnd() * (n + 1)), n]);
    }
    for (const [k, n] of cases) {
      agree(
        () => wilson95(k, n),
        () => refWilson(k, n),
        `wilson(${k}, ${n})`,
      );
    }
  });

  it('the near-tie rule on pairs clearly inside and clearly outside the band, zeros included', () => {
    const rnd = random(5001);
    const pairs: [number, number][] = [
      [0, 0],
      [0, -0],
      [0, 1e-300],
      [1, 1],
    ];
    for (let c = 0; c < 2000; c++) {
      const a = (rnd() * 2 - 1) * 10 ** (Math.floor(rnd() * 20) - 10);
      const step = pick(rnd, [0, 1e-12, 1e-10, 1e-8, 1e-6, 1]);
      pairs.push([a, a * (1 + (rnd() < 0.5 ? step : -step))]);
    }
    for (const [a, b] of pairs) expect(nearTie(a, b), `${a}, ${b}`).toBe(refNearTie(a, b));
  });
});

// ---- Caller errors and the order of reasons (docs/analytics.md, settled 2026-11-02) ----
//
// The eight readings the first comparison found open, now asserted. A caller error throws before
// any no-value reason; for PBO fewer than 2 trials comes first; an empty walk-forward fold has no
// `end`; each crisis result repeats its window's source.

describe('caller errors and the order of reasons: core vs reference', () => {
  const rnd = random(6000);
  const dates = sessions(rnd, '2018-01-02', 80);
  const walk = () => {
    let v = 10;
    return dates.map((date, i) => {
      if (i > 0) v *= 1 + 0.01 * gauss(rnd);
      return { date, equity: v };
    });
  };
  const cash = () => 0.0001;

  it('1. PBO of one trial is tooFewTrials before any per-trial reason', () => {
    const wiped = walk();
    wiped[5]!.equity = 0;
    const flat = dates.map((date) => ({ date, equity: 7 }));
    for (const trial of [wiped, flat, walk().slice(0, 10), walk()]) {
      const input = { currency: 'XYZ', trials: tr([trial]), cashReturn: cr(cash) };
      expect(overfitting({ ...input, selected: 0 }).overfittingProbability).toEqual({
        ok: false,
        reason: 'tooFewTrials',
      });
      agree(
        () => overfitting({ ...input, selected: 0 }).overfittingProbability,
        () => refPbo(input),
        'one trial',
      );
    }
  });

  it('2. the DSR of no trial throws (no index is in range)', () => {
    bothThrow(
      () => overfitting({ currency: 'XYZ', trials: tr([]), cashReturn: cr(cash), selected: 0 }),
      () =>
        refDeflatedSharpe({ currency: 'XYZ', trials: tr([]), cashReturn: cr(cash), selected: 0 }),
      'no trial',
    );
  });

  it('2b. trials without one ISO 4217 currency throw in every statistic', () => {
    const rnd = random(2027);
    const dates = sessions(rnd, '2019-01-02', 60);
    let e = 10;
    const t = dates.map((date, i) => {
      if (i > 0) e *= 1 + 0.01 * gauss(rnd);
      return { date, equity: e };
    });
    for (const currency of [undefined, '', 'xyz', 'XY', 'XYZW', 7]) {
      const input = { currency, trials: tr([t, t]), cashReturn: cr(cash) } as never as GreenTrials;
      const label = `currency ${String(currency)}`;
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refDeflatedSharpe({ ...input, selected: 0 }),
        label,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refEffectiveTrialsOfTrials(input),
        label,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refPbo(input),
        label,
      );
    }
  });

  it('2c. a trial, benchmark or cash return in another or a malformed currency throws in both', () => {
    const t = walk();
    const short = walk().slice(0, 3);
    const trialCases: [string, unknown, unknown][] = [
      ['trial in ABC', [cs(t), cs(t, 'ABC')], cr(cash)],
      ['malformed trial currency', [cs(t), cs(t, 'xyz')], cr(cash)],
      ['trial without a currency', [cs(t), t], cr(cash)],
      ['cash in ABC', tr([t, t]), cr(cash, 'ABC')],
      ['malformed cash currency', tr([t, t]), cr(cash, 'XY')],
      ['no cash return', tr([t, t]), undefined],
      ['bare cash function', tr([t, t]), cash],
      ['cash reader not a function', tr([t, t]), { currency: 'XYZ', at: 1 }],
      ['short trial in ABC', [cs(short), cs(short, 'ABC')], cr(cash)],
    ];
    for (const [label, trials, cashReturn] of trialCases) {
      const input = { currency: 'XYZ', trials, cashReturn } as never as GreenTrials;
      bothThrow(
        () => alignTrials(input),
        () => refAlignedExcessReturns(input),
        `${label} align`,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refDeflatedSharpe({ ...input, selected: 0 }),
        `${label} DSR`,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refEffectiveTrialsOfTrials(input),
        `${label} N`,
      );
      bothThrow(
        () => overfitting({ ...input, selected: 0 }),
        () => refPbo(input),
        `${label} PBO`,
      );
    }
    const wfCases: [string, unknown, unknown, unknown][] = [
      ['strategy in ABC', cs(t, 'ABC'), cs(t), cr(cash)],
      ['benchmark in ABC', cs(t), cs(t, 'ABC'), cr(cash)],
      ['malformed benchmark currency', cs(t), cs(t, 'abc'), cr(cash)],
      ['benchmark without a currency', cs(t), t, cr(cash)],
      ['cash in ABC', cs(t), cs(t), cr(cash, 'ABC')],
      ['malformed cash currency', cs(t), cs(t), cr(cash, '')],
      ['no cash return', cs(t), cs(t), undefined],
    ];
    for (const [label, points, benchmark, cashReturn] of wfCases) {
      const input = { currency: 'XYZ', points, benchmark, cashReturn } as never;
      bothThrow(
        () => walkForward(input),
        () => refWalkForward(input),
        `walk-forward ${label}`,
      );
    }
  });

  it('3. walk-forward with folds = 1 throws', () => {
    const points = walk();
    bothThrow(
      () =>
        walkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(points),
          cashReturn: cr(cash),
          folds: 1,
        }),
      () =>
        refWalkForward({
          currency: 'XYZ',
          points: cs(points),
          benchmark: cs(points),
          cashReturn: cr(cash),
          folds: 1,
        }),
      'folds 1',
    );
  });

  it('4. a walk-forward fold without an own point has no end and no value', () => {
    // Points 2 days apart, then a gap of 900 days: with 4 folds the second holds no point.
    const ds = Array.from({ length: 800 }, (_, i) => addDays('2010-01-04', 2 * i));
    const points = ds.map((d, i) => ({
      date: i < 300 ? d : addDays(d, 900),
      equity: 1 + 0.01 * Math.sin(i) + i * 0.001,
    }));
    const input = {
      currency: 'XYZ',
      points: cs(points),
      benchmark: cs(points),
      cashReturn: cr(cash),
      folds: 4,
    };
    const r = walkForward(input);
    const empty = r.ok ? r.value.folds.filter((f) => f.end === undefined) : [];
    expect(empty.length).toBeGreaterThan(0);
    for (const f of empty) expect(f.strategy.ok).toBe(false);
    agree(
      () => walkForward(input),
      () => refWalkForward(input),
      'empty fold',
    );
  });

  it('5. Phi of NaN throws', () => {
    bothThrow(
      () => normalCdf(Number.NaN),
      () => refPhi(Number.NaN),
      'Phi(NaN)',
    );
  });

  describe('6. projection refusals come before its no-value reasons', () => {
    const { history, dates: hd } = buildHistory(random(6002), 1, 300);
    const base: GoalProjectionInput = {
      history: xyz(history),
      rates: {},
      future: sessions(random(6003), addDays(hd.at(-1)!, 1), 20),
      run: trendRun(1, hd.at(-10)!),
      initial: 1000,
      monthly: 0,
      goal: 1000,
      afterTax: false,
      currency: 'XYZ',
      startHealth: 'green' as const,
      strategyRed: [],
      seed: 5,
      paths: 3,
    };
    const withBar = (change: (b: RawBar) => void): GoalProjectionInput => {
      const h = structuredClone(history);
      change(h.B![100]!);
      return { ...base, history: xyz(h) };
    };

    it('a negative divCash throws', () => {
      const input = withBar((b) => (b.divCash = -0.1));
      bothThrow(
        () => coreProjection(input),
        () => refGoalProjection(asRef(input)),
        'negative divCash',
      );
    });

    it('a closeIsSplitAdjusted that is not a boolean throws', () => {
      for (const flag of [undefined, 0, 'true']) {
        const input = withBar((b) => {
          (b as { closeIsSplitAdjusted: unknown }).closeIsSplitAdjusted = flag;
        });
        bothThrow(
          () => coreProjection(input),
          () => refGoalProjection(asRef(input)),
          `closeIsSplitAdjusted ${String(flag)}`,
        );
      }
    });

    it('fewer than 252 sample days is tooShort before any path runs', () => {
      const short = { ...base, history: xyz({ B: history.B!.slice(-252) }) };
      let runs = 0;
      const counted = {
        ...short,
        run: (
          b: Record<string, RawBar[]>,
          d: readonly string[],
          rv: Readonly<Record<string, readonly number[]>>,
        ) => {
          runs++;
          return base.run(b, d, rv);
        },
      };
      expect(goalProjection(counted)).toEqual({ ok: false, reason: 'tooShort' });
      expect(runs).toBe(0);
      agree(
        () => coreProjection(counted),
        () => refGoalProjection(asRef(counted)),
        '251 sample days',
      );
      expect(runs).toBe(0);
      // A run that would throw is never reached either.
      const broken = {
        ...short,
        run: (): ProjectionPoint[] => {
          throw new Error('run called');
        },
      };
      agree(
        () => coreProjection(broken),
        () => refGoalProjection(asRef(broken)),
        'tooShort, run never called',
      );
    });

    it('a horizon longer than the sample is tooShort; rates are checked before any path', () => {
      const long = { ...base, future: sessions(random(6004), addDays(hd.at(-1)!, 1), 300) };
      expect(goalProjection(long)).toEqual({ ok: false, reason: 'tooShort' });
      agree(
        () => coreProjection(long),
        () => refGoalProjection(asRef(long)),
        'horizon over the sample',
      );
      const hole = hd[150]!;
      const rates = { CASH_USD: usdRate((d: string) => (d === hole ? undefined : 0)) };
      const dead = (b: Record<string, readonly RawBar[]>) =>
        base.run(b as Record<string, RawBar[]>, [], {}).map((p) => ({ ...p, equity: -1 }));
      const cases: [string, GoalProjectionInput][] = [
        ['short and a hole', { ...base, history: xyz({ B: history.B!.slice(-252) }), rates }],
        ['dead and a hole', { ...base, run: dead, rates }],
        ['a hole', { ...base, rates, seed: 4294967295 }],
        ['a NaN rate', { ...base, rates: { CASH_USD: usdRate(() => Number.NaN) } }],
        ['all known', { ...base, rates: { CASH_USD: usdRate(() => 0.0001) }, afterTax: true }],
      ];
      for (const [name, input] of cases) {
        agree(
          () => coreProjection(input),
          () => refGoalProjection(asRef(input)),
          name,
        );
      }
      expect(
        cases.map(([, x]) => {
          const r = goalProjection(x);
          return r.ok ? 'value' : r.reason;
        }),
      ).toEqual(['tooShort', 'cashRateMissing', 'cashRateMissing', 'cashRateMissing', 'value']);
    });

    it('rates is required; the currency is one ISO 4217 code; paths at most 2^32', () => {
      const cases: [string, GoalProjectionInput][] = [
        ['no rates', { ...base, rates: undefined as never }],
        ['null rates', { ...base, rates: null as never }],
        ['paths over 2^32', { ...base, paths: 4_294_967_297 }],
      ];
      for (const currency of [undefined, '', 'abc', 'AB', 'ABCD']) {
        cases.push([`currency ${String(currency)}`, { ...base, currency: currency as never }]);
      }
      for (const [name, input] of cases) {
        bothThrow(
          () => coreProjection(input),
          () => refGoalProjection(asRef(input)),
          name,
        );
      }
    });

    it('the run gets the same rate values on both, read for each drawn day', () => {
      const cash = (d: string) => Date.parse(d) / 1e15;
      const deposit = (d: string) => (Number(d.slice(8)) % 5) / 1e4;
      const record = (into: unknown[]) => ({
        ...base,
        rates: { CASH_USD: usdRate(cash), CASH_BASE: baseRate(deposit) },
        run: (
          b: Record<string, RawBar[]>,
          d: readonly string[],
          rv: Readonly<Record<string, readonly number[]>>,
        ) => {
          into.push({ d, rv });
          return base.run(b, d, rv);
        },
      });
      const c: { d: readonly string[]; rv: Record<string, number[]> }[] = [];
      const r: typeof c = [];
      agree(
        () => coreProjection(record(c)),
        () => refGoalProjection(asRef(record(r))),
        'rate values',
      );
      expect(c).toEqual(r);
      expect(c.length).toBeGreaterThan(0);
      for (const { d, rv } of c) {
        expect(rv).toEqual({ CASH_USD: d.map(cash), CASH_BASE: d.map(deposit) });
      }
      // {} gives {} on both.
      const none = (into: unknown[]) => ({ ...record(into), rates: {} });
      const n1: { rv: object }[] = [];
      const n2: { rv: object }[] = [];
      agree(
        () => coreProjection(none(n1)),
        () => refGoalProjection(asRef(none(n2))),
        'no rates',
      );
      expect(n1.map((x) => x.rv)).toEqual([{}, {}, {}]);
      expect(n2).toEqual(n1);
    });

    it('FX: a series in another currency with its FX series agrees; the same FX refusals', () => {
      const fxBars: RawBar[] = hd.map((date, i) => ({
        date,
        close: 1.2 + 0.001 * (i % 9),
        closeIsSplitAdjusted: true,
        divCash: 0,
        splitFactor: 1,
      }));
      const usd = {
        B: greenSeries('USD', history.B!),
        FX: greenSeries('XYZ', fxBars),
      };
      const ok: GoalProjectionInput = { ...base, history: usd, fx: { USD: 'FX' } };
      agree(
        () => coreProjection(ok),
        () => refGoalProjection(asRef(ok)),
        'USD with FX',
      );
      const plain = { ...base, history: xyz({ B: history.B!, FX: fxBars }) };
      expect(goalProjection(ok)).toEqual(goalProjection(plain));
      const at = (f: (b: RawBar) => RawBar) => ({
        ...usd,
        FX: greenSeries(
          'XYZ',
          fxBars.map((b, i) => (i === 9 ? f(b) : b)),
        ),
      });
      const cases: [string, GoalProjectionInput][] = [
        ['malformed series currency', { ...base, history: { B: greenSeries('usd', history.B!) } }],
        ['no fx entry', { ...base, history: usd }],
        ['malformed fx key', { ...base, history: usd, fx: { USD: 'FX', usd: 'FX' } }],
        ['fx key is the base', { ...base, history: usd, fx: { USD: 'FX', XYZ: 'B' } }],
        ['fx series not in history', { ...base, history: usd, fx: { USD: 'NONE' } }],
        [
          'fx series not in the base',
          {
            ...base,
            history: { ...usd, FX: greenSeries('USD', fxBars) },
            fx: { USD: 'FX' },
          },
        ],
        [
          'fx series for two currencies',
          {
            ...base,
            history: { ...usd, C: greenSeries('ABC', history.B!) },
            fx: { USD: 'FX', ABC: 'FX' },
          },
        ],
        [
          'fx dividend',
          { ...base, history: at((b) => ({ ...b, divCash: 0.01 })), fx: { USD: 'FX' } },
        ],
        [
          'fx split',
          { ...base, history: at((b) => ({ ...b, splitFactor: 2 })), fx: { USD: 'FX' } },
        ],
        [
          'fx close not split-adjusted',
          {
            ...base,
            history: at((b) => ({ ...b, closeIsSplitAdjusted: false })),
            fx: { USD: 'FX' },
          },
        ],
      ];
      for (const [name, input] of cases) {
        bothThrow(
          () => coreProjection(input),
          () => refGoalProjection(asRef(input)),
          name,
        );
      }
    });

    it('equity <= 0 at h is no value only after every path: a later look-ahead throws in both', () => {
      const dead = (b: Record<string, RawBar[]>) =>
        base.run(b, [], {}).map((p) => ({ ...p, equity: -1 }));
      const breaking = () => {
        let calls = 0;
        return {
          ...base,
          run: (b: Record<string, RawBar[]>) => {
            calls++;
            const out = dead(b);
            return calls === 2 ? out.map((p, i) => (i === 0 ? { ...p, equity: -2 } : p)) : out;
          },
        };
      };
      bothThrow(
        () => coreProjection(breaking()),
        () => refGoalProjection(asRef(breaking())),
        'dead, then a look-ahead',
      );
    });

    it('a session missing from the run throws before an equity at h <= 0 is no value', () => {
      const dead = (b: Record<string, readonly RawBar[]>) =>
        base.run(b as Record<string, RawBar[]>, [], {}).map((p) => ({ ...p, equity: -1 }));
      const missing = { ...base, run: (b: Record<string, RawBar[]>) => dead(b).slice(0, -1) };
      bothThrow(
        () => coreProjection(missing),
        () => refGoalProjection(asRef(missing)),
        'missing session, dead at h',
      );
      const nan = {
        ...base,
        run: (b: Record<string, RawBar[]>) =>
          dead(b).map((p, i, all) => (i === all.length - 1 ? { ...p, equity: Number.NaN } : p)),
      };
      bothThrow(
        () => coreProjection(nan),
        () => refGoalProjection(asRef(nan)),
        'NaN equity, dead at h',
      );
      const deadOnly = { ...base, run: dead };
      expect(goalProjection(deadOnly)).toEqual({ ok: false, reason: 'equityNotPositive' });
      agree(
        () => coreProjection(deadOnly),
        () => refGoalProjection(asRef(deadOnly)),
        'dead at h',
      );
    });
  });

  it('7. invalid partitions throw even when the trials have a no-value reason', () => {
    const wiped = walk();
    wiped[3]!.equity = -1;
    for (const trials of [[wiped, walk()], [walk()], [walk(), walk().slice(0, 5)]]) {
      for (const partitions of [3, 0, 2.5]) {
        bothThrow(
          () =>
            overfitting({
              currency: 'XYZ',
              trials: tr(trials),
              cashReturn: cr(cash),
              selected: 0,
              partitions,
            }),
          () => refPbo({ currency: 'XYZ', trials: tr(trials), cashReturn: cr(cash), partitions }),
          `partitions ${partitions}`,
        );
      }
    }
  });

  it('7b. PBO: a trial cash only in one set has Sharpe 0 there; the first date is a_(rowsDropped)', () => {
    // 41 rows: S = 2 drops one; S = 4 drops one too (b = 10).
    const days = sessions(random(6100), '2020-01-02', 42);
    const make = (f: (i: number) => number) => {
      let e = 50;
      return days.map((date, i) => {
        if (i > 0) e *= 1 + f(i);
        return { date, equity: e };
      });
    };
    const swing = (m: number, s: number) => (i: number) => m + s * (i % 2 === 0 ? 1 : -1);
    const active = make(swing(0.002, 0.01));
    const cashThenActive = make((i) => (i <= 21 ? 0.0001 : swing(0.004, 0.01)(i)));
    const constantThenActive = make((i) => (i <= 21 ? 0.0004 : swing(0.004, 0.01)(i)));
    const wholeCash = make(() => 0.0001);
    let values = 0;
    for (const trials of [
      [active, cashThenActive],
      [active, constantThenActive],
      [active, wholeCash, cashThenActive],
      [active, make(swing(0.001, 0.02))],
    ]) {
      for (const partitions of [2, 4]) {
        const input: GreenTrials = {
          currency: 'XYZ',
          trials: tr(trials),
          cashReturn: cr(() => 0.0001),
        };
        const label = `${trials.length} trials, S ${partitions}`;
        agree(
          () => green(overfitting({ ...input, selected: 0, partitions }).overfittingProbability),
          () => refPbo({ ...input, partitions }),
          label,
        );
        const r = overfitting({ ...input, selected: 0, partitions }).overfittingProbability;
        if (r.ok) {
          values++;
          expect(r.value.rowsDropped).toBe(1);
          expect(r.value.firstDate).toBe(days[1]);
        }
      }
    }
    const cashSet = overfitting({
      currency: 'XYZ',
      trials: tr([active, cashThenActive]),
      cashReturn: cr(() => 0.0001),
      selected: 0,
      partitions: 2,
    }).overfittingProbability;
    expect(cashSet.ok).toBe(true);
    const constant = overfitting({
      currency: 'XYZ',
      trials: tr([active, constantThenActive]),
      cashReturn: cr(() => 0.0001),
      selected: 0,
      partitions: 2,
    }).overfittingProbability;
    expect(constant).toEqual({ ok: false, reason: 'noDispersion' });
    expect(values).toBeGreaterThan(3);
  });

  it('7c. walk-forward: a cash-only fold has Sharpe 0 in both', () => {
    const days: string[] = [];
    for (let d = '2020-01-01'; d <= '2023-01-01'; d = addDays(d, 1)) days.push(d);
    const make = (f: (d: string, i: number) => number) => {
      let e = 1;
      return days.map((date, i) => {
        if (i > 0) e *= 1 + f(date, i);
        return { date, equity: e };
      });
    };
    const swing = (m: number) => (_: string, i: number) => m + 0.01 * (i % 2 === 0 ? 1 : -1);
    const c = (d: string) => (d < '2021-06-01' ? 0.0001 : 0.00005);
    const points = make((d, i) => (d < '2020-12-31' ? c(d) : swing(0.001)(d, i)));
    const falling = make(swing(-0.001));
    const atCash = make((d) => c(d));
    for (const [label, benchmark, beat] of [
      ['falling benchmark', falling, true],
      ['cash benchmark', atCash, false],
    ] as const) {
      const input = {
        currency: 'XYZ',
        points: cs(points),
        benchmark: cs(benchmark),
        cashReturn: cr(c),
      };
      agree(
        () => walkForward(input),
        () => refWalkForward(input),
        label,
      );
      const w = walkForward(input);
      expect(w.ok && w.value.folds[0]!.strategy).toEqual({ ok: true, value: 0 });
      expect(w.ok && w.value.folds[0]!.beat).toBe(beat);
      expect(w.ok && w.value.measured).toBe(3);
    }
  });

  it("8. each crisis result repeats its window's source", () => {
    const points = walk();
    const windows = [{ id: 'w', start: dates[10]!, end: dates[30]!, source: 'made up' }];
    const input = { currency: 'XYZ', benchmark: cs(points), windows };
    const r = crisisReplays({ ...input, points: cs(points) });
    expect(r.ok && r.value.windows[0]!.source).toBe('made up');
    agree(
      () => crisisReplays({ ...input, points: cs(points) }),
      () => refCrisisReplays({ ...input, strategy: cs(points) }),
      'source',
    );
  });
});
