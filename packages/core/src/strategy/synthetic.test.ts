// testfol's synthetic leverage (requirements 05 "Synthetic leverage"; docs/indicators.md
// "Synthetic leverage", "Version freeze"): the day formula with SW and SP, testfol's defaults,
// the -100% floor, the refusal of 0 < L < 1, and core against the independent reference.
import { REF_CURRENT, REF_LEGACY, refBacktest } from '@saku/reference';
import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import { backtest, summary } from './backtest';
import { type StrategyDay, evaluate } from './engine';
import { CURRENT_MODEL, LEGACY_MODEL } from './engine-model';
import { strategyRefusals } from './refusals';
import { type Holding, Strategy } from './schema';
import { syntheticParams, testfolDefaults } from './synthetic';
import { parseTicker } from './ticker';

const day = (i: number) =>
  new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
const bar = (date: string, close: number, open?: number): RawBar => ({
  date,
  ...(open !== undefined && { open }),
  close,
  closeIsSplitAdjusted: false,
  divCash: 0,
  splitFactor: 1,
});
const series = (closes: number[], opens?: number[]) =>
  closes.map((c, i) => bar(day(i), c, opens?.[i]));
const one = (ticker: string): Holding[] => [{ ticker, weight: 100 }];
const half = (ticker: string): Holding[] => [
  { ticker, weight: 50 },
  { ticker: 'CASH_USD', weight: 50 },
];
const plan = (targets: Holding[][], dates = targets.map((_, i) => day(i))): StrategyDay[] =>
  targets.map((holdings, i) => ({
    date: dates[i]!,
    signals: {},
    allocation: String(i),
    holdings,
    ties: [],
  }));
const zero = { slippageBps: 0, feePct: 0 };
type Execution = 'same_close' | 'next_close' | 'next_open';
const run = (
  targets: Holding[][],
  X: RawBar[],
  o: { execution?: Execution; rate?: number; model?: typeof CURRENT_MODEL } = {},
) =>
  backtest({
    strategy: {
      model: o.model ?? CURRENT_MODEL,
      execution: o.execution ?? 'same_close',
      costs: zero,
    },
    days: plan(targets),
    bars: { X },
    cashRate: () => o.rate ?? 0,
  });
const rel = (a: number, b: number) => Math.abs(a / b - 1);

describe('testfol defaults and the day formula (requirements 05)', () => {
  it('the defaults: SW 1.1, SP sgn(L) x 0.4, E 0.5 x max(0, L - 1) + 0.333 x max(0, -L)', () => {
    expect(testfolDefaults(3)).toEqual({ expensePct: 1, swap: 1.1, spreadPct: 0.4 });
    expect(testfolDefaults(2.5)).toEqual({ expensePct: 0.75, swap: 1.1, spreadPct: 0.4 });
    expect(testfolDefaults(1)).toEqual({ expensePct: 0, swap: 1.1, spreadPct: 0.4 });
    expect(testfolDefaults(-1)).toEqual({ expensePct: 0.333, swap: 1.1, spreadPct: -0.4 });
    expect(testfolDefaults(-3).expensePct).toBeCloseTo(0.999, 15);
    // Written values win, 0 included; saku-v0 keeps SW 1, SP 0, E 0 unless written.
    expect(syntheticParams('testfol', parseTicker('X?L=3&E=0&SW=0'))).toEqual({
      leverage: 3,
      expensePct: 0,
      swap: 0,
      spreadPct: 0.4,
    });
    expect(syntheticParams('saku-v0', parseTicker('X?L=3'))).toEqual({
      leverage: 3,
      expensePct: 0,
      swap: 1,
      spreadPct: 0,
    });
  });

  // One day, base +1% (100 to 101), cash 5% a year: the known answers.
  const oneDay = (ticker: string, r = 0.01) =>
    run([one(ticker), one(ticker)], series([100, 100 * (1 + r)]), {
      execution: 'same_close',
      rate: 5,
    }).points[1]!.equity!;

  it('L 3: 1 + 0.03 - 1.1 x 2 x (5 + 0.4) / 25200 - 1.0 / 25200', () => {
    expect(rel(oneDay('X?L=3'), 1 + 0.03 - (1.1 * 2 * 5.4) / 25200 - 1.0 / 25200)).toBeLessThan(
      1e-14,
    );
  });

  it('L -1: SP -0.4 and E 0.333 by default; SW 1.1 x (L - 1) is a credit on (cash - 0.4)', () => {
    const want = 1 - 0.01 - (1.1 * -2 * (5 - 0.4)) / 25200 - 0.333 / 25200;
    expect(rel(oneDay('X?L=-1'), want)).toBeLessThan(1e-14);
  });

  it('E 0 and SW 0 written: no expense and no financing, SP not read', () => {
    expect(rel(oneDay('X?L=3&E=0&SW=0'), 1.03)).toBeLessThan(1e-14);
    expect(rel(oneDay('X?L=3&E=0&SW=0&SP=10'), 1.03)).toBeLessThan(1e-14);
  });

  it('L 2.5: E 0.75 by default', () => {
    const want = 1 + 0.025 - (1.1 * 1.5 * 5.4) / 25200 - 0.75 / 25200;
    expect(rel(oneDay('X?L=2.5'), want)).toBeLessThan(1e-14);
  });

  it('written SW and SP are read as written', () => {
    const want = 1 + 0.03 - (2 * 2 * (5 + 1)) / 25200 - 0.5 / 25200;
    expect(rel(oneDay('X?L=3&E=0.5&SW=2&SP=1'), want)).toBeLessThan(1e-14);
  });

  it('L 1 with parameters finances nothing (the cash rate is not read)', () => {
    const r = backtest({
      strategy: { model: CURRENT_MODEL, execution: 'same_close', costs: zero },
      days: plan([one('X?E=1'), one('X?E=1')]),
      bars: { X: series([100, 101]) },
      cashRate: () => undefined,
    });
    expect(rel(r.points[1]!.equity!, 1.01 - 1 / 25200)).toBeLessThan(1e-14);
  });
});

