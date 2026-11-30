// The engine model's reading and use (docs/indicators.md "Version freeze"; requirements 05
// "Registering"). The build's CURRENT_MODEL is replaced here by one that differs from
// LEGACY_MODEL in every key, to prove a version stored before the freeze reads the legacy model,
// never the current one (the build's two differ in `bands`, `synthetic` and
// `omittedTotalReturn`).
import { describe, expect, it, vi } from 'vitest';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import { evaluate } from './engine';
import { type EngineModel, LEGACY_MODEL, type ModelKeyTable } from './engine-model';
import { highestKeySet, readModel } from './model';
import { MODEL_KEY_SETS } from './engine-model';
import { Strategy, parseStoredStrategy } from './schema';

const OTHER = vi.hoisted(() => ({
  bands: 'points',
  synthetic: 'testfol',
  rebalance: 'calendar',
  totalReturnBasis: 'issuer',
  omittedTotalReturn: 'total-return',
}));
vi.mock('./engine-model', async (load) => {
  const actual = await load<typeof import('./engine-model')>();
  return { ...actual, CURRENT_MODEL: Object.freeze({ ...OTHER }) };
});

/** A strategy as a file writes it (no `model`). */
const written = () => ({
  name: 'S',
  account: 'taxable',
  safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 0, feePct: 0 },
  signals: [
    {
      id: 'A',
      type: 'compare',
      left: { indicator: 'price', ticker: 'X', totalReturn: true },
      op: '>',
      // The total-return index starts at 1.0 on the first stored day.
      right: { threshold: 1 },
      tolerancePct: 1,
    },
    {
      // An operand without `totalReturn` on a fund that pays a dividend (D): its 1-day return
      // reads the plain price under LEGACY_MODEL and the total return under the injected model.
      id: 'B',
      type: 'compare',
      left: { indicator: 'return', ticker: 'D', length: 1 },
      op: '>',
      right: { threshold: 0 },
    },
  ],
  allocations: [
    { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'X?L=2', weight: 100 }] },
    { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
});

/** LEGACY_MODEL as key set 1 stored it (no `omittedTotalReturn`, added in key set 2). */
const { omittedTotalReturn: _o, ...SET_1_LEGACY } = LEGACY_MODEL;

