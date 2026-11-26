// Replay of versions stored before an omitted `totalReturn` had a model key of its own (stage-a
// line 23: a later engine change must reproduce recorded signals on unchanged inputs; a difference
// blocks the change unless it is a documented bug fix). Every build up to HEAD a69d185 reads an
// omitted `totalReturn` as the plain price (requirements 05 "Signals", docs/indicators.md
// "Series"), whatever the version's model; a version stored with `model_keys` 0 or 1 must keep
// reading it so (docs/indicators.md "Version freeze", spec 2026-11-26 totalreturn-default).
//
// One strategy, with `totalReturn` left out on every operand but one ensemble member, is stored
// twice: as a build before the freeze stored it (`model_keys` 0, no model: the legacy model) and
// with the key-set-1 model written out (`model_keys` 1). Both rows are read back through
// parseStoredStrategy, as every reader reads a stored row, and replayed on synthetic bars (signal
// tickers with large distributions, so the plain price and total return differ) through the
// backtest path (`evaluate`, `backtest`) and the daily forward decision (`forwardDecision`, day by
// day on each date's prefix of the bars) over a synthetic data-health schedule. The fixture was
// generated once from the code at HEAD a69d185; it is a regression guard, not a golden value. Its
// sha256 is pinned below. Any difference in any recorded field fails, naming the version and the
// first differing date and field (JSON numbers round-trip float64 exactly).
//
// To regenerate (only for a documented bug fix, stage-a line 23; never to make a change pass):
// run it once with its own variable (refused when CI is set),
//   SAKU_REPLAY_OMITTED_LEGACY_WRITE=1 pnpm exec vitest run packages/core/src/strategy/replay-omitted-legacy.test.ts
// It checks each stored row still parses at its `model_keys`, writes the fixture and fails on
// purpose. Then update the pinned sha256, which a review sees, and rerun without the variable.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type Json, canonicalJson } from '../canonical';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import { LEGACY_MODEL } from './engine-model';
import { evaluate } from './engine';
import { type TickerHealth, forwardDecision } from './forward';
import { firstDifference, green, rng, sha256, upTo, walk, weekdays } from './replay-kit';
import { type Strategy, parseStoredStrategy } from './schema';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'replay-omitted-legacy.json',
);
const FIXTURE_SHA256 = '16fc207037705516dc2e428edb1b93eea706d21886b526469c5fb75398f19267';

/**
 * The strategy as stored, without a model: every operand leaves `totalReturn` out but the second
 * ensemble member, which writes `true` (under the plain reading the two members differ; read as
 * total return they would repeat each other, which parse refuses for a draft). No plain
 * price-type operand against a fixed level (C18 refuses it at parse).
 */
const WRITTEN = {
  name: 'Replay omitted',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'Y', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5, feePct: 0.1 },
  signals: [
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
    {
      id: 'calm',
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'SIG', length: 10 },
      op: '<',
      right: { threshold: 25 },
      tolerancePct: 3,
    },
    {
      id: 'votes',
      type: 'ensemble',
      members: [
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5 },
          op: '>',
          right: { threshold: 0 },
          tolerancePct: 0,
        },
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5, totalReturn: true },
          op: '>',
          right: { threshold: 0 },
          tolerancePct: 0,
        },
        {
          left: { indicator: 'ema', ticker: 'SIG', length: 5 },
          op: '>',
          right: { indicator: 'sma', ticker: 'SIG', length: 15 },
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
};

/**
 * The stored rows: `model_keys` 0 without a model (read with the legacy model), and `model_keys`
 * 1 with the key-set-1 model written out as a literal (never read from a constant, so a later
 * model change cannot move this row's inputs).
 */
const VERSIONS: { modelKeys: number; stored: Record<string, unknown> }[] = [
  { modelKeys: 0, stored: WRITTEN },
  {
    modelKeys: 1,
    stored: {
      ...WRITTEN,
      model: {
        bands: 'points',
        synthetic: 'testfol',
        rebalance: 'drift',
        totalReturnBasis: 'first-day',
      },
    },
  },
];

const SESSIONS = 260;
/** The forward decision runs day by day over the last sessions (the record after registration). */
const FORWARD_FROM = 200;
/** A session SIG has no bar on (inside the forward window): no decision that day. */
const SIG_GAP = 240;
/** SIG's 2-for-1 split, inside the forward window. */
const SIG_SPLIT = 245;
/** Z pays a distribution every this many sessions. */
const Z_EVERY = 10;
/** A Z stand-in on a distribution day, and the first later day the plain reading drops it. */
const Z_STAND_IN = 200;
const Z_READ = 209;

