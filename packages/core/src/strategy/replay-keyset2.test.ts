// Replay of a version registered under key set 2 (stage-a line 23: a later engine change must
// reproduce recorded signals on unchanged inputs; a difference blocks the change unless it is a
// documented bug fix). Key set 2 adds `omittedTotalReturn` (docs/indicators.md "Version freeze",
// spec 2026-11-26 totalreturn-default): an indicator operand that leaves `totalReturn` out reads
// total return under it. The version is stored as registration stores it (the parsed strategy
// with its frozen `model` written out, `model_keys` 2) and read back through parseStoredStrategy,
// as every reader reads a stored row. Its operands mix the readings: price-type pairs within one
// fund with both sides omitted, or both written `false`; percent-unit operands omitted, written
// `true` or `false`, against levels; an ensemble whose first two members differ only by an
// omitted and a written `false` (distinct under key set 2, repeats under the legacy reading).
// The signal tickers pay large distributions, so total return and the plain price differ. On
// synthetic bars it is replayed through the backtest path (`evaluate`, `backtest`) and the daily
// forward decision (`forwardDecision`, day by day on each date's prefix of the bars) over a
// synthetic data-health schedule, with a Z stand-in on a distribution day older than zup's
// window. The fixture was generated once from the totalreturn-default build (chunks C, D and E
// on HEAD f6aa640); it is a regression guard, not a golden value. Its sha256 is pinned below.
// Any difference in any recorded field fails, naming the first differing date and field (JSON
// numbers round-trip float64 exactly). replay-current guards key set 1, replay-omitted-legacy
// key sets 0 and 1 with omitted operands; a later model change adds a new replay, never edits
// this one.
//
// To regenerate (only for a documented bug fix, stage-a line 23; never to make a change pass):
// run it once with its own variable (refused when CI is set),
//   SAKU_REPLAY_KEYSET2_WRITE=1 pnpm exec vitest run packages/core/src/strategy/replay-keyset2.test.ts
// It checks the stored strategy is what registration stores today, writes the fixture and fails
// on purpose. Then update the pinned sha256, which a review sees, and rerun without the variable.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type Json, canonicalJson } from '../canonical';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import { LEGACY_MODEL, REGISTRATION_MODEL } from './engine-model';
import { evaluate } from './engine';
import { type TickerHealth, forwardDecision } from './forward';
import { strategyRefusals } from './refusals';
import { firstDifference, green, rng, sha256, upTo, walk, weekdays } from './replay-kit';
import { Strategy, parseStoredStrategy } from './schema';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'replay-keyset2.json');
const FIXTURE_SHA256 = 'a240e9790d14c0872195c231205d61efeabc121c813d99bb53ffecbe37646a57';

/** The `model_keys` the version was registered with (REGISTRATION_MODEL's in this build). */
const MODEL_KEYS = 2;

/**
 * The stored strategy: registration's parsed output, its model written out (never read from
 * CURRENT_MODEL here, so a later model change cannot move this version's inputs).
 */
