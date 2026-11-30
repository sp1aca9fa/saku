// An omitted `totalReturn` in the reference (requirements 05 "Signals"; docs/indicators.md
// "Series" *Omitted*, "Version freeze" *Legacy*, *Current*, *Key sets*): a written value always
// wins; an omitted one reads by the value of the strategy's model's `omittedTotalReturn`, never by
// which model or key set it is. Written against the reference only (no @saku/core).
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  REF_CURRENT,
  REF_LEGACY,
  type RefBar,
  type RefComparison,
  type RefModel,
  type RefOperand,
  type RefSignal,
  type RefStrategy,
  refEvaluate,
  refReadModel,
  refReadsTotalReturn,
} from './index';

const read = (stored: unknown, modelKeys: number): RefModel => {
  const r = refReadModel(stored, modelKeys);
  if (!('model' in r)) throw new Error(r.errors.join('; '));
  return r.model;
};
const { omittedTotalReturn: _l, ...SET1_LEGACY } = { ...REF_LEGACY };
const { omittedTotalReturn: _c, ...SET1_CURRENT } = { ...REF_CURRENT };

/** Every model a version can read, with how it reads an omitted value (true: total return). */
const MODELS: [name: string, model: RefModel, readsTotalReturn: boolean][] = [
  ['the current model', REF_CURRENT, true],
  ['the legacy model', REF_LEGACY, false],
  ['model_keys 0 with no model', read(undefined, 0), false],
  ['model_keys 1, the set-1 legacy model', read(SET1_LEGACY, 1), false],
  ['model_keys 1, the set-1 current model', read(SET1_CURRENT, 1), false],
  // The reading keys on the value, never on equality with CURRENT or the key-set number.
  [
    'model_keys 2, current but bands relative',
    read({ ...REF_CURRENT, bands: 'relative' }, 2),
    true,
  ],
  [
    'model_keys 2, current but omittedTotalReturn price',
    read({ ...REF_CURRENT, omittedTotalReturn: 'price' }, 2),
    false,
  ],
  [
    'model_keys 2, legacy but omittedTotalReturn total-return',
    read({ ...REF_LEGACY, omittedTotalReturn: 'total-return' }, 2),
    true,
  ],
];

describe('refReadsTotalReturn', () => {
  const op = (totalReturn?: unknown): RefOperand =>
    ({ indicator: 'sma', ticker: 'D', length: 3, totalReturn }) as RefOperand;

  it.each(MODELS)('a written value wins under %s', (_name, model) => {
    expect(refReadsTotalReturn(op(true), model)).toBe(true);
    expect(refReadsTotalReturn(op(false), model)).toBe(false);
  });

  it.each(MODELS)('an omitted value reads by the model under %s', (_name, model, reads) => {
    expect(refReadsTotalReturn({ indicator: 'sma', ticker: 'D', length: 3 }, model)).toBe(reads);
    // An own key holding undefined is omitted (nothing written).
    expect(refReadsTotalReturn(op(undefined), model)).toBe(reads);
  });

  it('an unknown or missing model value throws; so does a written value not true or false', () => {
    const omitted: RefOperand = { indicator: 'price', ticker: 'D' };
    for (const value of ['tr', true, null, 'Price']) {
      const model = { ...REF_CURRENT, omittedTotalReturn: value } as unknown as RefModel;
      expect(() => refReadsTotalReturn(omitted, model)).toThrow(
        `reference: model.omittedTotalReturn ${JSON.stringify(value)} is not computed`,
      );
    }
    expect(() => refReadsTotalReturn(omitted, SET1_CURRENT as unknown as RefModel)).toThrow(
      'reference: model.omittedTotalReturn undefined is not computed',
    );
    for (const value of [null, 'true', 1, 0]) {
      expect(() => refReadsTotalReturn(op(value), REF_CURRENT)).toThrow(
        `reference: totalReturn ${JSON.stringify(value)} is not true or false`,
      );
    }
  });
});