function inputs() {
  const dates = weekdays(SESSIONS);
  const next = rng(20261126);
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
  // A Z stand-in on its distribution day Z_STAND_IN, listed until Z_READ: read as the plain price
  // it stops counting once it is outside zup's 5-bar window and zup's state has changed since;
  // read as total return it counts at any age (forward.ts `readsStandIn`).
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
    inputsSha256: sha256(text),
    versions: VERSIONS.map(({ modelKeys, stored }) => ({
      registration: canonicalJson({ strategy: stored } as unknown as Json),
      modelKeys,
      ...outputs(read(stored, modelKeys)),
    })),
  };
}

describe('replay of versions stored with totalReturn left out (model_keys 0 and 1)', () => {
  it('gives identical signals, decisions and equity on unchanged inputs', () => {
    const now = compute();
    const text = `${JSON.stringify(now, null, 1)}\n`;
    // Write mode never passes: it refuses in CI, and elsewhere throws once the fixture is
    // written, so a run with the variable set cannot be taken for a passing replay.
    if (process.env.SAKU_REPLAY_OMITTED_LEGACY_WRITE !== undefined) {
      if (process.env.CI) throw new Error('SAKU_REPLAY_OMITTED_LEGACY_WRITE is refused in CI.');
      // Each stored row parses at its model_keys and keeps what it stores (`totalReturn` still
      // left out): the stored text re-parses to itself apart from the model it reads.
      for (const { modelKeys, stored } of VERSIONS) {
        const { model: _m, ...rest } = read(stored, modelKeys);
        const { model: _s, ...written } = stored;
        expect(rest).toEqual(written);
      }
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, text);
      throw new Error(
        'fixture written; update the pinned sha256 and rerun without SAKU_REPLAY_OMITTED_LEGACY_WRITE',
      );
    }
    expect(existsSync(FIXTURE)).toBe(true);
    const stored = readFileSync(FIXTURE, 'utf8');
    expect(sha256(stored)).toBe(FIXTURE_SHA256);
    const want = JSON.parse(stored) as ReturnType<typeof compute>;

    // Any difference fails, naming the version and the first differing date and field; then the
    // exact text. First, so a changed engine is reported by its first difference.
    expect(firstDifference(want, JSON.parse(text))).toBeUndefined();
    // The guard names the version, date and field of a change.
    const changed = JSON.parse(stored) as typeof want;
    changed.versions[0]!.forward[22]!.decision.reasons = ['SIG:stand_in_lookback@x'];
    expect(firstDifference(want, changed)).toMatch(
      `$.versions[0].forward[22 ${want.versions[0]!.forward[22]!.date}].decision.reasons[0]: `,
    );
    expect(text).toBe(stored);
  });

  // The replay exercises the reading it guards: each row reads its own model, the omitted
  // operands read the plain price (the twin with `false` written gives every output), and the
  // total-return reading would change the record (signals, decisions and the Z stand-in's status).
  it('reads each row under its own model and an omitted totalReturn as the plain price', () => {
    const [legacy, written] = VERSIONS;
    expect(read(legacy!.stored, legacy!.modelKeys).model).toEqual(LEGACY_MODEL);
    expect(read(written!.stored, written!.modelKeys).model).toMatchObject(
      written!.stored.model as object,
    );
    const { dates } = inputs();
    const k = Z_READ - FORWARD_FROM;
    for (const { modelKeys, stored } of VERSIONS) {
      const strategy = read(stored, modelKeys);
      const now = outputs(strategy);
      expect(
        firstDifference(now, outputs(read(writeOut(stored, false), modelKeys))),
      ).toBeUndefined();
      // Set after parse: written as a draft, the second ensemble member would repeat the first,
      // which parse refuses.
      const total = outputs(writeOut(strategy, true));
      expect(firstDifference(now.days, total.days)).toBeDefined();
      expect(firstDifference(now.forward, total.forward)).toBeDefined();
      expect(now.forward[k]!.decision).toMatchObject({ dataStatus: 'green', reasons: [] });
      expect(total.forward[k]!.decision.dataStatus).toBe('yellow');
      expect(total.forward[k]!.decision.reasons).toContain(
        `Z:stand_in_lookback@${dates[Z_STAND_IN]}`,
      );
    }
  });
});
