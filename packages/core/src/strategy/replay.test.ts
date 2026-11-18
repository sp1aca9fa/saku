// Replay of a version stored before the version freeze (docs/indicators.md "Version freeze": a
// version with no `model` and `model_keys` 0 is read as LEGACY, with no migration). The fixture
// was generated once from the code before the freeze was built (HEAD 09a2e36), on synthetic
// data; its sha256 is pinned below. Any difference in a decision, a signal, a tie or an equity
// value on these unchanged inputs fails (JSON numbers round-trip float64 exactly).
//
// To regenerate (only for a deliberate change that must reach stored versions, which the freeze
// forbids): run it once with SAKU_REPLAY_WRITE=1 (refused when CI is set); it writes the fixture
// and fails on purpose. Then update the pinned sha256, which a review sees, and rerun without
// the variable.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../canonical';
import type { RawBar } from '../domain';
import { backtest } from './backtest';
import { evaluate } from './engine';
import { CURRENT_MODEL, LEGACY_MODEL } from './engine-model';
import { parseStoredStrategy } from './schema';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'replay-legacy.json');
const FIXTURE_SHA256 = '28ab4bc1a229c4955a77d5d5337e45a24c5e5bd595a642c5b724ff97472332bb';

/** A legacy stored strategy: the parsed output as registration stored it, with no `model`. */
export const LEGACY_STORED = {
  name: 'Replay',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 5, feePct: 0.1 },
  signals: [
    {
      id: 'trend',
      type: 'compare',
      left: { indicator: 'price', ticker: 'SIG', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'SIG', length: 10, totalReturn: true },
      tolerancePct: 1,
    },
    {
      id: 'calm',
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'SIG', length: 10, totalReturn: true },
      op: '<',
      right: { threshold: 30 },
      tolerancePct: 2,
    },
    {
      id: 'votes',
      type: 'ensemble',
      members: [
        {
          left: { indicator: 'return', ticker: 'SIG', length: 5, totalReturn: true },
          op: '>',
          right: { threshold: 0 },
          tolerancePct: 0,
        },
        {
          left: { indicator: 'ema', ticker: 'SIG', length: 5, totalReturn: true },
          op: '>',
          right: { indicator: 'sma', ticker: 'SIG', length: 15, totalReturn: true },
          tolerancePct: 0.5,
        },
      ],
      threshold: 1,
    },
    { id: 'go', type: 'and', of: ['trend', 'calm'] },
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
      when: { any: ['trend'] },
      holdings: [
        { ticker: 'Y', weight: 50 },
        { ticker: 'CASH_USD', weight: 50 },
      ],
    },
    { name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  ],
};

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

export function replayInputs() {
  const dates = weekdays(90);
  const next = rng(20251118);
  const walk = (start: number, drift: number, vol: number, dividendEvery: number) => {
    let close = start;
    return dates.map((date, i): RawBar => {
      const prev = close;
      close = Math.round(prev * (1 + drift + vol * (next() - 0.5)) * 100) / 100;
      const open = Math.round(((prev + close) / 2) * 100) / 100;
      return {
        date,
        open,
        high: Math.max(open, close) + 0.5,
        low: Math.min(open, close) - 0.5,
        close,
        closeIsSplitAdjusted: false,
        volume: 1000,
        divCash: i > 0 && i % dividendEvery === 0 ? 0.25 : 0,
        // One split on X (2-for-1) mid-history.
        splitFactor: 1,
      };
    });
  };
  // SIG trends up then down, so the signals switch; X and Y are held.
  const sig = walk(100, 0, 0.04, 21).map((b, i) => {
    const bend = i < 45 ? 1 + i * 0.004 : 1 + (90 - i) * 0.004;
    const s = (v: number | undefined) => (v === undefined ? v : Math.round(v * bend * 100) / 100);
    return {
      ...b,
      open: s(b.open),
      high: s(b.high)! + 0.5,
      low: s(b.low)! - 0.5,
      close: s(b.close)!,
    };
  });
  // SIG misses one day: a session without a decision (the safe state).
  const sigBars = sig.filter((b) => b.date !== dates[60]);
  const x = walk(50, 0.001, 0.03, 30).map((b, i) =>
    i === 40
      ? {
          ...b,
          close: b.close / 2,
          open: b.open! / 2,
          high: b.high! / 2,
          low: b.low! / 2,
          splitFactor: 2,
        }
      : i > 40
        ? { ...b, close: b.close / 2, open: b.open! / 2, high: b.high! / 2, low: b.low! / 2 }
        : b,
  );
  const y = walk(80, 0.0005, 0.02, 15);
  const cashRate = (date: string) => 4 + (Number(date.slice(8, 10)) % 5) * 0.1;
  return { dates, bars: { SIG: sigBars, X: x, Y: y } as Record<string, RawBar[]>, cashRate };
}

