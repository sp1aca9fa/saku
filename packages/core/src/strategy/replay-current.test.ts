// Replay of a version registered under the current engine model (stage-a line 23: a later engine
// change must reproduce recorded signals on unchanged inputs; a difference blocks the change
// unless it is a documented bug fix). The version is stored as registration stores it (the parsed
// strategy with its frozen `model` written out, `model_keys` 1) and read back through
// parseStoredStrategy, as every reader reads a stored row. On synthetic bars it is replayed
// through the backtest path (`evaluate`, `backtest`) and through the daily forward decision
// (`forwardDecision`, day by day on each date's prefix of the bars) over a synthetic data-health
// schedule (requirements 04: yellow, red, red in the lookback, a missing dependency, stand-ins the
// decision-margin test keeps or turns red). The fixture was generated once from the code at HEAD
// 70f923a; it is a regression guard, not a golden value. Its sha256 is pinned below. Any
// difference in any recorded field fails, naming the first differing date and field (JSON numbers
// round-trip float64 exactly).
//
// To regenerate (only for a documented bug fix, stage-a line 23; never to make a change pass):
// run it once with its own variable (refused when CI is set; the legacy replay has another),
//   SAKU_REPLAY_CURRENT_WRITE=1 pnpm exec vitest run packages/core/src/strategy/replay-current.test.ts
// It checks the stored strategy is what registration stores today, writes the fixture and fails
// on purpose. Then update the pinned sha256, which a review sees, and rerun without the variable.
//
// When registration's model changes (a new key or value), this replay fails on purpose: it still
// guards the versions registered under its model, so keep it unchanged and add a new replay
// fixture for the new model.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type Json, canonicalJson } from '../canonical';
import type { RawBar, TradingDate } from '../domain';
import { backtest } from './backtest';
import { LEGACY_MODEL, REGISTRATION_MODEL } from './engine-model';
import { evaluate } from './engine';
import { type TickerHealth, forwardDecision } from './forward';
import { Strategy, parseStoredStrategy } from './schema';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'replay-current.json');
const FIXTURE_SHA256 = '1e5a54ae185e85b1a6e1079f0262df758ae8df9481f3ec8bb8dfb808354171fa';

/** The `model_keys` the version was registered with (REGISTRATION_MODEL's at HEAD 70f923a). */
const MODEL_KEYS = 1;

/**
 * The stored strategy: registration's parsed output, its model written out (never read from
 * CURRENT_MODEL here, so a later model change cannot move this version's inputs).
 */
