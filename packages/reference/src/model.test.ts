// The reference's own reading of a stored model (docs/indicators.md "Version freeze"), and its
// engine refusing a strategy without a model or with a value it does not compute.
import { describe, expect, it } from 'vitest';
import {
  REF_CURRENT,
  REF_KEY_ROWS,
  REF_LEGACY,
  type RefBar,
  type RefKeyRow,
  type RefStrategy,
  refBacktest,
  refEvaluate,
  refReadModel,
} from './index';

const LEGACY = { ...REF_LEGACY };
// The models as key set 1 stored them: without `omittedTotalReturn` (docs/indicators.md
// *Key sets*).
const { omittedTotalReturn: _l, ...SET1_LEGACY } = LEGACY;
const { omittedTotalReturn: _c, ...SET1_CURRENT } = { ...REF_CURRENT };

describe('refReadModel', () => {
  it('no model with model_keys 0 is the legacy model; with 1 it is refused', () => {
    expect(refReadModel(undefined, 0)).toEqual({ model: REF_LEGACY });
    expect(refReadModel(undefined, 1)).toEqual({
      errors: ['reference: no model stored with model_keys 1'],
    });
  });

  it('reads a stored model; refuses a bad model_keys, an unknown key or value, a missing key', () => {
    expect(refReadModel({ ...REF_CURRENT }, 2)).toEqual({ model: REF_CURRENT });
    for (const keys of [3, -1, 0.5, Number.NaN]) {
      expect(refReadModel(LEGACY, keys)).toHaveProperty('errors');
    }
    expect(refReadModel(null, 1)).toEqual({
      errors: ['reference: the stored model is not an object'],
    });
    expect(refReadModel({ ...LEGACY, floor: 'none' }, 2)).toEqual({
      errors: ['reference: unknown model key floor'],
    });
    expect(refReadModel({ ...SET1_LEGACY, floor: 'none' }, 1)).toEqual({
      errors: ['reference: unknown model key floor'],
    });
    // `points` is computed (points bands); a value no build computes is not.
    expect(refReadModel({ ...SET1_LEGACY, bands: 'points' }, 1)).toEqual({
      model: { ...LEGACY, bands: 'points' },
    });
    expect(refReadModel({ ...LEGACY, bands: 'absolute' }, 2)).toEqual({
      errors: ['reference: model.bands "absolute" is not computed'],
    });
    const { synthetic: _s, ...lacking } = SET1_LEGACY;
    expect(refReadModel(lacking, 1)).toEqual({
      errors: ['reference: model.synthetic is missing (key set 1 <= 1)'],
    });
    // Keys of key set 1 under model_keys 0: refused, one error per key (and one for the key of
    // key set 2).
    const early = refReadModel(SET1_LEGACY, 0);
    expect('errors' in early && early.errors).toHaveLength(4);
    const earlier = refReadModel(LEGACY, 0);
    expect('errors' in earlier && earlier.errors).toHaveLength(5);
  });

  it('a key of a later key set: its legacy value before that set, required from it', () => {
    // A key injected as key set 3, after the build's own sets.
    const rows: RefKeyRow[] = [...REF_KEY_ROWS, ['floor', 3, 'none', ['none', 'hard']]];
    expect(refReadModel({ ...REF_CURRENT }, 2, rows)).toEqual({
      model: { ...REF_CURRENT, floor: 'none' },
    });
    expect(refReadModel(SET1_CURRENT, 1, rows)).toEqual({
      model: { ...REF_CURRENT, omittedTotalReturn: 'price', floor: 'none' },
    });
    expect(refReadModel(undefined, 0, rows)).toEqual({
      model: { ...REF_LEGACY, floor: 'none' },
    });
    expect(refReadModel({ ...REF_CURRENT, floor: 'hard' }, 3, rows)).toEqual({
      model: { ...REF_CURRENT, floor: 'hard' },
    });
    expect(refReadModel({ ...REF_CURRENT }, 3, rows)).toEqual({
      errors: ['reference: model.floor is missing (key set 3 <= 3)'],
    });
    expect(refReadModel({ ...REF_CURRENT, floor: 'hard' }, 2, rows)).toEqual({
      errors: ['reference: model.floor came in key set 3, after 2'],
    });
    expect(refReadModel({ ...REF_CURRENT }, 4, rows)).toEqual({
      errors: ['reference: model_keys 4 is outside 0..3'],
    });
  });

  describe('omittedTotalReturn (docs/indicators.md "Version freeze" *Key sets*)', () => {
    it('is written out: price in the legacy model, total-return in the current one, key set 2', () => {
      expect(REF_LEGACY.omittedTotalReturn).toBe('price');
      expect(REF_CURRENT.omittedTotalReturn).toBe('total-return');
      expect(REF_KEY_ROWS.find((r) => r[0] === 'omittedTotalReturn')).toEqual([
        'omittedTotalReturn',
        2,
        'price',
        ['price', 'total-return'],
      ]);
      expect(Math.max(...REF_KEY_ROWS.map((r) => r[1]))).toBe(2);
    });

    it('reads price for model_keys 0 (no model) and 1 (a set-1 model lacking it)', () => {
      expect(refReadModel(undefined, 0)).toEqual({ model: REF_LEGACY });
      expect(refReadModel(SET1_LEGACY, 1)).toEqual({ model: REF_LEGACY });
      expect(refReadModel(SET1_CURRENT, 1)).toEqual({
        model: { ...REF_CURRENT, omittedTotalReturn: 'price' },
      });
      expect(refReadModel(undefined, 2)).toEqual({
        errors: ['reference: no model stored with model_keys 2'],
      });
    });

    it('a model_keys 1 model holding it fails; a model_keys 2 model lacking it fails', () => {
      for (const value of ['price', 'total-return']) {
        expect(refReadModel({ ...SET1_CURRENT, omittedTotalReturn: value }, 1)).toEqual({
          errors: ['reference: model.omittedTotalReturn came in key set 2, after 1'],
        });
      }
      expect(refReadModel(SET1_CURRENT, 2)).toEqual({
        errors: ['reference: model.omittedTotalReturn is missing (key set 2 <= 2)'],
      });
      expect(refReadModel({ ...REF_LEGACY }, 2)).toEqual({ model: REF_LEGACY });
      expect(refReadModel({ ...REF_CURRENT, omittedTotalReturn: 'price' }, 2)).toEqual({
        model: { ...REF_CURRENT, omittedTotalReturn: 'price' },
      });
    });

    it.each<[unknown, string]>([
      ['tr', '"tr"'],
      [true, 'true'],
      [null, 'null'],
      ['Price', '"Price"'],
    ])('an unknown value %s fails at its key', (value, text) => {
      expect(refReadModel({ ...SET1_CURRENT, omittedTotalReturn: value }, 2)).toEqual({
        errors: [`reference: model.omittedTotalReturn ${text} is not computed`],
      });
    });

    it('model_keys 3 is outside the sets this build knows', () => {
      expect(refReadModel({ ...REF_CURRENT }, 3)).toEqual({
        errors: ['reference: model_keys 3 is outside 0..2'],
      });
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

  it('an unknown or missing omittedTotalReturn throws once an operand omits totalReturn', () => {
    const omitted = (model: unknown): RefStrategy => {
      const s = strategy(model, 'X');
      const sig = s.signals![0]!;
      const { totalReturn: _t, ...left } = sig.left!;
      return { ...s, signals: [{ ...sig, left }] };
    };
    expect(() => refEvaluate(omitted({ ...LEGACY, omittedTotalReturn: 'unknown' }), bars)).toThrow(
      /model\.omittedTotalReturn "unknown" is not computed/,
    );
    expect(() => refEvaluate(omitted(SET1_LEGACY), bars)).toThrow(
      /model\.omittedTotalReturn undefined is not computed/,
    );
  });
});