// A dividend-paying ticker on which every indicator reads differently on the two series: the
// price drops by the dividend at each ex-date open (every other day), so the plain price falls
// while the total-return index (1.0 on the first day) rises.
const DATES = Array.from({ length: 14 }, (_, i) => `2026-03-${String(2 + i).padStart(2, '0')}`);
const dividendBars = (): RefBar[] => {
  const out: RefBar[] = [];
  let prev = 100;
  DATES.forEach((date, i) => {
    const divCash = i % 2 === 1 ? prev * 0.02 : 0;
    const open = i === 0 ? 100 : divCash > 0 ? prev - divCash : prev * 1.001;
    const close = open * 1.001;
    out.push({
      date,
      open,
      high: Math.max(open, close) * 1.001,
      low: Math.min(open, close) * 0.999,
      close,
      divCash,
      splitFactor: 1,
      closeIsSplitAdjusted: false,
    });
    prev = close;
  });
  return out;
};
const BARS = { D: dividendBars() };

const ind = (o: Omit<RefOperand, 'ticker'>): RefOperand => ({ ticker: 'D', ...o });
const above = (id: string, left: RefOperand, level: number): RefSignal => ({
  id,
  type: 'compare',
  left,
  op: '>',
  right: { threshold: level },
});
/** One signal per indicator, each on the side its two series differ (checked below). */
const SIGNALS: RefSignal[] = [
  above('price', ind({ indicator: 'price' }), 50),
  above('sma', ind({ indicator: 'sma', length: 3 }), 50),
  above('ema', ind({ indicator: 'ema', length: 3 }), 50),
  above('high', ind({ indicator: 'high', length: 3 }), 50),
  above('low', ind({ indicator: 'low', length: 3 }), 50),
  above('return', ind({ indicator: 'return', length: 2 }), 0),
  above('drawdown', ind({ indicator: 'drawdown' }), -1),
  above('drawdown3', ind({ indicator: 'drawdown', length: 3 }), -1),
  above('volatility', ind({ indicator: 'volatility', length: 3 }), 5),
  // Yang-Zhang reads the overnight ratio, which holds the dividend on the total-return basis
  // (refOhlc); Parkinson and Garman-Klass read only within-day ratios, the same on both.
  above('yangZhang', ind({ indicator: 'volatility', length: 3, method: 'yang_zhang' }), 10),
  {
    id: 'trend',
    type: 'compare',
    left: ind({ indicator: 'price' }),
    op: '>',
    right: ind({ indicator: 'sma', length: 3 }),
  },
  {
    id: 'ensemble',
    type: 'ensemble',
    threshold: 0.5,
    members: [
      { left: ind({ indicator: 'return', length: 2 }), op: '>', right: { threshold: 0 } },
      { left: ind({ indicator: 'drawdown' }), op: '>', right: { threshold: -1 } },
    ],
  },
];
const IDS = SIGNALS.map((s) => s.id);

/** The operands of a strategy's comparisons, with a function writing each one. */
function operands(s: RefStrategy): RefOperand[] {
  const out: RefOperand[] = [];
  for (const sig of s.signals ?? []) {
    const list: RefComparison[] =
      sig.type === 'compare' ? [sig as RefComparison] : sig.type === 'ensemble' ? sig.members! : [];
    for (const c of list) {
      for (const o of [c.left, c.right]) if (o.indicator !== undefined) out.push(o);
    }
  }
  return out;
}

/** The strategy with each indicator operand's totalReturn written as given, or left out. */
function written(s: RefStrategy, value: boolean | undefined): RefStrategy {
  const copy = structuredClone(s);
  for (const o of operands(copy)) {
    if (value === undefined) delete o.totalReturn;
    else o.totalReturn = value;
  }
  return copy;
}