describe('testfol: the -100% floor (requirements 05)', () => {
  it('L 3, a base return of -1/3 or less (next_close): 0 that day, no metrics, listed', () => {
    const r = run(
      [one('X?L=3&E=0&SW=0'), one('X?L=3&E=0&SW=0'), one('X?L=3&E=0&SW=0')],
      series([90, 90, 60]),
      {
        execution: 'next_close',
      },
    );
    expect(r.points.map((p) => p.equity)).toEqual([1, 1, 0]);
    expect(summary(r.points)).toEqual({ cagr: undefined, maxDrawdown: undefined });
    expect(r.floored).toEqual([
      { ticker: 'X?L=3&E=0&SW=0', date: day(2), baseReturn: 60 / 90 - 1 },
    ]);
    // Just above -1/3: a little is left, not floored.
    const above = run([one('X?L=3&E=0&SW=0'), one('X?L=3&E=0&SW=0')], series([100, 66.68]), {
      execution: 'same_close',
    });
    expect(above.points[1]!.equity).toBeGreaterThan(0);
    expect(above.floored).toBeUndefined();
  });

  it('a covered day of a gap: floored on that day, 0 from then on', () => {
    // Y (in an allocation) has no bar on day 1 and 2: one step covers days 1, 2 and 3.
    const X = series([100, 100, 55, 60]);
    const Y = [bar(day(0), 10), bar(day(3), 10)];
    const lev = one('X?L=3');
    const r = backtest({
      strategy: {
        model: CURRENT_MODEL,
        execution: 'same_close',
        costs: zero,
        allocations: [
          { name: 'X', holdings: lev },
          { name: 'Y', holdings: one('Y') },
        ],
      } as never,
      days: plan([lev, lev], [day(0), day(3)]),
      bars: { X, Y },
      cashRate: () => 0,
    });
    expect(r.points.map((p) => p.date)).toEqual([day(0), day(3)]);
    expect(r.points[1]!.equity).toBe(0);
    expect(r.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: 55 / 100 - 1 }]);
  });

  it('next_open: an open above 0 and a close at or below 0 is floored, traded or untraded', () => {
    const X = series([100, 100, 60], [100, 100, 100]);
    const untraded = run([one('X?L=3'), one('X?L=3'), one('X?L=3')], X, {
      execution: 'next_open',
    });
    expect(untraded.points.map((p) => p.traded)).toEqual([false, true, false]);
    expect(untraded.points.map((p) => p.equity)).toEqual([1, 1, 0]);
    expect(untraded.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: -0.4 }]);
    const traded = run([one('CASH_USD'), one('X?L=3'), one('X?L=3')], X, {
      execution: 'next_open',
    });
    expect(traded.points.map((p) => p.traded)).toEqual([false, true, true]);
    expect(traded.points[2]!.equity).toBe(0);
    expect(traded.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: -0.4 }]);
  });

  it('next_open: a dead open is floored first, with the night as the base return', () => {
    const X = series([100, 100, 100], [100, 100, 60]);
    const r = run([one('X?L=3'), one('X?L=3'), one('X?L=3')], X, { execution: 'next_open' });
    expect(r.points.map((p) => p.equity)).toEqual([1, 1, 0]);
    expect(r.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: -0.4 }]);
  });

  it('L below 0: the base up more than 100% floors it', () => {
    const r = run([one('X?L=-1'), one('X?L=-1')], series([100, 220]));
    expect(r.points[1]!.equity).toBe(0);
    expect(r.floored?.[0]!.baseReturn).toBeCloseTo(1.2, 12);
    // Up 90%: about 10% is left.
    expect(
      run([one('X?L=-1'), one('X?L=-1')], series([100, 190])).points[1]!.equity,
    ).toBeGreaterThan(0);
  });

  it('a holding at 0 stays 0; the rest continues; a later buy is fresh', () => {
    // Day 2 floors the fund half; day 3 the cash half earns; day 3's decision buys 50/50 again,
    // and on day 4 the new fund half grows by its daily formula (+5% base).
    const X = series([100, 100, 60, 60, 63]);
    const h = half('X?L=3&E=0&SW=0');
    // same_close, no cash rate: held 50/50 from day 0's close; day 2's close sells the 0 for cash.
    const r = run([h, h, one('CASH_USD'), h, h], X);
    const eq = r.points.map((p) => p.equity!);
    expect(eq[2]).toBe(0.5);
    expect(eq[3]).toBe(0.5);
    expect(rel(eq[4]! / eq[3]!, 0.5 * 1.15 + 0.5)).toBeLessThan(1e-12);
    expect(r.floored?.map((f) => f.date)).toEqual([day(2)]);
    expect(summary(r.points).cagr).toEqual(expect.any(Number));
  });

  it('a buy at a dead open (next_open) is 0 at once; the rest continues', () => {
    const X = series([100, 100, 100, 101], [100, 100, 60, 100]);
    const r = run([one('CASH_USD'), half('X?L=3'), half('X?L=3'), half('X?L=3')], X, {
      execution: 'next_open',
      rate: 4,
    });
    const c = 4 / 100 / 252;
    expect(rel(r.points[2]!.equity!, (1 + c) * 0.5)).toBeLessThan(1e-12);
    expect(r.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: -0.4 }]);
  });

  it('each floored day is listed once per ticker and date', () => {
    const two: Holding[] = [
      { ticker: 'X?L=3', weight: 50 },
      { ticker: 'X?L=4', weight: 50 },
    ];
    const r = run([two, two, two], series([100, 100, 60]));
    expect(r.floored).toEqual([
      { ticker: 'X?L=3', date: day(2), baseReturn: -0.4 },
      { ticker: 'X?L=4', date: day(2), baseReturn: -0.4 },
    ]);
    // The same ticker floored overnight (the half held) and rebought at that dead open (to 100%):
    // one entry for the ticker and date.
    const again = run(
      [half('X?L=3'), one('X?L=3'), one('X?L=3'), one('X?L=3')],
      series([100, 100, 100, 100], [100, 100, 60, 100]),
      { execution: 'next_open' },
    );
    expect(again.points.map((p) => p.traded)).toEqual([false, true, true, false]);
    expect(again.floored).toEqual([{ ticker: 'X?L=3', date: day(2), baseReturn: -0.4 }]);
  });

  it.each([
    ['a base close of 0', 0],
    ['a base close below 0', -5],
    ['a base close not a number', Number.NaN],
    ['a base close not finite', Number.POSITIVE_INFINITY],
  ])('%s fails, never floored', (_, close) => {
    for (const execution of ['same_close', 'next_close', 'next_open'] as const) {
      const X = series([100, 100, close], [100, 100, 100]);
      expect(
        () => run([one('X?L=3'), one('X?L=3'), one('X?L=3')], X, { execution }),
        execution,
      ).toThrow(/is not floored on bad data/);
    }
  });

  it('a base return at or below -100% fails with its reason', () => {
    // A base close of 0 is a return of -100%: bad data, never a floored fund.
    expect(() => run([one('X?L=3'), one('X?L=3')], series([100, 0]))).toThrow(
      /a return of -1 is not above -100%; X\?L=3 is not floored on bad data/,
    );
  });

  it('saku-v0 is unchanged: no floor, a day at or below -100% fails', () => {
    expect(() =>
      run([one('X?L=3'), one('X?L=3')], series([100, 60]), { model: LEGACY_MODEL }),
    ).toThrow(/growth/);
  });
});