describe('reading a stored model', () => {
  it('no model with model_keys 0 reads LEGACY_MODEL, not the current model', () => {
    expect(readModel(undefined, 0)).toEqual({ model: LEGACY_MODEL });
    const stored = parseStoredStrategy(written(), 0);
    expect(stored.success).toBe(true);
    expect(stored.data!.model).toEqual(LEGACY_MODEL);
    expect(stored.data!.model).not.toEqual(OTHER);
    // A draft runs with the current model (here the injected one).
    expect(Strategy.parse(written()).model).toEqual(OTHER);
  });

  it('no model with model_keys 1 fails, never read as the legacy or current model', () => {
    expect(readModel(undefined, 1)).toEqual({
      issues: [{ path: ['model'], message: expect.stringMatching(/^no model is stored/) }],
    });
    const parsed = parseStoredStrategy(written(), 1);
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.map((i) => i.path)).toEqual([['model']]);
  });

  it('the highest key set is 2 (omittedTotalReturn)', () => {
    expect(highestKeySet()).toBe(2);
    expect(MODEL_KEY_SETS.omittedTotalReturn).toEqual({
      set: 2,
      legacy: 'price',
      values: ['price', 'total-return'],
    });
  });

  it.each([3, -1, 0.5, Number.NaN, Infinity])('model_keys %s fails at the version', (keys) => {
    const r = readModel({ ...LEGACY_MODEL }, keys);
    expect(r).toEqual({
      issues: [
        { path: [], message: expect.stringMatching(/^model_keys is .*not a key-set number/) },
      ],
    });
    expect(parseStoredStrategy({ ...written(), model: { ...LEGACY_MODEL } }, keys).success).toBe(
      false,
    );
  });

  it.each([null, 'relative', [], 1])('a model that is not an object (%s) fails', (model) => {
    expect(readModel(model, 1)).toEqual({
      issues: [{ path: ['model'], message: 'the model must be an object' }],
    });
  });

  it('a stored model reads as written; an unknown key or value fails at its path', () => {
    expect(readModel({ ...LEGACY_MODEL }, 2)).toEqual({ model: LEGACY_MODEL });
    expect(readModel({ ...SET_1_LEGACY }, 1)).toEqual({ model: LEGACY_MODEL });
    expect(readModel({ ...LEGACY_MODEL, floor: 'none' }, 2)).toEqual({
      issues: [{ path: ['model', 'floor'], message: 'unknown model key "floor"' }],
    });
    // `points` is computed (points bands); a value no build computes is not.
    expect(readModel({ ...LEGACY_MODEL, bands: 'points' }, 2)).toEqual({
      model: { ...LEGACY_MODEL, bands: 'points' },
    });
    const bad = readModel({ ...LEGACY_MODEL, bands: 'absolute' }, 2);
    expect(bad).toEqual({
      issues: [
        { path: ['model', 'bands'], message: expect.stringMatching(/not a value this build/) },
      ],
    });
    // A key missing from a key set that has it: fails, never its legacy value.
    const { rebalance: _r, ...lacking } = LEGACY_MODEL;
    expect(readModel(lacking, 2)).toEqual({
      issues: [{ path: ['model', 'rebalance'], message: expect.stringMatching(/^missing/) }],
    });
    // Keys of key sets 1 and 2 stored with model_keys 0: a version then could not store them.
    const early = readModel({ ...LEGACY_MODEL }, 0);
    expect('issues' in early && early.issues.map((i) => i.path)).toEqual([
      ['model', 'bands'],
      ['model', 'synthetic'],
      ['model', 'rebalance'],
      ['model', 'totalReturnBasis'],
      ['model', 'omittedTotalReturn'],
    ]);
  });

  // omittedTotalReturn (key set 2; docs/indicators.md "Series" *Omitted*, "Version freeze").
  it('omittedTotalReturn reads `price` before key set 2, and is required from it', () => {
    // model_keys 0 (no model) and 1 (a set-1 model lacking it): the legacy value.
    expect(readModel(undefined, 0)).toEqual({ model: { ...LEGACY_MODEL } });
    expect(readModel({ ...SET_1_LEGACY, bands: 'points' }, 1)).toEqual({
      model: { ...LEGACY_MODEL, bands: 'points' },
    });
    // A model_keys 1 model holding it: a version then could not store it.
    expect(readModel({ ...SET_1_LEGACY, omittedTotalReturn: 'price' }, 1)).toEqual({
      issues: [
        {
          path: ['model', 'omittedTotalReturn'],
          message: expect.stringMatching(/added in key set 2/),
        },
      ],
    });
    // A model_keys 2 model lacking it: fails, never its legacy value.
    expect(readModel({ ...SET_1_LEGACY }, 2)).toEqual({
      issues: [
        { path: ['model', 'omittedTotalReturn'], message: expect.stringMatching(/^missing/) },
      ],
    });
    expect(readModel({ ...LEGACY_MODEL, omittedTotalReturn: 'total-return' }, 2)).toEqual({
      model: { ...LEGACY_MODEL, omittedTotalReturn: 'total-return' },
    });
    const stored = parseStoredStrategy({ ...written(), model: { ...SET_1_LEGACY } }, 2);
    expect(stored.error?.issues.map((i) => i.path)).toEqual([['model', 'omittedTotalReturn']]);
  });

  it.each(['tr', true, null, 'price ', ''])(
    'an unknown omittedTotalReturn (%s) fails at its path',
    (value) => {
      expect(readModel({ ...LEGACY_MODEL, omittedTotalReturn: value }, 2)).toEqual({
        issues: [
          {
            path: ['model', 'omittedTotalReturn'],
            message: expect.stringMatching(/not a value this build computes/),
          },
        ],
      });
    },
  );

  // A later key set, injected: a key added in set 3 reads its legacy value for a version of set
  // 2 or before, and is required (and allowed) only from set 3.
  describe('a key added in a later key set', () => {
    const table: ModelKeyTable = {
      bands: { set: 1, legacy: 'relative', values: ['relative'] },
      omittedTotalReturn: { set: 2, legacy: 'price', values: ['price', 'total-return'] },
      floor: { set: 3, legacy: 'none', values: ['none', 'hard'] },
    };
    const set2 = { bands: 'relative', omittedTotalReturn: 'total-return' };

    it('is the highest key set', () => expect(highestKeySet(table)).toBe(3));

    it('reads its legacy value when the version predates it', () => {
      expect(readModel(set2, 2, table)).toEqual({ model: { ...set2, floor: 'none' } });
      expect(readModel({ bands: 'relative' }, 1, table)).toEqual({
        model: { bands: 'relative', omittedTotalReturn: 'price', floor: 'none' },
      });
      expect(readModel(undefined, 0, table)).toEqual({
        model: { bands: 'relative', omittedTotalReturn: 'price', floor: 'none' },
      });
    });

    it('is required from its key set, and refused before it', () => {
      expect(readModel(set2, 3, table)).toEqual({
        issues: [{ path: ['model', 'floor'], message: expect.stringMatching(/^missing/) }],
      });
      expect(readModel({ ...set2, floor: 'hard' }, 3, table)).toEqual({
        model: { ...set2, floor: 'hard' },
      });
      expect(readModel({ ...set2, floor: 'hard' }, 2, table)).toEqual({
        issues: [
          { path: ['model', 'floor'], message: expect.stringMatching(/added in key set 3/) },
        ],
      });
      expect(readModel(set2, 4, table)).toMatchObject({
        issues: [{ path: [] }],
      });
    });
  });
});

