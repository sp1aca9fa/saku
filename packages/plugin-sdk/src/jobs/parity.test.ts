// testfol parity on synthetic cases in a temporary folder, over synthetic stored bars.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PointInTime, type RawBar, type StrategyDay, Strategy } from '@saku/core';
import { Sessions } from '@saku/data';
import { type Db, addChannel, createUser, schema, setSetting, upsertSymbols } from '@saku/db';
import { testDb } from '@saku/db/testing';
import { and, between, eq } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { emptyPlugins } from '../registry';
import type { BarSource } from '../types';
import {
  PARITY_TOLERANCE,
  cashHealth,
  cashRateDays,
  compareStats,
  parity,
  parseCase,
  parseRemoved,
  usesCashRate,
} from './parity';
import { type RunOptions, runJob } from './run';
import { cashRates, fakeNotifier, quiet, testInfo } from './testkit';

// A wiped-out curve (equity 0 from the second point on), which no same_close case can reach
// until the -100% floor is built: to see the summary's refusal reach the case's result.
const wipe = vi.hoisted(() => ({ on: false }));
vi.mock('@saku/core', async (load) => {
  const actual = await load<typeof import('@saku/core')>();
  return {
    ...actual,
    backtest: (...args: Parameters<typeof actual.backtest>) => {
      const r = actual.backtest(...args);
      if (!wipe.on) return r;
      return {
        ...r,
        points: r.points.map((p, i) => (i === 0 ? p : { ...p, equity: 0, weights: {} })),
      };
    },
  };
});
afterEach(() => void (wipe.on = false));

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2024-01-01',
  validTo: '2026-12-31',
  holidays: [],
});
const TARGET = '2026-01-16';
const DATES = sessions.between('2024-06-03', TARGET);
const FROM = '2024-07-01';
/** The warm-up that makes FROM the first decision day: an SMA over the bars up to it. */
const WARM_UP = DATES.indexOf(FROM) + 1;

/** Growth with waves (so there are drawdowns); no dividends or splits. */
const closes = DATES.map((_, i) => 100 * 1.0005 ** i * (1 + 0.05 * Math.sin(i / 10)));
/** Both sources send every date, or none for `skip` (a session without a stored bar). */
const source = (key: string, skip?: string): BarSource => ({
  info: testInfo(key, 'bar'),
  async fetchBars(_ticker, from, to) {
    return DATES.flatMap((date, i): RawBar[] =>
      date >= from && date <= to && date !== skip
        ? [
            {
              date,
              open: closes[i - 1] ?? closes[i]!,
              high: Math.max(closes[i]!, closes[i - 1] ?? 0) * 1.001,
              low: Math.min(closes[i]!, closes[i - 1] ?? Infinity) * 0.999,
              close: closes[i]!,
              closeIsSplitAdjusted: false,
              volume: 1000,
              divCash: 0,
              splitFactor: 1,
            },
          ]
        : [],
    );
  },
});

/**
 * Held in AAA from the first decision (both allocations hold it): the same-close curve is AAA's
 * close relative to the start, so the expected stats follow from the closes alone.
 */