const STORED = {
  name: 'Replay key set 2',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'Y', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5, feePct: 0.1 },
  signals: [
    // A price against its own average, both omitted (both read total return).
    {
      id: 'trend',
      type: 'compare',
      left: { indicator: 'price', ticker: 'SIG' },
      op: '>',
      right: { indicator: 'sma', ticker: 'SIG', length: 20 },
      tolerancePct: 1,
    },
    // A second signal ticker, read without an EMA, so a Z stand-in older than the 5-bar window
    // counts only through a distribution (total return) or a state the band still carries
    // (forward.ts `readsStandIn`).
    {
      id: 'zup',
      type: 'compare',
      left: { indicator: 'price', ticker: 'Z' },
      op: '>',
      right: { indicator: 'sma', ticker: 'Z', length: 5 },
      tolerancePct: 1,
    },
    // A percent-unit operand omitted against a level: a points band (22 to 28).
    {
      id: 'calm',
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'SIG', length: 10 },
      op: '<',
      right: { threshold: 25 },
      tolerancePct: 3,
    },
    // A percent-unit operand written `true` against a level: a points band (-7 to -3).
    {
      id: 'deep',
      type: 'compare',
      left: { indicator: 'drawdown', ticker: 'SIG', length: 30, totalReturn: true },
      op: '>',
      right: { threshold: -5 },
      tolerancePct: 2,
    },
    {
      id: 'votes',
      type: 'ensemble',
      members: [
        // Omitted and written `false`: distinct members under key set 2.
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5 },
          op: '>',
          right: { threshold: 0 },
          tolerancePct: 0,
        },
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5, totalReturn: false },
          op: '>',
          right: { threshold: 0 },
          tolerancePct: 0,
        },
        // A price-type pair within one fund, both written `false`.
        {
          left: { indicator: 'ema', ticker: 'SIG', length: 5, totalReturn: false },
          op: '>',
          right: { indicator: 'sma', ticker: 'SIG', length: 15, totalReturn: false },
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
      when: { all: ['deep'], any: ['trend', 'zup'], none: ['wild'] },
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
    omittedTotalReturn: 'total-return',
  },
};

const SESSIONS = 260;
/** The forward decision runs day by day over the last sessions (the record after registration). */
const FORWARD_FROM = 200;
/** A session SIG has no bar on (inside the forward window): no decision that day. */
const SIG_GAP = 240;
/** SIG's 2-for-1 split, inside the forward window. */
const SIG_SPLIT = 245;
/** Z pays a distribution every this many sessions. */
const Z_EVERY = 10;
/** A Z stand-in on a distribution day, and a later day the plain reading drops it. */
const Z_STAND_IN = 200;
const Z_READ = 209;

function inputs() {
  const dates = weekdays(SESSIONS);
  const next = rng(20261130);
  const flat = (v: number) => () => v;
  const none = SESSIONS;
  // SIG: up, down, up again, with calm and wild stretches, and a distribution of 1.5 every 15
  // sessions (about 1.5% of its price), so its total return parts from its plain price.
  const sig = walk({
    dates,
    next,
    start: 100,
    drift: (i) => (i < 80 ? 0.003 : i < 150 ? -0.003 : 0.002),
    vol: (i) => (Math.floor(i / 35) % 2 === 0 ? 0.04 : 0.07),
    dividendEvery: 15,
    dividend: 1.5,
    splitAt: SIG_SPLIT,
    ratio: 2,
  });
  const x = walk({
    dates,
    next,
    start: 50,
    drift: flat(0.001),
    vol: flat(0.03),
    dividendEvery: 30,
    dividend: 0.25,
    splitAt: 120,
    ratio: 3,
  });
  const y = walk({
    dates,
    next,
    start: 80,
    drift: flat(0.0005),
    vol: flat(0.02),
    dividendEvery: 15,
    dividend: 0.25,
    splitAt: none,
    ratio: 1,
  });
  // Z swings up and down every 8 sessions, so its band's state changes now and then; a
  // distribution of 0.6 (about 2%) every 10 sessions.
  const z = walk({
    dates,
    next,
    start: 30,
    drift: (i) => (Math.floor(i / 8) % 2 === 0 ? 0.006 : -0.006),
    vol: flat(0.015),
    dividendEvery: Z_EVERY,
    dividend: 0.6,
    splitAt: none,
    ratio: 1,
  });
  const bars: Record<string, RawBar[]> = {
    SIG: sig.filter((b) => b.date !== dates[SIG_GAP]),
    X: x,
    Y: y,
    Z: z,
  };
  const cashRate = (date: string) => 4 + (Number(date.slice(8, 10)) % 5) * 0.1;
  return { dates, bars, cashRate };
}

/**
 * The data health of each dependency on session `i` of the forward window (requirements 04);
 * unlisted sessions are green.
 */