const STORED = {
  name: 'Replay current',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'Y', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5, feePct: 0.1 },
  signals: [
    // A price against its average: a relative band under either model.
    {
      id: 'trend',
      type: 'compare',
      left: { indicator: 'price', ticker: 'SIG', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'SIG', length: 20, totalReturn: true },
      tolerancePct: 1,
    },
    // A second signal ticker, read without an EMA. SIG's EMA reads every bar, so a SIG stand-in
    // counts at any age; a Z stand-in older than the 5-bar window counts only through a
    // distribution (total return) or a state the band still carries (forward.ts `readsStandIn`).
    {
      id: 'zup',
      type: 'compare',
      left: { indicator: 'price', ticker: 'Z', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'Z', length: 5, totalReturn: true },
      tolerancePct: 1,
    },
    // A percent-unit indicator against a level: a points band (22 to 28) under `bands: points`.
    {
      id: 'calm',
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'SIG', length: 10, totalReturn: true },
      op: '<',
      right: { threshold: 25 },
      tolerancePct: 3,
    },
    {
      id: 'votes',
      type: 'ensemble',
      members: [
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5, totalReturn: true },
          op: '>',
          right: { threshold: 0 },
          // No band: a return of exactly 0 is a near-tie against the bound 0 (requirements 06).
          tolerancePct: 0,
        },
        {
          left: { indicator: 'ema', ticker: 'SIG', length: 5, totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'SIG', length: 15, totalReturn: true },
          tolerancePct: 0.5,
        },
      ],
      threshold: 0.5,
    },
    { id: 'go', type: 'and', of: ['trend', 'calm'] },
    { id: 'wild', type: 'not', of: 'calm' },
  ],
  allocations: [
    {
      name: 'Levered',
      when: { all: ['go', 'votes'] },
      holdings: [
        { ticker: 'X?L=2', weight: 60 },
        { ticker: 'Y', weight: 40 },
      ],
    },
    {
      name: 'Half',
      when: { any: ['trend', 'zup'], none: ['wild'] },
      holdings: [
        { ticker: 'Y', weight: 50 },
        { ticker: 'CASH_USD', weight: 50 },
      ],
    },
    { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
  model: {
    bands: 'points',
    synthetic: 'testfol',
    rebalance: 'drift',
    totalReturnBasis: 'first-day',
  },
};

const SESSIONS = 260;
/** The forward decision runs day by day over the last sessions (the record after registration). */
const FORWARD_FROM = 200;
/** A session SIG has no bar on (inside the forward window): no decision that day. */
const SIG_GAP = 240;
/** SIG's 2-for-1 split, inside the forward window. */
const SIG_SPLIT = 245;
/** SIG's close repeats the one 5 sessions before (no distribution between): a 5-day return of 0. */
const SIG_TIE = 238;
/** X loses 55% in a session while the 2x holding is held: the testfol floor at -100%. */
const X_CRASH = 158;

/** Weekdays from 2025-01-02 (no holidays: synthetic). */
function weekdays(n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(2025, 0, 2));
  while (out.length < n) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** mulberry32: a fixed seed, so the data is the same on every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cents = (v: number) => Math.round(v * 100) / 100;

/**
 * A random walk with a drift and a daily range per session, a dividend every `dividendEvery`
 * sessions and one `ratio`-for-1 split at session `splitAt` (every later price divided by it).
 */
function walk(
  dates: string[],
  next: () => number,
  start: number,
  drift: (i: number) => number,
  vol: (i: number) => number,
  dividendEvery: number,
  splitAt: number,
  ratio: number,
): RawBar[] {
  let close = start;
  return dates.map((date, i): RawBar => {
    const prev = close;
    close = cents(prev * (1 + drift(i) + vol(i) * (next() - 0.5)));
    const open = cents((prev + close) / 2);
    const k = i >= splitAt ? ratio : 1;
    return {
      date,
      open: cents(open / k),
      high: cents(Math.max(open, close) / k + 0.5),
      low: cents(Math.min(open, close) / k - 0.5),
      close: cents(close / k),
      closeIsSplitAdjusted: false,
      volume: 1000,
      divCash: i > 0 && i % dividendEvery === 0 ? 0.25 : 0,
      splitFactor: i === splitAt ? ratio : 1,
    };
  });
}

function currentInputs() {
  const dates = weekdays(SESSIONS);
  const next = rng(20251126);
  const flat = (v: number) => () => v;
  // SIG: up, down, up again, with calm and wild stretches (annualized close-to-close volatility
  // about 18% at 0.04, 32% at 0.07), so the trend and the points band both switch.
  const sigDrift = (i: number) => (i < 80 ? 0.003 : i < 150 ? -0.003 : 0.002);
  const sigVol = (i: number) => (Math.floor(i / 35) % 2 === 0 ? 0.04 : 0.07);
  const sig = walk(dates, next, 100, sigDrift, sigVol, 21, SIG_SPLIT, 2);
  const x = walk(dates, next, 50, flat(0.001), flat(0.03), 30, 120, 3);
  const y = walk(dates, next, 80, flat(0.0005), flat(0.02), 15, SESSIONS, 1);
  // Z swings up and down every 8 sessions, so its band's state changes now and then.
  const zDrift = (i: number) => (Math.floor(i / 8) % 2 === 0 ? 0.006 : -0.006);
  const z = walk(dates, next, 30, zDrift, flat(0.015), 10, SESSIONS, 1);
  const tie = sig[SIG_TIE]!;
  const close = sig[SIG_TIE - 5]!.close;
  sig[SIG_TIE] = {
    ...tie,
    close,
    high: cents(Math.max(tie.open!, close) + 0.5),
    low: cents(Math.min(tie.open!, close) - 0.5),
  };
  const crashed = x.map((b, i) =>
    i < X_CRASH
      ? b
      : {
          ...b,
          open: cents(b.open! * 0.45),
          high: cents(b.high! * 0.45),
          low: cents(b.low! * 0.45),
          close: cents(b.close * 0.45),
        },
  );
  const bars: Record<string, RawBar[]> = {
    SIG: sig.filter((b) => b.date !== dates[SIG_GAP]),
    X: crashed,
    Y: y,
    Z: z,
  };
  const cashRate = (date: string) => 4 + (Number(date.slice(8, 10)) % 5) * 0.1;
  return { dates, bars, cashRate };
}

const green: TickerHealth = { status: 'green', reasons: [] };

/**
 * The data health of each dependency on session `i` of the forward window (requirements 04);
 * unlisted sessions are green. The days were picked once on these bars (HEAD 70f923a), for what
 * each exercises:
 * - 205: SIG yellow (single source): the normal decision with its reason.
 * - 207: X red (only held, no signal reads it): the safe state.
 * - 210: SIG red; 211 and 212 list it in their re-check window (red in the lookback).
 * - 215: the previous session is ungraded in SIG's re-check window (red).
 * - 221: SIG's close is a stand-in (1% band) the decision-margin test keeps (yellow); 222 lists it
 *   unresolved, read by the EMA (every bar; `stand_in_lookback`, yellow); resolved from 223.
 * - 225: SIG's close is a stand-in (1% band) the margin test turns red (a signal can flip).
 * - 228: X's close is a stand-in: only held, so no margin test (yellow).
 * - 230: no health for Y (a missing dependency counts as red, `no_data`).
 * - 232: Z lists an unresolved stand-in of 221 (0.1% band), 11 bars old, outside zup's 5-bar
 *   window: zup's state has not changed since, so the band may still carry it (counted, yellow).
 * - 235: X has a red day in its re-check window: only held, so the normal decision.
 * - 240: SIG has no bar (graded red): no decision; 241 lists it (`missing`) in the lookback.
 * - 242: Z lists a stand-in of 230, a session with a distribution: it moves every later level of
 *   the total-return index, so it counts at any age (yellow; zup's state changed on 235, so no
 *   state carries it).
 * - 243: Z lists a stand-in of 231 (no distribution; zup's state changed on 241, after the last
 *   bar that read it): not counted, green.
 * - 245: SIG's split (green): the decision reads through it.
 * - 246 to 250: SIG's close is a stand-in each day, the earlier ones still unresolved; on 250 that
 *   is 5, more than the margin test evaluates (MAX_MARGIN_STAND_INS): red.
 */
function healthOn(i: number, dates: string[]): Record<string, TickerHealth> {
  const h: Record<string, TickerHealth> = { SIG: green, X: green, Y: green, Z: green };
  const at = (k: number) => dates[k]!;
  const standIn = (k: number, band = 0.01) => ({ date: at(k), band });
  switch (i) {
    case 205:
      h.SIG = { status: 'yellow', reasons: ['single_source'] };
      break;
    case 207:
      h.X = { status: 'red', reasons: ['B.close_match@s'] };
      break;
    case 210:
      h.SIG = { status: 'red', reasons: ['B.close_match@s'] };
      break;
    case 211:
    case 212:
      h.SIG = { ...green, lookback: [{ date: at(210), why: 'red' }] };
      break;
    case 215:
      h.SIG = { ...green, lookback: [{ date: at(214), why: 'ungraded' }] };
      break;
    case 221:
    case 225:
      h.SIG = { status: 'yellow', reasons: ['stand_in@s'], standIns: [standIn(i)] };
      break;
    case 222:
      h.SIG = { ...green, standIns: [standIn(221)] };
      break;
    case 228:
      h.X = { status: 'yellow', reasons: ['stand_in@s'], standIns: [standIn(228)] };
      break;
    case 230:
      delete h.Y;
      break;
    case 235:
      h.X = { ...green, lookback: [{ date: at(234), why: 'red' }] };
      break;
    case SIG_GAP:
      h.SIG = { status: 'red', reasons: ['missing@s'] };
      break;
    case SIG_GAP + 1:
      h.SIG = { ...green, lookback: [{ date: at(SIG_GAP), why: 'missing' }] };
      break;
    case 232:
      h.Z = { ...green, standIns: [standIn(221, 0.001)] };
      break;
    case 242:
      h.Z = { ...green, standIns: [standIn(230, 0.001)] };
      break;
    case 243:
      h.Z = { ...green, standIns: [standIn(231, 0.001)] };
      break;
    case 246:
    case 247:
    case 248:
    case 249:
    case 250: {
      const unresolved = Array.from({ length: i - 245 }, (_, k) => standIn(246 + k, 0.001));
      h.SIG = { status: 'yellow', reasons: ['stand_in@s'], standIns: unresolved };
      break;
    }
  }
  return h;
}

function compute() {
  // Read as every reader reads a stored row: its stored strategy with the row's model_keys.
  const parsed = parseStoredStrategy(structuredClone(STORED), MODEL_KEYS);
  if (!parsed.success) throw new Error(`the stored strategy does not parse: ${parsed.error}`);
  const strategy = parsed.data;
  const { dates, bars, cashRate } = currentInputs();
  const days = evaluate(strategy, bars);
  const result = backtest({ strategy, days, bars, cashRate });
  // Each forward date sees only its prefix of the bars (dated on or before it), as the job reads.
  const upTo = (date: TradingDate) =>
    Object.fromEntries(Object.entries(bars).map(([t, l]) => [t, l.filter((b) => b.date <= date)]));
  const forward = dates.slice(FORWARD_FROM).map((date, k) => {
    const health = healthOn(FORWARD_FROM + k, dates);
    return { date, health, decision: forwardDecision(strategy, date, upTo(date), health) };
  });
  const inputs = canonicalJson({
    bars,
    cashRates: dates.map(cashRate),
    health: forward.map((f) => f.health),
  } as unknown as Json);
  return {
    registration: canonicalJson({ strategy: STORED }),
    modelKeys: MODEL_KEYS,
    inputsSha256: createHash('sha256').update(inputs, 'utf8').digest('hex'),
    days,
    points: result.points,
    switches: result.switches,
    costs: result.costs,
    floored: result.floored ?? [],
    forward,
  };
}

const shown = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'undefined';
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
};

