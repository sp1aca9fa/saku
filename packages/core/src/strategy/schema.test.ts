// The strategy schema is strict at every level (spec 2026-11-01 yaml-strategies, review fix): an
// unknown key is refused with its path, never dropped, so a registered version is exactly what
// its file says.
import { describe, expect, it } from 'vitest';
import { CURRENT_MODEL, REGISTRATION_MODEL } from './engine-model';
import {
  PLAIN_PRICE_AGAINST_LEVEL,
  PLAIN_PRICE_AGAINST_PERCENTAGE,
  Strategy,
  derivedOrder,
  parseStoredStrategy,
} from './schema';

const full = () => ({
  name: 'Every level',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5 },
  signals: [
    {
      id: 'up',
      type: 'compare',
      left: { indicator: 'price', ticker: 'AAA', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'AAA', length: 200, totalReturn: true },
      tolerancePct: 3,
    },
    {
      id: 'calm',
      type: 'ensemble',
      members: [
        {
          left: { indicator: 'volatility', ticker: 'AAA', length: 20, totalReturn: false },
          op: '<',
          right: { threshold: 25 },
        },
      ],
      threshold: 0.5,
    },
    { id: 'both', type: 'and', of: ['up', 'calm'] },
  ],
  allocations: [
    { name: 'In', when: { all: ['both'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
    { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
});

/** Each object in `full()`, reached by its path. */
const LEVELS: (string | number)[][] = [
  [],
  ['safeState'],
  ['safeState', 'holdings', 0],
  ['evaluation'],
  ['costs'],
  ['signals', 0],
  ['signals', 0, 'left'],
  ['signals', 0, 'right'],
  ['signals', 1],
  ['signals', 1, 'members', 0],
  ['signals', 1, 'members', 0, 'left'],
  ['signals', 1, 'members', 0, 'right'],
  ['signals', 2],
  ['allocations', 0],
  ['allocations', 0, 'when'],
  ['allocations', 0, 'holdings', 0],
];

function withKey(path: (string | number)[], key: string) {
  const s = full();
  let o: Record<string | number, unknown> = s;
  for (const p of path) o = o[p] as Record<string | number, unknown>;
  Object.defineProperty(o, key, { value: 1, enumerable: true, configurable: true, writable: true });
  return s;
}

describe('Strategy schema: unknown keys', () => {
  it('the full example is valid', () => {
    expect(Strategy.safeParse(full()).success).toBe(true);
  });

  it.each(LEVELS.map((p) => [p.join('.') || '(top)', p] as const))(
    'an unknown key at %s is refused, not dropped',
    (_, path) => {
      const r = Strategy.safeParse(withKey(path, 'tolerencePct'));
      expect(r.success).toBe(false);
      const text = JSON.stringify(r.error!.issues);
      // The issue names the key (an operand's issue sits inside its union's alternatives).
      expect(text).toContain('tolerencePct');
    },
  );

  it('a "__proto__" key from JSON is refused too', () => {
    const json = JSON.stringify(full()).replace('{"name"', '{"__proto__":{"x":1},"name"');
    const parsed: unknown = JSON.parse(json);
    expect(Object.keys(parsed as object)).toContain('__proto__');
    const r = Strategy.safeParse(parsed);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toContain('__proto__');
    const holding = JSON.stringify(full()).replace(
      '{"ticker":"CASH_USD"',
      '{"__proto__":null,"ticker":"CASH_USD"',
    );
    expect(Strategy.safeParse(JSON.parse(holding)).success).toBe(false);
  });

  it('the parsed output has only known keys and re-parses to itself (stored versions)', () => {
    const once = Strategy.parse(full());
    // Stored with its model (registration writes it), read back as a stored version.
    expect(
      parseStoredStrategy(JSON.parse(JSON.stringify(once)), REGISTRATION_MODEL.modelKeys).data,
    ).toEqual(once);
  });
});

// Decisions log 2026-11-01, C18 (a): a split rescales earlier plain prices, so a plain price or
// its average against a fixed level is refused; total return, the fund's own average and
// volatility are not rescaled.
describe('Strategy schema: a plain price against a fixed level', () => {
  const withComparison = (
    left: Record<string, unknown>,
    right: Record<string, unknown>,
    member = false,
  ) => {
    const s = full() as unknown as { signals: Record<string, unknown>[] };
    const c = { left, op: '>', right };
    if (member) (s.signals[1]!.members as unknown[]).push(c);
    else Object.assign(s.signals[0]!, c);
    return s;
  };
  const level = { threshold: 400 };
  // `totalReturn` left out: the case that tests how the default reads.
  const defaultPrice = { indicator: 'price', ticker: 'AAA' };
  const plainPrice = { indicator: 'price', ticker: 'AAA', totalReturn: false };
  const plainSma = { indicator: 'sma', ticker: 'AAA', length: 200, totalReturn: false };

  it.each([
    ['a level > a plain SMA', level, plainSma, false, ['signals', 0]],
    ['an ensemble member', plainPrice, level, true, ['signals', 1, 'members', 1]],
  ])('%s is refused, with the reason and where', (_, left, right, member, path) => {
    const r = Strategy.safeParse(withComparison(left, right, member));
    expect(r.success).toBe(false);
    const issue = r.error!.issues.find((i) => i.message.includes('fixed level'));
    expect(issue?.path).toEqual(path);
    expect(issue?.message).toMatch(/split rescales earlier plain prices/);
    expect(issue?.message).toMatch(/its own average/);
  });

  // An operand without `totalReturn` reads by the model (requirements 05 "Signals";
  // docs/indicators.md "Series" *Omitted*): the plain price under the legacy model (a version
  // stored with model_keys 0), refused; the total return under the current one (a draft), parsed
  // (strategy check refuses it, trPriceAgainstLevel).
  it.each([
    ['a plain price (omitted) > a level', defaultPrice, level, false, ['signals', 0]],
    ['an ensemble member (omitted)', defaultPrice, level, true, ['signals', 1, 'members', 1]],
    [
      'a level > a plain SMA (omitted)',
      level,
      { ...plainSma, totalReturn: undefined },
      false,
      ['signals', 0],
    ],
  ])('%s: refused under the legacy model, parsed under the current one', (_, l, r, m, path) => {
    const written = JSON.parse(JSON.stringify(withComparison(l, r, m)));
    const stored = parseStoredStrategy(written, 0);
    expect(stored.success).toBe(false);
    const issue = stored.error!.issues.find((i) => i.message.includes('fixed level'));
    expect(issue?.path).toEqual(path);
    expect(issue?.message).toMatch(/split rescales earlier plain prices/);
    // The message names the omitted case too (the operand here has no `totalReturn`).
    expect(issue?.message).toBe(PLAIN_PRICE_AGAINST_LEVEL);
    expect(issue?.message).toContain(
      "(totalReturn: false, or left out where the version's engine model reads it as the price)",
    );
    expect(Strategy.safeParse(written).success).toBe(true);
  });

  it('an omitted price against a percentage: refused under the legacy model, naming the omission', () => {
    const written = JSON.parse(
      JSON.stringify(
        withComparison(defaultPrice, { indicator: 'return', ticker: 'AAA', length: 5 }),
      ),
    );
    const stored = parseStoredStrategy(written, 0);
    expect(stored.success).toBe(false);
    const issue = stored.error!.issues.find((i) => i.message === PLAIN_PRICE_AGAINST_PERCENTAGE);
    expect(issue?.path).toEqual(['signals', 0]);
    expect(issue?.message).toContain(
      "(totalReturn: false, or left out where the version's engine model reads it as the price)",
    );
    expect(Strategy.safeParse(written).success).toBe(true);
  });

  it.each([
    ['a total-return price against a level', { ...plainPrice, totalReturn: true }, level],
    ['a total-return SMA against a level', level, { ...plainSma, totalReturn: true }],
    ['a plain price against its own plain average', plainPrice, plainSma],
    [
      'a plain volatility against a level',
      { indicator: 'volatility', ticker: 'AAA', length: 20, totalReturn: false },
      level,
    ],
  ])('%s is allowed', (_, left, right) => {
    expect(Strategy.safeParse(withComparison(left, right)).success).toBe(true);
    expect(Strategy.safeParse(withComparison(left, right, true)).success).toBe(true);
  });
});

// docs/indicators.md "Version freeze" *Drafts*: a draft runs with the current model, so the
// schema of a strategy as written is built under CURRENT_MODEL only and is not exported for another
// model (a draft parsed under a stored version's model would run under it).
describe('Strategy schema: drafts read only the current model', () => {
  it('exports no schema builder that takes a model', async () => {
    const schema: Record<string, unknown> = await import('./schema');
    expect('strategySchema' in schema).toBe(false);
    expect(Object.keys(schema).filter((k) => /schema/i.test(k))).toEqual([]);
  });

  it('a draft parses with a copy of CURRENT_MODEL', () => {
    const parsed = Strategy.parse(full());
    expect(parsed.model).toEqual(CURRENT_MODEL);
    expect(parsed.model).not.toBe(CURRENT_MODEL);
  });
});

// Derived and aggregate signals (requirements 05 "Signals"; docs/indicators.md "Signals"): an
// unknown id, a reference to itself or a cycle is refused at parse; the order in the file does
// not matter.
describe('Strategy schema: not, and, or', () => {
  const compare = (id: string) => ({
    id,
    type: 'compare',
    left: { indicator: 'price', ticker: 'AAA', totalReturn: true },
    op: '>',
    right: { indicator: 'sma', ticker: 'AAA', length: 10, totalReturn: true },
  });
  const withSignals = (signals: unknown[], when = 'x') => ({
    ...full(),
    signals,
    allocations: [
      { name: 'In', when: { all: [when] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
      { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  });
  const issues = (signals: unknown[], when?: string) => {
    const r = Strategy.safeParse(withSignals(signals, when));
    return r.success ? [] : r.error.issues.map((i) => [i.path.join('.'), i.message]);
  };

  it('parses not, and, or, nested and named before what they read', () => {
    const signals = [
      { id: 'x', type: 'or', of: ['n', 'both'] },
      { id: 'n', type: 'not', of: 'a' },
      { id: 'both', type: 'and', of: ['a', 'b'] },
      compare('a'),
      compare('b'),
    ];
    expect(issues(signals)).toEqual([]);
    const s = Strategy.parse(withSignals(signals));
    expect(s.signals[0]).toEqual({ id: 'x', type: 'or', of: ['n', 'both'] });
    // Each derived signal after the derived signals it reads; file order otherwise.
    expect(derivedOrder(s.signals).map((x) => x.id)).toEqual(['n', 'both', 'x']);
  });

  it('refuses an unknown id, with where', () => {
    expect(issues([compare('a'), { id: 'x', type: 'and', of: ['a', 'zz'] }])).toEqual([
      ['signals.1.of', 'unknown signal "zz"'],
    ]);
    expect(issues([compare('a'), { id: 'x', type: 'not', of: 'zz' }])).toEqual([
      ['signals.1.of', 'unknown signal "zz"'],
    ]);
  });

  it('refuses a signal that reads itself', () => {
    expect(issues([compare('a'), { id: 'x', type: 'or', of: ['a', 'x'] }])).toEqual([
      ['signals.1.of', 'signal "x" reads itself'],
    ]);
    expect(issues([compare('a'), { id: 'x', type: 'not', of: 'x' }])).toEqual([
      ['signals.1.of', 'signal "x" reads itself'],
    ]);
  });

  it('refuses a cycle once, named from its signal first in the file', () => {
    expect(
      issues([
        compare('a'),
        { id: 'p', type: 'and', of: ['a', 'q'] },
        { id: 'x', type: 'not', of: 'p' },
        { id: 'q', type: 'or', of: ['a', 'r'] },
        { id: 'r', type: 'not', of: 'p' },
      ]),
    ).toEqual([
      [
        'signals.1.of',
        'signals read each other in a cycle ("p" -> "q" -> "r" -> "p"), so none of them has a ' +
          'value; break the cycle',
      ],
    ]);
    // Two cycles through one signal: both named.
    const two = issues([
      compare('a'),
      { id: 'p', type: 'and', of: ['q', 'r'] },
      { id: 'q', type: 'not', of: 'p' },
      { id: 'r', type: 'not', of: 'p' },
      { id: 'x', type: 'not', of: 'a' },
    ]);
    expect(two.map((i) => i[1])).toEqual([
      expect.stringContaining('("p" -> "q" -> "p")'),
      expect.stringContaining('("p" -> "r" -> "p")'),
    ]);
  });

  it('a cycle is reported at the derived signal, not a compare signal with the same id', () => {
    const r = issues([
      compare('a'),
      { id: 'a', type: 'not', of: 'b' },
      { id: 'b', type: 'not', of: 'a' },
    ]);
    expect(r).toContainEqual(['signals', 'signal ids must be unique']);
    const cycle = r.find((i) => i[1]!.includes('cycle'));
    expect(cycle?.[0]).toBe('signals.1.of');
  });

  it('derivedOrder throws on a cycle or an unknown id (the schema refuses both first)', () => {
    expect(() =>
      derivedOrder([
        { id: 'p', type: 'not', of: 'q' },
        { id: 'q', type: 'not', of: 'p' },
      ]),
    ).toThrow(/cycle/);
    expect(() =>
      derivedOrder([
        { id: 'q', type: 'not', of: 'p' },
        { id: 'p', type: 'and', of: ['q', 'zz'] },
      ]),
    ).toThrow(/unknown signal "zz"/);
  });

  it.each([
    ['and with one id', { id: 'x', type: 'and', of: ['a'] }, /at least 2|>=2/i],
    ['or with none', { id: 'x', type: 'or', of: [] }, /at least 2|>=2/i],
    ['and naming one id twice', { id: 'x', type: 'and', of: ['a', 'a'] }, /named twice/],
    ['not with a list', { id: 'x', type: 'not', of: ['a'] }, /string/],
    ['and with a single id', { id: 'x', type: 'and', of: 'a' }, /array/],
    ['an extra key', { id: 'x', type: 'not', of: 'a', tolerancePct: 1 }, /tolerancePct/],
  ])('refuses %s', (_, signal, message) => {
    const r = Strategy.safeParse(withSignals([compare('a'), compare('b'), signal]));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toMatch(message);
  });

  it('an allocation may name a derived signal; an unknown one is still refused', () => {
    expect(issues([compare('a'), { id: 'x', type: 'not', of: 'a' }])).toEqual([]);
    expect(issues([compare('a'), { id: 'x', type: 'not', of: 'a' }], 'y')).toEqual([
      ['allocations.0.when', 'unknown signal "y"'],
    ]);
  });
});

// Ensemble members are distinct, as testfol (read: https://testfol.io/help "Counting modes require
// distinct source signals"): a repeat is refused at parse with the member's path.
describe('ensemble members are distinct', () => {
  const vol = (level: number) => ({
    left: { indicator: 'volatility', ticker: 'AAA', length: 20, totalReturn: false },
    op: '<',
    right: { threshold: level },
  });
  const withMembers = (members: unknown[]) => {
    const s = full();
    s.signals[1] = { id: 'calm', type: 'ensemble', members, threshold: 0.5 } as never;
    return Strategy.safeParse(s);
  };
  /** The same as a version stored before the freeze stores it (model_keys 0: LEGACY_MODEL). */
  const withMembersLegacy = (members: unknown[]) => {
    const s = full();
    s.signals[1] = { id: 'calm', type: 'ensemble', members, threshold: 0.5 } as never;
    return parseStoredStrategy(s, 0);
  };
  const repeat = [
    [
      'signals.1.members.2',
      'member 3 repeats member 1; each member must be a different comparison',
    ],
  ];

  it('refuses a member repeated, in any field order, at the later one', () => {
    const reordered = {
      right: { threshold: 25 },
      op: '<',
      left: { totalReturn: false, length: 20, ticker: 'AAA', indicator: 'volatility' },
    };
    for (const members of [
      [vol(25), vol(30), vol(25)],
      [vol(25), vol(30), reordered],
    ]) {
      const r = withMembers(members);
      expect(r.success).toBe(false);
      expect(r.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
        [
          'signals.1.members.2',
          'member 3 repeats member 1; each member must be a different comparison',
        ],
      ]);
    }
  });

  it('accepts different members, including ones that differ only in a tolerance', () => {
    expect(withMembers([vol(25), vol(30)]).success).toBe(true);
    expect(withMembers([vol(25), { ...vol(25), tolerancePct: 1 }]).success).toBe(true);
  });

  it('refuses a member that only writes out a default the other omits', () => {
    const ret = { indicator: 'return', ticker: 'AAA', length: 20 };
    // totalReturn omitted vs `value`, on either side.
    const omittedVs = (value: boolean): [unknown, unknown][] => [
      [
        { left: ret, op: '>', right: { threshold: 10 } },
        { left: { ...ret, totalReturn: value }, op: '>', right: { threshold: 10 } },
      ],
      [
        { left: { threshold: 10 }, op: '<', right: { ...ret, totalReturn: value } },
        { left: { threshold: 10 }, op: '<', right: ret },
      ],
    ];
    const cases: [unknown, unknown][] = [
      // volatility method omitted vs 'close'
      [vol(25), { ...vol(25), left: { ...vol(25).left, method: 'close' } }],
      // tolerance omitted vs 0
      [vol(25), { ...vol(25), tolerancePct: 0 }],
      // totalReturn omitted reads total return under the current model (a draft).
      ...omittedVs(true),
    ];
    for (const [a, b] of cases) {
      const r = withMembers([a, vol(40), b]);
      expect(r.success, JSON.stringify(b)).toBe(false);
      expect(r.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual(repeat);
    }
    // Under the legacy model (model_keys 0) it reads the plain price: omitted repeats `false`,
    // and differs from `true`; under the current model the reverse.
    for (const [a, b] of omittedVs(false)) {
      const legacy = withMembersLegacy([a, vol(40), b]);
      expect(legacy.success, JSON.stringify(b)).toBe(false);
      expect(legacy.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual(repeat);
      expect(withMembers([a, vol(40), b]).success, JSON.stringify(b)).toBe(true);
    }
    for (const [a, b] of omittedVs(true)) {
      expect(withMembersLegacy([a, vol(40), b]).success, JSON.stringify(b)).toBe(true);
    }
  });

  it('accepts members that read different values or compare them differently', () => {
    const ret = { indicator: 'return', ticker: 'AAA', length: 20, totalReturn: false };
    const members = [
      vol(25),
      { ...vol(25), left: { ...vol(25).left, method: 'parkinson' } },
      { ...vol(25), left: { ...vol(25).left, length: 21 } },
      { ...vol(25), op: '>' },
      { left: ret, op: '>', right: { threshold: 10 } },
      { left: { ...ret, totalReturn: true }, op: '>', right: { threshold: 10 } },
      { left: { threshold: 10 }, op: '<', right: ret },
    ];
    expect(withMembers(members).success).toBe(true);
  });
});
