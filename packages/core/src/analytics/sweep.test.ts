// Parameter sweep driver (docs/analytics.md "Statistics", "Parameter sweep").
import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import { type PricedPoint, backtest, pricedPoints } from '../strategy/backtest';
import { type FullCosts, resolveCosts } from '../strategy/costs';
import { evaluate } from '../strategy/engine';
import { CURRENT_MODEL, LEGACY_MODEL, readsTotalReturn } from '../strategy/engine-model';
import { highestKeySet } from '../strategy/model';
import { PLAIN_PRICE_AGAINST_LEVEL, Strategy } from '../strategy/schema';
import { type MetricSet, metrics } from './metrics';
import { type SweepBase, type SweepRun, neighbors, sweep, sweepVariants } from './sweep';

/** A draft's text (no `model`: drafts run with the current model). */
const TEXT = {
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
  ],
  allocations: [
    { name: 'In', when: { all: ['up', 'calm'] }, holdings: [{ ticker: 'X', weight: 100 }] },
    { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
};
const base = Strategy.parse(TEXT);
const DRAFT: SweepBase = { kind: 'draft', strategy: TEXT };
const draft = (strategy: unknown): SweepBase => ({ kind: 'draft', strategy });
const stored = (strategy: unknown, modelKeys: number): SweepBase => ({
  kind: 'stored',
  strategy,
  modelKeys,
});
/** The text as a version registered today stores it: `model` CURRENT, the highest key set. */
const storedToday = (text: object): SweepBase =>
  stored({ ...text, model: { ...CURRENT_MODEL } }, highestKeySet());
const withCosts = (costs: object, text: object = TEXT) => ({ ...text, costs });
const ok = <R>(result: R): SweepRun<R> => ({ result });
const errors = (vs: { error?: string }[]) => vs.map((v) => v.error);
// Zod's own limit message, as a draft's parse gives it (`COST_LIMITS`, today's limits).
const SLIPPAGE_LIMIT = 'costs.slippageBps: Too big: expected number to be <=1000';
const LENGTH = ['signals', 0, 'right', 'length'] as const;
const BAND = ['signals', 0, 'tolerancePct'] as const;

describe('parameter sweep', () => {
  it('builds the Cartesian product, first parameter outermost', () => {
    const grid = [
      { paths: [LENGTH], values: [100, 150, 200] },
      { paths: [BAND], values: [0, 2] },
    ];
    const vs = sweepVariants(DRAFT, grid);
    expect(vs.map((x) => x.index)).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
    expect(vs[3]!.values).toEqual([150, 2]);
    const s = vs[3]!.strategy!;
    const up = s.signals[0]!;
    expect(up.type === 'compare' && up.right).toMatchObject({ length: 150 });
    expect(up.type === 'compare' && up.tolerancePct).toBe(2);
    // The base text is not changed.
    expect(TEXT.signals[0]!.right).toMatchObject({ length: 200 });
    // No grid: the strategy itself.
    expect(sweepVariants(DRAFT, [])).toEqual([{ index: [], values: [], strategy: base }]);
  });

  it('sets several paths to one value', () => {
    const grid = [{ paths: [LENGTH, ['signals', 1, 'left', 'length']], values: [30, 60] }];
    const s = sweepVariants(DRAFT, grid)[1]!.strategy!;
    const [up, calm] = s.signals;
    expect(up!.type === 'compare' && up!.right).toMatchObject({ length: 60 });
    expect(calm!.type === 'compare' && calm!.left).toMatchObject({ length: 60 });
  });

  it('keeps an invalid variant with its error, never drops it', () => {
    // A close-to-close volatility needs a length of at least 2.
    const grid = [{ paths: [['signals', 1, 'left', 'length']], values: [1, 20] }];
    const vs = sweepVariants(DRAFT, grid);
    expect(vs).toHaveLength(2);
    expect(vs[0]!.strategy).toBeUndefined();
    expect(vs[0]!.error).toContain('at least 2');
    expect(vs[1]!.strategy).toBeDefined();
    const results = sweep(DRAFT, grid, (s, index) => ok(`${s.name} ${index.join(',')}`));
    expect(results.map((r) => r.result)).toEqual([undefined, 'Trend 1']);
  });

  // docs/analytics.md "Parameter sweep": each variant is also checked by strategy check's
  // comparison refusals under the variant's model, and a refused variant is kept with its
  // refusals as its error.
  it('keeps a variant refused by strategy check with its refusals as its error', () => {
    // `calm` is volatility < 30: a points band of 30 or more has its lower edge at 0 or below.
    const grid = [{ paths: [['signals', 1, 'tolerancePct']], values: [0, 5, 30] }];
    const vs = sweepVariants(DRAFT, grid);
    expect(vs.map((v) => v.strategy !== undefined)).toEqual([true, true, false]);
    expect(vs[2]!.error).toBe('signals.1: refused (pointsVolatilityEdge)');
    expect(vs[2]!.refusals?.map((r) => r.code)).toEqual(['pointsVolatilityEdge']);
    expect(vs[2]!.refusals?.[0]?.values).toMatchObject({ tolerance: 30 });
    const results = sweep(DRAFT, grid, (_, index) => ok(index[0]));
    expect(results.map((r) => r.result)).toEqual([0, 1, undefined]);
    // Registration-only gates are not applied: a non-taxable account does not refuse a variant.
    const account = sweepVariants(DRAFT, [{ paths: [['account']], values: ['taxable', 'other'] }]);
    expect(account.map((v) => v.error)).toEqual([undefined, undefined]);
    expect(account[1]!.strategy?.account).toBe('other');
    // A points edge at t 0 (the tie room alone), by its path: a return against -99.99999995.
    const edge = sweepVariants(DRAFT, [
      {
        paths: [['signals', 1, 'left']],
        values: [{ indicator: 'return', ticker: 'X', length: 20, totalReturn: false }],
      },
      {
        paths: [['signals', 1, 'right']],
        values: [{ threshold: -50 }, { threshold: -99.99999995 }],
      },
    ]);
    expect(edge.map((v) => v.error)).toEqual([undefined, 'signals.1: refused (pointsBelowFloor)']);
  });

  it('a variant of a relative-band base with a tolerance on a percent comparison is refused', () => {
    // A version registered before the freeze: `model_keys` 0, no `model` (LEGACY_MODEL).
    const legacy = stored(TEXT, 0);
    const grid = [{ paths: [['signals', 1, 'tolerancePct']], values: [0, 2] }];
    const vs = sweepVariants(legacy, grid);
    expect(vs[0]!.strategy?.model).toEqual(LEGACY_MODEL);
    expect(vs[1]!.strategy).toBeUndefined();
    expect(vs[1]!.error).toBe('signals.1: refused (relativePercentBand)');
    // The same grid on the points base: both allowed. A tolerance on a comparison with no
    // percent-unit operand stays allowed under relative bands.
    expect(sweepVariants(DRAFT, grid).map((v) => v.error)).toEqual([undefined, undefined]);
    const trend = sweepVariants(legacy, [{ paths: [BAND], values: [0, 2] }]);
    expect(trend.map((v) => v.error)).toEqual([undefined, undefined]);
  });

  it('refuses a path that does not exist, a repeated value and empty parameters', () => {
    expect(() =>
      sweepVariants(DRAFT, [{ paths: [['signals', 0, 'lenght']], values: [1] }]),
    ).toThrow('no signals.0.lenght');
    expect(() => sweepVariants(DRAFT, [{ paths: [['signals', 5, 'id']], values: ['a'] }])).toThrow(
      'no signals.5.id',
    );
    expect(() =>
      sweepVariants(DRAFT, [{ paths: [['signals', '0', 'id']], values: ['a'] }]),
    ).toThrow('no signals.0.id');
    expect(() => sweepVariants(DRAFT, [{ paths: [LENGTH], values: [50, 50] }])).toThrow('twice');
    expect(() => sweepVariants(DRAFT, [{ paths: [LENGTH], values: [] }])).toThrow('one value');
    expect(() => sweepVariants(DRAFT, [{ paths: [], values: [1] }])).toThrow('one path');
    expect(() => sweepVariants(DRAFT, [{ paths: [[]], values: [1] }])).toThrow('not empty');
    // The engine model is in the strategy but is not a parameter (version freeze).
    expect(() =>
      sweepVariants(DRAFT, [{ paths: [['model', 'bands']], values: ['points'] }]),
    ).toThrow('sweep: the engine model is not a parameter (version freeze)');
    expect(() => sweepVariants(DRAFT, [{ paths: [['model']], values: [{}] }])).toThrow(
      'the engine model is not a parameter',
    );
    // Two parameters setting the same place: equal paths, or one inside the other.
    expect(() =>
      sweepVariants(DRAFT, [
        { paths: [LENGTH], values: [50] },
        { paths: [BAND, LENGTH], values: [1] },
      ]),
    ).toThrow('same place');
    expect(() =>
      sweepVariants(DRAFT, [
        { paths: [['signals', 0, 'right']], values: [{ threshold: 1 }] },
        { paths: [LENGTH], values: [50] },
      ]),
    ).toThrow('same place');
    // Sibling paths are fine, and one parameter may list a path once per place.
    expect(
      sweepVariants(DRAFT, [
        { paths: [LENGTH], values: [50] },
        { paths: [['signals', 0, 'right', 'ticker']], values: ['X'] },
      ]),
    ).toHaveLength(1);
  });

  it('neighbors: one step in one parameter, previous before next', () => {
    const grid = [
      { paths: [LENGTH], values: [100, 150, 200] },
      { paths: [BAND], values: [0, 1, 2] },
    ];
    expect(neighbors([1, 1], grid)).toEqual([
      [0, 1],
      [2, 1],
      [1, 0],
      [1, 2],
    ]);
    expect(neighbors([0, 2], grid)).toEqual([
      [1, 2],
      [0, 1],
    ]);
    expect(neighbors([], [])).toEqual([]);
    expect(() => neighbors([3, 0], grid)).toThrow('not a point');
    expect(() => neighbors([0], grid)).toThrow('not a point');
  });
});

// docs/analytics.md "Parameter sweep" Grid: values are compared as written.
describe('parameter sweep: values as written', () => {
  it('an operand without totalReturn and one with totalReturn: true are two values', () => {
    // They read the same series under the current model, but the grid compares the values as
    // written (one of the closed list of reads as written, docs/indicators.md "Series" *Omitted*).
    const vs = sweepVariants(DRAFT, [
      {
        paths: [['signals', 0, 'left']],
        values: [
          { indicator: 'price', ticker: 'X' },
          { indicator: 'price', ticker: 'X', totalReturn: true },
        ],
      },
    ]);
    expect(vs).toHaveLength(2);
    expect(errors(vs)).toEqual([undefined, undefined]);
  });
});

// docs/analytics.md "Parameter sweep" Variants: each variant is validated by its base's rules (a
// stored version's or a draft's) under the base's engine model (docs/indicators.md "Version
// freeze" *Drafts*).
describe('parameter sweep: the base and its rules', () => {
  const SLIPPAGE = [['costs', 'slippageBps']] as const;
  const COSTS = [['costs']] as const;

  it('(1) a stored base above the limits: its own value passes, another above them does not', () => {
    const vs = sweepVariants(stored(withCosts({ slippageBps: 1500, feePct: 0.1 }), 0), [
      { paths: SLIPPAGE, values: [500, 1500, 2000] },
    ]);
    expect(errors(vs)).toEqual([undefined, undefined, SLIPPAGE_LIMIT]);
    expect(vs.map((v) => v.strategy?.costs.slippageBps)).toEqual([500, 1500, undefined]);
  });

  it('(2) a stored base within the limits swept above them; one above them not swept', () => {
    const within = stored(withCosts({ slippageBps: 5, feePct: 0.1 }), 0);
    expect(errors(sweepVariants(within, [{ paths: SLIPPAGE, values: [1500] }]))).toEqual([
      SLIPPAGE_LIMIT,
    ]);
    const above = stored(withCosts({ slippageBps: 1500, feePct: 0.1 }), 0);
    const vs = sweepVariants(above, [{ paths: [LENGTH], values: [100, 150] }]);
    expect(errors(vs)).toEqual([undefined, undefined]);
    expect(vs[0]!.strategy?.costs).toEqual({ slippageBps: 1500, feePct: 0.1 });
  });

  it('(3) a path at costs compares each cost with the base, never the object whole', () => {
    const vs = sweepVariants(stored(withCosts({ slippageBps: 1500, feePct: 0.1 }), 0), [
      {
        paths: COSTS,
        values: [
          { slippageBps: 1500, feePct: 0.2 },
          { slippageBps: 5000, feePct: 0.1 },
        ],
      },
    ]);
    expect(errors(vs)).toEqual([
      undefined,
      'costs.slippageBps: Too big: expected number to be <=1000',
    ]);
    expect(vs[0]!.strategy?.costs).toEqual({ slippageBps: 1500, feePct: 0.2 });
  });

  it('(4) a stored variant leaving out a cost the base holds has an error at that cost', () => {
    const grid = [
      {
        paths: COSTS,
        values: [
          { slippageBps: 10, feePct: 0.1, fxSpreadPct: 0.2 },
          { slippageBps: 10, feePct: 0.1 },
        ],
      },
    ];
    const text = withCosts({ slippageBps: 5, feePct: 0.1, fxSpreadPct: 0.2 });
    const vs = sweepVariants(stored(text, 0), grid);
    expect(vs[0]!.error).toBeUndefined();
    expect(vs[1]!.strategy).toBeUndefined();
    expect(vs[1]!.error).toMatch(/^costs\.fxSpreadPct: /);
    expect(vs[1]!.error).not.toContain(';');
    // The same grid on a draft base: both validate, the second holds no fxSpreadPct.
    const ds = sweepVariants(draft(text), grid);
    expect(errors(ds)).toEqual([undefined, undefined]);
    expect(ds[1]!.strategy?.costs).toEqual({ slippageBps: 10, feePct: 0.1 });
  });

  it("(5) a draft's rules hold its own cost to the limits; a stored version's do not", () => {
    const text = withCosts({ slippageBps: 1500, feePct: 0.1 });
    const grid = [{ paths: SLIPPAGE, values: [1500, 500] }];
    expect(errors(sweepVariants(draft(text), grid))).toEqual([SLIPPAGE_LIMIT, undefined]);
    // The same text as a version registered today stores it (`model` CURRENT, the highest key
    // set): both validate.
    const today = sweepVariants(storedToday(text), grid);
    expect(errors(today)).toEqual([undefined, undefined]);
    expect(today[0]!.strategy?.model).toEqual(CURRENT_MODEL);
  });

  it('(6) a draft base above the limits swept elsewhere: every variant gets the limit error', () => {
    const text = withCosts({ slippageBps: 1500, feePct: 0.1 });
    const grid = [{ paths: [LENGTH], values: [100, 150, 200] }];
    expect(errors(sweepVariants(draft(text), grid))).toEqual([
      SLIPPAGE_LIMIT,
      SLIPPAGE_LIMIT,
      SLIPPAGE_LIMIT,
    ]);
    expect(errors(sweepVariants(storedToday(text), grid))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('(7) a cost both the stored base and the variant leave out stays out (never 0)', () => {
    // A version registered before C2 (`costs_resolved` false): no fee.
    const text = withCosts({ slippageBps: 5 });
    const vs = sweepVariants(stored(text, 0), [{ paths: COSTS, values: [{ slippageBps: 10 }] }]);
    expect(vs[0]!.error).toBeUndefined();
    expect(vs[0]!.strategy?.costs).toEqual({ slippageBps: 10 });
    // The function fills it from the sweep's one reading of `broker_costs` for its run.
    const reading: FullCosts = { slippageBps: 7, feePct: 0.25, fxSpreadPct: 0.3 };
    const seen: Strategy['costs'][] = [];
    const out = sweep(stored(text, 0), [{ paths: COSTS, values: [{ slippageBps: 10 }] }], (v) => {
      const r = resolveCosts(v.costs, reading);
      if (!('costs' in r)) return { error: `costs not resolved: ${r.missing.join(', ')}` };
      seen.push(r.costs);
      return ok(r.costs.feePct);
    });
    expect(seen).toEqual([{ slippageBps: 10, feePct: 0.25, fxSpreadPct: 0.3 }]);
    expect(out[0]!.result).toBe(0.25);
    expect(out[0]!.strategy?.costs).toEqual({ slippageBps: 10 });
    expect(out[0]!.strategy?.costs).not.toHaveProperty('feePct');
  });

  it('(8) a legacy base: an operand without totalReturn reads the plain price (C18)', () => {
    // price(X) > sma(X, 200), the price without `totalReturn`: a variant reads by its base's model
    // (docs/indicators.md "Series" *Omitted*).
    const text = {
      ...TEXT,
      signals: [
        {
          ...TEXT.signals[0]!,
          left: { indicator: 'price', ticker: 'X' },
          right: { indicator: 'sma', ticker: 'X', length: 200, totalReturn: false },
        },
        TEXT.signals[1]!,
      ],
    };
    const vs = sweepVariants(stored(text, 0), [{ paths: [LENGTH], values: [100, 150] }]);
    expect(errors(vs)).toEqual([undefined, undefined]);
    for (const v of vs) {
      expect(v.strategy?.model).toEqual(LEGACY_MODEL);
      const up = v.strategy!.signals[0]!;
      if (up.type !== 'compare' || !('indicator' in up.left)) throw new Error('unexpected');
      expect(up.left).not.toHaveProperty('totalReturn');
      expect(readsTotalReturn(up.left, v.strategy!.model)).toBe(false);
      expect(v.refusals).toBeUndefined();
    }
    // Against a fixed level the plain price is C18's refusal at parse under the legacy model,
    // and the total-return price is "Fixed levels"' refusal under the current one.
    const level = [{ paths: [['signals', 0, 'right']], values: [{ threshold: 100 }] }];
    const legacy = sweepVariants(stored(text, 0), level);
    expect(legacy[0]!.refusals).toBeUndefined();
    expect(legacy[0]!.error).toBe(`signals.0: ${PLAIN_PRICE_AGAINST_LEVEL}`);
    expect(legacy[0]!.error).toContain(
      "(totalReturn: false, or left out where the version's engine model reads it as the price)",
    );
    const today = sweepVariants(storedToday(text), level);
    expect(today[0]!.refusals?.map((r) => r.code)).toEqual(['trPriceAgainstLevel']);
    expect(today[0]!.error).toBe('signals.0: refused (trPriceAgainstLevel)');
    // No variant is refused for the omission itself.
    for (const v of [...vs, ...legacy, ...today]) {
      expect(v.error ?? '').not.toContain('totalReturnOmitted');
    }
  });

  it('(9) a path the parse fills in (an omitted tolerancePct) is found', () => {
    const { tolerancePct: _t, ...up } = TEXT.signals[0]!;
    const text = { ...TEXT, signals: [up, TEXT.signals[1]!] };
    const grid = [{ paths: [BAND], values: [0, 2] }];
    const fine = sweepVariants(draft(withCosts({ slippageBps: 5 }, text)), grid);
    expect(errors(fine)).toEqual([undefined, undefined]);
    const s = fine[1]!.strategy!.signals[0]!;
    expect(s.type === 'compare' && s.tolerancePct).toBe(2);
    const above = sweepVariants(draft(withCosts({ slippageBps: 1500 }, text)), grid);
    expect(errors(above)).toEqual([SLIPPAGE_LIMIT, SLIPPAGE_LIMIT]);
    // The other defaults: costs, execution, and the second signal's tolerancePct.
    const bare = sweepVariants(draft(text), [
      { paths: [['costs']], values: [{ slippageBps: 5 }] },
      { paths: [['execution']], values: ['next_close'] },
      { paths: [['signals', 1, 'tolerancePct']], values: [1] },
    ]);
    expect(errors(bare)).toEqual([undefined]);
    expect(bare[0]!.strategy?.execution).toBe('next_close');
  });

  it('(9b) a path the parse fills in is found on a text that does not parse', () => {
    const { tolerancePct: _t, ...up } = TEXT.signals[0]!;
    const broken = { id: 'not-up', type: 'not', of: 'missing' };
    const text = { ...TEXT, signals: [up, TEXT.signals[1]!, broken] };
    const vs = sweepVariants(draft(text), [{ paths: [BAND], values: [0, 2] }]);
    expect(vs).toHaveLength(2);
    for (const v of vs) {
      expect(v.strategy).toBeUndefined();
      expect(v.error).toContain('unknown signal "missing"');
    }
    // The same on an ensemble member's omitted tolerancePct.
    const ensemble = {
      id: 'vote',
      type: 'ensemble',
      members: [
        {
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length: 100, totalReturn: true },
        },
        {
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length: 50, totalReturn: true },
        },
      ],
      threshold: 1,
    };
    const members = { ...TEXT, signals: [TEXT.signals[0]!, ensemble, broken] };
    const es = sweepVariants(draft(members), [
      { paths: [['signals', 1, 'members', 1, 'tolerancePct']], values: [0, 1] },
    ]);
    expect(es).toHaveLength(2);
    for (const v of es) expect(v.error).toContain('unknown signal "missing"');
  });

  it('(10) a stored base without a model, model_keys 0: every variant reads LEGACY', () => {
    // Pins "as stored": a parsed copy would hold the filled-in model, which model_keys 0 refuses.
    const vs = sweepVariants(stored(TEXT, 0), [{ paths: [LENGTH], values: [100, 150] }]);
    expect(errors(vs)).toEqual([undefined, undefined]);
    for (const v of vs) expect(v.strategy?.model).toEqual(LEGACY_MODEL);
    expect(() =>
      sweepVariants(stored(Strategy.parse(TEXT), 0), [{ paths: [LENGTH], values: [100] }]),
    ).toThrow(/does not parse under model_keys 0/);
  });

  it('(11) a stored base its model_keys cannot read refuses the sweep, no variant', () => {
    expect(() => sweepVariants(stored(TEXT, 1), [{ paths: [LENGTH], values: [100, 150] }])).toThrow(
      /^sweep: the stored version does not parse under model_keys 1 \(model: /,
    );
    expect(() => sweep(stored(TEXT, 1), [], () => ok(1))).toThrow(/does not parse/);
  });

  // docs/analytics.md "Parameter sweep" Variants: the parse's defaults are written in only where
  // the text has that place but leaves the key out; a key written as `null` stays and fails the
  // parse.
  it('(13) a key written as null stays: a variant still holding it fails the parse', () => {
    const NAME = [{ paths: [['name']], values: ['A', 'B'] }];
    const tolNull = {
      ...TEXT,
      signals: [{ ...TEXT.signals[0]!, tolerancePct: null }, TEXT.signals[1]!],
    };
    const member = {
      left: { indicator: 'price', ticker: 'X', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'X', length: 100, totalReturn: true },
    };
    const memberNull = {
      ...TEXT,
      signals: [
        TEXT.signals[0]!,
        TEXT.signals[1]!,
        {
          id: 'vote',
          type: 'ensemble',
          members: [
            { ...member, tolerancePct: null },
            { ...member, right: { ...member.right, length: 50 } },
          ],
          threshold: 1,
        },
      ],
    };
    // Each place the parse fills in, written as null and swept elsewhere: every variant still
    // holds the null and fails the parse at that key (never read as the default).
    const cases: [object, string][] = [
      [{ ...TEXT, costs: null }, 'costs'],
      [{ ...TEXT, execution: null }, 'execution'],
      [{ ...TEXT, signals: null }, 'signals'],
      [tolNull, 'signals.0.tolerancePct'],
      [memberNull, 'signals.2.members.0.tolerancePct'],
    ];
    for (const [text, at] of cases) {
      const vs = sweepVariants(draft(text), NAME);
      expect(vs).toHaveLength(2);
      for (const v of vs) {
        expect(v.strategy, at).toBeUndefined();
        expect(v.error, at).toMatch(new RegExp(`^${at.replaceAll('.', '\\.')}: `));
      }
    }
    // A sweep path at that key replaces the null: the variants validate.
    const at = sweepVariants(draft(tolNull), [{ paths: [BAND], values: [0, 2] }]);
    expect(errors(at)).toEqual([undefined, undefined]);
    const band = (v: { strategy?: Strategy }) => {
      const up = v.strategy!.signals[0]!;
      return up.type === 'compare' ? up.tolerancePct : undefined;
    };
    expect(at.map(band)).toEqual([0, 2]);
    const inMember = sweepVariants(draft(memberNull), [
      { paths: [['signals', 2, 'members', 0, 'tolerancePct']], values: [0, 1] },
    ]);
    expect(errors(inMember)).toEqual([undefined, undefined]);
    // A sweep path at a place that holds it (the whole signal, leaving tolerancePct out, or
    // stating it) replaces it too: the parse fills in 0 where the value leaves it out.
    const { tolerancePct: _t, ...up } = TEXT.signals[0]!;
    const whole = sweepVariants(draft(tolNull), [
      { paths: [['signals', 0]], values: [up, { ...up, tolerancePct: 1 }] },
    ]);
    expect(errors(whole)).toEqual([undefined, undefined]);
    expect(whole.map(band)).toEqual([0, 1]);
    // `costs: null` replaced whole by a path at `costs`.
    const costsNull = { ...TEXT, costs: null };
    const costs = sweepVariants(draft(costsNull), [
      { paths: [['costs']], values: [{ slippageBps: 5 }] },
    ]);
    expect(errors(costs)).toEqual([undefined]);
    expect(costs[0]!.strategy?.costs).toEqual({ slippageBps: 5 });
    // A grid path inside the null does not exist (never added).
    expect(() =>
      sweepVariants(draft(costsNull), [{ paths: [['costs', 'feePct']], values: [0.1] }]),
    ).toThrow('sweep: the strategy has no costs.feePct.');
    expect(() =>
      sweepVariants(draft({ ...TEXT, signals: null }), [{ paths: [LENGTH], values: [100] }]),
    ).toThrow('sweep: the strategy has no signals.0.right.length.');
    // A stored base holding a null fails its own parse: the sweep is refused, no variant.
    for (const text of [costsNull, tolNull]) {
      expect(() => sweepVariants(stored(text, 0), NAME)).toThrow(
        /^sweep: the stored version does not parse under model_keys 0 \((costs|signals\.0\.tolerancePct): /,
      );
      expect(() => sweepVariants(storedToday(text), NAME)).toThrow(/does not parse/);
    }
  });

  it('a draft text holding `model` has every variant refused at model', () => {
    const vs = sweepVariants(draft(Strategy.parse(TEXT)), [{ paths: [LENGTH], values: [100] }]);
    expect(vs[0]!.error).toMatch(/^model: the engine model is not set in a strategy file/);
  });
});

// docs/analytics.md "Parameter sweep" Variants, Evaluation: the function's return rule and what
// a run's failure keeps. The test function stands in for the caller: it fills costs from a
// fixture reading with `resolveCosts`, runs core `evaluate`, `backtest` (with a fixture base
// currency) and `pricedPoints`, returns what they throw of class `Error` itself as `{ error }`,
// runs the metrics on the USD points with currency `USD`, and lets every other throw through.
describe('parameter sweep: runs', () => {
  /** Weekday sessions from 2026-01-05. */
  const DATES = (() => {
    const out: string[] = [];
    for (let t = Date.UTC(2026, 0, 5); out.length < 40; t += 86_400_000) {
      const d = new Date(t);
      if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    }
    return out;
  })();
  const bar = (date: string, close: number): RawBar => ({
    date,
    open: close,
    close,
    closeIsSplitAdjusted: false,
    divCash: 0,
    splitFactor: 1,
  });
  /** S rises every session (always above its average); X moves both ways. */
  const S = DATES.map((d, i) => bar(d, 100 + i));
  const X = DATES.map((d, i) => bar(d, 100 * (1 + 0.004 * i + 0.01 * Math.sin(i * 1.7))));
  const BARS: Record<string, RawBar[]> = { S, X };
  const RUN_TEXT = {
    name: 'Runs',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    costs: { slippageBps: 5, feePct: 0.1 },
    signals: [
      {
        id: 'up',
        type: 'compare',
        left: { indicator: 'price', ticker: 'S', totalReturn: true },
        op: '>',
        right: { indicator: 'sma', ticker: 'S', length: 3, totalReturn: true },
      },
    ],
    allocations: [
      { name: 'In', when: { all: ['up'] }, holdings: [{ ticker: 'X', weight: 100 }] },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  };
  const RUN_LENGTH = [['signals', 0, 'right', 'length']] as const;
  const HOLDINGS = [['allocations', 0, 'holdings']] as const;

  interface Caller {
    reading?: FullCosts;
    baseCurrency?: string;
    bars?: Record<string, RawBar[]>;
    cashRate?: (date: string) => number | undefined;
    depositRate?: (date: string) => number | undefined;
    /** The metrics' currency for a variant (a caller error when malformed). */
    currency?: (index: readonly number[]) => string;
    /** A code fault (a TypeError) inside the run for a variant. */
    fault?: (index: readonly number[]) => boolean;
    /** Each strategy the run gets, costs filled. */
    ran?: Strategy[];
    /** Each run's priced USD points. */
    curves?: PricedPoint[][];
  }
  const caller =
    (c: Caller = {}) =>
    (variant: Strategy, index: readonly number[]): SweepRun<MetricSet> => {
      const bars = c.bars ?? BARS;
      const cashRate = c.cashRate ?? (() => 2);
      // Each cost the variant leaves out, from the one reading when there is one; with none,
      // nothing is filled (`missing` is not a failure by itself: the run decides).
      const filled = resolveCosts(variant.costs, c.reading);
      const strategy = 'costs' in filled ? { ...variant, costs: filled.costs } : variant;
      c.ran?.push(strategy);
      let points;
      try {
        if (c.fault?.(index)) throw new TypeError('a code fault');
        const days = evaluate(strategy, bars);
        const run = backtest({
          strategy,
          days,
          bars,
          cashRate,
          ...(c.baseCurrency === undefined ? {} : { baseCurrency: c.baseCurrency }),
          ...(c.depositRate === undefined ? {} : { depositRate: c.depositRate }),
        });
        points = pricedPoints(run.points);
        c.curves?.push(points);
      } catch (e) {
        // Only core's refusals (class `Error` itself) are the variant's failure.
        if (e instanceof Error && Object.getPrototypeOf(e) === Error.prototype) {
          return { error: e.message };
        }
        throw e;
      }
      const cashReturn = (date: string) => {
        const rate = cashRate(date);
        return rate === undefined ? undefined : rate / 100 / 252;
      };
      return ok(metrics({ currency: c.currency?.(index) ?? 'USD', points, cashReturn }));
    };

  it('(12a) a failed run keeps its strategy and error, no result; later variants still run', () => {
    const calls: number[][] = [];
    const out = sweep(draft(RUN_TEXT), [{ paths: RUN_LENGTH, values: [2, 3, 4] }], (v, index) => {
      calls.push([...index]);
      return index[0] === 1 ? { error: 'the reason' } : caller()(v, index);
    });
    expect(calls).toEqual([[0], [1], [2]]);
    expect(out[1]).toEqual({
      index: [1],
      values: [3],
      strategy: expect.objectContaining({ name: 'Runs' }),
      error: 'the reason',
    });
    expect(out[1]).not.toHaveProperty('result');
    expect(out[2]!.result?.sharpe.ok).toBe(true);
    expect(out[2]!.error).toBeUndefined();

    // A holding the model does not compute (testfol: 0 < L < 1), evaluate's refusal; CASH_BASE
    // held with no deposit rate, the backtest's; a variant that fails validation (weights not
    // 100) is never run.
    const ran: Strategy[] = [];
    const holdings = sweep(
      draft(RUN_TEXT),
      [
        {
          paths: HOLDINGS,
          values: [
            [{ ticker: 'X?L=0.5', weight: 100 }],
            [{ ticker: 'CASH_BASE', weight: 100 }],
            [{ ticker: 'X', weight: 50 }],
            [{ ticker: 'X', weight: 100 }],
          ],
        },
      ],
      caller({ baseCurrency: 'USD', ran }),
    );
    expect(holdings[0]!.error).toMatch(/^Evaluation /);
    expect(holdings[0]!.strategy?.allocations[0]!.holdings[0]!.ticker).toBe('X?L=0.5');
    expect(holdings[0]).not.toHaveProperty('result');
    expect(holdings[1]!.error).toMatch(/^No deposit rate known for /);
    expect(holdings[1]!.strategy?.allocations[0]!.holdings[0]!.ticker).toBe('CASH_BASE');
    expect(holdings[1]).not.toHaveProperty('result');
    expect(holdings[2]!.strategy).toBeUndefined();
    expect(holdings[2]!.error).toBeDefined();
    expect(holdings[3]!.result).toBeDefined();
    expect(ran.map((s) => s.allocations[0]!.holdings[0]!.ticker)).toEqual([
      'X?L=0.5',
      'CASH_BASE',
      'X',
    ]);

    // A throw from the function fails the whole sweep.
    expect(() =>
      sweep(draft(RUN_TEXT), [{ paths: RUN_LENGTH, values: [2, 3] }], (v, index) => {
        if (index[0] === 1) throw new Error('boom');
        return caller()(v, index);
      }),
    ).toThrow('boom');
  });

  it('(12b) no reading: a cost the run reads that nothing states fails that run', () => {
    const out = sweep(
      draft(RUN_TEXT),
      [
        {
          paths: [['costs']],
          values: [{ slippageBps: 5 }, { slippageBps: 5, feePct: 0.1, fxSpreadPct: 0.2 }],
        },
      ],
      caller(),
    );
    expect(out[0]!.error).toBe(
      "costs not resolved: feePct; resolve with the install's broker_costs first",
    );
    expect(out[0]!.strategy?.costs).toEqual({ slippageBps: 5 });
    expect(out[0]).not.toHaveProperty('result');
    expect(out[1]!.error).toBeUndefined();
    expect(out[1]!.result).toBeDefined();
  });

  it('(12c) no reading, no FX spread, CASH_BASE possible: by the base currency', () => {
    // Slippage and fee stated, no FX spread; the Out allocation holds CASH_BASE.
    const text = {
      ...RUN_TEXT,
      allocations: [
        RUN_TEXT.allocations[0]!,
        { name: 'Out', holdings: [{ ticker: 'CASH_BASE', weight: 100 }] },
      ],
    };
    const grid = [{ paths: RUN_LENGTH, values: [3] }];
    const usd = sweep(draft(text), grid, caller({ baseCurrency: 'USD', depositRate: () => 1 }));
    expect(usd[0]!.error).toBeUndefined();
    expect(usd[0]!.result).toBeDefined();
    const other = sweep(draft(text), grid, caller({ baseCurrency: 'XYZ', depositRate: () => 1 }));
    expect(other[0]!.error).toBe(
      "costs not resolved: fxSpreadPct; resolve with the install's broker_costs first",
    );
    expect(other[0]!.strategy).toBeDefined();
    const none = sweep(draft(text), grid, caller());
    expect(none[0]!.error).toMatch(/^CASH_BASE needs the base currency/);
    expect(none[0]).not.toHaveProperty('result');
  });

  it('(12d) with a reading: left-out costs are filled for the run, never in the strategy', () => {
    const ran: Strategy[] = [];
    const reading: FullCosts = { slippageBps: 7, feePct: 0.25, fxSpreadPct: 0.3 };
    const out = sweep(
      draft(RUN_TEXT),
      [{ paths: [['costs']], values: [{}, { feePct: 0.5 }] }],
      caller({ reading, ran }),
    );
    expect(ran.map((s) => s.costs)).toEqual([reading, { ...reading, feePct: 0.5 }]);
    expect(out.map((v) => v.strategy?.costs)).toEqual([{}, { feePct: 0.5 }]);
    expect(errors(out)).toEqual([undefined, undefined]);
  });

  it('(12e) any return other than { result } or { error } throws', () => {
    const grid = [{ paths: RUN_LENGTH, values: [2, 3] }];
    const bad: unknown[] = [
      {},
      { result: 1, error: 'x' },
      { error: '' },
      { result: undefined },
      // An own key counts whatever its value (the stricter reading).
      { result: 1, error: undefined },
      { result: 1, extra: true },
      { error: 3 },
      undefined,
      1,
      // Code tasks 4, 4b: every own key counts (`Reflect.ownKeys`), a symbol or a
      // non-enumerable one too.
      { error: 'x', result: undefined },
      { result: 1, [Symbol('k')]: 1 },
      { error: 'x', [Symbol('k')]: 1 },
      Object.defineProperty({ result: 1 }, 'k', { value: 1, enumerable: false }),
      Object.defineProperty({ error: 'x' }, 'k', { value: 1, enumerable: false }),
    ];
    for (const b of bad) {
      expect(() =>
        sweep(draft(RUN_TEXT), grid, (_, index) =>
          index[0] === 1 ? (b as SweepRun<number>) : ok(1),
        ),
      ).toThrow(/^sweep: the run of variant \[1\] returned/);
    }
    expect(() =>
      sweep(draft(RUN_TEXT), grid, () => ({ result: 1, [Symbol('k')]: 1 }) as SweepRun<number>),
    ).toThrow('returned keys [result, Symbol(k)]');
    expect(() =>
      sweep(
        draft(RUN_TEXT),
        grid,
        () =>
          Object.defineProperty({ result: 1 }, 'k', {
            value: 1,
            enumerable: false,
          }) as SweepRun<number>,
      ),
    ).toThrow('returned keys [result, k]');
    // `result` may be any value but undefined, null and 0 included.
    for (const v of [null, 0, false, '']) {
      const out = sweep(draft(RUN_TEXT), grid, () => ok(v));
      expect(out.map((r) => r.result)).toEqual([v, v]);
    }
  });

  it("(12f) the metrics' throw (a malformed currency) fails the sweep", () => {
    expect(() =>
      sweep(
        draft(RUN_TEXT),
        [{ paths: RUN_LENGTH, values: [2, 3] }],
        caller({ currency: (index) => (index[0] === 1 ? 'usd' : 'USD') }),
      ),
    ).toThrow('metrics: the currency "usd" is not an ISO 4217 code');
  });

  it('(12g) data states that are not failures: a missing signal bar, an unknown cash return', () => {
    const grid = [{ paths: RUN_LENGTH, values: [3] }];
    // S (a signal ticker only) lacks a bar on one session that X has: no decision that day (the
    // safe state), not a failure.
    const gap = DATES[25]!;
    const curves: PricedPoint[][] = [];
    const noSignal = sweep(
      draft(RUN_TEXT),
      grid,
      caller({ bars: { X, S: S.filter((b) => b.date !== gap) }, curves }),
    );
    expect(noSignal[0]!.error).toBeUndefined();
    expect(noSignal[0]!.result).toBeDefined();
    expect(curves[0]!.find((p) => p.date === gap)?.decided).toBe(false);
    // A cash rate missing on a date the backtest does not accrue it (X held all along) but the
    // metrics read: no Sharpe (`cashRateMissing`), not a failure.
    const last = DATES.at(-1)!;
    const noCash = sweep(
      draft(RUN_TEXT),
      grid,
      caller({ cashRate: (d) => (d === last ? undefined : 2) }),
    );
    expect(noCash[0]!.error).toBeUndefined();
    expect(noCash[0]!.result?.sharpe).toEqual({ ok: false, reason: 'cashRateMissing' });
    // A signal ticker the strategy also holds lacks a bar on one session: that date is no
    // session, not a failure.
    const held = {
      ...RUN_TEXT,
      signals: [
        {
          ...RUN_TEXT.signals[0]!,
          left: { indicator: 'price', ticker: 'X', totalReturn: true },
          right: { indicator: 'sma', ticker: 'X', length: 3, totalReturn: true },
        },
      ],
    };
    const noBar = sweep(
      draft(held),
      grid,
      caller({ bars: { X: X.filter((b) => b.date !== gap) }, curves }),
    );
    expect(noBar[0]!.error).toBeUndefined();
    expect(noBar[0]!.result).toBeDefined();
    expect(curves[1]!.some((p) => p.date === gap)).toBe(false);
    expect(curves[1]!.length).toBeGreaterThan(20);
  });

  // docs/analytics.md "Parameter sweep" Variants: the function gets a deep copy of the variant
  // and a copy of its index ("The driver passes the function a copy of the variant, so the
  // variant's `strategy` stays as validated"): a shallow copy shares `costs` and the signals.
  it('(12i) what the function changes never reaches the kept strategy and index', () => {
    const grid = [
      { paths: RUN_LENGTH, values: [2, 3] },
      { paths: [['costs']], values: [{ slippageBps: 5, feePct: 0.1 }] },
    ];
    const validated = sweepVariants(draft(RUN_TEXT), grid);
    const given: { strategy: Strategy; index: number[] }[] = [];
    const out = sweep(draft(RUN_TEXT), grid, (variant, index) => {
      given.push({ strategy: structuredClone(variant), index: [...index] });
      // A caller filling a cost in place, changing a nested field and the index it was given.
      variant.costs.feePct = 9;
      const up = variant.signals[0]!;
      if (up.type !== 'compare' || !('length' in up.right)) throw new Error('unexpected');
      up.right.length = 999;
      variant.allocations[0]!.holdings[0]!.weight = 1;
      variant.name = 'changed';
      (index as number[])[0] = 99;
      return ok(index[0]);
    });
    // The function got the variant as validated, and its index.
    expect(given.map((g) => g.strategy)).toEqual(validated.map((v) => v.strategy));
    expect(given.map((g) => g.index)).toEqual([
      [0, 0],
      [1, 0],
    ]);
    // Its changes stayed in its copies.
    expect(out.map((v) => v.result)).toEqual([99, 99]);
    expect(out.map((v) => v.strategy)).toEqual(validated.map((v) => v.strategy));
    expect(out.map((v) => v.strategy?.costs.feePct)).toEqual([0.1, 0.1]);
    expect(
      out.map((v) => {
        const s = v.strategy!.signals[0]!;
        return s.type === 'compare' && 'length' in s.right ? s.right.length : undefined;
      }),
    ).toEqual([2, 3]);
    expect(out.map((v) => v.index)).toEqual([
      [0, 0],
      [1, 0],
    ]);
  });

  it('(12h) a TypeError inside the run (a code fault) fails the sweep', () => {
    expect(() =>
      sweep(
        draft(RUN_TEXT),
        [{ paths: RUN_LENGTH, values: [2, 3] }],
        caller({ fault: (index) => index[0] === 1 }),
      ),
    ).toThrow(TypeError);
  });
});