describe('the model in a draft', () => {
  it('a strategy file or draft that sets `model` is refused at `model`', () => {
    const r = Strategy.safeParse({ ...written(), model: { ...LEGACY_MODEL } });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path)).toEqual([['model']]);
  });
});

describe('the engine reads every key; an unknown value throws', () => {
  const D = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'];
  const bar = (date: string, close: number): RawBar => ({
    date,
    open: close,
    close,
    closeIsSplitAdjusted: false,
    divCash: 0,
    splitFactor: 1,
  });
  // Above 1% over the first day from the second day: X?L=2 is held (synthetic leverage read).
  // D (from the session before) pays 1 on 2026-01-07 and closes 0.5 lower: its plain 1-day
  // return is below 0, its total return above 0 (signal B).
  const bars = {
    X: [99, 102, 104, 103, 105].map((c, i) => bar(D[i]!, c)),
    D: [100, 100.5, 101, 100.5, 100.7, 100.9].map((c, i) => ({
      ...bar(['2026-01-02', ...D][i]!, c),
      divCash: i === 3 ? 1 : 0,
    })),
  };
  const withModel = (model: unknown) => {
    const s = parseStoredStrategy({ ...written(), model: { ...LEGACY_MODEL } }, 2).data!;
    return { ...s, model: model as EngineModel };
  };
  const run = (model: unknown) => {
    const s = withModel(model);
    const days = evaluate(s, bars);
    return backtest({ strategy: s, days, bars, cashRate: () => 0 });
  };

  it('runs under the legacy model', () => {
    const s = withModel({ ...LEGACY_MODEL });
    expect(evaluate(s, bars).map((d) => d.allocation)).toEqual(['Out', 'In', 'In', 'In', 'In']);
    expect(run({ ...LEGACY_MODEL }).points.length).toBe(5);
  });

  it('the omitted operand reads by omittedTotalReturn: the plain price, or the total return', () => {
    const b = (model: unknown) => evaluate(withModel(model), bars).map((d) => d.signals.B);
    const plain = b({ ...LEGACY_MODEL });
    const total = b({ ...LEGACY_MODEL, omittedTotalReturn: 'total-return' });
    expect(plain).toEqual([true, true, false, true, true]);
    expect(total).toEqual([true, true, true, true, true]);
    // A version stored before the freeze (model_keys 0) reads the plain price.
    const legacy = evaluate(parseStoredStrategy(written(), 0).data!, bars);
    expect(legacy.map((d) => d.signals.B)).toEqual(plain);
  });

  it('evaluate and backtest throw without a model', () => {
    const { model: _m, ...bare } = withModel(LEGACY_MODEL);
    expect(() => evaluate(bare as never, bars)).toThrow(/evaluate needs the strategy's engine/);
    const days = evaluate(withModel(LEGACY_MODEL), bars);
    expect(() => backtest({ strategy: bare as never, days, bars, cashRate: () => 0 })).toThrow(
      /backtest needs the strategy's engine model/,
    );
  });

  it.each(['bands', 'synthetic', 'rebalance', 'totalReturnBasis', 'omittedTotalReturn'] as const)(
    'an unknown %s throws',
    (key) => {
      expect(() => run({ ...LEGACY_MODEL, [key]: 'unknown' })).toThrow(
        new RegExp(`engine model's ${key} is "unknown"`),
      );
    },
  );

  it('whole shares read rebalance too', () => {
    const unlevered = (model: unknown) => {
      const s = withModel(model);
      return {
        ...s,
        allocations: s.allocations.map((a) => ({
          ...a,
          holdings: a.holdings.map((h) => ({ ...h, ticker: h.ticker.replace('?L=2', '') })),
        })),
      };
    };
    const s = unlevered({ ...LEGACY_MODEL, rebalance: 'unknown' });
    const days = evaluate(unlevered(LEGACY_MODEL), bars);
    expect(() =>
      backtest({
        strategy: s,
        days,
        bars,
        cashRate: () => 0,
        wholeShares: { initialAmount: '10000', currency: 'USD' },
      }),
    ).toThrow(/rebalance is "unknown"/);
  });
});