/**
 * The first field where `got` differs from `want` (depth first, in the fixture's order), with
 * the date of every array element on its path that has one; undefined when equal. Numbers are
 * compared exactly (`Object.is`).
 */
function firstDifference(want: unknown, got: unknown, path = '$'): string | undefined {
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

describe('replay of a version registered under the current model', () => {
  it('gives identical signals, decisions and equity on unchanged inputs', () => {
    const now = compute();
    const text = `${JSON.stringify(now, null, 1)}\n`;
    // Write mode never passes: it refuses in CI, and elsewhere throws once the fixture is
    // written, so a run with the variable set cannot be taken for a passing replay.
    if (process.env.SAKU_REPLAY_CURRENT_WRITE !== undefined) {
      if (process.env.CI) throw new Error('SAKU_REPLAY_CURRENT_WRITE is refused in CI.');
      // The stored strategy is what registration stores today: the parsed file with the model
      // and key-set number it freezes.
      const { model: _model, ...written } = STORED;
      expect(Strategy.parse(structuredClone(written))).toEqual(STORED);
      expect(REGISTRATION_MODEL).toEqual({ model: STORED.model, modelKeys: MODEL_KEYS });
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, text);
      throw new Error(
        'fixture written; update the pinned sha256 and rerun without SAKU_REPLAY_CURRENT_WRITE',
      );
    }
    expect(existsSync(FIXTURE)).toBe(true);
    const stored = readFileSync(FIXTURE, 'utf8');
    expect(createHash('sha256').update(stored, 'utf8').digest('hex')).toBe(FIXTURE_SHA256);
    const want = JSON.parse(stored) as ReturnType<typeof compute>;

    // Any difference fails, naming the first differing date and field; then the exact text.
    // First, so a changed engine is reported by its first difference.
    expect(firstDifference(want, JSON.parse(text))).toBeUndefined();
    // The guard names the date and field of a change (one recorded reason, one equity value).
    const changed = JSON.parse(stored) as typeof want;
    changed.forward[22]!.decision.reasons = ['SIG:stand_in_lookback@x'];
    expect(firstDifference(want, changed)).toMatch(
      new RegExp(`^\\$\\.forward\\[22 ${want.forward[22]!.date}\\]\\.decision\\.reasons\\[0\\]: `),
    );
    const moved = JSON.parse(stored) as typeof want;
    moved.points[5]!.equity = moved.points[5]!.equity! * (1 + Number.EPSILON);
    expect(firstDifference(want, moved)).toMatch(`$.points[5 ${want.points[5]!.date}].equity`);
    expect(text).toBe(stored);

    // Registration still freezes this replay's model. When it fails, registration's model has
    // changed: keep this replay and its fixture unchanged (they guard the versions registered
    // under this model) and add a new replay fixture for the new model.
    expect(
      REGISTRATION_MODEL,
      "registration's model changed: keep replay-current.json unchanged (it guards versions " +
        'registered under its model) and add a new replay fixture for the new model',
    ).toEqual({ model: STORED.model, modelKeys: MODEL_KEYS });

    // A sanity check that the fixture exercises what it guards.
    expect(parseStoredStrategy(STORED, MODEL_KEYS).data?.model).toEqual(STORED.model);
    expect(
      want.days.find((x) => x.date === want.forward[SIG_TIE - FORWARD_FROM]!.date)?.ties,
    ).toEqual(['votes#0']);
    expect(want.floored.map((f) => f.ticker)).toEqual(['X?L=2']);
    expect(STORED.model).not.toEqual(LEGACY_MODEL);
    expect(new Set(want.days.map((d) => d.allocation)).size).toBe(3);
    expect(want.switches).toBeGreaterThan(2);
    expect(want.points.some((p) => !p.decided)).toBe(true);
    const fwd = new Map(want.forward.map((f, k) => [FORWARD_FROM + k, f.decision]));
    const d = (i: number) => fwd.get(i)!;
    expect(new Set(want.forward.map((f) => f.decision.allocation))).toEqual(
      new Set(['Cash', 'Levered', 'Safe state']),
    );
    expect(d(205)).toMatchObject({ dataStatus: 'yellow', reasons: ['SIG:single_source'] });
    expect(d(207)).toMatchObject({ safeStateApplied: true, holdings: STORED.safeState.holdings });
    expect(d(210)).toMatchObject({ safeStateApplied: true, reasons: ['SIG:B.close_match@s'] });
    for (const i of [211, 212]) {
      expect(d(i).reasons).toEqual([`SIG:lookback_red@${want.forward[10]!.date}`]);
    }
    expect(d(215)).toMatchObject({ safeStateApplied: true });
    expect(d(221)).toMatchObject({ dataStatus: 'yellow', safeStateApplied: false });
    expect(d(222).reasons).toEqual([`SIG:stand_in_lookback@${want.forward[21]!.date}`]);
    expect(d(225)).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(d(225).reasons).toContain('SIG:decision_margin');
    expect(d(228)).toMatchObject({ dataStatus: 'yellow', reasons: ['X:stand_in@s'] });
    expect(d(230)).toMatchObject({ safeStateApplied: true, reasons: ['Y:no_data'] });
    expect(d(235)).toMatchObject({ dataStatus: 'green', safeStateApplied: false });
    expect(d(SIG_GAP)).toMatchObject({ safeStateApplied: true, signals: null });
    expect(d(SIG_GAP + 1)).toMatchObject({ safeStateApplied: true });
    const on = (i: number) => want.forward[i - FORWARD_FROM]!.date;
    expect(d(SIG_TIE).ties).toEqual(['votes#0']);
    expect(d(232)).toMatchObject({
      dataStatus: 'yellow',
      reasons: [`Z:stand_in_lookback@${on(221)}`],
    });
    expect(d(242)).toMatchObject({
      dataStatus: 'yellow',
      reasons: [`Z:stand_in_lookback@${on(230)}`],
    });
    expect(d(243)).toMatchObject({ dataStatus: 'green', reasons: [] });
    expect(d(SIG_SPLIT)).toMatchObject({ dataStatus: 'green', safeStateApplied: false });
    expect(d(250)).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(d(250).reasons).toContain('SIG:decision_margin');

    // Each forward day, on its prefix of the bars, computes the backtest's signals (no look-ahead).
    const byDate = new Map(want.days.map((x) => [x.date, x]));
    for (const { date, decision } of want.forward) {
      expect(decision.signals).toEqual(byDate.get(date)?.signals ?? null);
      if (!decision.safeStateApplied) {
        expect(decision.allocation).toBe(byDate.get(date)!.allocation);
      }
    }
  });

  it('is sensitive to the frozen model: the legacy one would change its days and equity', () => {
    const strategy = parseStoredStrategy(structuredClone(STORED), MODEL_KEYS).data!;
    const legacy = { ...strategy, model: LEGACY_MODEL };
    const { bars, cashRate } = currentInputs();
    const days = evaluate(strategy, bars);
    const old = evaluate(legacy, bars);
    // Points bands: the volatility band (22 to 28 points, not 25 +- 0.75) moves `calm`.
    expect(old.map((x) => x.signals.calm)).not.toEqual(days.map((x) => x.signals.calm));
    // The price comparison keeps its relative band under both.
    expect(old.map((x) => x.signals.trend)).toEqual(days.map((x) => x.signals.trend));
    // testfol financing on the 2x holding: the same days give other equity.
    const equity = (s: typeof strategy) =>
      backtest({ strategy: s, days, bars, cashRate }).points.map((p) => p.equity);
    expect(equity(legacy)).not.toEqual(equity(strategy));
  });
});