function healthOn(i: number, dates: string[]): Record<string, TickerHealth> {
  const h: Record<string, TickerHealth> = { SIG: green, X: green, Y: green, Z: green };
  const at = (k: number) => dates[k]!;
  const standIn = (k: number, band = 0.01) => ({ date: at(k), band });
  // A Z stand-in on its distribution day Z_STAND_IN, listed until Z_READ: read as total return
  // (the omitted operands under key set 2) it counts at any age; read as the plain price it stops
  // counting once it is outside zup's 5-bar window and zup's state has changed since (forward.ts
  // `readsStandIn`).
  if (i === Z_STAND_IN) h.Z = { status: 'yellow', reasons: ['stand_in@s'], standIns: [standIn(i)] };
  else if (i > Z_STAND_IN && i <= Z_READ) h.Z = { ...green, standIns: [standIn(Z_STAND_IN)] };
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
    case 221:
    case 225:
      h.SIG = { status: 'yellow', reasons: ['stand_in@s'], standIns: [standIn(i)] };
      break;
    case 222:
      h.SIG = { ...green, standIns: [standIn(221)] };
      break;
    case 230:
      delete h.Y;
      break;
    case SIG_GAP:
      h.SIG = { status: 'red', reasons: ['missing@s'] };
      break;
    case SIG_GAP + 1:
      h.SIG = { ...green, lookback: [{ date: at(SIG_GAP), why: 'missing' }] };
      break;
  }
  return h;
}

/** Each operand that leaves `totalReturn` out gets `value` (a deep copy; the input is kept). */
function writeOut<T>(strategy: T, value: boolean): T {
  const copy = structuredClone(strategy);
  const visit = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (v === null || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if ('indicator' in o && o.totalReturn === undefined) o.totalReturn = value;
    Object.values(o).forEach(visit);
  };
  visit(copy);
  return copy;
}

/** Read as every reader reads a stored row: its stored strategy with the row's model_keys. */
function read(stored: unknown, modelKeys: number): Strategy {
  const parsed = parseStoredStrategy(structuredClone(stored), modelKeys);
  if (!parsed.success) throw new Error(`the stored strategy does not parse: ${parsed.error}`);
  return parsed.data;
}

/** What a version records on the inputs: the backtest path and the forward record. */
function outputs(strategy: Strategy) {
  const { dates, bars, cashRate } = inputs();
  const days = evaluate(strategy, bars);
  const result = backtest({ strategy, days, bars, cashRate });
  const forward = dates.slice(FORWARD_FROM).map((date, k) => {
    const health = healthOn(FORWARD_FROM + k, dates);
    return { date, health, decision: forwardDecision(strategy, date, upTo(bars, date), health) };
  });
  return {
    days,
    points: result.points,
    switches: result.switches,
    costs: result.costs,
    floored: result.floored ?? [],
    forward,
  };
}

function compute() {
  const { dates, bars, cashRate } = inputs();
  const text = canonicalJson({
    bars,
    cashRates: dates.map(cashRate),
    health: dates.slice(FORWARD_FROM).map((_, k) => healthOn(FORWARD_FROM + k, dates)),
  } as unknown as Json);
  return {
    registration: canonicalJson({ strategy: STORED } as unknown as Json),
    modelKeys: MODEL_KEYS,
    inputsSha256: sha256(text),
    ...outputs(read(STORED, MODEL_KEYS)),
  };
}

