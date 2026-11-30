import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { benchmarkLabel, benchmarkName, languages, missingKeys, translator } from './index';

describe('content', () => {
  it('fills placeholders and falls back to English', () => {
    expect(translator('en')('alerts.cash', { currency: 'USD' })).toBe('Cash (USD)');
    expect(translator('ja')('alerts.cash', { currency: 'USD' })).toBe('現金(USD)');
    expect(translator('xx')('alerts.cash', { currency: 'EUR' })).toBe('Cash (EUR)');
    expect(() => translator('en')('alerts.nothing')).toThrow();
  });

  it('has every base text in the owner install languages', () => {
    expect(languages()).toEqual(expect.arrayContaining(['en', 'ja']));
    expect(missingKeys('ja')).toEqual([]);
  });

  it('parses every message file, has no key en.json lacks, and keeps the base placeholders', () => {
    type Tree = { [key: string]: unknown };
    const dir = new URL('../messages/', import.meta.url);
    const read = (code: string) =>
      JSON.parse(readFileSync(new URL(`${code}.json`, dir), 'utf8')) as Tree;
    const leaves = (tree: Tree, prefix = ''): [string, unknown][] =>
      Object.entries(tree).flatMap(([k, v]) =>
        v !== null && typeof v === 'object'
          ? leaves(v as Tree, `${prefix}${k}.`)
          : [[`${prefix}${k}`, v] as [string, unknown]],
      );
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const base = new Map(leaves(read('en')));
    for (const code of languages()) {
      for (const [key, text] of leaves(read(code))) {
        expect(typeof text, `${code}: ${key}`).toBe('string');
        expect(base.has(key), `${code}: ${key} is not in en.json`).toBe(true);
        expect(names(text as string), `${code}: ${key} placeholders`).toEqual(
          names(base.get(key) as string),
        );
      }
    }
  });

  // An omitted totalReturn reads by the strategy's engine model (total return under the current
  // one, the price only under the legacy one), and strategy check runs on drafts and on sweep
  // variants of legacy versions alike, so no strategyCheck message may say an omitted value
  // reads the price; one that names the reading says "in a new strategy" (docs/indicators.md
  // "Version freeze").
  it('no strategy check message says an omitted totalReturn reads the price', () => {
    const rules = {
      en: {
        omitted: /omitted/i,
        price: [/\bor omitted\b/i, /omitted[^.;()]*\bprice/i],
        new: /in a new strategy/,
      },
      ja: { omitted: /省略/, price: [/または省略/, /省略[^。()]*価格/], new: /新しい戦略/ },
    } as const;
    const says = (code: 'en' | 'ja', text: string) => rules[code].price.some((r) => r.test(text));
    // The matcher flags the texts this build replaced (so it can fail).
    expect(says('en', 'a price-only value (totalReturn: false or omitted) is compared')).toBe(true);
    expect(says('en', 'An omitted value reads the price only today')).toBe(true);
    expect(says('ja', '価格のみの値(totalReturn: false または省略)が')).toBe(true);
    expect(says('ja', '省略した場合、現在は価格のみとして読みます')).toBe(true);
    for (const code of ['en', 'ja'] as const) {
      const dir = new URL('../messages/', import.meta.url);
      const check = (
        JSON.parse(readFileSync(new URL(`${code}.json`, dir), 'utf8')) as {
          strategyCheck: Record<string, string>;
        }
      ).strategyCheck;
      expect(check, code).not.toHaveProperty('totalReturnOmitted');
      const mentions = Object.entries(check).filter(([, t]) => rules[code].omitted.test(t));
      expect(mentions.length, `${code}: messages naming an omitted value`).toBeGreaterThan(0);
      for (const [key, text] of mentions) {
        expect(says(code, text), `${code}: strategyCheck.${key}`).toBe(false);
        expect(text, `${code}: strategyCheck.${key}`).toMatch(rules[code].new);
      }
    }
  });
});

describe('benchmarkName', () => {
  it('reads benchmarks.<id> when the content has it, else shows the id', () => {
    expect(benchmarkName(translator('en'), 'deposits')).toBe('Bank deposits');
    expect(benchmarkName(translator('ja'), 'deposits')).toBe('銀行預金');
    expect(benchmarkName(translator('en'), 'my_own_mix')).toBe('my_own_mix');
    // An id that names something on every object is still only an id.
    expect(benchmarkName(translator('en'), 'constructor')).toBe('constructor');
  });
});

describe('benchmarkLabel', () => {
  it("shows what a benchmark holds next to its name, deposits by name, in the language's form", () => {
    const mix = {
      id: 'stocks_bonds_60_40',
      holdings: [
        { ticker: 'VTI', weight: 60 },
        { ticker: 'AGG', weight: 40 },
      ],
    };
    expect(benchmarkLabel(translator('en'), mix)).toBe('Stocks and bonds (VTI 60%, AGG 40%)');
    expect(benchmarkLabel(translator('ja'), mix)).toBe('株式と債券(VTI 60%、AGG 40%)');
    const deposits = { id: 'deposits', holdings: [{ ticker: 'DEPOSIT', weight: 100 }] };
    expect(benchmarkLabel(translator('en'), deposits)).toBe('Bank deposits (deposits 100%)');
    expect(benchmarkLabel(translator('ja'), deposits)).toBe('銀行預金(預金 100%)');
    expect(benchmarkLabel(translator('en'), { ...deposits, id: 'own' })).toBe(
      'own (deposits 100%)',
    );
    // An unknown language reads English texts, and its numbers are in English form too.
    expect(translator('xx').language).toBe('en');
    expect(benchmarkLabel(translator('xx'), mix)).toBe('Stocks and bonds (VTI 60%, AGG 40%)');
  });

  it('shows each weight with at most 2 decimals (thirds: 33.33%), never float noise', () => {
    const third = 100 / 3;
    expect(String(third)).toBe('33.333333333333336');
    const thirds = {
      id: 'own',
      holdings: [
        { ticker: 'AAA', weight: third },
        { ticker: 'BBB', weight: third },
        { ticker: 'CCC', weight: third },
      ],
    };
    expect(benchmarkLabel(translator('en'), thirds)).toBe(
      'own (AAA 33.33%, BBB 33.33%, CCC 33.33%)',
    );
    expect(benchmarkLabel(translator('ja'), thirds)).toBe(
      'own(AAA 33.33%、BBB 33.33%、CCC 33.33%)',
    );
    // Fewer decimals stay as written; more round to 2.
    const mix = {
      id: 'own',
      holdings: [
        { ticker: 'AAA', weight: 12.5 },
        { ticker: 'BBB', weight: 87.5 },
      ],
    };
    expect(benchmarkLabel(translator('en'), mix)).toBe('own (AAA 12.5%, BBB 87.5%)');
    const rounding = { id: 'own', holdings: [{ ticker: 'AAA', weight: 66.666 }] };
    expect(benchmarkLabel(translator('en'), rounding)).toBe('own (AAA 66.67%)');
  });
});
