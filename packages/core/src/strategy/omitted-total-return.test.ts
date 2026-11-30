// An indicator operand without `totalReturn` reads by the version's engine model (requirements 05
// "Signals": the default is total return, as testfol; docs/indicators.md "Series" *Omitted* and
// "Version freeze"): `omittedTotalReturn` `total-return` (CURRENT, a draft or a version with
// model_keys 2) reads it as `totalReturn: true`; `price` (LEGACY, model_keys 0, and the set-1
// model of model_keys 1, which lacks the key and reads its legacy value) as `totalReturn: false`.
// Keyed on that value only, never on which model or key-set number a version has. The source
// scan at the end covers every workspace package but the reference, which has its own.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REF_CURRENT,
  type RefModel,
  refEvaluate,
  refReadModel,
  refReadsTotalReturn,
} from '@saku/reference';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sweepVariants } from '../analytics/sweep';
import type { SweepBase } from '../analytics/sweep';
import { type Json, canonicalJson } from '../canonical';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import { evaluate, signalLookbacks, whyUndecided } from './engine';
import { CURRENT_MODEL, type EngineModel, LEGACY_MODEL, readsTotalReturn } from './engine-model';
import { forwardDecision } from './forward';
import { comparisonRefusalsOf, strategyRefusals } from './refusals';
import { Strategy, parseStoredStrategy } from './schema';

/** How a test writes an operand's `totalReturn`: left out, or written true or false. */
type Written = 'omit' | boolean;
type Slot = (o: Record<string, unknown>) => Record<string, unknown>;
const slot =
  (w: Written): Slot =>
  (o) =>
    w === 'omit' ? { ...o } : { ...o, totalReturn: w };

/** The set-1 model a version with model_keys 1 stores (it lacks the key-set-2 key). */
const { omittedTotalReturn: _o, ...SET_1_MODEL } = LEGACY_MODEL;

/**
 * Each way a version can carry a model, with how it reads an omitted operand (`reads`: total
 * return). A draft carries CURRENT; a stored version is read with `parseStoredStrategy` under
 * its `model_keys`, its `model` as stored (none for model_keys 0).
 */
const READINGS: {
  label: string;
  reads: boolean;
  /** The stored `model` (undefined: a draft, or model_keys 0 with none). */
  model?: Record<string, unknown>;
  /** Undefined: a draft. */
  modelKeys?: number;
}[] = [
  { label: 'a draft (the current model)', reads: true },
  { label: 'model_keys 2, the current model', reads: true, model: CURRENT_MODEL, modelKeys: 2 },
  // Keyed on omittedTotalReturn, not on equality with CURRENT (docs/indicators.md "Series"
  // *Omitted*).
  {
    label: 'model_keys 2, the current model with bands relative',
    reads: true,
    model: { ...CURRENT_MODEL, bands: 'relative' },
    modelKeys: 2,
  },
  // Keyed on the value, never on the key-set number (the same rule).
  {
    label: "model_keys 2, the current model with omittedTotalReturn 'price'",
    reads: false,
    model: { ...CURRENT_MODEL, omittedTotalReturn: 'price' },
    modelKeys: 2,
  },
  { label: 'model_keys 0 (no model: the legacy one)', reads: false, modelKeys: 0 },
  { label: 'model_keys 1, the set-1 model', reads: false, model: SET_1_MODEL, modelKeys: 1 },
  { label: 'model_keys 2, the legacy model', reads: false, model: LEGACY_MODEL, modelKeys: 2 },
  {
    label: "model_keys 2, the legacy model with omittedTotalReturn 'total-return'",
    reads: true,
    model: { ...LEGACY_MODEL, omittedTotalReturn: 'total-return' },
    modelKeys: 2,
  },
];
type Reading = (typeof READINGS)[number];

/** The text as the reading holds it: a draft as written; a stored version with its model. */
const asHeld = (r: Reading, text: Record<string, unknown>) =>
  r.modelKeys === undefined || r.model === undefined
    ? structuredClone(text)
    : { ...structuredClone(text), model: structuredClone(r.model) };
const parseAs = (r: Reading, text: Record<string, unknown>) =>
  r.modelKeys === undefined
    ? Strategy.safeParse(asHeld(r, text))
    : parseStoredStrategy(asHeld(r, text), r.modelKeys);
const strategyAs = (r: Reading, text: Record<string, unknown>): Strategy => {
  const p = parseAs(r, text);
  if (!p.success) throw new Error(`${r.label}: ${JSON.stringify(p.error.issues)}`);
  return p.data;
};
const baseAs = (r: Reading, text: Record<string, unknown>): SweepBase =>
  r.modelKeys === undefined
    ? { kind: 'draft', strategy: asHeld(r, text) }
    : { kind: 'stored', strategy: asHeld(r, text), modelKeys: r.modelKeys };
/** The reference reads the stored model itself (`refReadModel`), never core's parsed one. */
const refModelAs = (r: Reading): RefModel => {
  if (r.modelKeys === undefined) return REF_CURRENT;
  const read = refReadModel(r.model, r.modelKeys);
  if ('errors' in read) throw new Error(`${r.label}: ${read.errors.join('; ')}`);
  return read.model;
};

// Calendar days with a split, a 2.5% distribution every 9 bars and OHLC, so a total-return
// series differs from the plain one in level, return and range.
function bars(seed: number, n: number): RawBar[] {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: RawBar[] = [];
  let close = 100;
  for (let i = 0; i < n; i++) {
    const split = i === Math.floor(n / 2) ? 2 : 1;
    const open = (close / split) * (1 + (rnd() - 0.5) * 0.02);
    close = open * (1 + (rnd() - 0.5) * 0.03);
    out.push({
      date: new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
      open,
      high: Math.max(open, close) * (1 + rnd() * 0.01),
      low: Math.min(open, close) * (1 - rnd() * 0.01),
      close,
      closeIsSplitAdjusted: false,
      divCash: i > 0 && i % 9 === 0 ? close * 0.025 : 0,
      splitFactor: split,
    });
  }
  return out;
}
const BARS = { X: bars(11, 160), Y: bars(12, 160) };
const cashRate = () => 2;

