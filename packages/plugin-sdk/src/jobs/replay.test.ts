// Replay of the full forward step on a version stored before the version freeze
// (docs/indicators.md "Version freeze": no `model` and `model_keys` 0 is read as LEGACY, with no
// migration). The row is inserted as such a version was stored (raw insert, no `model` in the
// hashed text). The fixture was generated once from the code before the freeze was built (HEAD
// 09a2e36); its sha256 is pinned below. Any difference in an appended entry (its hashed text,
// so every decision, signal, tie and equity value) fails.
//
// To regenerate (only for a deliberate change that must reach stored versions, which the freeze
// forbids): run it once with SAKU_REPLAY_WRITE=1 (refused when CI is set); it writes the fixture
// and fails on purpose. Then update the pinned sha256, which a review sees, and rerun without
// the variable.
import { type RawBar, canonicalJson } from '@saku/core';
import { Sessions } from '@saku/data';
import {
  forwardRecord,
  schema,
  seedSourceRoles,
  setSetting,
  sha256,
  startRun,
  storeRawBars,
  symbolId,
  upsertSymbols,
  verifyChain,
} from '@saku/db';
import { testDb } from '@saku/db/testing';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { forward } from './forward';
import { verify } from './verify';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'replay-forward-legacy.json',
);
const FIXTURE_SHA256 = 'f858896b962c41255f0823ca6f6a468f207cad89a60399cf3ed346397e6c1f61';

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2026-01-01',
  validTo: '2026-12-31',
  holidays: [],
});

/** Weekdays from 2026-01-05 (the calendar above has no holidays). */
const D = (() => {
  const out: string[] = [];
  const d = new Date(Date.UTC(2026, 0, 5));
  while (out.length < 30) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
})();

const bars = (closes: number[], divOn: number[] = []): RawBar[] =>
  closes.map((close, i) => ({
    date: D[i]!,
    open: Math.round((close - 0.3) * 100) / 100,
    high: close + 1,
    low: close - 1,
    close,
    closeIsSplitAdjusted: false,
    volume: 1000,
    divCash: divOn.includes(i) ? 0.4 : 0,
    splitFactor: 1,
  }));

/** As registration stored it before the freeze: the parsed output, with no `model`. */
const STORED = {
  name: 'Replay',
  account: 'taxable',
  execution: 'next_open',
  safeState: { holdings: [{ ticker: 'BBB', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  costs: { slippageBps: 3, feePct: 0.05 },
  signals: [
    {
      id: 'up',
      type: 'compare',
      left: { indicator: 'price', ticker: 'AAA', totalReturn: true },
      op: '>',
      right: { indicator: 'sma', ticker: 'AAA', length: 4, totalReturn: true },
      tolerancePct: 0.5,
    },
  ],
  allocations: [
    {
      name: 'Risk on',
      when: { all: ['up'] },
      holdings: [
        { ticker: 'AAA', weight: 70 },
        { ticker: 'BBB', weight: 30 },
      ],
    },
    { name: 'Calm', holdings: [{ ticker: 'BBB', weight: 100 }] },
  ],
};

async function compute() {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
  ]);
  await seedSourceRoles(db, [
    { key: 'p', dataKind: 'bars', suggestedRole: 'primary' },
    { key: 's', dataKind: 'bars', suggestedRole: 'secondary' },
  ]);
  const store = async (ticker: string, source: string, list: RawBar[]) =>
    storeRawBars(db, {
      symbolId: (await symbolId(db, ticker))!,
      source,
      bars: list,
      runId: null,
      fetchedAt: 't',
    });
  // AAA rises, falls and rises again, so the signal switches inside and across its band.
  const aaa = D.map((_, i) => Math.round((100 + 6 * Math.sin(i / 3) + i * 0.2) * 100) / 100);
  const bbb = D.map((_, i) => Math.round((50 + i * 0.07 + 0.5 * Math.cos(i)) * 100) / 100);
  for (const source of ['p', 's']) {
    await store('AAA', source, bars(aaa, [9, 21]));
    await store('BBB', source, bars(bbb, [14]));
  }
  const registeredAt = '2026-01-06T22:00:00.000Z';
  const text = canonicalJson({
    kind: 'registration',
    owner: null,
    name: 'Replay',
    registeredAt,
    strategy: STORED,
  });
  // Inserted as a version stored before the freeze (no `model`; `model_keys` left to its default).
  await db.insert(schema.strategyVersions).values({
    id: 'replay-legacy-version',
    ownerId: null,
    strategyId: null,
    name: 'Replay',
    canonicalJson: text,
    registeredAt,
    hash: sha256(text),
    costsResolved: false,
  });
  const runId = await startRun(db, 'daily');
  await verify(db, { runId, sessions, mode: 'full', to: D.at(-1)! });
  await setSetting(db, 'forward_records_from', '2026-01-05');
  const summary = await forward(db, {
    runId,
    sessions,
    to: D.at(-1)!,
    now: new Date('2026-02-20T00:00:00Z'),
  });
  const [row] = await db.select().from(schema.strategyVersions);
  return {
    summary: { appended: summary.appended, errors: summary.errors, problems: summary.problems },
    chain: await verifyChain(db, row!),
    registration: text,
    entries: (await forwardRecord(db, row!.id)).map((e) => ({ payload: e.payload, hash: e.hash })),
  };
}

describe('forward step replay of a version stored without a model (version freeze)', () => {
  it('appends bit-identical entries on unchanged inputs', async () => {
    const text = `${JSON.stringify(await compute(), null, 1)}\n`;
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
    expect(sha256(stored)).toBe(FIXTURE_SHA256);
    const want = JSON.parse(stored) as Awaited<ReturnType<typeof compute>>;
    expect(want.summary.errors).toEqual([]);
    expect(want.chain).toEqual([]);
    expect(want.entries.length).toBeGreaterThan(20);
    expect(JSON.parse(text)).toEqual(want);
    expect(text).toBe(stored);
  });
});