describe('replay of a version registered under key set 2 (an omitted totalReturn reads total return)', () => {
  it('gives identical signals, decisions and equity on unchanged inputs', () => {
    const now = compute();
    const text = `${JSON.stringify(now, null, 1)}\n`;
    // Write mode never passes: it refuses in CI, and elsewhere throws once the fixture is
    // written, so a run with the variable set cannot be taken for a passing replay.
    if (process.env.SAKU_REPLAY_KEYSET2_WRITE !== undefined) {
      if (process.env.CI) throw new Error('SAKU_REPLAY_KEYSET2_WRITE is refused in CI.');
      // Apart from its model, the stored strategy is what registration stores today (the
      // parsed file, the omitted operands still left out), and it reads as a key-set-2 version.
      const { model: _model, ...written } = STORED;
      const { model: _parsedModel, ...registered } = Strategy.parse(structuredClone(written));
      expect(registered).toEqual(written);
      expect(parseStoredStrategy(structuredClone(STORED), MODEL_KEYS).success).toBe(true);
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, text);
      throw new Error(
        'fixture written; update the pinned sha256 and rerun without SAKU_REPLAY_KEYSET2_WRITE',
      );
    }
    // Registration writes this version's model and key set (moved here from replay-current when
    // registration moved to key set 2).
    expect(REGISTRATION_MODEL, 'registration writes the model this fixture guards').toEqual({
      model: STORED.model,
      modelKeys: MODEL_KEYS,
    });
    expect(existsSync(FIXTURE)).toBe(true);
    const stored = readFileSync(FIXTURE, 'utf8');
    expect(sha256(stored)).toBe(FIXTURE_SHA256);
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

    // The fixture exercises what it records: every allocation, several switches, days without a
    // decision, the safe state, and each forward day computing the backtest's signals on its
    // prefix of the bars (no look-ahead).
    expect(new Set(want.days.map((d) => d.allocation)).size).toBe(3);
    expect(want.switches).toBeGreaterThan(2);
    expect(want.points.some((p) => !p.decided)).toBe(true);
    expect(want.forward.some((f) => f.decision.safeStateApplied)).toBe(true);
    const byDate = new Map(want.days.map((x) => [x.date, x]));
    for (const { date, decision } of want.forward) {
      expect(decision.signals).toEqual(byDate.get(date)?.signals ?? null);
      if (!decision.safeStateApplied) {
        expect(decision.allocation).toBe(byDate.get(date)!.allocation);
      }
    }
  });

  // The replay exercises the reading it guards: the row reads its key-set-2 model, passes strategy
  // check as registration ran it, keeps the omitted operands absent, and reads them as total
  // return (the twin with `true` written gives every output; the plain reading would change the
  // record: signals, decisions and the Z stand-in's status).
  it('reads the row under key set 2 and an omitted totalReturn as total return', () => {
    const strategy = read(STORED, MODEL_KEYS);
    expect(strategy.model).toEqual(STORED.model);
    expect(strategy.model).not.toEqual(LEGACY_MODEL);
    expect(strategyRefusals(strategy)).toEqual([]);
    // Stored as written: the omitted operands stay absent in the text and in the reading.
    const trend = strategy.signals[0]!;
    expect(trend.type === 'compare' && trend.left).toEqual({ indicator: 'price', ticker: 'SIG' });
    expect(JSON.parse(canonicalJson({ strategy: STORED } as unknown as Json))).toEqual({
      strategy: STORED,
    });
    // Under the legacy reading the first two ensemble members would repeat each other: a
    // key-set-1 copy of this row does not read (the reading is what makes them distinct).
    const { omittedTotalReturn: _key, ...set1 } = STORED.model;
    const asSet1 = parseStoredStrategy(structuredClone({ ...STORED, model: set1 }), 1);
    expect(asSet1.success).toBe(false);
    expect(asSet1.error!.issues.map((i) => i.path.join('.'))).toEqual(['signals.4.members.1']);

    const { dates } = inputs();
    const k = Z_READ - FORWARD_FROM;
    const now = outputs(strategy);
    expect(firstDifference(now, outputs(read(writeOut(STORED, true), MODEL_KEYS)))).toBeUndefined();
    // Set after parse: written as a draft, the first ensemble member would repeat the second,
    // which parse refuses.
    const plain = outputs(writeOut(strategy, false));
    expect(firstDifference(now.days, plain.days)).toBeDefined();
    expect(firstDifference(now.forward, plain.forward)).toBeDefined();
    expect(now.forward[k]!.decision.dataStatus).toBe('yellow');
    expect(now.forward[k]!.decision.reasons).toContain(`Z:stand_in_lookback@${dates[Z_STAND_IN]}`);
    expect(plain.forward[k]!.decision).toMatchObject({ dataStatus: 'green', reasons: [] });
  });
});
