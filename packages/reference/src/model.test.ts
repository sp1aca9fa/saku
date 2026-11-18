// The reference's own reading of a stored model (docs/indicators.md "Version freeze"), and its
// engine refusing a strategy without a model or with a value it does not compute.
import { describe, expect, it } from 'vitest';
import {
  REF_CURRENT,
  REF_LEGACY,
  type RefBar,
  type RefKeyRow,
  type RefStrategy,
  refBacktest,
  refEvaluate,
  refReadModel,
} from './index';

const LEGACY = { ...REF_LEGACY };

describe('refReadModel', () => {
  it('no model with model_keys 0 is the legacy model; with 1 it is refused', () => {
    expect(refReadModel(undefined, 0)).toEqual({ model: REF_LEGACY });
    expect(refReadModel(undefined, 1)).toEqual({
      errors: ['reference: no model stored with model_keys 1'],
    });
  });

  it('reads a stored model; refuses a bad model_keys, an unknown key or value, a missing key', () => {
    expect(refReadModel({ ...REF_CURRENT }, 1)).toEqual({ model: REF_CURRENT });
    for (const keys of [2, -1, 0.5, Number.NaN]) {
      expect(refReadModel(LEGACY, keys)).toHaveProperty('errors');
    }
    expect(refReadModel(null, 1)).toEqual({
      errors: ['reference: the stored model is not an object'],
    });
    expect(refReadModel({ ...LEGACY, floor: 'none' }, 1)).toEqual({
      errors: ['reference: unknown model key floor'],
    });
    // `points` is computed (points bands); a value no build computes is not.
    expect(refReadModel({ ...LEGACY, bands: 'points' }, 1)).toEqual({
      model: { ...LEGACY, bands: 'points' },
    });
    expect(refReadModel({ ...LEGACY, bands: 'absolute' }, 1)).toEqual({
      errors: ['reference: model.bands "absolute" is not computed'],
    });
    const { synthetic: _s, ...lacking } = LEGACY;
    expect(refReadModel(lacking, 1)).toEqual({
      errors: ['reference: model.synthetic is missing (key set 1 <= 1)'],
    });
    // Keys of key set 1 under model_keys 0: refused, one error per key.
    const early = refReadModel(LEGACY, 0);
    expect('errors' in early && early.errors).toHaveLength(4);
  });

  it('a key of a later key set: its legacy value before that set, required from it', () => {
    const rows: RefKeyRow[] = [
      ['bands', 1, 'relative', ['relative']],
      ['floor', 2, 'none', ['none', 'hard']],
    ];
    expect(refReadModel({ bands: 'relative' }, 1, rows)).toEqual({
      model: { bands: 'relative', floor: 'none' },
    });
    expect(refReadModel(undefined, 0, rows)).toEqual({
      model: { bands: 'relative', floor: 'none' },
    });
    expect(refReadModel({ bands: 'relative', floor: 'hard' }, 2, rows)).toEqual({
      model: { bands: 'relative', floor: 'hard' },
    });
    expect(refReadModel({ bands: 'relative' }, 2, rows)).toEqual({
      errors: ['reference: model.floor is missing (key set 2 <= 2)'],
    });
    expect(refReadModel({ bands: 'relative', floor: 'hard' }, 1, rows)).toEqual({
      errors: ['reference: model.floor came in key set 2, after 1'],
    });
    expect(refReadModel({ bands: 'relative' }, 3, rows)).toEqual({
      errors: ['reference: model_keys 3 is outside 0..2'],
    });
  });
});

describe('the reference engine and the model', () => {
  const D = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'];
  const bar = (date: string, close: number): RefBar => ({
    date,
    open: close,
    close,
    divCash: 0,
    splitFactor: 1,
    closeIsSplitAdjusted: false,
  });
  const bars = { X: [99, 102, 104, 103, 105].map((c, i) => bar(D[i]!, c)) };
  const strategy = (model: unknown, ticker = 'X?L=2'): RefStrategy => ({
    costs: { slippageBps: 0, feePct: 0 },
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    signals: [
      {
        id: 'A',
        type: 'compare',
        left: { indicator: 'price', ticker: 'X', totalReturn: true },
        op: '>',
        // The total-return index is 1.0 on the first day.
        right: { threshold: 1 },
        tolerancePct: 1,
      },
    ] as RefStrategy['signals'],
    allocations: [
      { name: 'In', when: { all: ['A'] }, holdings: [{ ticker, weight: 100 }] },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
    model: model as RefStrategy['model'],
  });
  const run = (model: unknown, ticker?: string, options?: Parameters<typeof refBacktest>[4]) => {
    const s = strategy(model, ticker);
    return refBacktest(s, refEvaluate(s, bars), bars, () => 0, options);
  };

  it('runs under the legacy model', () => {
    const s = strategy(LEGACY);
    expect(refEvaluate(s, bars).map((d) => d.allocation)).toEqual(['Out', 'In', 'In', 'In', 'In']);
    expect(run(LEGACY).dates).toHaveLength(5);
  });

  it('refuses a strategy without a model', () => {
    expect(() => refEvaluate(strategy(undefined), bars)).toThrow(/carries no engine model/);
    const days = refEvaluate(strategy(LEGACY), bars);
    expect(() => refBacktest(strategy(undefined), days, bars, () => 0)).toThrow(
      /carries no engine model/,
    );
  });

  it.each(['bands', 'synthetic', 'rebalance', 'totalReturnBasis'])(
    'an unknown %s throws',
    (key) => {
      expect(() => run({ ...LEGACY, [key]: 'unknown' })).toThrow(
        new RegExp(`model\\.${key} "unknown" is not computed`),
      );
    },
  );
});