const strategyOf = (model: RefModel, signals: RefSignal[] = SIGNALS): RefStrategy => ({
  model,
  signals,
  allocations: [
    { name: 'in', when: { all: ['price'] }, holdings: [{ ticker: 'D', weight: 100 }] },
    { name: 'out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
});
const byId = (days: ReturnType<typeof refEvaluate>, id: string) =>
  days.map((d) => [d.date, d.signals[id]]);

describe('refEvaluate: an omitted totalReturn equals the value the model reads', () => {
  it('the fixture tells the two series apart in every signal', () => {
    const tr = refEvaluate(written(strategyOf(REF_CURRENT), true), BARS);
    const plain = refEvaluate(written(strategyOf(REF_CURRENT), false), BARS);
    expect(tr.length).toBeGreaterThan(5);
    for (const id of IDS) expect(byId(tr, id), id).not.toEqual(byId(plain, id));
  });

  it.each(MODELS)('under %s', (_name, model, reads) => {
    const omitted = refEvaluate(written(strategyOf(model), undefined), BARS);
    expect(omitted).toEqual(refEvaluate(written(strategyOf(model), reads), BARS));
    // And not the other reading, signal by signal (each read site is exercised).
    const other = refEvaluate(written(strategyOf(model), !reads), BARS);
    for (const id of IDS) expect(byId(omitted, id), id).not.toEqual(byId(other, id));
  });

  it('a written value gives the same results under models differing only in the key', () => {
    for (const [a, b] of [
      [REF_CURRENT, read({ ...REF_CURRENT, omittedTotalReturn: 'price' }, 2)],
      [REF_LEGACY, read({ ...REF_LEGACY, omittedTotalReturn: 'total-return' }, 2)],
    ] as const) {
      for (const value of [true, false]) {
        expect(refEvaluate(written(strategyOf(a), value), BARS)).toEqual(
          refEvaluate(written(strategyOf(b), value), BARS),
        );
      }
    }
  });

  it('a strategy mixing omitted and written operands reads each by its own resolved value', () => {
    // Under the model reading omitted as `reads`, an omitted operand and one written `!reads`
    // are two series; each signal equals its own single-signal run, in either order (catches an
    // omitted and a written value sharing one cached series).
    for (const [model, reads] of [
      [REF_CURRENT, true],
      [REF_LEGACY, false],
    ] as const) {
      for (const base of [
        ind({ indicator: 'sma', length: 3 }),
        ind({ indicator: 'volatility', length: 3, method: 'yang_zhang' }),
        ind({ indicator: 'return', length: 2 }),
      ]) {
        const level = base.indicator === 'sma' ? 50 : base.indicator === 'return' ? 0 : 10;
        const o = above('o', { ...base }, level);
        const w = above('w', { ...base, totalReturn: !reads }, level);
        const alone = (sig: RefSignal) => byId(refEvaluate(strategyOf(model, [sig]), BARS), sig.id);
        expect(alone(o)).not.toEqual(alone(w));
        for (const order of [
          [o, w],
          [w, o],
        ]) {
          const both = refEvaluate(strategyOf(model, order), BARS);
          expect(byId(both, 'o'), base.indicator).toEqual(alone(o));
          expect(byId(both, 'w'), base.indicator).toEqual(alone(w));
        }
      }
      // Both in one comparison: the total-return SMA (near 1.0) is below the price one (near
      // 100) on every day; one shared series would be a tie (false) instead.
      const omittedSma = ind({ indicator: 'sma', length: 3 });
      const writtenSma = ind({ indicator: 'sma', length: 3, totalReturn: !reads });
      const pair = (left: RefOperand, op: '>' | '<', right: RefOperand): RefSignal => ({
        id: 'pair',
        type: 'compare',
        left,
        op,
        right,
      });
      const trBelow = (a: RefOperand, b: RefOperand) =>
        refEvaluate(strategyOf(model, [pair(a, '<', b)]), BARS).map((d) => d.signals.pair);
      // `trBelow(x, y)`: x's series below y's on every day.
      const [trSide, plainSide] = reads ? [omittedSma, writtenSma] : [writtenSma, omittedSma];
      const days = trBelow(trSide, plainSide);
      expect(days.length).toBeGreaterThan(5);
      expect(days.every((x) => x === true)).toBe(true);
      expect(trBelow(plainSide, trSide).every((x) => x === false)).toBe(true);
    }
  });
});

// ---- A property check: random strategies on random bars under every model ----

/** mulberry32: a small seeded generator, for reproducible random cases. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBars(rnd: () => number, days: number): RefBar[] {
  const out: RefBar[] = [];
  let prev = 50 + rnd() * 100;
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.UTC(2026, 0, 5 + i)).toISOString().slice(0, 10);
    const divCash = i > 0 && rnd() < 0.3 ? prev * (0.005 + rnd() * 0.03) : 0;
    const split = i > 0 && rnd() < 0.05 ? 2 : 1;
    const base = (prev - divCash) / split;
    const open = base * (1 + (rnd() - 0.5) * 0.02);
    const close = open * (1 + (rnd() - 0.5) * 0.04);
    out.push({
      date,
      open,
      high: Math.max(open, close) * (1 + rnd() * 0.01),
      low: Math.min(open, close) * (1 - rnd() * 0.01),
      close,
      divCash,
      splitFactor: split,
      closeIsSplitAdjusted: false,
    });
    prev = close;
  }
  return out;
}

function randomOperand(rnd: () => number): RefOperand {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const indicator = pick([
    'price',
    'sma',
    'ema',
    'return',
    'volatility',
    'drawdown',
    'high',
    'low',
  ] as const);
  const o: RefOperand = { indicator, ticker: pick(['A', 'B']) };
  if (indicator !== 'price' && !(indicator === 'drawdown' && rnd() < 0.5)) {
    o.length = 2 + Math.floor(rnd() * 4);
  }
  if (indicator === 'volatility')
    o.method = pick(['close', 'parkinson', 'garman_klass', 'yang_zhang']);
  const tr = pick([undefined, true, false]);
  if (tr !== undefined) o.totalReturn = tr;
  return o;
}

function randomComparison(rnd: () => number): RefComparison {
  const left = randomOperand(rnd);
  // A level on each indicator's scale, or another operand.
  const level: Record<string, () => number> = {
    return: () => (rnd() - 0.5) * 4,
    drawdown: () => -rnd() * 5,
    volatility: () => rnd() * 40,
  };
  const right: RefOperand =
    rnd() < 0.5
      ? { threshold: (level[left.indicator!] ?? (() => (rnd() < 0.5 ? 1 : 50 + rnd() * 100)))() }
      : randomOperand(rnd);
  return { left, op: rnd() < 0.5 ? '>' : '<', right, tolerancePct: rnd() < 0.3 ? rnd() * 2 : 0 };
}

describe('refEvaluate property: omitted equals written as the model reads it', () => {
  it('300 random strategies, every model', () => {
    const rnd = generator(20261130);
    let sensitive = 0;
    const cases = 300;
    for (let c = 0; c < cases; c++) {
      const bars = { A: randomBars(rnd, 40), B: randomBars(rnd, 40) };
      const signals: RefSignal[] = [];
      const count = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < count; k++) {
        if (rnd() < 0.3) {
          const m = 2 + Math.floor(rnd() * 2);
          signals.push({
            id: `s${k}`,
            type: 'ensemble',
            threshold: 0.5,
            members: Array.from({ length: m }, () => randomComparison(rnd)),
          });
        } else {
          signals.push({ id: `s${k}`, type: 'compare', ...randomComparison(rnd) });
        }
      }
      const [name, model, reads] = MODELS[c % MODELS.length]!;
      const s = strategyOf(model, signals);
      s.allocations[0]!.when = { all: ['s0'] };
      // The twin writes each omitted operand out as the model reads it (the test's own mapping,
      // not the resolver).
      const twin = structuredClone(s);
      for (const o of operands(twin)) if (o.totalReturn === undefined) o.totalReturn = reads;
      const out = refEvaluate(s, bars);
      expect(out, `case ${c} (${name}): ${JSON.stringify(signals)}`).toEqual(
        refEvaluate(twin, bars),
      );
      // The other reading must differ in some cases, or the property tests nothing.
      const wrong = structuredClone(s);
      for (const o of operands(wrong)) if (o.totalReturn === undefined) o.totalReturn = !reads;
      if (JSON.stringify(refEvaluate(wrong, bars)) !== JSON.stringify(out)) sensitive++;
    }
    expect(sensitive).toBeGreaterThan(cases / 4);
  });
});

// ---- Source scan: every read of an operand's totalReturn goes through the resolver ----

/**
 * The source with its comments blanked (each comment character a space, newlines kept, so lines
 * keep their numbers); string, template and regular-expression literals are kept as they are.
 */
export function blankComments(src: string): string {
  let out = '';
  const regexMayStart = () => {
    let k = out.length - 1;
    while (k >= 0 && /\s/.test(out[k]!)) k--;
    if (k < 0) return true;
    if ('(,=:[!&|?{};+-*%<>~^'.includes(out[k]!)) return true;
    return /(^|[^\w$])(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(
      out.slice(Math.max(0, k - 11), k + 1),
    );
  };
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
        while (j < src.length && src[j] !== '\n') j++;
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

const SRC = dirname(fileURLToPath(import.meta.url));

/**
 * Every line of the reference's non-test sources naming `totalReturn` once comments are blanked,
 * exactly (file and trimmed line, as often as it occurs), each with its reason. Any other line
 * fails: read an operand's totalReturn through refReadsTotalReturn(o, model).
 */
const ALLOWED: [file: string, line: string, reason: string][] = [
  ['index.ts', 'totalReturn?: boolean;', 'the operand type field (RefOperand)'],
  ['index.ts', 'const written: unknown = o.totalReturn;', 'the resolver, refReadsTotalReturn'],
  [
    'index.ts',
    'throw new Error(`reference: totalReturn ${JSON.stringify(written)} is not true or false`);',
    "the resolver's refusal of a written value that is not true or false",
  ],
  [
    'index.ts',
    'export function refOhlc(bars: RefBar[], totalReturn: boolean, model: RefModel): RefOhlc[] {',
    "refOhlc's resolved flag parameter",
  ],
  [
    'index.ts',
    'const series = totalReturn ? refTotalReturnOf(model, bars) : refPrice(bars);',
    "refOhlc reading its resolved flag parameter, not an operand's field",
  ],
];

describe('source scan: totalReturn is read only through refReadsTotalReturn', () => {
  it('blanks comments and keeps strings, templates and regular expressions', () => {
    const src = [
      'const a = 1; // o.totalReturn',
      '/* o.totalReturn',
      '   o.totalReturn */ const b = 2;',
      "const c = '// not a comment' + o.totalReturn;",
      'const d = /\\/\\/[/]/.test(x) ? o.totalReturn : 0;',
      'const e = `${f(`//`)}` + o.totalReturn;',
      'const g = h / 2 / k; // o.totalReturn',
      'const i = `a ${ { j: 1 }.j } b` + o.totalReturn;',
    ].join('\n');
    const lines = blankComments(src).split('\n');
    expect(lines).toHaveLength(8);
    expect(lines.map((l) => /\btotalReturn\b/.test(l))).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      false,
      true,
    ]);
    expect(lines[2]!.trim()).toBe('const b = 2;');
  });

  it('every line naming totalReturn is on the allowlist, and every allowed line is there', () => {
    const files = readdirSync(SRC)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .sort();
    expect(files).toContain('index.ts');
    const found: string[] = [];
    for (const file of files) {
      const text = blankComments(readFileSync(join(SRC, file), 'utf8'));
      for (const line of text.split('\n')) {
        if (/\btotalReturn\b/.test(line)) found.push(`${file}: ${line.trim()}`);
      }
    }
    expect(
      found.sort(),
      "read an operand's totalReturn through refReadsTotalReturn(o, model)",
    ).toEqual(ALLOWED.map(([file, line]) => `${file}: ${line}`).sort());
  });
});