const alwaysIn = (
  o: { execution?: string; holding?: string; length?: number; safe?: string } = {},
) => ({
  name: 'Always in',
  account: 'taxable',
  execution: 'same_close',
  ...(o.execution && { execution: o.execution }),
  safeState: { holdings: [{ ticker: o.safe ?? 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [
    {
      id: 'A',
      type: 'compare',
      left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
      op: '>',
      right: { indicator: 'sma', ticker: 'AAA', length: o.length ?? WARM_UP, totalReturn: false },
    },
  ],
  allocations: [
    { name: 'Up', when: { all: ['A'] }, holdings: [{ ticker: o.holding ?? 'AAA', weight: 100 }] },
    { name: 'Down', holdings: [{ ticker: o.holding ?? 'AAA', weight: 100 }] },
  ],
});

/**
 * In AAA while its close is above its own SMA, else in cash: switches at each crossing. (Not a
 * plain price against a fixed level, which the schema refuses: decisions log 2026-11-01, C18.)
 */
const switcher = {
  name: 'Switcher',
  account: 'taxable',
  execution: 'same_close',
  safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [
    {
      id: 'A',
      type: 'compare',
      left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
      op: '>',
      right: { indicator: 'sma', ticker: 'AAA', length: WARM_UP, totalReturn: false },
    },
  ],
  allocations: [
    { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
    { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
};

/** The switcher's switches from the closes: changes of (close > SMA) after the first day. */
function expectedSwitches(): number {
  let prev: boolean | undefined;
  let switches = 0;
  for (let i = DATES.indexOf(FROM); i <= DATES.indexOf(TARGET); i++) {
    const window = closes.slice(i - WARM_UP + 1, i + 1);
    const inAaa = closes[i]! > window.reduce((a, b) => a + b, 0) / WARM_UP;
    if (prev !== undefined && inAaa !== prev) switches++;
    prev = inAaa;
  }
  return switches;
}

/** Expected stats from the closes, independent of the engine: from FROM to TARGET. */
function expected() {
  const start = DATES.indexOf(FROM);
  const end = DATES.indexOf(TARGET);
  const years = (Date.parse(TARGET) - Date.parse(FROM)) / (365.25 * 86_400_000);
  let peak = -Infinity;
  let maxDrawdown = 0;
  for (let i = start; i <= end; i++) {
    peak = Math.max(peak, closes[i]!);
    maxDrawdown = Math.min(maxDrawdown, closes[i]! / peak - 1);
  }
  return {
    cagr: (closes[end]! / closes[start]!) ** (1 / years) - 1,
    maxDrawdown,
    switches: 0,
  };
}

const SECRET = 'x'.repeat(32);
const ctx = () => ({ http: null as never, now: new Date('2026-01-17T01:30:00Z'), log: quiet });
const options = (
  job: RunOptions['job'],
  parityDir?: string,
  notifier = fakeNotifier().notifier,
): RunOptions => ({
  job,
  target: TARGET,
  sessions,
  seriesSessions: sessions,
  now: new Date('2026-01-17T01:30:00Z'),
  log: quiet,
  context: ctx,
  alerting: { date: TARGET, notifiers: [notifier], authSecret: SECRET, context: ctx, log: quiet },
  tsa: { authorities: [] },
  code: 'test',
  ...(parityDir && { parityDir }),
});
const plugins = (skip?: string, cash = true) => ({
  ...emptyPlugins(),
  bars: [source('p', skip), source('s', skip)],
  series: cash ? [cashRates(sessions, DATES, TARGET)] : [],
});

/**
 * A database with AAA's bars (two agreeing sources) and the cash rate (none: no series source
 * declares one), graded by a bootstrap.
 */
async function seeded(skip?: string, cash = true): Promise<Db> {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
  ]);
  await runJob(db, plugins(skip, cash), options('bootstrap'));
  return db;
}

let db: Db;
beforeAll(async () => {
  db = await seeded();
  // Every stored bar is graded green: the cases below are not refused for data health.
  const statuses = await db.select({ status: schema.bars.status }).from(schema.bars);
  expect(new Set(statuses.map((r) => r.status))).toEqual(new Set(['green']));
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** A temporary cases folder: each entry is a case folder, its case.json (text or object). */
function casesDir(cases: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'saku-parity-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(cases)) {
    mkdirSync(join(dir, name));
    if (content === undefined) continue;
    writeFileSync(
      join(dir, name, 'case.json'),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return dir;
}

const validCase = (stats: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  strategy: alwaysIn(),
  from: FROM,
  to: TARGET,
  stats,
  ...extra,
});
/** A case that can never hold cash or a financed ticker: AAA in every allocation and the safe state. */
const plainCase = (stats: Record<string, number>) =>
  validCase(stats, { strategy: alwaysIn({ safe: 'AAA' }) });
const runFull = (dir: string | undefined, on: Db = db, seriesSessions = sessions) =>
  parity(on, { dir, to: TARGET, sessions, seriesSessions });
const run = async (dir: string | undefined, on: Db = db, seriesSessions = sessions) =>
  (await runFull(dir, on, seriesSessions)).results;
const STATS = { cagr: 0.1, maxDrawdown: -0.2, switches: 4 };
/** A leveraged case as testfol ran it: SW and SP written, FR=CASHX on testfol's side. */
const LEVERAGED_CASE = {
  strategy: alwaysIn({ holding: 'SPY?L=3&E=0.9&SW=1.1&SP=0.4' }),
  testfolTickers: { 'SPY?L=3&E=0.9&SW=1.1&SP=0.4': 'SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX' },
};
const caseOf = (strategy: unknown) => ({ strategy, from: FROM, to: TARGET, stats: STATS });

describe('parseCase', () => {
  it('accepts a same_close case with synthetic leverage', () => {
    const r = parseCase(validCase(STATS, LEVERAGED_CASE));
    expect('case' in r && r.case.stats).toEqual(STATS);
  });

  describe('testfolTickers (docs/parity.md "A case")', () => {
    const errorsOf = (extra: Record<string, unknown>) => {
      const r = parseCase(validCase(STATS, extra));
      return 'errors' in r ? r.errors.join('; ') : '';
    };
    const fund = 'SPY?L=3&E=0.9&SW=1.1&SP=0.4';
    const withTestfol = (theirs: string, holding = fund) => ({
      strategy: alwaysIn({ holding }),
      testfolTickers: { [holding]: theirs },
    });

    it('accepts the same L, E, SW and SP with FR=CASHX, in any order', () => {
      expect(errorsOf(withTestfol('SPY?FR=CASHX&SP=0.4&SW=1.1&E=0.9&L=3'))).toBe('');
      // A plain holding: named, with or without FR=CASHX or L=1.
      expect(errorsOf({ testfolTickers: { AAA: 'AAA' } })).toBe('');
      expect(errorsOf({ testfolTickers: { AAA: 'AAA?L=1&FR=CASHX' } })).toBe('');
      // Not needed for a case without parameters.
      expect(errorsOf({})).toBe('');
    });

    it('is required for a leveraged holding, naming it', () => {
      expect(errorsOf({ strategy: alwaysIn({ holding: fund }) })).toMatch(
        /testfolTickers: required, since the strategy holds SPY\?L=3&E=0\.9&SW=1\.1&SP=0\.4/,
      );
    });

    it('refuses a leveraged holding without E, SW and SP written (testfol defaults not left to Saku)', () => {
      for (const holding of [
        'SPY?L=3&E=0.9',
        'SPY?L=3&SW=1.1',
        'SPY?L=3&SP=0.4',
        'SPY?L=3&SW=1.1&SP=0.4',
        'SPY?L=3&E=0.9&SW=1.1',
        'SPY?L=3&E=0.9&SP=0.4',
        'SPY?L=2',
      ]) {
        expect(errorsOf(withTestfol(`${holding}&FR=CASHX`, holding)), holding).toMatch(
          /strategy: SPY\?L=[23].* must write E, SW and SP as testfol ran them/,
        );
      }
      // L 1 with parameters is no leverage: E alone is enough.
      expect(errorsOf(withTestfol('SPY?L=1&E=0.1&FR=CASHX', 'SPY?L=1&E=0.1'))).toBe('');
    });

    it("refuses L below 0 until testfol's sign of a written SP is checked, with no example", () => {
      for (const holding of ['SPY?L=-1&E=0.333&SW=1.1', 'SPY?L=-3']) {
        const message = errorsOf(withTestfol(`${holding}&FR=CASHX`, holding));
        expect(message, holding).toMatch(
          /has L below 0: such a case is refused until testfol's sign of a written SP is checked/,
        );
        expect(message, holding).not.toMatch(/such as|must write/);
      }
    });

    it('refuses a testfol ticker without FR=CASHX, or with another rate', () => {
      expect(errorsOf(withTestfol('SPY?L=3&E=0.9&SW=1.1&SP=0.4'))).toMatch(
        /runs in testfol with FR=CASHX .*not testfol's default rate/,
      );
      expect(errorsOf(withTestfol('SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=EFFRX'))).toMatch(/not FR=EFFRX/);
      expect(errorsOf({ testfolTickers: { AAA: 'AAA?FR=EFFRX' } })).toMatch(
        /FR=EFFRX is not the rate Saku uses/,
      );
    });

    it.each([
      ['L', 'SPY?L=2&E=0.9&SW=1.1&SP=0.4&FR=CASHX', /L differs \(Saku 3, testfol 2\)/],
      ['E', 'SPY?L=3&E=1&SW=1.1&SP=0.4&FR=CASHX', /E differs \(Saku 0\.9, testfol 1\)/],
      [
        'E left to the default',
        'SPY?L=3&SW=1.1&SP=0.4&FR=CASHX',
        /E differs \(Saku 0\.9, testfol not written\)/,
      ],
      ['SW', 'SPY?L=3&E=0.9&SW=1&SP=0.4&FR=CASHX', /SW differs/],
      ['SP', 'SPY?L=3&E=0.9&SW=1.1&SP=0.5&FR=CASHX', /SP differs/],
      ['the base', 'QQQ?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX', /testfol ran QQQ, not SPY/],
    ])('refuses a different %s', (_, theirs, message) => {
      expect(errorsOf(withTestfol(theirs))).toMatch(message);
    });

    it.each([
      ['a repeated key', 'SPY?L=3&L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX', /gives L twice/],
      [
        'an unknown key',
        'SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX&X=1',
        /unknown testfol parameter "X"/,
      ],
      ['an exponent', 'SPY?L=3e0&E=0.9&SW=1.1&SP=0.4&FR=CASHX', /L must be a plain decimal/],
      ['no base', '?L=3', /no readable base/],
    ])('refuses a testfol ticker with %s', (_, theirs, message) => {
      expect(errorsOf(withTestfol(theirs))).toMatch(message);
    });

    it('refuses a name that is no holding, a missing holding, and a value that is not text', () => {
      expect(
        errorsOf({
          ...LEVERAGED_CASE,
          testfolTickers: { ...LEVERAGED_CASE.testfolTickers, AAB: 'AAB' },
        }),
      ).toMatch(/"AAB" is not a holding of the strategy/);
      expect(errorsOf({ ...LEVERAGED_CASE, testfolTickers: { CASH_USD: 'CASHX' } })).toMatch(
        /"CASH_USD" is not a holding.*needs its testfol ticker as text/,
      );
      expect(errorsOf({ testfolTickers: [] })).toMatch(/must be an object/);
    });

    it('refuses FR written in the strategy (Saku finances with the cash rate)', () => {
      expect(errorsOf(withTestfol('SPY?L=3&FR=CASHX', 'SPY?L=3&FR=CASHX'))).toMatch(
        /FR \(financing rate\) is not a Saku parameter/,
      );
    });

    it('refuses 0 < L < 1 (not computed under testfol)', () => {
      const holding = 'SPY?L=0.5&E=0&SW=1.1&SP=0.4';
      expect(errorsOf(withTestfol(`${holding}&FR=CASHX`, holding))).toMatch(
        /leverage between 0 and 1/,
      );
    });
  });

  it.each([
    [
      'an omitted execution (next_open)',
      { strategy: { ...alwaysIn(), execution: undefined } },
      /same_close/,
    ],
    ['next_close', { strategy: alwaysIn({ execution: 'next_close' }) }, /same_close/],
    ['a start before 1993-02-01', { from: '1993-01-29' }, /before 1993-02-01/],
    ['a simulated history', { strategy: alwaysIn({ holding: 'SPYSIM?L=3' }) }, /SPYSIM.*simulated/],
    ['a date that does not exist', { to: '2026-02-30' }, /to: must be a date/],
    ['to before from', { to: '2024-06-01' }, /must be after from/],
    ['an unknown key', { stat: {} }, /unknown key "stat"/],
  ])('refuses %s', (_, extra, message) => {
    const r = parseCase(validCase(STATS, extra));
    expect('errors' in r && r.errors.join('; ')).toMatch(message);
  });

  it('refuses an indicator operand without totalReturn written out; a fixed level needs none', () => {
    const base = alwaysIn();
    const omitted = {
      ...base,
      signals: [
        {
          ...base.signals[0]!,
          right: { indicator: 'sma', ticker: 'AAA', length: WARM_UP },
        },
        {
          id: 'E',
          type: 'ensemble',
          threshold: 1,
          members: [
            {
              left: { indicator: 'return', ticker: 'AAA', length: 5 },
              op: '>',
              right: { threshold: 0 },
            },
          ],
        },
      ],
    };
    const r = parseCase(validCase(STATS, { strategy: omitted }));
    expect('errors' in r && r.errors).toEqual([
      'strategy.signals.0.right: write totalReturn out (true or false, as the testfol signal\'s "Use total return")',
      'strategy.signals.1.members.0.left: write totalReturn out (true or false, as the testfol signal\'s "Use total return")',
    ]);
    // Written out (false or true) on each indicator, none on the level: accepted.
    const written = {
      ...omitted,
      signals: [
        base.signals[0]!,
        {
          ...omitted.signals[1]!,
          members: [
            {
              left: { indicator: 'return', ticker: 'AAA', length: 5, totalReturn: true },
              op: '>',
              right: { threshold: 0 },
            },
          ],
        },
      ],
    };
    expect('case' in parseCase(validCase(STATS, { strategy: written }))).toBe(true);
  });

  it('refuses stats that are missing or not as described', () => {
    for (const [stats, message] of [
      [{ cagr: 0.1, maxDrawdown: 0.35, switches: 4 }, /negative fraction/],
      [{ cagr: 0.1, maxDrawdown: -35, switches: 4 }, /negative fraction/],
      [{ cagr: 'x', maxDrawdown: -0.2, switches: 4 }, /stats.cagr/],
      [{ maxDrawdown: -0.2, switches: 4 }, /stats.cagr/],
      [{ cagr: 0.1, maxDrawdown: -0.2 }, /stats.switches: required/],
      [{ cagr: 0.1, maxDrawdown: -0.2, switches: 2.5 }, /stats.switches/],
      [{ cagr: 0.1, maxDrawdown: -0.2, switches: -1 }, /stats.switches/],
      [{ cagr: 0.1, maxDrawdown: -0.2, switches: 4, switch: 3 }, /unknown key "switch"/],
    ] as const) {
      const r = parseCase(validCase(stats as never));
      expect('errors' in r && r.errors.join('; ')).toMatch(message);
    }
  });
});

describe('compareStats', () => {
  const ours = { cagr: 0.1, maxDrawdown: -0.3, switches: 40 };

  it('compares CAGR and drawdown in absolute points, switches relative with at least one', () => {
    const r = compareStats(ours, { cagr: 0.1025, maxDrawdown: -0.309, switches: 42 });
    expect(r.map((s) => [s.stat, s.within])).toEqual([
      ['cagr', true],
      ['maxDrawdown', true],
      ['switches', true],
    ]);
    expect(r[2]!.tolerance).toBeCloseTo(0.05 * 42, 12);
    const out = compareStats(ours, { cagr: 0.1035, maxDrawdown: -0.311, switches: 43 });
    expect(out.map((s) => s.within)).toEqual([false, false, false]);
    // 5% of 10 is half a switch: one switch off is still within, two is not.
    const ten = (n: number) =>
      compareStats({ ...ours, switches: n }, { ...ours, switches: 10 })[2]!;
    expect(ten(11).within).toBe(true);
    expect(ten(12).tolerance).toBe(PARITY_TOLERANCE.switchesMin);
    expect(ten(12).within).toBe(false);
  });

  it('an unknown value of ours is never within', () => {
    const r = compareStats({ ...ours, cagr: NaN }, { cagr: 0.1, maxDrawdown: -0.3, switches: 40 });
    expect(r[0]!.within).toBe(false);
  });
});

describe('parity on stored bars', () => {
  it('no folder, or an empty one: no results', async () => {
    expect(await run(undefined)).toEqual([]);
    expect(await run(join(tmpdir(), 'saku-parity-none'))).toEqual([]);
    expect(await run(casesDir({}))).toEqual([]);
  });

  it('within tolerance is green, with the window and each stat', async () => {
    const e = expected();
    const dir = casesDir({
      close: validCase({ ...e, cagr: e.cagr + 0.002, maxDrawdown: e.maxDrawdown - 0.009 }),
    });
    const [close] = await run(dir);
    expect(close).toMatchObject({ caseName: 'close', layer: 'E', check: 'testfol_parity' });
    expect(close!.status).toBe('green');
    expect(close!.message).toMatch(
      /^close: same_close \(not achievable\), 2024-07-01 to 2026-01-16: CAGR ours /,
    );
    expect(close!.message).toMatch(/switches ours 0, testfol 0, \+0 \(\+\/-1\.0\): ok$/);
    expect(close!.deviation).toBeCloseTo(0.9, 6);
  });

  it('a stat outside its tolerance is red and the message names each stat', async () => {
    const e = expected();
    const dir = casesDir({ off: validCase({ ...e, cagr: e.cagr - 0.004, switches: 3 }) });
    const [off] = await run(dir);
    expect(off!.status).toBe('red');
    expect(off!.message).toMatch(/^off: /);
    expect(off!.message).toMatch(
      /CAGR ours [\d.]+%, testfol [\d.]+%, \+0\.40pp \(\+\/-0\.3pp\): OUTSIDE/,
    );
    expect(off!.message).toMatch(/max drawdown ours .*: ok/);
    expect(off!.message).toMatch(/switches ours 0, testfol 3, -3 \(\+\/-1\.0\): OUTSIDE/);
    expect(off!.deviation).toBeCloseTo(3, 6);
  });

  it('counts the switches of a strategy that moves between AAA and cash', async () => {
    const n = expectedSwitches();
    expect(n).toBeGreaterThanOrEqual(5);
    const tolerance = Math.max(1, 0.05 * n);
    const stats = (switches: number) => ({ cagr: 0, maxDrawdown: -0.5, switches });
    const at = (switches: number) => ({
      strategy: switcher,
      from: FROM,
      to: TARGET,
      stats: stats(switches),
    });
    const dir = casesDir({
      a_exact: at(n),
      b_edge: at(n + Math.floor(tolerance)),
      c_over: at(n + Math.floor(tolerance) + 1),
      d_under: at(n - Math.floor(tolerance) - 1),
    });
    const switchesOf = (r: { message?: string }) =>
      /switches ours (\d+), testfol (\d+), [^(]+\([^)]+\): (ok|OUTSIDE)/.exec(r.message!)!.slice(1);
    const results = await run(dir);
    expect(results.map(switchesOf)).toEqual([
      [`${n}`, `${n}`, 'ok'],
      [`${n}`, `${n + Math.floor(tolerance)}`, 'ok'],
      [`${n}`, `${n + Math.floor(tolerance) + 1}`, 'OUTSIDE'],
      [`${n}`, `${n - Math.floor(tolerance) - 1}`, 'OUTSIDE'],
    ]);
    // The CAGR and drawdown given here are made up: every case is red for those as well.
    expect(results.every((r) => r.status === 'red')).toBe(true);
  });

  it('a case that cannot run is red and says why; the other cases still run', async () => {
    const e = expected();
    const dir = casesDir({
      a_invalid: validCase(e, { strategy: alwaysIn({ execution: 'next_open' }) }),
      b_empty: undefined,
      c_garbled: '{ "strategy": ',
      d_early: validCase(e, { from: '2024-05-01' }),
      e_unstored: validCase(e, { strategy: alwaysIn({ holding: 'BBB' }) }),
      f_weekend: validCase(e, { to: '2026-01-17' }),
      g_warm_up: validCase(e, { from: DATES[10] }),
      h_fine: validCase(e),
    });
    const results = await run(dir);
    expect(results.map((r) => [r.caseName, r.status])).toEqual([
      ['a_invalid', 'red'],
      ['b_empty', 'red'],
      ['c_garbled', 'red'],
      ['d_early', 'red'],
      ['e_unstored', 'red'],
      ['f_weekend', 'red'],
      ['g_warm_up', 'red'],
      ['h_fine', 'green'],
    ]);
    const message = (name: string) => results.find((r) => r.caseName === name)!.message;
    expect(message('a_invalid')).toMatch(/cannot run: invalid case: .*same_close/);
    expect(message('b_empty')).toMatch(/cannot run: no case\.yaml or case\.json in the folder$/);
    expect(message('c_garbled')).toMatch(/cannot run: case\.json cannot be read \(.*JSON/);
    expect(message('d_early')).toMatch(/stored AAA starts 2024-06-03, after from \(2024-05-01\)/);
    expect(message('e_unstored')).toMatch(/no stored bars for BBB/);
    expect(message('f_weekend')).toMatch(/no decision on 2026-01-17 \(the last is 2026-01-16\)/);
    expect(message('g_warm_up')).toMatch(
      new RegExp(`first decision ${FROM} is after from ${DATES[10]}; warm-up not covered`),
    );
  });

  it('a session in the window without a decision refuses the case, with the date and reason', async () => {
    // docs/parity.md: Saku would hold the safe state there, while testfol errors. A one-day
    // Parkinson volatility has no value on a day whose stored bar has no high (a field the
    // source did not give stays missing), so that session has no decision; its bar is green.
    const base = alwaysIn();
    const strategy = {
      ...base,
      signals: [
        ...base.signals,
        {
          id: 'V',
          type: 'compare',
          left: {
            indicator: 'volatility',
            ticker: 'AAA',
            length: 1,
            method: 'parkinson',
            totalReturn: false,
          },
          op: '>',
          right: { threshold: -1 },
        },
      ],
    };
    const e = expected();
    const dir = casesDir({ c: validCase(e, { strategy }) });
    const own = await seeded();
    const [before] = await run(dir, own);
    expect(before!.status).toBe('green');

    const gap = DATES[DATES.indexOf(FROM) + 40]!;
    await own.update(schema.bars).set({ high: null }).where(eq(schema.bars.date, gap));
    const [r] = await run(dir, own);
    expect(r!.status).toBe('red');
    expect(r!.deviation).toBeUndefined();
    expect(r!.message).toBe(
      `c: cannot run: no decision on 1 session from ${FROM} to ${TARGET} (first ${gap}: a signal has no value that day); Saku would hold the safe state there, while testfol errors`,
    );
  });

  it('a wiped-out curve gives no CAGR or drawdown: red, cannot run', async () => {
    wipe.on = true;
    const [r] = await run(casesDir({ wiped: validCase(expected()) }));
    expect(r!.status).toBe('red');
    expect(r!.message).toBe(
      `wiped: cannot run: no CAGR or drawdown from ${FROM} to ${TARGET} (fewer than two priced points, or the curve is wiped out)`,
    );
  });

  it('a red, ungraded or missing day from the first stored bar refuses the case; yellow days are counted', async () => {
    const e = expected();
    const dir = casesDir({ c: validCase(e) });
    const setStatus = (date: string, status: 'green' | 'yellow' | 'red' | null) =>
      db.update(schema.bars).set({ status }).where(eq(schema.bars.date, date));
    try {
      await setStatus(DATES[100]!, 'yellow');
      await setStatus(DATES[120]!, 'yellow');
      const [yellow] = await run(dir);
      expect(yellow!.status).toBe('green');
      expect(yellow!.message).toMatch(
        new RegExp(`yellow days \\(warm-up days count\\): AAA 2 \\(first ${DATES[100]}\\)$`),
      );

      await setStatus(DATES[130]!, 'red');
      await setStatus(DATES[140]!, null);
      const [red] = await run(dir);
      expect(red!.status).toBe('red');
      expect(red!.message).toMatch(
        new RegExp(
          `cannot run: AAA has 2 red, ungraded or missing days from its first stored bar \\(warm-up days count\\) to ${TARGET} \\(first ${DATES[130]}\\)`,
        ),
      );
      // A warm-up bar (before from) feeds the indicators and band state: it counts too.
      for (const d of [DATES[100], DATES[120], DATES[130], DATES[140]])
        await setStatus(d!, 'green');
      await setStatus(DATES[3]!, 'red');
      const [warmUp] = await run(dir);
      expect(warmUp!.status).toBe('red');
      expect(warmUp!.message).toMatch(
        new RegExp(`cannot run: AAA has 1 red, .* \\(first ${DATES[3]}\\)`),
      );
      expect(DATES[3]! < FROM).toBe(true);
      await setStatus(DATES[3]!, 'yellow');
      const [warmUpYellow] = await run(dir);
      expect(warmUpYellow!.status).toBe('green');
      expect(warmUpYellow!.message).toMatch(/AAA 1 \(first 2024-06-06\)$/);
    } finally {
      for (const d of [DATES[3], DATES[100], DATES[120], DATES[130], DATES[140]]) {
        await setStatus(d!, 'green');
      }
    }

    // A session the sources did not send: no bar in the window.
    const gap = await seeded(DATES[150]);
    const [missing] = await run(dir, gap);
    expect(missing!.message).toMatch(
      new RegExp(`AAA has 1 red, ungraded or missing days .* \\(first ${DATES[150]}\\)`),
    );
  });

  describe('the cash rate', () => {
    // The fixture publishes each date's rate after the next session's close, so at a session's
    // open (when the backtest reads it) the latest known value is two sessions old: the previous
    // session's not yet published is the normal lag (green).
    const leveraged = (stats = STATS) =>
      validCase(stats, {
        strategy: alwaysIn({ holding: 'AAA?L=2&E=0.5&SW=1.1&SP=0.4' }),
        testfolTickers: { 'AAA?L=2&E=0.5&SW=1.1&SP=0.4': 'AAA?L=2&E=0.5&SW=1.1&SP=0.4&FR=CASHX' },
      });
    const fromIndex = DATES.indexOf(FROM);
    /** Deletes the stored cash rates of `n` sessions in a row from DATES[at]. */
    const dropCash = (on: Db, at: number, n: number) =>
      on
        .delete(schema.series)
        .where(
          and(
            eq(schema.series.series, 'CASH'),
            between(schema.series.date, DATES[at]!, DATES[at + n - 1]!),
          ),
        );

    it('is green on the normal publication lag for a case holding cash or leverage', async () => {
      const results = await run(
        casesDir({ a_leveraged: leveraged(), b_switcher: caseOf(switcher) }),
      );
      for (const r of results) {
        expect(r.message).not.toMatch(/cannot run|cash rate/);
      }
    });

    it('a gap of 3 sessions is noted yellow; a gap of 8 refuses the case', async () => {
      const own = await seeded();
      const g = fromIndex + 50;
      await dropCash(own, g, 3);
      const dir = casesDir({ c: leveraged() });
      const [yellow] = await run(dir, own);
      // Read at the open of the session two after each missing one: 2, 3 and 4 business days old.
      expect(yellow!.message).toMatch(
        new RegExp(
          `same_close \\(not achievable\\).*; cash rate 2 to 5 business days behind: 3 days it is read \\(first ${DATES[g + 2]}\\)$`,
        ),
      );

      await dropCash(own, g + 3, 5);
      const [red] = await run(dir, own);
      expect(red!.status).toBe('red');
      // 2 to 9 business days behind from DATES[g + 2]: more than 5 from the fifth missing one on.
      expect(red!.message).toBe(
        `c: cannot run: the cash rate (CASH@rates) is unknown or more than 5 business days behind on 4 days it is read from ${FROM} to ${TARGET} (first ${DATES[g + 6]}: last value ${DATES[g - 1]}, 6 business days behind)`,
      );
    });

    it('a case without cash or leverage ignores the cash rate entirely', async () => {
      const own = await seeded();
      await own.delete(schema.series).where(eq(schema.series.series, 'CASH'));
      const e = expected();
      const [plain] = await run(casesDir({ plain: plainCase(e) }), own);
      expect(plain!.status).toBe('green');
      expect(plain!.message).not.toMatch(/cash/);
      // A cash calendar that does not cover the window does not matter to it either.
      const later = new Sessions({ ...sessions.calendar, validFrom: '2025-01-01' });
      const [still] = await run(casesDir({ plain: plainCase(e) }), own, later);
      expect(still!.status).toBe('green');
    });

    it('a safe state that holds cash makes the case need the cash rate', async () => {
      // docs/parity.md: a case that may hold cash "in an allocation or the safe state" is graded
      // on the cash rate. alwaysIn's allocations hold only AAA; its safe state holds CASH_USD.
      expect(usesCashRate(Strategy.parse(alwaysIn()))).toBe(true);
      expect(usesCashRate(Strategy.parse(alwaysIn({ safe: 'AAA' })))).toBe(false);
      expect(usesCashRate(Strategy.parse(alwaysIn({ safe: 'AAA?L=2' })))).toBe(true);
      const own = await seeded();
      await own.delete(schema.series).where(eq(schema.series.series, 'CASH'));
      const e = expected();
      const results = await run(
        casesDir({ a_safe_cash: validCase(e), b_plain: plainCase(e) }),
        own,
      );
      expect(results.map((r) => [r.caseName, r.status])).toEqual([
        ['a_safe_cash', 'red'],
        ['b_plain', 'green'],
      ]);
      expect(results[0]!.message).toMatch(
        new RegExp(
          `^a_safe_cash: cannot run: the cash rate .* \\(first ${FROM}: no value known\\)$`,
        ),
      );
    });

    it('no stored value refuses a case that needs one (unknown, never 0%)', async () => {
      const own = await seeded();
      await own.delete(schema.series).where(eq(schema.series.series, 'CASH'));
      const [r] = await run(casesDir({ c: leveraged() }), own);
      expect(r!.status).toBe('red');
      expect(r!.message).toMatch(
        new RegExp(`on \\d+ days it is read .* \\(first ${FROM}: no value known\\)$`),
      );
    });

    it('no cash source declared refuses a case that needs it', async () => {
      const own = await seeded(undefined, false);
      const dir = casesDir({
        a_leveraged: leveraged(),
        b_switcher: caseOf(switcher),
        c_plain: plainCase(expected()),
      });
      const results = await run(dir, own);
      expect(results.map((r) => [r.caseName, r.status])).toEqual([
        ['a_leveraged', 'red'],
        ['b_switcher', 'red'],
        ['c_plain', 'green'],
      ]);
      for (const r of results.slice(0, 2)) {
        expect(r.message).toMatch(
          /cannot run: the strategy holds cash or a leveraged ticker, and no series source declares the USD cash rate$/,
        );
      }
    });

    it('a decision day outside the cash calendar is unknown and refuses the case', async () => {
      const later = new Sessions({ ...sessions.calendar, validFrom: '2025-01-01' });
      const [r] = await run(casesDir({ c: leveraged() }), db, later);
      expect(r!.status).toBe('red');
      expect(r!.message).toMatch(
        new RegExp(
          `\\(first ${FROM}: outside the cash calendar t \\(2025-01-01 to 2026-12-31\\)\\)$`,
        ),
      );
    });

    it('a last value before the cash calendar is unknown and named as such', async () => {
      // FROM is inside the calendar; the value read at its open is two sessions older.
      const late = new Sessions({ ...sessions.calendar, validFrom: FROM });
      const [r] = await run(casesDir({ c: leveraged() }), db, late);
      expect(r!.status).toBe('red');
      expect(r!.message).toMatch(
        new RegExp(
          `\\(first ${FROM}: last value ${DATES[fromIndex - 2]} is before the cash calendar t \\(from ${FROM}\\)\\)$`,
        ),
      );
    });

    it('warm-up days before FROM are not graded on the cash rate', async () => {
      // The indicators and bands never read the rate; the backtest reads it from FROM on.
      const own = await seeded();
      await dropCash(own, fromIndex - 15, 10);
      const [r] = await run(casesDir({ c: leveraged() }), own);
      // Compared, not refused (the placeholder stats decide the status, not the cash rate).
      expect(r!.message).not.toMatch(/cannot run|cash rate/);
    });
  });

  it('runJob stores every case in full and fails the checks run on a red one', async () => {
    // Its own database: the rows it stores make past cases (docs/parity.md).
    const db = await seeded();
    const e = expected();
    const good = validCase(e);
    const green = await runJob(db, plugins(), options('checks', casesDir({ good })));
    expect(green.ok).toBe(true);
    const summaries = await db
      .select()
      .from(schema.checkSummaries)
      .where(eq(schema.checkSummaries.runId, green.runId));
    expect(summaries.find((s) => s.checkName === 'testfol_parity')).toMatchObject({
      checked: 1,
      passed: 1,
    });

    const bad = validCase({ ...e, cagr: e.cagr + 0.01 });
    const red = await runJob(db, plugins(), options('checks', casesDir({ good, bad })));
    expect(red.ok).toBe(false);
    expect(red.error).toMatch(/testfol_parity failed: bad: /);
    const stored = await db
      .select()
      .from(schema.checkResults)
      .where(eq(schema.checkResults.runId, red.runId));
    expect(
      stored
        .filter((r) => r.checkName === 'testfol_parity')
        .map((r) => [r.status, r.message!.split(':')[0]]),
    ).toEqual([
      ['red', 'bad'],
      ['green', 'good'],
    ]);
    expect(stored.find((r) => r.status === 'green')!.message).toMatch(
      /good: same_close \(not achievable\), 2024-07-01 to 2026-01-16: CAGR ours .* testfol .*; max drawdown .*; switches/,
    );

    // No cases folder: every past case is missing (red), and the run fails for it.
    const none = await runJob(db, plugins(), options('checks'));
    expect(none.ok).toBe(false);
    expect(none.error).toMatch(/testfol_parity failed: bad: missing: .*no cases folder is set/);
    expect(none.error).toMatch(/testfol_parity failed: good: missing: /);
    // With no past case, no cases folder gives no results and the run is not failed for it.
    const fresh = await runJob(await seeded(), plugins(), options('checks'));
    expect(fresh.ok).toBe(true);
  });

  it('a red case sends one admin alert with subject parity:<case>, labeled not achievable', async () => {
    const own = await seeded();
    const admin = await createUser(own, {
      username: 'alex',
      passwordHash: 'x',
      totpSecretEnc: 'x',
      totpLastStep: 1,
      backupCodeHashes: ['a'],
      isAdmin: true,
    });
    await setSetting(own, 'forward_records_from', '2026-01-02');
    await addChannel(own, admin, { type: 'fake', target: 'ops', admin: true, authSecret: SECRET });
    const { notifier, sent } = fakeNotifier();
    const e = expected();
    const dir = casesDir({ bad: validCase({ ...e, switches: 9 }) });
    const r = await runJob(own, plugins(), options('checks', dir, notifier));
    expect(r.ok).toBe(false);
    const alerts = await own
      .select()
      .from(schema.alertsSent)
      .where(eq(schema.alertsSent.subject, 'parity:bad'));
    expect(alerts).toHaveLength(1);
    const told = sent.filter((m) => m.text.includes('testfol parity case failed (bad)'));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('bad: same_close (not achievable), 2024-07-01 to 2026-01-16:');
    expect(told[0]!.text).toContain('not achievable: it trades at a close that is not yet known');
  });

  it('before the A1 gate a red case reaches the admins only in the failed-run alert', async () => {
    const own = await seeded();
    const admin = await createUser(own, {
      username: 'alex',
      passwordHash: 'x',
      totpSecretEnc: 'x',
      totpLastStep: 1,
      backupCodeHashes: ['a'],
      isAdmin: true,
    });
    await addChannel(own, admin, { type: 'fake', target: 'ops', admin: true, authSecret: SECRET });
    const { notifier, sent } = fakeNotifier();
    const e = expected();
    const dir = casesDir({ bad: validCase({ ...e, switches: 9 }) });
    const r = await runJob(own, plugins(), options('checks', dir, notifier));
    expect(r.ok).toBe(false);
    // No parity (integrity) alert before the gate; the job failure lists the failed case.
    const types = (await own.select().from(schema.alertsSent)).map((a) => a.type);
    expect(types).toEqual(['job_failure']);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/^Saku: the checks run for .* did not finish/);
    expect(sent[0]!.text).toContain('\n- testfol_parity failed: bad: same_close (not achievable)');
  });
});

// docs/parity.md, opening paragraphs and "A case": removed.json, past cases, the cases folder's
// entries and names, and the one case file of a case folder.
describe('parseRemoved', () => {
  const errorsOf = (value: unknown) => {
    const r = parseRemoved(typeof value === 'string' ? value : JSON.stringify(value));
    return 'errors' in r ? r.errors.join('; ') : '';
  };
  const entry = { name: 'alpha', reason: 'exported again as beta', date: '2026-01-10' };

  it('reads a list of name, reason and date', () => {
    expect(parseRemoved(JSON.stringify([entry]))).toEqual({ removals: [entry] });
    expect(parseRemoved('[]')).toEqual({ removals: [] });
  });

  it('refuses anything else, every reason named', () => {
    expect(errorsOf('[{')).toMatch(/^not valid JSON/);
    expect(errorsOf({ alpha: entry })).toMatch(/^must be a list/);
    expect(errorsOf(['alpha'])).toMatch(/entry 1: must be an object/);
    expect(errorsOf([{ reason: 'x', date: '2026-01-10' }])).toMatch(
      /entry 1: name must be a case name/,
    );
    expect(errorsOf([{ ...entry, name: 'al pha' }])).toMatch(/entry 1: name must be a case name/);
    expect(errorsOf([{ ...entry, name: 'a: b' }])).toMatch(/entry 1: name must be a case name/);
    expect(errorsOf([{ ...entry, reason: '  ' }])).toMatch(
      /entry 1: reason must be a non-empty text/,
    );
    expect(errorsOf([{ name: 'alpha', date: '2026-01-10' }])).toMatch(/reason must be/);
    for (const date of ['2026-1-10', '2026-13-01', '2026-02-30', 20260110, undefined]) {
      expect(errorsOf([{ ...entry, date }]), String(date)).toMatch(
        /entry 1: date must be a date written YYYY-MM-DD/,
      );
    }
    expect(errorsOf([entry, { ...entry, reason: 'again' }])).toMatch(
      /entry 2: alpha is listed twice/,
    );
    expect(errorsOf([{ ...entry, note: 'x' }])).toMatch(/entry 1: unknown key "note"/);
    // A duplicate key, which JSON.parse would resolve silently (the last one winning).
    expect(
      errorsOf('[{"name": "alpha", "name": "beta", "reason": "x", "date": "2026-01-10"}]'),
    ).toMatch(/^not valid JSON \(.*[Uu]nique/);
  });
});

describe('the cases folder (docs/parity.md)', () => {
  const REASON = { reason: 'exported again as beta', date: '2026-01-10' };
  /** Adds removed.json (text or value) to a cases folder. */
  const withRemoved = (dir: string, value: unknown) => {
    writeFileSync(
      join(dir, 'removed.json'),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
    return dir;
  };
  const statusOf = (rs: { caseName: string; status: string }[]) =>
    rs.map((r) => [r.caseName, r.status]);
  /** A database whose earlier checks run stored alpha and beta (both green): the past cases. */
  async function withPast(cases: Record<string, unknown>) {
    const own = await seeded();
    const r = await runJob(own, plugins(), options('checks', casesDir(cases)));
    return { own, r };
  }

  it('a past case missing from this run is red; removed.json lists it as removed, never a pass', async () => {
    const e = expected();
    const { own, r: first } = await withPast({ alpha: validCase(e), beta: validCase(e) });
    expect(first.ok).toBe(true);

    const onlyBeta = () => casesDir({ beta: validCase(e) });
    const missing = await runFull(onlyBeta(), own);
    expect(statusOf(missing.results)).toEqual([
      ['alpha', 'red'],
      ['beta', 'green'],
    ]);
    expect(missing.results[0]!.message).toBe(
      'alpha: missing: stored by an earlier run, not in this run (not in the cases folder); restore it, or record its removal with the reason in removed.json',
    );
    expect(missing.removed).toEqual([]);

    const honored = await runFull(withRemoved(onlyBeta(), [{ name: 'alpha', ...REASON }]), own);
    expect(statusOf(honored.results)).toEqual([['beta', 'green']]);
    expect(honored.removed).toEqual([
      { name: 'alpha', reason: 'exported again as beta', date: '2026-01-10' },
    ]);

    // Through runJob: logged, in the summary line, and not counted as checked or passed.
    const lines: string[] = [];
    const log = { info: (m: string) => void lines.push(m), warn() {} };
    const dir = withRemoved(onlyBeta(), [{ name: 'alpha', ...REASON }]);
    const r = await runJob(own, plugins(), { ...options('checks', dir), log });
    expect(r.ok).toBe(true);
    expect(lines).toContain('testfol parity: alpha: removed 2026-01-10: exported again as beta');
    expect(lines).toContain(
      'testfol parity summary: 1 of 1 green; 1 removed (not checked, not a pass)',
    );
    const [summary] = await own
      .select()
      .from(schema.checkSummaries)
      .where(
        and(
          eq(schema.checkSummaries.runId, r.runId),
          eq(schema.checkSummaries.checkName, 'testfol_parity'),
        ),
      );
    expect(summary).toMatchObject({ checked: 1, passed: 1 });
    // No check result for the removal.
    const rows = await own
      .select({ message: schema.checkResults.message })
      .from(schema.checkResults)
      .where(eq(schema.checkResults.runId, r.runId));
    expect(rows.filter((x) => x.message?.startsWith('alpha'))).toEqual([]);

    // The first run that honors it appends one activity log row; later runs log the line again
    // but append nothing, and a new date for the same name is a new removal on record.
    const removals = () =>
      own
        .select({ actor: schema.activityLog.actor, detail: schema.activityLog.detail })
        .from(schema.activityLog)
        .where(eq(schema.activityLog.action, 'parity.case_removed'));
    expect(await removals()).toEqual([
      {
        actor: 'system',
        detail: { name: 'alpha', date: '2026-01-10', reason: 'exported again as beta' },
      },
    ]);
    lines.length = 0;
    const again = await runJob(own, plugins(), { ...options('checks', dir), log });
    expect(again.ok).toBe(true);
    expect(lines).toContain('testfol parity: alpha: removed 2026-01-10: exported again as beta');
    expect(await removals()).toHaveLength(1);
    const redated = withRemoved(onlyBeta(), [
      { name: 'alpha', reason: 'dropped', date: '2026-01-12' },
    ]);
    await runJob(own, plugins(), options('checks', redated));
    expect((await removals()).map((x) => (x.detail as { date: string }).date)).toEqual([
      '2026-01-10',
      '2026-01-12',
    ]);
  });

  it('a removed.json that is a symlink is invalid, never followed, and removes nothing', async () => {
    const e = expected();
    const { own } = await withPast({ alpha: validCase(e), beta: validCase(e) });
    const dir = casesDir({ beta: validCase(e) });
    const target = join(mkdtempSync(join(tmpdir(), 'saku-removed-')), 'removed.json');
    writeFileSync(target, JSON.stringify([{ name: 'alpha', ...REASON }]));
    symlinkSync(target, join(dir, 'removed.json'));
    const r = await runFull(dir, own);
    expect(statusOf(r.results)).toEqual([
      ['removed.json', 'red'],
      ['alpha', 'red'],
      ['beta', 'green'],
    ]);
    expect(r.results[0]!.message).toBe(
      'removed.json is invalid: not a file (a symlink or a folder) (it removes nothing)',
    );
  });

  it('an invalid removed.json is red and removes nothing', async () => {
    const e = expected();
    const { own } = await withPast({ alpha: validCase(e), beta: validCase(e) });
    const dir = withRemoved(casesDir({ beta: validCase(e) }), [
      { name: 'alpha', ...REASON },
      { name: 'gamma', reason: '', date: '2026-01-10' },
    ]);
    const r = await runFull(dir, own);
    expect(statusOf(r.results)).toEqual([
      ['removed.json', 'red'],
      ['alpha', 'red'],
      ['beta', 'green'],
    ]);
    expect(r.results[0]!.message).toBe(
      'removed.json is invalid: entry 2: reason must be a non-empty text (it removes nothing)',
    );
    expect(r.results[1]!.message).toMatch(/^alpha: missing: /);
    expect(r.removed).toEqual([]);
    // Not JSON at all: the same.
    const garbled = await runFull(withRemoved(casesDir({ beta: validCase(e) }), '[{'), own);
    expect(garbled.results[0]!.message).toMatch(/^removed\.json is invalid: not valid JSON/);
    expect(statusOf(garbled.results.slice(1))).toEqual([
      ['alpha', 'red'],
      ['beta', 'green'],
    ]);
  });

  it('a removed case that reappears is red until its entry is deleted', async () => {
    const e = expected();
    const { own } = await withPast({ alpha: validCase(e) });
    const dir = withRemoved(casesDir({ alpha: validCase(e) }), [{ name: 'alpha', ...REASON }]);
    const r = await runFull(dir, own);
    expect(r.results.map((x) => [x.status, x.message])).toEqual([
      ['red', 'alpha: listed in removed.json: delete the entry to run it'],
    ]);
    expect(r.removed).toEqual([]);
    // Names are compared exactly: an entry for Alpha removes nothing of alpha.
    const other = withRemoved(casesDir({ alpha: validCase(e) }), [{ name: 'Alpha', ...REASON }]);
    expect(statusOf((await runFull(other, own)).results)).toEqual([['alpha', 'green']]);
  });

  it('past names come from every stored run, the missing ones included', async () => {
    const e = expected();
    // Run 1 stores alpha; run 2 stores only beta (alpha honored as removed, so not stored);
    // run 3 deletes the removal: alpha is missing again, though the latest run never named it.
    const { own } = await withPast({ alpha: validCase(e) });
    const removedDir = withRemoved(casesDir({ beta: validCase(e) }), [
      { name: 'alpha', ...REASON },
    ]);
    expect((await runJob(own, plugins(), options('checks', removedDir))).ok).toBe(true);
    const latest = await own
      .select({ message: schema.checkResults.message })
      .from(schema.checkResults)
      .where(eq(schema.checkResults.checkName, 'testfol_parity'));
    expect(latest.filter((x) => x.message!.startsWith('alpha: '))).toHaveLength(1);
    const r = await runJob(own, plugins(), options('checks', casesDir({ beta: validCase(e) })));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/testfol_parity failed: alpha: missing: /);
    // Run 4 without the folder: both missing; their missing rows keep them past cases (run 5).
    for (let i = 0; i < 2; i++) {
      const gone = await runFull(join(tmpdir(), 'saku-parity-none'), own);
      expect(statusOf(gone.results)).toEqual([
        ['alpha', 'red'],
        ['beta', 'red'],
      ]);
      expect(gone.results[0]!.message).toMatch(
        /^alpha: missing: stored by an earlier run, not in this run \(the cases folder .*saku-parity-none is missing\)/,
      );
      await runJob(own, plugins(), options('checks'));
    }
  });

  it('a stored prefix that fails the name rule is no past case', async () => {
    const e = expected();
    const dir = withRemoved(casesDir({ 'two words': validCase(e), beta: validCase(e) }), '[{');
    writeFileSync(join(dir, 'gamma'), 'x');
    const { own, r } = await withPast({});
    expect(r.ok).toBe(true);
    const bad = await runJob(own, plugins(), options('checks', dir));
    expect(bad.ok).toBe(false);
    const stored = (
      await own
        .select({ message: schema.checkResults.message })
        .from(schema.checkResults)
        .where(eq(schema.checkResults.checkName, 'testfol_parity'))
    ).map((x) => x.message!);
    expect(stored).toEqual([
      expect.stringMatching(/^removed\.json is invalid: /),
      expect.stringMatching(/^beta: same_close/),
      'not a case folder: gamma (a symlink or not a folder; a case is a folder)',
      'invalid case name: two words (a case folder name holds only A-Z, a-z, 0-9, _ and -)',
    ]);
    // Only beta is a past case now.
    const next = await runFull(casesDir({ beta: validCase(e) }), own);
    expect(statusOf(next.results)).toEqual([['beta', 'green']]);
  });

  it('a missing cases folder with no past case gives no results', async () => {
    const fresh = await seeded();
    expect(await runFull(undefined, fresh)).toEqual({ results: [], removed: [] });
    expect(await runFull(join(tmpdir(), 'saku-parity-none'), fresh)).toEqual({
      results: [],
      removed: [],
    });
  });

  it('entries: a symlink or a non-folder is red, so is an invalid name; dot-names are skipped', async () => {
    const e = expected();
    const dir = casesDir({ real: validCase(e), '.hidden': validCase(e) });
    symlinkSync(join(dir, 'real'), join(dir, 'linked'));
    writeFileSync(join(dir, 'plain'), JSON.stringify(validCase(e)));
    writeFileSync(join(dir, '.DS_Store'), 'x');
    mkdirSync(join(dir, 'my case'));
    mkdirSync(join(dir, 'café'));
    const r = await run(dir);
    expect(r.map((x) => [x.caseName, x.status, x.message])).toEqual([
      [
        'café',
        'red',
        'invalid case name: café (a case folder name holds only A-Z, a-z, 0-9, _ and -)',
      ],
      [
        'linked',
        'red',
        'not a case folder: linked (a symlink or not a folder; a case is a folder)',
      ],
      [
        'my case',
        'red',
        'invalid case name: my case (a case folder name holds only A-Z, a-z, 0-9, _ and -)',
      ],
      ['plain', 'red', 'not a case folder: plain (a symlink or not a folder; a case is a folder)'],
      ['real', 'green', expect.stringMatching(/^real: same_close \(not achievable\)/)],
    ]);
  });

  it('two names equal ignoring letter case are both red', async () => {
    const e = expected();
    const r = await run(casesDir({ Alpha: validCase(e), alpha: validCase(e), beta: validCase(e) }));
    expect(r.map((x) => [x.status, x.message!.split(': ').slice(0, 2).join(': ')])).toEqual([
      ['red', 'Alpha: names equal ignoring letter case (Alpha, alpha)'],
      ['red', 'alpha: names equal ignoring letter case (Alpha, alpha)'],
      ['green', 'beta: same_close (not achievable), 2024-07-01 to 2026-01-16'],
    ]);
  });

  describe('the case file', () => {
    /** A cases folder of one case `c` holding the given files. */
    const folderWith = (files: Record<string, string>) => {
      const dir = casesDir({ c: undefined });
      for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, 'c', f), text);
      return dir;
    };
    const messageOf = async (files: Record<string, string>) =>
      (await run(folderWith(files)))[0]!.message;

    it('a YAML case equals its JSON twin', async () => {
      const e = expected();
      const json = JSON.stringify(validCase(e));
      const yaml = stringify(validCase(e));
      expect(yaml).toMatch(/^strategy:\n/);
      const fromJson = await messageOf({ 'case.json': json });
      const fromYaml = await messageOf({ 'case.yaml': yaml });
      expect(fromJson).toMatch(/^c: same_close \(not achievable\)/);
      expect(fromYaml).toBe(fromJson);
      // The schema's refusals read the same either way.
      const off = { ...validCase(e), strategy: alwaysIn({ execution: 'next_open' }) };
      expect(await messageOf({ 'case.yaml': stringify(off) })).toBe(
        await messageOf({ 'case.json': JSON.stringify(off) }),
      );
    });

    it('a leveraged ticker without E, SW and SP is refused in case.yaml as in case.json', async () => {
      const holding = 'SPY?L=3';
      const c = validCase(expected(), {
        strategy: alwaysIn({ holding }),
        testfolTickers: { [holding]: 'SPY?L=3&FR=CASHX' },
      });
      const fromYaml = await messageOf({ 'case.yaml': stringify(c) });
      expect(fromYaml).toMatch(
        /^c: cannot run: invalid case: .*strategy: SPY\?L=3 must write E, SW and SP as testfol ran them/,
      );
      expect(fromYaml).toBe(await messageOf({ 'case.json': JSON.stringify(c) }));
    });

    it('refuses both files, or any other file named case.*, naming them', async () => {
      const e = expected();
      const json = JSON.stringify(validCase(e));
      const yaml = stringify(validCase(e));
      expect(await messageOf({ 'case.json': json, 'case.yaml': yaml })).toBe(
        'c: cannot run: the folder holds case.json, case.yaml: exactly one case file, case.yaml or case.json, is read (which one counts would be a guess)',
      );
      expect(await messageOf({ 'Case.JSON': json, 'case.yaml': yaml })).toMatch(
        /^c: cannot run: the folder holds Case\.JSON, case\.yaml: exactly one case file/,
      );
      expect(await messageOf({ 'case.yml': yaml })).toMatch(
        /the folder holds case\.yml: exactly one/,
      );
      expect(await messageOf({ 'CASE.json': json })).toMatch(
        /the folder holds CASE\.json: exactly one/,
      );
      // Other files are not case files.
      expect(await messageOf({ 'case.json': json, 'notes.txt': 'x', 'mycase.yaml': yaml })).toMatch(
        /^c: same_close/,
      );
    });

    it('a case.json that is a folder is refused', async () => {
      const dir = casesDir({ c: undefined });
      mkdirSync(join(dir, 'c', 'case.json'));
      expect((await run(dir))[0]!.message).toBe(
        'c: cannot run: case.json is not a file (a symlink or a folder)',
      );
    });

    it('a case.json that is a symlink is refused, not followed', async () => {
      const dir = casesDir({ c: undefined });
      const target = join(mkdtempSync(join(tmpdir(), 'saku-target-')), 'case.json');
      writeFileSync(target, JSON.stringify(validCase(expected())));
      symlinkSync(target, join(dir, 'c', 'case.json'));
      expect((await run(dir))[0]!.message).toBe(
        'c: cannot run: case.json is not a file (a symlink or a folder)',
      );
    });

    it('refuses duplicate keys in either format', async () => {
      const json = JSON.stringify(validCase(expected()));
      const twice = `{"from": "${FROM}", ${json.slice(1)}`;
      expect(await messageOf({ 'case.json': twice })).toMatch(
        /^c: cannot run: case\.json cannot be read \(.*[Uu]nique/,
      );
      const yaml = `from: ${FROM}\n${stringify(validCase(expected()))}`;
      expect(await messageOf({ 'case.yaml': yaml })).toMatch(
        /^c: cannot run: case\.yaml cannot be read \(.*[Uu]nique/,
      );
    });
  });
});

// docs/indicators.md "Returns": cash, financing and leverage accrue on every covered day, so the
// cash rate is graded there too, not only on decision days (review of 2fcf3ab).
describe('the cash rate on covered days between sessions', () => {
  it('a stale rate on a covered day refuses, though no decision day is red', () => {
    const d = sessions.between('2025-03-03', '2025-03-21');
    const gap = d[10]!;
    const bar = (date: string): RawBar => ({
      date,
      open: 100,
      close: 100,
      closeIsSplitAdjusted: false,
      divCash: 0,
      splitFactor: 1,
    });
    // Y (which it may hold) has no bar on the gap day: no session there, a covered day.
    const bars = { X: d.map(bar), Y: d.filter((x) => x !== gap).map(bar) };
    const strategy = Strategy.parse({
      name: 'Gap',
      account: 'taxable',
      execution: 'same_close',
      safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      costs: { slippageBps: 0, feePct: 0 },
      signals: [],
      allocations: [
        {
          name: 'All',
          holdings: [
            { ticker: 'X?L=2', weight: 50 },
            { ticker: 'Y', weight: 50 },
          ],
        },
      ],
    });
    const days: StrategyDay[] = d
      .filter((x) => x !== gap)
      .map((date) => ({
        date,
        signals: {},
        allocation: 'All',
        holdings: strategy.allocations[0]!.holdings,
        ties: [],
      }));
    // The rate of d[0..3] and of d[10] on is published before the next open; nothing between.
    // At the opens: d[9] reads d[3], 5 sessions behind (yellow); the gap day d[10] reads d[3],
    // 6 behind (red); d[11] reads d[10] (green).
    const published = [0, 1, 2, 3, 10, 11, 12, 13].map((i) => ({
      date: d[i]!,
      value: 2,
      knownAt: `${d[i + 1]!}T13:00:00Z`,
    }));
    // And the day before the window, known before d[0]'s open.
    const values = new PointInTime([
      { date: '2025-02-28', value: 2, knownAt: `${d[0]!}T13:00:00Z` },
      ...published,
    ]);
    const graded = cashRateDays(strategy, days, bars);
    expect(graded).toContain(gap);
    const h = cashHealth(graded, values, sessions);
    expect(h.bad.map((b) => b.date)).toEqual([gap]);
    expect(h.bad[0]!.why).toBe(`last value ${d[3]}, 6 business days behind`);
    // Graded on the decision days alone, nothing would be red.
    expect(
      cashHealth(
        days.map((x) => x.date),
        values,
        sessions,
      ).bad,
    ).toEqual([]);
  });
});