describe('testfol refuses 0 < L < 1 before computing (requirements 05)', () => {
  const written = (held: string) => ({
    name: 'S',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals: [],
    allocations: [{ name: 'In', holdings: [{ ticker: held, weight: 100 }] }],
  });

  it('in the backtest', () => {
    expect(() => run([one('X?L=0.5'), one('X?L=0.5')], series([100, 101]))).toThrow(
      /The backtest refused: X\?L=0\.5: a leverage between 0 and 1/,
    );
    // A safe-state holding too, even when never held.
    expect(() =>
      backtest({
        strategy: {
          model: CURRENT_MODEL,
          execution: 'next_close',
          costs: zero,
          safeState: { holdings: one('X?L=0.9') },
        },
        days: plan([one('X'), one('X')]),
        bars: { X: series([100, 101]) },
        cashRate: () => 0,
      }),
    ).toThrow(/X\?L=0\.9/);
  });

  it('in evaluate (drafts, parity and forward days)', () => {
    const s = Strategy.parse(written('X?L=0.5'));
    expect(() => evaluate(s, { X: series([100, 101]) })).toThrow(/Evaluation refused: X\?L=0\.5/);
  });

  it('strategy check reports fractionalLeverage first, with its path', () => {
    const s = Strategy.parse({ ...written('X?L=0.5'), account: 'nowhere' });
    const refusals = strategyRefusals(s);
    expect(refusals[0]!.code).toBe('fractionalLeverage');
    expect(refusals[0]!.path).toEqual(['allocations', 0, 'holdings', 0, 'ticker']);
    expect(strategyRefusals(Strategy.parse(written('X?L=1.5'))).map((r) => r.code)).toEqual([]);
  });

  it('saku-v0 computes 0 < L < 1 as before, and refuses L below 0 and a written SW or SP', () => {
    const r = run([one('X?L=0.5'), one('X?L=0.5')], series([100, 102]), { model: LEGACY_MODEL });
    expect(rel(r.points[1]!.equity!, 1.01)).toBeLessThan(1e-14);
    for (const t of ['X?L=-1', 'X?L=3&SW=1', 'X?L=3&SP=0.4']) {
      expect(() => run([one(t), one(t)], series([100, 101]), { model: LEGACY_MODEL }), t).toThrow(
        /saku-v0 synthetic model computes neither/,
      );
    }
  });
});