function compute() {
  // Read as every reader reads a stored row: its stored strategy with the row's model_keys (0).
  const strategy = parseStoredStrategy(structuredClone(LEGACY_STORED), 0).data!;
  const { bars, cashRate } = replayInputs();
  const days = evaluate(strategy, bars);
  const result = backtest({ strategy, days, bars, cashRate });
  return {
    registration: canonicalJson({ strategy: LEGACY_STORED }),
    days,
    points: result.points,
    switches: result.switches,
    costs: result.costs,
  };
}

describe('replay of a version stored without a model (version freeze)', () => {
  it('gives bit-identical decisions and equity on unchanged inputs', () => {
    const text = `${JSON.stringify(compute(), null, 1)}\n`;
    // Write mode never passes: it refuses in CI, and elsewhere throws once the fixture is
    // written, so a run with the variable set cannot be taken for a passing replay.
    if (process.env.SAKU_REPLAY_WRITE !== undefined) {
      if (process.env.CI) throw new Error('SAKU_REPLAY_WRITE is refused in CI.');
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, text);
      throw new Error(
        'fixture written; update the pinned sha256 and rerun without SAKU_REPLAY_WRITE',
      );
    }
    expect(existsSync(FIXTURE)).toBe(true);
    const stored = readFileSync(FIXTURE, 'utf8');
    expect(createHash('sha256').update(stored, 'utf8').digest('hex')).toBe(FIXTURE_SHA256);
    const want = JSON.parse(stored) as ReturnType<typeof compute>;
    // A sanity check that the fixture exercises what the model keys govern.
    expect(new Set(want.days.map((d) => d.allocation)).size).toBe(3);
    expect(want.days.some((d) => d.ties.length > 0) || want.switches > 2).toBe(true);
    expect(want.points.some((p) => !p.decided)).toBe(true);
    expect(JSON.parse(text)).toEqual(want);
    expect(text).toBe(stored);
  });
});

// Beside the replay (its fixture and pinned sha256 untouched): a version stored the same way
// whose percent band sits where the data moves (`calm` at volatility < 22 with t 2: relative
// 22 +- 0.44 under LEGACY, 20 to 24 points under CURRENT) has other signals and allocations under
// the current model, so reading a stored version under the current model would show here. (At
// the replay's own level 30 the volatility stays far below both bands, so the two agree.)
describe('a stored version under the current model', () => {
  it('reads LEGACY, and the current model would change its days', () => {
    const written = structuredClone(LEGACY_STORED);
    const calm = written.signals[1]!;
    if (calm.type !== 'compare' || !calm.right || !('threshold' in calm.right)) {
      throw new Error('the replay strategy changed: calm is no longer a level comparison');
    }
    calm.right.threshold = 22;
    const strategy = parseStoredStrategy(written, 0).data!;
    expect(strategy.model).toEqual(LEGACY_MODEL);
    expect(CURRENT_MODEL.bands).not.toBe(LEGACY_MODEL.bands);
    const { bars } = replayInputs();
    const legacy = evaluate(strategy, bars);
    const current = evaluate({ ...strategy, model: CURRENT_MODEL }, bars);
    expect(current.map((d) => d.date)).toEqual(legacy.map((d) => d.date));
    expect(current.map((d) => d.signals.calm)).not.toEqual(legacy.map((d) => d.signals.calm));
    expect(current.map((d) => d.allocation)).not.toEqual(legacy.map((d) => d.allocation));
    // The comparisons without a percent operand keep relative bands under both models.
    expect(current.map((d) => d.signals.trend)).toEqual(legacy.map((d) => d.signals.trend));
    // The replay's own strategy is unchanged by this test.
    expect(LEGACY_STORED.signals[1]).toMatchObject({ right: { threshold: 30 } });
  });
});
