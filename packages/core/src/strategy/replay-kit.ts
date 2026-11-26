// Tests only (not exported from the package): the synthetic inputs and the difference report the
// replay tests share (replay-omitted-legacy.test.ts). A change here changes those replays' inputs,
// which each fixture pins by its `inputsSha256`, so it fails them on purpose. replay-current.test.ts
// keeps its own copy, unchanged since its fixture was generated.
import { createHash } from 'node:crypto';
import type { RawBar, TradingDate } from '../domain';
import type { TickerHealth } from './forward';

/** Weekdays from `from` (no holidays: synthetic). */
export function weekdays(n: number, from = '2025-01-02'): TradingDate[] {
  const out: TradingDate[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  while (out.length < n) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** mulberry32: a fixed seed, so the data is the same on every run. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const cents = (v: number) => Math.round(v * 100) / 100;

export interface Walk {
  dates: TradingDate[];
  next: () => number;
  start: number;
  drift: (i: number) => number;
  vol: (i: number) => number;
  /** A cash distribution of `dividend` (per share, on that day's basis) every that many sessions. */
  dividendEvery: number;
  dividend: number;
  /** One `ratio`-for-1 split at this session (every later price divided by it); none past the end. */
  splitAt: number;
  ratio: number;
}

/** A random walk with a drift and a daily range per session, its distributions and one split. */
export function walk(w: Walk): RawBar[] {
  let close = w.start;
  return w.dates.map((date, i): RawBar => {
    const prev = close;
    close = cents(prev * (1 + w.drift(i) + w.vol(i) * (w.next() - 0.5)));
    const open = cents((prev + close) / 2);
    const k = i >= w.splitAt ? w.ratio : 1;
    return {
      date,
      open: cents(open / k),
      high: cents(Math.max(open, close) / k + 0.5),
      low: cents(Math.min(open, close) / k - 0.5),
      close: cents(close / k),
      closeIsSplitAdjusted: false,
      volume: 1000,
      divCash: i > 0 && i % w.dividendEvery === 0 ? w.dividend : 0,
      splitFactor: i === w.splitAt ? w.ratio : 1,
    };
  });
}

/** The bars dated on or before `date`: what the forward job reads that day (no look-ahead). */
export const upTo = (bars: Record<string, RawBar[]>, date: TradingDate) =>
  Object.fromEntries(Object.entries(bars).map(([t, l]) => [t, l.filter((b) => b.date <= date)]));

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export const green: TickerHealth = { status: 'green', reasons: [] };

export const shown = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'undefined';
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
};

/**
 * The first field where `got` differs from `want` (depth first, in the fixture's order), with
 * the date of every array element on its path that has one; undefined when equal. Numbers are
 * compared exactly (`Object.is`).
 */
export function firstDifference(want: unknown, got: unknown, path = '$'): string | undefined {
  if (Object.is(want, got)) return undefined;
  const isObject = (v: unknown) => v !== null && typeof v === 'object';
  if (!isObject(want) || !isObject(got) || Array.isArray(want) !== Array.isArray(got)) {
    return `${path}: recorded ${shown(want)}, now ${shown(got)}`;
  }
  if (Array.isArray(want) && Array.isArray(got)) {
    for (let i = 0; i < Math.max(want.length, got.length); i++) {
      const el = (want[i] ?? got[i]) as { date?: unknown } | undefined;
      const label = `${path}[${i}${typeof el?.date === 'string' ? ` ${el.date}` : ''}]`;
      if (i >= want.length || i >= got.length) {
        return `${label}: recorded ${want.length} entries, now ${got.length}`;
      }
      const d = firstDifference(want[i], got[i], label);
      if (d) return d;
    }
    return undefined;
  }
  const w = want as Record<string, unknown>;
  const g = got as Record<string, unknown>;
  for (const key of [...new Set([...Object.keys(w), ...Object.keys(g)])]) {
    const d = firstDifference(w[key], g[key], `${path}.${key}`);
    if (d) return d;
  }
  return undefined;
}