/** mulberry32: a fixed seed, so a failure replays. */
const random = (seed: number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
/** Sessions with now and then a crash or a jump, at the night or in the day. */
const walk = (seed: number, n: number): RawBar[] => {
  const rnd = random(seed);
  let close = 100;
  return Array.from({ length: n }, (_, i) => {
    const shock = rnd() < 0.06 ? (rnd() < 0.5 ? -0.3 - rnd() * 0.3 : 0.6 + rnd()) : 0;
    const atNight = rnd() < 0.5;
    const open = close * (1 + (atNight ? shock : 0) + (rnd() - 0.5) * 0.02);
    const divCash = rnd() < 0.05 ? open * 0.01 : 0;
    close = Math.max(1e-3, open * (1 + (atNight ? 0 : shock) + (rnd() - 0.5) * 0.04));
    return { ...bar(day(i), close, open), divCash };
  });
};

const LEVERAGES = [-3, -1, 1, 2, 3];
const tickersOf = (L: number) => [
  `X?L=${L}`,
  ...(L < 0 ? [`X?L=${L}&SW=0.5&E=0.2`] : [`X?L=${L}&SW=1.2&SP=0.3&E=0.1`]),
];
const EXECUTIONS: Execution[] = ['same_close', 'next_close', 'next_open'];

describe('testfol: core against the independent reference (seeded)', () => {
  for (const L of LEVERAGES) {
    for (const ticker of tickersOf(L)) {
      for (const execution of EXECUTIONS) {
        it(`${ticker}, ${execution}: equity within 1e-9 and the same floored days`, () => {
          let floored = 0;
          for (let seed = 1; seed <= 12; seed++) {
            const X = walk(seed * 7 + L, 90);
            const rnd = random(seed + 500);
            const choices = [one(ticker), half(ticker), one('CASH_USD'), one('X')];
            const days = plan(X.map(() => choices[Math.floor(rnd() * choices.length)]!));
            const strategy = {
              model: CURRENT_MODEL,
              execution,
              costs: { slippageBps: 5, feePct: 0.1 },
            };
            const cashRate = (d: string) => 1 + (Date.parse(d) % 9) / 4;
            const a = backtest({ strategy, days, bars: { X }, cashRate });
            const b = refBacktest({ ...strategy, model: REF_CURRENT }, days, { X }, cashRate);
            expect(a.points.map((p) => p.date)).toEqual(b.dates);
            a.points.forEach((p, i) => {
              const theirs = b.equity[i]!;
              if (theirs === 0) expect(p.equity, `seed ${seed} ${p.date}`).toBe(0);
              else
                expect(rel(p.equity!, theirs), `seed ${seed} ${p.date}`).toBeLessThanOrEqual(1e-9);
            });
            expect(
              a.floored?.map((f) => `${f.ticker} ${f.date}`),
              `seed ${seed}`,
            ).toEqual(b.floored?.map((f) => `${f.ticker} ${f.date}`));
            (a.floored ?? []).forEach((f, i) => {
              const theirs = b.floored![i]!.baseReturn;
              expect(rel(f.baseReturn, theirs), `seed ${seed} ${f.date}`).toBeLessThanOrEqual(
                1e-12,
              );
            });
            if (a.floored) floored++;
          }
          // Shocks of 30 to 60% down or 60 to 160% up: |L| 3 is floored now and then.
          if (Math.abs(L) === 3) expect(floored).toBeGreaterThan(0);
        });
      }
    }
  }

  it('saku-v0 on both sides is unchanged by testfol (L 1, 2, 3; no SW or SP)', () => {
    for (const L of [1, 2, 3]) {
      for (const execution of EXECUTIONS) {
        const X = walk(40 + L, 60).map((b) => ({
          ...b,
          close: Math.max(b.close, 80),
          open: Math.max(b.open!, 80),
        }));
        const days = plan(X.map((_, i) => (i % 3 === 0 ? one('CASH_USD') : one(`X?L=${L}`))));
        const strategy = { model: LEGACY_MODEL, execution, costs: zero };
        const outcome = <T>(f: () => T): T | Error => {
          try {
            return f();
          } catch (e) {
            return e as Error;
          }
        };
        const a = outcome(() => backtest({ strategy, days, bars: { X }, cashRate: () => 3 }));
        const b = outcome(() =>
          refBacktest({ ...strategy, model: REF_LEGACY }, days, { X }, () => 3),
        );
        if (a instanceof Error || b instanceof Error) {
          expect(a instanceof Error && b instanceof Error).toBe(true);
          continue;
        }
        expect(a.floored).toBeUndefined();
        a.points.forEach((p, i) => expect(rel(p.equity!, b.equity[i]!)).toBeLessThanOrEqual(1e-9));
      }
    }
  });
});

describe('testfol: incremental equals full (<= 1e-9 relative)', () => {
  it('a backtest on the first k sessions is the full one cut at k, floors included', () => {
    for (const execution of EXECUTIONS) {
      for (const ticker of ['X?L=3', 'X?L=-1&SW=0.5', 'X?L=2&SW=1&SP=0.2&E=0']) {
        const X = walk(ticker.length * 13, 80);
        const rnd = random(ticker.length);
        const choices = [one(ticker), half(ticker), one('CASH_USD')];
        const targets = X.map(() => choices[Math.floor(rnd() * choices.length)]!);
        const strategy = {
          model: CURRENT_MODEL,
          execution,
          costs: { slippageBps: 5, feePct: 0.1 },
        };
        const cashRate = (d: string) => 1 + (Date.parse(d) % 5) / 10;
        const full = backtest({ strategy, days: plan(targets), bars: { X }, cashRate });
        for (let k = 2; k <= X.length; k += 7) {
          const part = backtest({
            strategy,
            days: plan(targets.slice(0, k)),
            bars: { X: X.slice(0, k) },
            cashRate,
          });
          part.points.forEach((p, i) => {
            const f = full.points[i]!;
            expect(p.date).toBe(f.date);
            if (f.equity === 0) expect(p.equity).toBe(0);
            else
              expect(
                rel(p.equity!, f.equity!),
                `${ticker} ${execution} k ${k}`,
              ).toBeLessThanOrEqual(1e-9);
          });
          const cut = (full.floored ?? []).filter((f) => f.date <= day(k - 1));
          expect(part.floored ?? [], `${ticker} ${execution} k ${k}`).toEqual(cut);
        }
      }
    }
  });
});