/**
 * A strategy with every operand kind that reads a series, each written by `w`: price-type pairs
 * on one fund (both sides read alike, so no mixed pair), percent-unit operands against levels,
 * an OHLC volatility method and an ensemble. None is a price-type value against a fixed level or
 * a percentage, so it parses under every reading (C18).
 */
const runText = (w: Slot) => ({
  name: 'Omitted equivalence',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5, feePct: 0.1 },
  signals: [
    {
      id: 'trend',
      type: 'compare',
      left: w({ indicator: 'price', ticker: 'X' }),
      op: '>',
      right: w({ indicator: 'sma', ticker: 'X', length: 20 }),
      tolerancePct: 1,
    },
    {
      id: 'mom',
      type: 'compare',
      left: w({ indicator: 'return', ticker: 'Y', length: 10 }),
      op: '>',
      right: { threshold: 2 },
    },
    {
      id: 'calm',
      type: 'compare',
      left: w({ indicator: 'volatility', ticker: 'X', length: 10, method: 'parkinson' }),
      op: '<',
      right: { threshold: 15 },
    },
    {
      id: 'deep',
      type: 'compare',
      left: w({ indicator: 'drawdown', ticker: 'Y', length: 30 }),
      op: '<',
      right: { threshold: -4 },
    },
    {
      id: 'votes',
      type: 'ensemble',
      members: [
        {
          left: w({ indicator: 'ema', ticker: 'Y', length: 5 }),
          op: '>',
          right: w({ indicator: 'sma', ticker: 'Y', length: 30 }),
        },
        {
          left: w({ indicator: 'price', ticker: 'Y' }),
          op: '>',
          right: w({ indicator: 'sma', ticker: 'Y', length: 10 }),
        },
      ],
      threshold: 0.5,
    },
  ],
  allocations: [
    {
      name: 'Risk on',
      when: { all: ['trend', 'votes'] },
      holdings: [{ ticker: 'X', weight: 100 }],
    },
    {
      name: 'Mix',
      when: { any: ['mom', 'calm'] },
      holdings: [
        { ticker: 'X', weight: 40 },
        { ticker: 'Y', weight: 60 },
      ],
    },
    { name: 'Down', when: { all: ['deep'] }, holdings: [{ ticker: 'Y', weight: 100 }] },
    { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
});

/** Every result the entry points give for one strategy (sweep variants aside). */
function outputs(r: Reading, text: Record<string, unknown>) {
  const s = strategyAs(r, text);
  const days = evaluate(s, BARS);
  const last = BARS.X.at(-1)!.date;
  // A stand-in on a dividend day older than every lookback (requirements 04's stand-in rule
  // for total-return operands, item 6; docs/indicators.md "Series" *Omitted*) and one inside them.
  const old = BARS.X[BARS.X.length - 61]!;
  expect(old.divCash).toBeGreaterThan(0);
  const health = {
    X: {
      status: 'green' as const,
      reasons: [],
      standIns: [
        { date: old.date, band: 1e-6 },
        { date: BARS.X.at(-2)!.date, band: 1e-6 },
      ],
    },
    Y: { status: 'green' as const, reasons: [] },
  };
  const ref = refEvaluate({ ...s, model: refModelAs(r) }, BARS);
  return {
    days,
    backtest: backtest({ strategy: s, days, bars: BARS, cashRate }),
    forward: forwardDecision(s, last, BARS, health),
    undecided: BARS.X.slice(0, 40).map((b) => whyUndecided(s, BARS, b.date)),
    lookbacks: [...signalLookbacks(s)],
    refusals: strategyRefusals(s),
    comparisonRefusals: comparisonRefusalsOf(s),
    ref,
  };
}

describe('readsTotalReturn', () => {
  it('a written value wins under every model; an omitted one reads by omittedTotalReturn', () => {
    for (const model of [CURRENT_MODEL, LEGACY_MODEL]) {
      expect(readsTotalReturn({ totalReturn: true }, model)).toBe(true);
      expect(readsTotalReturn({ totalReturn: false }, model)).toBe(false);
    }
    expect(readsTotalReturn({}, CURRENT_MODEL)).toBe(true);
    expect(readsTotalReturn({}, LEGACY_MODEL)).toBe(false);
    expect(readsTotalReturn({}, { ...CURRENT_MODEL, omittedTotalReturn: 'price' })).toBe(false);
    expect(readsTotalReturn({}, { ...LEGACY_MODEL, omittedTotalReturn: 'total-return' })).toBe(
      true,
    );
    expect(readsTotalReturn({ totalReturn: undefined }, CURRENT_MODEL)).toBe(true);
  });

  // Only undefined is left out: any other written value that is not true or false throws under
  // every model, never reads as left out (as the reference); parse refuses it first.
  it.each(['false', 'true', null, 0, 1, {}])('a written %j throws under every model', (value) => {
    const op = { indicator: 'price', ticker: 'X', totalReturn: value } as unknown as {
      totalReturn?: boolean;
    };
    for (const model of [CURRENT_MODEL, LEGACY_MODEL]) {
      expect(() => readsTotalReturn(op, model)).toThrow(
        `An operand's totalReturn is ${JSON.stringify(value)}, not true or false.`,
      );
    }
    for (const model of [REF_CURRENT, refModelAs(READINGS[4]!)]) {
      expect(() => refReadsTotalReturn(op as never, model)).toThrow(/is not true or false/);
    }
    // Parse reports it as an issue at the operand (the rules that read the series do not run on
    // it, so the parse returns, never throws).
    for (const r of READINGS) {
      const parsed = parseAs(
        r,
        runText((o) => ({ ...o, totalReturn: value })),
      );
      expect(parsed.success, r.label).toBe(false);
      const paths = parsed.error!.issues.map((i) => i.path.join('.'));
      expect(paths, r.label).toContain('signals.0.left');
    }
  });

  it.each([undefined, 'tr', true, null])('an unknown model value (%j) throws', (value) => {
    const model = { ...CURRENT_MODEL, omittedTotalReturn: value } as unknown as EngineModel;
    expect(() => readsTotalReturn({}, model)).toThrow(
      `The engine model's omittedTotalReturn is ${JSON.stringify(value)}, which this build does not compute.`,
    );
    // A written value needs no model reading.
    expect(readsTotalReturn({ totalReturn: false }, model)).toBe(false);
  });

  it('the reference resolver reads the same on every reading (core against reference)', () => {
    for (const r of READINGS) {
      const model = refModelAs(r);
      for (const o of [{}, { totalReturn: true }, { totalReturn: false }]) {
        const op = { indicator: 'price', ticker: 'X', ...o } as const;
        expect(refReadsTotalReturn(op, model), r.label).toBe(
          readsTotalReturn(op, strategyAs(r, runText(slot('omit'))).model),
        );
      }
      expect(readsTotalReturn({}, strategyAs(r, runText(slot('omit'))).model), r.label).toBe(
        r.reads,
      );
    }
  });
});

describe('an omitted operand equals the one written as its model reads it', () => {
  it.each(READINGS)('every entry point, $label', (r) => {
    const omitted = outputs(r, runText(slot('omit')));
    expect(omitted).toEqual(outputs(r, runText(slot(r.reads))));
    // The data tells the two readings apart, so the equality above tests the reading.
    const other = outputs(r, runText(slot(!r.reads)));
    expect(omitted.days).not.toEqual(other.days);
    expect(omitted.ref).not.toEqual(other.ref);
    // Core against the reference on the same reading.
    expect(omitted.days.map((d) => d.signals)).toEqual(omitted.ref.map((d) => d.signals));
  });

  // whyUndecided reads the operand's own series: a zero close leaves the total-return index 0 or
  // not a number from that day on, the plain price only on that day.
  it.each(READINGS)('whyUndecided on a zero close, $label', (r) => {
    const day = (i: number) =>
      new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
    const X = [100, 101, 102, 0, 104, 105, 106].map((close, i): RawBar => ({
      date: day(i),
      close,
      closeIsSplitAdjusted: false,
      divCash: i === 2 ? 1 : 0,
      splitFactor: 1,
    }));
    const text = (t: Slot) => ({
      ...runText(slot(true)),
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: t({ indicator: 'price', ticker: 'X' }),
          op: '>',
          right: t({ indicator: 'sma', ticker: 'X', length: 2 }),
        },
      ],
      allocations: [
        { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    const why = (t: Slot) => {
      const s = strategyAs(r, text(t));
      return X.map((b) => whyUndecided(s, { X }, b.date));
    };
    const omitted = why(slot('omit'));
    expect(omitted).toEqual(why(slot(r.reads)));
    expect(omitted).not.toEqual(why(slot(!r.reads)));
    expect(omitted[5]).toEqual(
      r.reads
        ? [
            `X:value_invalid(price)@${day(5)}`,
            `X:value_invalid(sma)@${day(4)}`,
            `X:value_invalid(sma)@${day(5)}`,
          ]
        : [],
    );
  });

  // Explicit values read alike whatever omittedTotalReturn says: two models differing only in it.
  it.each([
    [READINGS[1]!.label, READINGS[1]!, READINGS[3]!],
    [READINGS[6]!.label, READINGS[6]!, READINGS[7]!],
  ])('written values read alike under %s and its twin', (_, a, b) => {
    for (const w of [true, false]) {
      expect(outputs(a, runText(slot(w)))).toEqual(outputs(b, runText(slot(w))));
    }
  });

  // Parse outcomes (C18 at parse, distinct ensemble members) and strategy check, with paths and
  // messages. `t` is the operand under test; the others are written out.
  const level = { threshold: 10 };
  const CASES: [string, (t: Slot) => Record<string, unknown>][] = [
    [
      'a price-type value against a level',
      (t) => ({ left: t({ indicator: 'price', ticker: 'X' }), op: '>', right: level }),
    ],
    [
      'a level against an SMA',
      (t) => ({ left: level, op: '<', right: t({ indicator: 'sma', ticker: 'X', length: 5 }) }),
    ],
    [
      'a price-type value against a percentage',
      (t) => ({
        left: t({ indicator: 'ema', ticker: 'X', length: 5 }),
        op: '>',
        right: t({ indicator: 'return', ticker: 'X', length: 5 }),
      }),
    ],
    [
      'against its own written total-return average',
      (t) => ({
        left: t({ indicator: 'price', ticker: 'X' }),
        op: '>',
        right: { indicator: 'sma', ticker: 'X', length: 20, totalReturn: true },
      }),
    ],
    [
      'against its own written plain average',
      (t) => ({
        left: { indicator: 'price', ticker: 'X', totalReturn: false },
        op: '>',
        right: t({ indicator: 'sma', ticker: 'X', length: 20 }),
      }),
    ],
    [
      'against its own high',
      (t) => ({
        left: t({ indicator: 'price', ticker: 'X' }),
        op: '<',
        right: { indicator: 'high', ticker: 'X', length: 20, totalReturn: true },
      }),
    ],
    [
      'a return against the written plain one',
      (t) => ({
        left: t({ indicator: 'return', ticker: 'X', length: 5 }),
        op: '>',
        right: { indicator: 'return', ticker: 'X', length: 5, totalReturn: false },
      }),
    ],
    [
      'an SMA against the same written total-return one',
      (t) => ({
        left: t({ indicator: 'sma', ticker: 'X', length: 20 }),
        op: '>',
        right: { indicator: 'sma', ticker: 'X', length: 20, totalReturn: true },
      }),
    ],
    [
      'a volatility against a level',
      (t) => ({
        left: t({ indicator: 'volatility', ticker: 'X', length: 20 }),
        op: '<',
        right: { threshold: 25 },
      }),
    ],
    [
      'a drawdown against a return of two funds',
      (t) => ({
        left: t({ indicator: 'drawdown', ticker: 'X' }),
        op: '<',
        right: t({ indicator: 'return', ticker: 'Y', length: 5 }),
      }),
    ],
  ];
  const ensembleOf = (t: Slot, value: boolean) => ({
    id: 'votes',
    type: 'ensemble',
    members: [
      {
        left: t({ indicator: 'return', ticker: 'X', length: 5 }),
        op: '>',
        right: { threshold: 0 },
      },
      {
        left: { indicator: 'return', ticker: 'X', length: 5, totalReturn: value },
        op: '>',
        right: { threshold: 0 },
      },
    ],
    threshold: 0.5,
  });
  const caseText = (signal: Record<string, unknown>) => ({
    ...runText(slot(true)),
    signals: [{ ...signal, id: 'only' }],
    allocations: [
      { name: 'In', when: { all: ['only'] }, holdings: [{ ticker: 'X', weight: 100 }] },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  });
  const outcome = (r: Reading, text: Record<string, unknown>) => {
    const p = parseAs(r, text);
    if (!p.success) return { issues: p.error.issues.map((i) => [i.path, i.message]) };
    return {
      refusals: strategyRefusals(p.data),
      comparisonRefusals: comparisonRefusalsOf(p.data),
      lookbacks: [...signalLookbacks(p.data)],
    };
  };

  it.each(READINGS)('parse and strategy check, $label', (r) => {
    const texts = (t: Slot) => [
      ...CASES.map(([, c]) => caseText({ type: 'compare', ...c(t) })),
      ...CASES.map(([, c]) =>
        caseText({ type: 'ensemble', members: [c(t), c(slot(!r.reads))], threshold: 0.5 }),
      ),
      caseText(ensembleOf(t, true)),
      caseText(ensembleOf(t, false)),
    ];
    const omitted = texts(slot('omit')).map((x) => outcome(r, x));
    expect(omitted).toEqual(texts(slot(r.reads)).map((x) => outcome(r, x)));
    // The readings differ on these cases (each model refuses something the other does not).
    expect(omitted).not.toEqual(texts(slot(!r.reads)).map((x) => outcome(r, x)));
    // The ensemble with a member written as the omitted one reads is refused at parse.
    const repeat = outcome(r, caseText(ensembleOf(slot('omit'), r.reads)));
    expect(repeat).toEqual({
      issues: [
        [
          ['signals', 0, 'members', 1],
          'member 2 repeats member 1; each member must be a different comparison',
        ],
      ],
    });
    expect(outcome(r, caseText(ensembleOf(slot('omit'), !r.reads)))).not.toHaveProperty('issues');
  });

  it.each(READINGS)('sweep variants and their refusals, $label', (r) => {
    // A grid swapping signal 0's right side for a level (C18 at parse when read plain,
    // trPriceAgainstLevel when read as total return) or an average, and its SMA length.
    const grid = (t: Slot) => [
      {
        paths: [['signals', 0, 'right']],
        values: [level, t({ indicator: 'sma', ticker: 'X', length: 20 })],
      },
      { paths: [['signals', 4, 'members', 0, 'right', 'length']], values: [30, 40] },
    ];
    const run = (t: Slot) =>
      sweepVariants(baseAs(r, runText(t)), grid(t)).map(({ index, error, refusals, strategy }) => ({
        index,
        error,
        refusals,
        lookbacks: strategy && [...signalLookbacks(strategy)],
      }));
    const omitted = run(slot('omit'));
    expect(omitted).toEqual(run(slot(r.reads)));
    expect(omitted.filter((v) => v.error !== undefined)).toHaveLength(2);
    expect(omitted.filter((v) => v.error === undefined)).toHaveLength(2);
    expect(omitted.some((v) => v.refusals !== undefined)).toBe(r.reads);
  });
});

// docs/indicators.md "Series" *Omitted*: one strategy reading one fund's price and SMA both
// ways under CURRENT.
// Each signal equals its own single-signal run, in both orders, in core and in the reference
// (catches a cache entry the two readings share).
describe('mixed operands in one strategy', () => {
  const signal = (id: string, w: Written) => ({
    id,
    type: 'compare',
    left: slot(w)({ indicator: 'price', ticker: 'X' }),
    op: '>',
    right: slot(w)({ indicator: 'sma', ticker: 'X', length: 20 }),
  });
  const withSignals = (signals: Record<string, unknown>[]) => ({
    ...runText(slot(true)),
    signals,
    allocations: [
      {
        name: 'In',
        when: { any: signals.map((s) => s.id as string) },
        holdings: [{ ticker: 'X', weight: 100 }],
      },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  });
  const series = (signals: Record<string, unknown>[], id: string) => {
    const s = Strategy.parse(withSignals(signals));
    return {
      core: evaluate(s, BARS).map((d) => d.signals[id]),
      ref: refEvaluate({ ...s, model: REF_CURRENT }, BARS).map((d) => d.signals[id]),
    };
  };

  it.each([
    ['omitted first', [signal('o', 'omit'), signal('f', false)]],
    ['false first', [signal('f', false), signal('o', 'omit')]],
  ])('each operand reads its own series (%s)', (_, signals) => {
    const o = series(signals, 'o');
    const f = series(signals, 'f');
    expect(o).toEqual(series([signal('o', 'omit')], 'o'));
    expect(o).toEqual(series([signal('o', true)], 'o'));
    expect(f).toEqual(series([signal('f', false)], 'f'));
    expect(o.core).not.toEqual(f.core);
    expect(o.ref).toEqual(o.core);
    expect(f.ref).toEqual(f.core);
  });
});

// Requirements 04's stand-in rule for total-return operands (item 6; docs/indicators.md "Series"
// *Omitted*): under CURRENT an omitted operand reads total return, so a stand-in on a day with
// a distribution counts at any age; under LEGACY it reads the plain price and does not.
describe('a stand-in with a distribution older than the lookback', () => {
  const day = (i: number) =>
    new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
  // return(X, 1) > 10%: reads days 3 and 4 on day 4 (off on day 3, on on day 4: no state
  // carried); the stand-in is on day 1, with a distribution.
  const input = {
    X: [100, 100, 100, 100, 120].map((close, i): RawBar => ({
      date: day(i),
      close,
      closeIsSplitAdjusted: false,
      divCash: i === 1 ? 1 : 0,
      splitFactor: 1,
    })),
  };
  const text = (w: Written) => ({
    name: 't',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals: [
      {
        id: 'A',
        type: 'compare',
        left: slot(w)({ indicator: 'return', ticker: 'X', length: 1 }),
        op: '>',
        right: { threshold: 10 },
      },
    ],
    allocations: [
      { name: 'Up', when: { all: ['A'] }, holdings: [{ ticker: 'X3', weight: 100 }] },
      { name: 'Calm', holdings: [{ ticker: 'X', weight: 100 }] },
    ],
  });
  const health = (i: number) => ({
    X: { status: 'green' as const, reasons: [], standIns: [{ date: day(i), band: 1e-6 }] },
    X3: { status: 'green' as const, reasons: [] },
  });
  const decide = (s: Strategy, i: number) => forwardDecision(s, day(4), input, health(i));

  it('counts under the current model and not under the legacy one', () => {
    const current = Strategy.parse(text('omit'));
    const legacy = parseStoredStrategy(text('omit'), 0).data!;
    const legacyFalse = parseStoredStrategy(text(false), 0).data!;
    expect(decide(current, 1)).toMatchObject({ dataStatus: 'yellow', allocation: 'Up' });
    expect(decide(current, 1).reasons).toEqual([`X:stand_in_lookback@${day(1)}`]);
    expect(decide(legacy, 1)).toMatchObject({ dataStatus: 'green', reasons: [], allocation: 'Up' });
    // As the written values read: total return counts it, the plain price does not.
    expect(decide(current, 1)).toEqual(decide(Strategy.parse(text(true)), 1));
    expect(decide(legacy, 1)).toEqual(decide(legacyFalse, 1));
    // A stand-in on a day without a distribution, outside the lookback: counted by neither.
    for (const s of [current, legacy]) {
      expect(decide(s, 2)).toMatchObject({ dataStatus: 'green', reasons: [] });
    }
  });
});

// docs/indicators.md "Series" *Omitted* (hashes of the strategy text): parse never fills an
// omitted `totalReturn`, so the hashed registration text is what was written and a later model can tell written from omitted.
describe('parse keeps an omitted totalReturn absent', () => {
  const operands = (s: unknown): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v === null || typeof v !== 'object') return;
      if ('indicator' in v) out.push(v as Record<string, unknown>);
      Object.values(v).forEach(walk);
    };
    walk(s);
    return out;
  };

  it.each(READINGS)('$label', (r) => {
    const s = strategyAs(r, runText(slot('omit')));
    const found = operands(s.signals);
    expect(found).toHaveLength(9);
    for (const o of found) expect('totalReturn' in o, JSON.stringify(o)).toBe(false);
    // As registration hashes it (RFC 8785): no totalReturn anywhere in the text.
    const text = canonicalJson({ strategy: s } as unknown as Json);
    expect(text).not.toMatch(/"totalReturn"/);
    // A draft or a key-set-2 version, as registration stores it (its full model, model_keys 2),
    // parses back to itself.
    if (r.modelKeys === undefined || r.modelKeys === 2) {
      expect(parseStoredStrategy(JSON.parse(text).strategy, 2).data).toEqual(s);
    }
  });
});

// Core against the reference (CLAUDE.md "Reference implementation") with random omitted, true
// and false operands under both models: every signal and allocation equal.
describe('core vs reference with random omitted, true and false operands', () => {
  const choice = fc.constantFrom<Written>('omit', true, false);
  it('agrees under the current and the legacy model', () => {
    fc.assert(
      fc.property(
        fc.array(choice, { minLength: 11, maxLength: 11 }),
        fc.integer({ min: 1, max: 1e6 }),
        (ws, seed) => {
          let k = 0;
          // Both sides of a price-type pair share a choice, so the text parses under both models.
          const pair = new Map<string, Written>();
          const w: Slot = (o) => {
            const key = `${o.ticker}`;
            const price = ['price', 'sma', 'ema', 'high', 'low'].includes(o.indicator as string);
            const chosen = price ? (pair.get(key) ?? ws[k++]!) : ws[k++]!;
            if (price) pair.set(key, chosen);
            return slot(chosen)(o);
          };
          const text = runText(w);
          const bars2 = { X: bars(seed, 120), Y: bars(seed + 1, 120) };
          for (const r of [READINGS[0]!, READINGS[4]!, READINGS[5]!]) {
            const s = strategyAs(r, text);
            const core = evaluate(s, bars2);
            const ref = refEvaluate({ ...s, model: refModelAs(r) }, bars2);
            expect(core.map((d) => d.date)).toEqual(ref.map((d) => d.date));
            expect(core.map((d) => d.signals)).toEqual(ref.map((d) => d.signals));
            expect(core.map((d) => d.allocation)).toEqual(ref.map((d) => d.allocation));
          }
        },
      ),
      { seed: 20261130, numRuns: 40 },
    );
  });
});

// ---- Source scan: an operand's totalReturn is read only through the resolver ----
//
// docs/indicators.md "Series" *Omitted*: every rule that depends on whether an operand reads total
// return reads the resolved value (`readsTotalReturn(o, model)`), and the field as written is
// read only by presence checks. So every line naming `totalReturn` in the non-test sources of
// every workspace package (pnpm-workspace.yaml) is on the list below, exactly (file and trimmed
// line, as often as it occurs), each with its reason. The reference is left out: it has its own
// scan against `refReadsTotalReturn` (packages/reference/src/omitted.test.ts), and never shares
// code with core. Comments are blanked token by token, so a `//` or `/*` inside a string, a
// template or a regular expression is not taken for a comment.

/**
 * The source with its comments blanked (each comment character a space, newlines kept, so lines
 * keep their numbers); string, template and regular-expression literals are kept as they are.
 */
function blankComments(src: string): string {
  let out = '';
  // A `/` starts a regular expression unless it follows a value (then it divides).
  const regexMayStart = () => {
    let k = out.length - 1;
    while (k >= 0 && /\s/.test(out[k]!)) k--;
    if (k < 0) return true;
    if ('(,=:[!&|?{};+-*%<>~^'.includes(out[k]!)) return true;
    return /(^|[^\w$])(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(
      out.slice(Math.max(0, k - 11), k + 1),
    );
  };
  // A quoted string up to its closing quote (or the line's end: an unclosed one).
  const quoted = (i: number, q: string): number => {
    let j = i + 1;
    while (j < src.length && src[j] !== q && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
    return Math.min(j + 1, src.length);
  };
  const regex = (i: number): number | undefined => {
    let j = i + 1;
    let inClass = false;
    while (j < src.length) {
      const ch = src[j]!;
      if (ch === '\n') return undefined;
      if (ch === '\\') j += 2;
      else {
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) break;
        j++;
      }
    }
    j++;
    while (j < src.length && /[a-z]/.test(src[j]!)) j++;
    return j;
  };
  // Code up to the end, or (inside a template's `${ }`) up to its closing brace.
  const code = (i: number, inside: boolean): number => {
    let depth = 0;
    let j = i;
    while (j < src.length) {
      const ch = src[j]!;
      const next = src[j + 1];
      if (ch === '/' && next === '/') {
        while (j < src.length && src[j] !== '\n') {
          out += ' ';
          j++;
        }
        continue;
      }
      if (ch === '/' && next === '*') {
        const end = src.indexOf('*/', j + 2);
        const stop = end < 0 ? src.length : end + 2;
        out += src.slice(j, stop).replace(/[^\n]/g, ' ');
        j = stop;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const stop = quoted(j, ch);
        out += src.slice(j, stop);
        j = stop;
        continue;
      }
      if (ch === '`') {
        j = template(j);
        continue;
      }
      if (ch === '/' && regexMayStart()) {
        const stop = regex(j);
        if (stop !== undefined) {
          out += src.slice(j, stop);
          j = stop;
          continue;
        }
      }
      if (ch === '{') depth++;
      if (ch === '}') {
        if (inside && depth === 0) {
          out += ch;
          return j + 1;
        }
        depth--;
      }
      out += ch;
      j++;
    }
    return j;
  };
  const template = (i: number): number => {
    out += '`';
    let j = i + 1;
    while (j < src.length) {
      const ch = src[j]!;
      if (ch === '\\') {
        out += src.slice(j, j + 2);
        j += 2;
      } else if (ch === '`') {
        out += ch;
        return j + 1;
      } else if (ch === '$' && src[j + 1] === '{') {
        out += '${';
        j = code(j + 2, true);
      } else {
        out += ch;
        j++;
      }
    }
    return j;
  };
  code(0, false);
  return out;
}

/** The repository root (this file is in packages/core/src/strategy). */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * The workspace's package folders (relative to the root), from pnpm-workspace.yaml's `packages`
 * list: `dir` itself, or `dir/*` as each folder in `dir` holding a package.json (a missing `dir`,
 * such as `apps` before its first app, has none). Any other pattern fails the scan, never read
 * loosely.
 */
function workspacePackages(): string[] {
  const lines = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^packages:\s*$/.test(l));
  if (start < 0) throw new Error('pnpm-workspace.yaml: no `packages:` list');
  const patterns: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const m = /^\s+-\s+(['"]?)([^'"\s]+)\1\s*(#.*)?$/.exec(line);
    if (!m) throw new Error(`pnpm-workspace.yaml: the line ${JSON.stringify(line)} is not read`);
    patterns.push(m[2]!);
  }
  const plain = (p: string) => /^[\w.-]+(\/[\w.-]+)*$/.test(p);
  return patterns
    .flatMap((p) => {
      if (plain(p)) return [p];
      const dir = p.endsWith('/*') ? p.slice(0, -2) : undefined;
      if (dir === undefined || !plain(dir)) {
        throw new Error(`pnpm-workspace.yaml: the pattern ${p} is not read by this scan`);
      }
      if (!existsSync(join(ROOT, dir))) return [];
      return readdirSync(join(ROOT, dir), { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(ROOT, dir, e.name, 'package.json')))
        .map((e) => `${dir}/${e.name}`);
    })
    .sort();
}

/** Code files: TypeScript and JavaScript, with JSX (which the blanker does not read) apart. */
const CODE = /\.[cm]?[jt]sx?$/;
const JSX = /\.[jt]sx$/;
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** The non-test code files under `dir` (relative to the root), fixtures and node_modules left out. */
function sources(dir: string): string[] {
  if (!existsSync(join(ROOT, dir))) return [];
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? e.name === 'fixtures' || e.name === 'node_modules'
          ? []
          : sources(`${dir}/${e.name}`)
        : CODE.test(e.name) && !TEST.test(e.name)
          ? [`${dir}/${e.name}`]
          : [],
    )
    .sort();
}

/** The reference's own scan covers it (above). */
const LEFT_OUT = ['packages/reference'];
/** Test kits (used by tests only, never imported by a source): every line allowed. */
const KITS = ['packages/core/src/strategy/testkit.ts', 'packages/core/src/strategy/replay-kit.ts'];

const CORE = 'packages/core/src';
const SCHEMA = `${CORE}/strategy/schema.ts`;
const ENGINE = `${CORE}/strategy/engine.ts`;
const FORWARD = `${CORE}/strategy/forward.ts`;
const DATA_CHECKS = 'packages/data/src/checks.ts';
const HEALTH_VALUES = 'packages/plugin-sdk/src/jobs/health-values.ts';
const PARITY = 'packages/plugin-sdk/src/jobs/parity.ts';
/** A bar's total return (core `adjusted.ts`), not an operand's field. */
const BAR_RETURN = "core's bar return (adjusted.ts), not an operand's field";

const ALLOWED: [file: string, line: string, reason: string][] = [
  [
    `${CORE}/adjusted.ts`,
    'export function totalReturn(prev: RawBar, bar: RawBar): number {',
    BAR_RETURN,
  ],
  [`${CORE}/adjusted.ts`, 'if (i > 0) level *= 1 + totalReturn(bars[i - 1]!, bar);', BAR_RETURN],
  [`${CORE}/strategy/backtest.ts`, "import { totalReturn } from '../adjusted';", BAR_RETURN],
  [`${CORE}/strategy/backtest.ts`, 'r = totalReturn(last, s.gap[g]!);', BAR_RETURN],
  [SCHEMA, 'const totalReturn = z.boolean().optional();', 'the field definition'],
  ...[
    "z.strictObject({ indicator: z.literal('price'), ticker: operandTicker, totalReturn }),",
    "z.strictObject({ indicator: z.literal('sma'), ticker: operandTicker, length, totalReturn }),",
    "z.strictObject({ indicator: z.literal('ema'), ticker: operandTicker, length, totalReturn }),",
    "z.strictObject({ indicator: z.literal('return'), ticker: operandTicker, length, totalReturn }),",
    "z.strictObject({ indicator: z.literal('high'), ticker: operandTicker, length, totalReturn }),",
    "z.strictObject({ indicator: z.literal('low'), ticker: operandTicker, length, totalReturn }),",
  ].map((line): [string, string, string] => [SCHEMA, line, 'an operand object: the field']),
  [SCHEMA, 'totalReturn,', 'the volatility operand object: the field'],
  [SCHEMA, 'totalReturn,', 'the drawdown operand object: the field'],
  [
    SCHEMA,
    '"a plain price, average, high or low (totalReturn: false, or left out where the version\'s " +',
    'C18 message text (PLAIN_PRICE_AGAINST_LEVEL)',
  ],
  [
    SCHEMA,
    '"a plain price, average, high or low (totalReturn: false, or left out where the version\'s " +',
    'C18 message text (PLAIN_PRICE_AGAINST_PERCENTAGE)',
  ],
  [
    `${CORE}/strategy/engine-model.ts`,
    'export function readsTotalReturn(o: { totalReturn?: boolean }, model: EngineModel): boolean {',
    'the resolver',
  ],
  [`${CORE}/strategy/engine-model.ts`, 'const written: unknown = o.totalReturn;', 'the resolver'],
  [
    `${CORE}/strategy/engine-model.ts`,
    "`An operand's totalReturn is ${String(JSON.stringify(written))}, not true or false.`,",
    "the resolver's refusal of a written value that is not true or false",
  ],
  [
    ENGINE,
    'export function signalLookbacks(s: Strategy): Map<string, { bars: number; totalReturn: boolean }> {',
    'the lookbacks type (resolved value)',
  ],
  [
    ENGINE,
    'const out = new Map<string, { bars: number; totalReturn: boolean }>();',
    'the lookbacks type (resolved value)',
  ],
  [
    ENGINE,
    'totalReturn: (prev?.totalReturn ?? false) || readsTotalReturn(o, model),',
    'the lookbacks map: its resolved value, or the resolver',
  ],
  [
    ENGINE,
    'const series = (ticker: string, totalReturn: boolean) => {',
    'the resolved flag (callers pass readsTotalReturn)',
  ],
  [ENGINE, 'const key = `${ticker}:${totalReturn}`;', 'cache key on the resolved flag'],
  [
    ENGINE,
    's = totalReturn ? totalReturnSeries(model, bars[ticker]!) : splitAdjusted(bars[ticker]!);',
    'series of the resolved flag',
  ],
  [
    FORWARD,
    'lookback: { bars: number; totalReturn: boolean },',
    'the lookbacks type (resolved value)',
  ],
  [
    FORWARD,
    'if (lookback.totalReturn && list[i]!.divCash !== 0) return true;',
    'the lookbacks map: its resolved value',
  ],
  [
    FORWARD,
    'lookbacks.get(t) ?? { bars: 0, totalReturn: false },',
    'no lookback: a resolved value, not an operand',
  ],
  [
    `${CORE}/strategy/refusals.ts`,
    'return o.totalReturn === undefined',
    'readAtLengthOne copies as written',
  ],
  [
    `${CORE}/strategy/refusals.ts`,
    ": { indicator: 'price', ticker: o.ticker, totalReturn: o.totalReturn };",
    'readAtLengthOne copies as written',
  ],
  [DATA_CHECKS, 'totalReturn,', `${BAR_RETURN} (import)`],
  [DATA_CHECKS, 'const move = totalReturn(before, b);', BAR_RETURN],
  [
    DATA_CHECKS,
    'const expected = leverage * totalReturn(underlying[0], underlying[1]);',
    BAR_RETURN,
  ],
  [DATA_CHECKS, 'const observed = totalReturn(fund[0], fund[1]);', `${BAR_RETURN} (leverageDay)`],
  [DATA_CHECKS, 'const observed = totalReturn(fund[0], fund[1]);', `${BAR_RETURN} (indexDay)`],
  [HEALTH_VALUES, 'totalReturn,', `${BAR_RETURN} (import)`],
  [
    HEALTH_VALUES,
    '`${fmt(ua && ub ? totalReturn(ua, ub) : undefined)}; leverage ${fmt(s!.leverageFactor)}; ` +',
    BAR_RETURN,
  ],
  [
    PARITY,
    "if ('indicator' in o && o.totalReturn === undefined) {",
    'presence check on purpose: a parity case writes it out (docs/parity.md "A case")',
  ],
  [
    PARITY,
    '`strategy.signals.${i}.${where}: write totalReturn out (true or false, as the testfol signal\'s "Use total return")`,',
    'parity message text',
  ],
];

/** The trimmed lines naming `totalReturn` once comments are blanked. */
const naming = (text: string) =>
  blankComments(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /\btotalReturn\b/.test(line));

/** The lines of `file` naming `totalReturn` that no entry covers (each entry covers one line). */
const offending = (file: string, text: string) => {
  const left = ALLOWED.filter(([f]) => f === file).map(([, line]) => line);
  return naming(text).filter((line) => {
    const i = left.indexOf(line);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
};

describe('source scan: an operand totalReturn is read only through the resolver', () => {
  const packages = workspacePackages();
  const files = packages
    .filter((p) => !LEFT_OUT.includes(p))
    .flatMap((p) => sources(`${p}/src`))
    .filter((file) => !KITS.includes(file));

  it('scans every workspace package but the reference', () => {
    for (const p of [
      'packages/auth',
      'packages/content',
      'packages/core',
      'packages/data',
      'packages/db',
      'packages/plugin-sdk',
      'plugins-public',
    ]) {
      expect(packages).toContain(p);
      expect(
        files.some((f) => f.startsWith(`${p}/src/`)),
        p,
      ).toBe(true);
    }
    expect(packages).toContain('packages/reference');
    expect(files.some((f) => f.startsWith('packages/reference/'))).toBe(false);
    expect(files).toContain(DATA_CHECKS);
    expect(files).toContain(SCHEMA);
    expect(files.length).toBeGreaterThan(120);
    // JSX text is not read by the blanker: a JSX source fails the scan until it is.
    expect(files.filter((f) => JSX.test(f))).toEqual([]);
    for (const kit of KITS) expect(existsSync(join(ROOT, kit)), kit).toBe(true);
  });

  it('no source imports a test kit (their lines are allowed as tests only)', () => {
    const imports = files.filter((f) =>
      /['"][^'"\n]*\/(testkit|replay-kit)(\.[jt]s)?['"]/.test(readFileSync(join(ROOT, f), 'utf8')),
    );
    expect(imports).toEqual([]);
  });

  it('every line naming totalReturn is on the list, as often as it occurs, and no entry is stale', () => {
    const found = files.flatMap((file) =>
      naming(readFileSync(join(ROOT, file), 'utf8')).map((line) => `${file}: ${line}`),
    );
    expect(
      found.sort(),
      "read an operand's totalReturn through readsTotalReturn(o, model)",
    ).toEqual(ALLOWED.map(([file, line]) => `${file}: ${line}`).sort());
  });

  it('flags a raw read', () => {
    for (const read of [
      'if (o.totalReturn) return tr;',
      'const tr = o.totalReturn === true;',
      'const tr = o.totalReturn ?? false;',
      "const key = `${o.ticker}:${o.totalReturn ? 'tr' : 'p'}`;",
      // A `//` or `/*` inside a string, template or regular expression is not a comment.
      "const key = `${o.ticker}//${o.totalReturn ? 'tr' : 'p'}`;",
      "const s = 'a // b' + o.totalReturn;",
      "const s = '/*' + o.totalReturn;",
      'const s = /\\/\\/[/]/.test(x) ? o.totalReturn : 0;',
    ]) {
      // The block comment after it closes what a `/*` in a string would wrongly open.
      const text = `x;\n  ${read} // a comment\n/* a block comment */\n`;
      expect(offending(ENGINE, text), read).toEqual([read]);
    }
    // A comment naming it is not a read.
    expect(
      offending(ENGINE, '// o.totalReturn\n/* o.totalReturn */\n/*\n o.totalReturn */'),
    ).toEqual([]);
  });

  it('an entry covers one line only: one more `totalReturn,` in schema.ts is flagged', () => {
    const text = readFileSync(join(ROOT, SCHEMA), 'utf8');
    expect(offending(SCHEMA, text)).toEqual([]);
    expect(offending(SCHEMA, `${text}\nconst x = {\n  totalReturn,\n};\n`)).toEqual([
      'totalReturn,',
    ]);
  });
});
