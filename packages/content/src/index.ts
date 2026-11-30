// User-facing texts (requirements 08). `en.json` is the base and holds every text; other
// languages may be partial and fall back to English. Messages use ICU placeholders (`{name}`)
// so the files work unchanged with next-intl when the web app arrives (D1).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Tree = { [key: string]: string | Tree };

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'messages');
export const BASE_LANGUAGE = 'en';

const cache = new Map<string, Tree>();
function messages(language: string): Tree {
  let tree = cache.get(language);
  if (!tree) {
    tree = JSON.parse(readFileSync(join(DIR, `${language}.json`), 'utf8')) as Tree;
    cache.set(language, tree);
  }
  return tree;
}

let installed: string[] | undefined;
/** Installed languages, found from the message files. */
export function languages(): string[] {
  installed ??= readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
  return installed;
}

/** Whether the base language has a text for the key. */
export function hasText(key: string): boolean {
  return lookup(messages(BASE_LANGUAGE), key) !== undefined;
}

function lookup(tree: Tree, key: string): string | undefined {
  let node: string | Tree | undefined = tree;
  for (const part of key.split('.')) {
    if (typeof node !== 'object') return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/**
 * A key's text with its placeholders filled. `language` is the language the translator was made
 * for when it is installed, else the base: numbers it shows are formatted in it.
 */
export type Translate = ((key: string, values?: Record<string, string | number>) => string) & {
  readonly language: string;
};

/** A translator for one language; unknown languages and missing texts fall back to English. */
export function translator(language: string): Translate {
  const own = languages().includes(language) ? messages(language) : undefined;
  const base = messages(BASE_LANGUAGE);
  const t = (key: string, values: Record<string, string | number> = {}) => {
    const text = (own && lookup(own, key)) ?? lookup(base, key);
    if (text === undefined) throw new Error(`No text for ${key} in ${BASE_LANGUAGE}.json`);
    return text.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in values ? String(values[name]) : match,
    );
  };
  return Object.assign(t, { language: own ? language : BASE_LANGUAGE });
}

/** Keys each language lacks compared with the base (for `pnpm languages`, later). */
export function missingKeys(language: string): string[] {
  const keys = (tree: Tree, prefix = ''): string[] =>
    Object.entries(tree).flatMap(([k, v]) =>
      typeof v === 'string' ? [prefix + k] : keys(v, `${prefix}${k}.`),
    );
  const own = messages(language);
  return keys(messages(BASE_LANGUAGE)).filter((k) => lookup(own, k) === undefined);
}

/**
 * A benchmark's name with what it holds, the way every benchmark is shown (a generic name alone
 * would hide the composition): `US stocks (SPY 100%)`. `DEPOSIT` is shown by its text
 * `benchmarkDeposit` (bank deposits). Each weight is in `t`'s language with at most 2 decimals
 * (a third shows 33.33, never 33.333333333333336), and the holdings are joined with the
 * language's `benchmarkHoldingSeparator`: a label only, never a value anything computes from.
 */
export function benchmarkLabel(
  t: Translate,
  b: { id: string; holdings: readonly { ticker: string; weight: number }[] },
): string {
  const weight = new Intl.NumberFormat(t.language, { maximumFractionDigits: 2 });
  const holdings = b.holdings
    .map((h) =>
      t('benchmarkHolding', {
        ticker: h.ticker === 'DEPOSIT' ? t('benchmarkDeposit') : h.ticker,
        weight: weight.format(h.weight),
      }),
    )
    .join(t('benchmarkHoldingSeparator'));
  return t('benchmarkLabel', { name: benchmarkName(t, b.id), holdings });
}

/**
 * A benchmark's name (requirements 01 "Benchmark set", the `benchmarks` setting): the text
 * `benchmarks.<id>` when the content has one, else the id itself (an install's own benchmark
 * named by its admin; no hardcoded text).
 */
export function benchmarkName(t: Translate, id: string): string {
  const key = `benchmarks.${id}`;
  return hasText(key) ? t(key) : id;
}
