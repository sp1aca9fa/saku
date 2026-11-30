import { CURRENT_MODEL, REGISTRATION_MODEL, type RawBar, Strategy } from '@saku/core';
import { Sessions } from '@saku/data';
import {
  addChannel,
  annotate,
  annotationsOf,
  createUser,
  finishRun,
  forwardRecord,
  registerVersion,
  schema,
  seedSourceRoles,
  setSetting,
  startRun,
  storeRawBars,
  symbolId,
  unresolvedStandIns,
  upsertSymbols,
  verifyChain,
} from '@saku/db';
import { storeRawVersion, testDb, testVersion } from '@saku/db/testing';
import { and, desc, eq, lte, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Notifier } from '../types';
import { sendRecomputeDiffers, sendStrategyAlerts } from './alerts';
import {
  type ClosedStandIn,
  type ResolvedStandIn,
  type Rows,
  annotateStandInCorrections,
  forward,
  forwardEquity,
  instantOf,
  isOpenStandIn,
  reader,
  recompute,
  signalsDiffer,
  standInClosures,
  standInCorrections,
  upTo,
} from './forward';
import { healthReport } from './health';
import { closeStandIn } from './stand-ins';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify } from './verify';

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2026-01-01',
  validTo: '2026-12-31',
  holidays: [],
});
const D = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'];
const bars = (closes: number[]): RawBar[] =>
  closes.map((close, i) => ({
    date: D[i]!,
    open: close,
    high: close,
    low: close,
    close,
    closeIsSplitAdjusted: false,
    volume: 1000,
    divCash: 0,
    splitFactor: 1,
  }));

const strategy = {
  name: 'Trend',
  account: 'taxable',
  safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [
    {
      id: 'A',
      type: 'compare',
      left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
      op: '>',
      right: { indicator: 'sma', ticker: 'AAA', length: 2, totalReturn: false },
    },
  ],
  allocations: [
    { name: 'Risk on', when: { all: ['A'] }, holdings: [{ ticker: 'AAA2', weight: 100 }] },
    { name: 'Calm', holdings: [{ ticker: 'AAA', weight: 100 }] },
  ],
};

async function setup() {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    {
      ticker: 'AAA2',
      tier: 0,
      assetClass: 'equity',
      currency: 'USD',
      leverageFactor: 2,
      underlying: 'AAA',
    },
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
  const aaa = [100, 101, 102, 103, 104];
  const aaa2 = [50, 51, 52.0198, 53.0398, 54.0594];
  await store('AAA', 'p', bars(aaa));
  await store('AAA', 's', bars(aaa));
  await store('AAA2', 'p', bars(aaa2));
  // The secondary disagrees on the last day: AAA2 is red there.
  await store('AAA2', 's', bars(aaa2.map((c, i) => (i === 4 ? c * 1.01 : c))));
  const owner = await createUser(db, {
    username: 'alex',
    passwordHash: 'scrypt:x',
    totpSecretEnc: 'v1.x',
    totpLastStep: 1,
    backupCodeHashes: ['a'],
    isAdmin: true,
  });
  // Registered after 01-06's close (21:00 UTC): the record starts with 01-07.
  const version = await registerVersion(db, {
    ownerId: owner,
    name: 'Trend',
    ...testVersion(strategy),
    at: new Date('2026-01-06T22:00:00Z'),
  });
  const runId = await startRun(db, 'daily');
  await verify(db, { runId, sessions, mode: 'full', to: D[4]! });
  return { db, version, runId, store };
}

describe('forward', () => {
  it('does nothing before forward records are started', async () => {
    const { db, runId } = await setup();
    expect(await forward(db, { runId, sessions, to: D[3]! })).toMatchObject({
      appended: 0,
      skipped: expect.any(String),
    });
  });

  it('records each day after registration once, catching up, chained', async () => {
    const { db, version, runId } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    expect((await forward(db, { runId, sessions, to: D[3]! })).appended).toBe(2);
    expect((await forward(db, { runId, sessions, to: D[3]! })).appended).toBe(0);
    const record = await forwardRecord(db, version.id);
    expect(record.map((e) => [e.date, e.allocation, e.dataStatus])).toEqual([
      ['2026-01-07', 'Risk on', 'green'],
      ['2026-01-08', 'Risk on', 'green'],
    ]);
    // Bought at 01-08's open (= its close here): no change on 01-08.
    expect(record.map((e) => e.equity)).toEqual([1, 1]);
    expect(await verifyChain(db, version)).toEqual([]);
  });

  // docs/indicators.md "Costs": only a version registered before C2's cost freeze reads an
  // omitted cost as 0; an equity the backtest cannot compute is recorded as unknown and reported.
  it('an unknown equity is null and reported; a post-C2 version with an omitted cost is one', async () => {
    const { db, version, runId } = await setup();
    expect(version.costsResolved).toBe(false);
    const frozen = await registerVersion(db, {
      ownerId: version.ownerId,
      name: 'Frozen',
      ...testVersion(strategy),
      at: new Date('2026-01-06T22:00:00Z'),
      costsResolved: true,
    });
    expect(frozen.costsResolved).toBe(true);
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const f = await forward(db, { runId, sessions, to: D[3]! });
    const unresolved =
      "costs not resolved: slippageBps; resolve with the install's broker_costs first";
    expect(f.problems).toEqual([
      `Frozen (${frozen.id}) ${D[2]}: equity unknown: ${unresolved}`,
      `Frozen (${frozen.id}) ${D[3]}: equity unknown: ${unresolved}`,
    ]);
    expect((await forwardRecord(db, frozen.id)).map((e) => e.equity)).toEqual([null, null]);
    // The version registered before C2 (the same omitted costs) records as before: charged 0.
    expect((await forwardRecord(db, version.id)).map((e) => e.equity)).toEqual([1, 1]);
  });

  it('a holding without a bar that day: the equity is unknown, and the reason goes to the run', () => {
    const parsed = Strategy.parse({ ...strategy, execution: 'same_close', costs: {} });
    const day = (date: string) => ({
      date,
      signals: {},
      allocation: 'Calm',
      holdings: [{ ticker: 'AAA', weight: 100 }],
      ties: [],
    });
    const reasons: string[] = [];
    const held = {
      AAA: bars([100, 101, 102]).filter((b) => b.date !== D[1]),
      AAA2: bars([50, 51, 52]),
    };
    expect(
      forwardEquity(
        parsed,
        [day(D[0]!)],
        held,
        () => 2,
        day(D[1]!),
        true,
        (r) => reasons.push(r),
      ),
    ).toBeNull();
    expect(reasons).toEqual([expect.stringMatching(/AAA has no bar on 2026-01-06/)]);
    // Without the flag, a version whose costs are omitted is unknown too, for that reason.
    const full = { AAA: bars([100, 101]), AAA2: bars([50, 51]) };
    expect(
      forwardEquity(
        parsed,
        [day(D[0]!)],
        full,
        () => 2,
        day(D[1]!),
        false,
        (r) => reasons.push(r),
      ),
    ).toBeNull();
    expect(reasons[1]).toMatch(/^costs not resolved: slippageBps/);
    expect(forwardEquity(parsed, [day(D[0]!)], full, () => 2, day(D[1]!), true)).toBeCloseTo(
      1.01,
      12,
    );
  });

  it('a synthetic holding floored at -100% today is recorded as 0 and reported once, on its date', () => {
    // synthetic: testfol (the current model a parsed strategy carries): L 3 and the base down 40%
    // is a day return of -120%, floored (docs/indicators.md "Synthetic leverage").
    const fund = 'AAA?L=3&E=0&SW=0&SP=0';
    const parsed = Strategy.parse({
      ...strategy,
      execution: 'same_close',
      costs: { slippageBps: 0, feePct: 0 },
      allocations: [{ name: 'All', holdings: [{ ticker: fund, weight: 100 }] }],
    });
    const day = (date: string) => ({
      date,
      signals: {},
      allocation: 'All',
      holdings: [{ ticker: fund, weight: 100 }],
      ties: [],
    });
    // As the forward step reads them: the bars up to the day recorded.
    const closes = [100, 100, 60, 66];
    const unknown: string[] = [];
    const warnings: string[] = [];
    const at = (n: number) =>
      forwardEquity(
        parsed,
        D.slice(0, n).map(day),
        { AAA: bars(closes.slice(0, n + 1)) },
        () => 0,
        day(D[n]!),
        false,
        (r) => unknown.push(r),
        undefined,
        (r) => warnings.push(r),
      );
    expect(at(1)).toBe(1);
    expect(warnings).toEqual([]);
    expect(at(2)).toBe(0);
    expect(warnings).toEqual([`${fund} floored at -100% on ${D[2]}, base return -0.4`]);
    // The next day stays at 0; its floor was reported by the run that recorded its date.
    expect(at(3)).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(unknown).toEqual([]);
    // A covered gap day (a bar between two recorded days) floored is reported by the next run.
    const gap: string[] = [];
    expect(
      forwardEquity(
        parsed,
        [day(D[0]!), day(D[1]!)],
        { AAA: bars(closes) },
        () => 0,
        day(D[3]!),
        false,
        (r) => unknown.push(r),
        undefined,
        (r) => gap.push(r),
      ),
    ).toBe(0);
    expect(gap).toEqual([`${fund} floored at -100% on ${D[2]}, base return -0.4`]);
    expect(unknown).toEqual([]);
  });

  it('a stored version that no longer parses is reported and skipped; the others still run', async () => {
    const { db, version, runId } = await setup();
    // Registered before the good one (so read first), with a rule added later: a ticker twice.
    const broken = await storeRawVersion(db, {
      modelKeys: 0,
      ownerId: version.ownerId,
      name: 'Old',
      strategy: {
        ...strategy,
        allocations: [
          strategy.allocations[0]!,
          {
            name: 'Calm',
            holdings: [
              { ticker: 'AAA', weight: 50 },
              { ticker: 'AAA', weight: 50 },
            ],
          },
        ],
      },
      at: new Date('2026-01-06T21:30:00Z'),
    });
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const f = await forward(db, { runId, sessions, to: D[3]! });
    expect(f.appended).toBe(2);
    expect(f.errors).toEqual([
      { version: `Old (${broken.id})`, error: expect.stringContaining('"AAA" is listed twice') },
    ]);
    // Nothing is appended for it: no decision is guessed.
    expect(await forwardRecord(db, broken.id)).toEqual([]);
    expect((await forwardRecord(db, version.id)).map((e) => e.date)).toEqual([D[2], D[3]]);
    // Recompute reports it too (it has no record yet), and still checks the good one.
    const r = await recompute(db, { runId, code: 'c1', sessions });
    expect(r.checked).toBe(2);
    expect(r.errors).toEqual([
      {
        version: `Old (${broken.id})`,
        kind: 'parse',
        error: expect.stringContaining('"AAA" is listed twice'),
      },
    ]);
  });

  // docs/indicators.md "Version freeze": a version stored with model_keys 1 and no model, or with a
  // model value this build does not compute, is skipped and reported, never run under another model.
  it.each([
    ['no model with model_keys 1', undefined, /no model is stored, but model_keys is 1/],
    [
      'a model value this build does not compute',
      { ...CURRENT_MODEL, bands: 'absolute' },
      /"absolute" is not a value this build computes/,
    ],
  ])('a version with %s is reported and skipped', async (_, model, error) => {
    const { db, version, runId } = await setup();
    const broken = await storeRawVersion(db, {
      modelKeys: 1,
      ownerId: version.ownerId,
      name: 'Unread',
      strategy: { ...strategy, ...(model ? { model } : {}) },
      at: new Date('2026-01-06T21:30:00Z'),
    });
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const f = await forward(db, { runId, sessions, to: D[3]! });
    expect(f.errors).toEqual([
      { version: `Unread (${broken.id})`, error: expect.stringMatching(error) },
    ]);
    expect(await forwardRecord(db, broken.id)).toEqual([]);
    expect((await forwardRecord(db, version.id)).map((e) => e.date)).toEqual([D[2], D[3]]);
  });

  // Its operands write totalReturn out, so the two models read them alike.
  it('a frozen version (its model stored, at the registration key set) records the same days as a legacy one', async () => {
    const { db, version, runId } = await setup();
    const frozen = await registerVersion(db, {
      modelKeys: REGISTRATION_MODEL.modelKeys,
      ownerId: version.ownerId,
      name: 'Frozen',
      strategy: { ...strategy, model: { ...REGISTRATION_MODEL.model } },
      at: new Date('2026-01-06T22:00:00Z'),
    });
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const f = await forward(db, { runId, sessions, to: D[3]! });
    expect(f.errors).toEqual([]);
    const strip = (e: { allocation: string; holdings: unknown; equity: number | null }) => ({
      allocation: e.allocation,
      holdings: e.holdings,
      equity: e.equity,
    });
    const legacy = (await forwardRecord(db, version.id)).map(strip);
    expect(legacy).toHaveLength(2);
    expect((await forwardRecord(db, frozen.id)).map(strip)).toEqual(legacy);
  });

  it('recompute skips a day a correction explains only when it now decides that allocation', async () => {
    for (const corrected of ['Calm', 'Risk on']) {
      const { db, version, runId, store } = await setup();
      await setSetting(db, 'forward_records_from', '2026-01-05');
      await forward(db, { runId, sessions, to: D[3]! });
      // The engine now decides 01-08 Calm (its close corrected below the 2-day average).
      const revised = bars([100, 101, 102, 100]);
      await store('AAA', 'p', revised);
      await store('AAA', 's', revised);
      await verify(db, { runId: await startRun(db, 'checks'), sessions, mode: 'full', to: D[3]! });
      await annotate(db, {
        versionId: version.id,
        date: '2026-01-08',
        kind: 'stand_in_corrected',
        detail: {
          ticker: 'AAA',
          standInDate: '2026-01-08',
          deviation: 0.01,
          recordedAllocation: 'Risk on',
          correctedAllocation: corrected,
          differs: corrected !== 'Risk on',
        },
        runId,
      });
      const r = await recompute(db, { runId, code: 'c2', sessions });
      // Explained: not a difference. Not explained (the correction said otherwise): compared.
      expect(r.differences.map((d) => [d.date, d.now])).toEqual(
        corrected === 'Calm' ? [] : [['2026-01-08', 'Calm']],
      );
      expect(r.checked).toBe(corrected === 'Calm' ? 1 : 2);
    }
  });

  it('recompute: the record reproduces, and a difference is annotated once', async () => {
    const { db, version, runId, store } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    await forward(db, { runId, sessions, to: D[3]! });
    expect(await recompute(db, { runId, code: 'c1', sessions })).toEqual({
      checked: 2,
      differences: [],
      errors: [],
    });
    // A corrected close on 01-08 (below its 2-day average) turns that day's signal off.
    const revised = bars([100, 101, 102, 100]);
    await store('AAA', 'p', revised);
    await store('AAA', 's', revised);
    await verify(db, { runId: await startRun(db, 'checks'), sessions, mode: 'full', to: D[3]! });
    const r = await recompute(db, { runId, code: 'c2', sessions });
    expect(r.differences).toEqual([
      { version: 'Trend', date: '2026-01-08', recorded: 'Risk on', now: 'Calm' },
    ]);
    expect((await recompute(db, { runId, code: 'c2', sessions })).differences).toEqual([]);
    const [note] = await annotationsOf(db, version.id, 'recomputed');
    expect(note!.detail).toMatchObject({ code: 'c2', signalsDiffer: ['A'] });
    // The admins hear of it; an undelivered alert is tried again on the next run.
    const owner = version.ownerId!;
    await addChannel(db, owner, {
      type: 'fake',
      target: 'ops',
      admin: true,
      authSecret: 'k'.repeat(32),
    });
    const texts: string[] = [];
    let up = false;
    const notifier: Notifier = {
      info: { key: 'fake', kind: 'notifier', name: 'Fake', termsUrl: 'x', maxLength: 1000 },
      validTarget: () => true,
      send: async (_t, text) => {
        if (!up) throw new Error('Fake: HTTP 500');
        texts.push(text);
      },
    };
    const quiet = { info() {}, warn() {} };
    const alerting = {
      date: D[3]!,
      notifiers: [notifier],
      authSecret: 'k'.repeat(32),
      context: () => ({ http: null as never, now: new Date(), log: quiet }),
      log: quiet,
    };
    expect((await sendRecomputeDiffers(db, alerting)).failed).toHaveLength(1);
    up = true;
    expect((await sendRecomputeDiffers(db, alerting)).sent).toBe(1);
    expect((await sendRecomputeDiffers(db, alerting)).sent).toBe(0);
    expect(texts[0]).toContain(
      'Trend on 2026-01-08, recorded Risk on, now Calm; signals that differ: A.',
    );
    // The record itself is untouched.
    expect((await forwardRecord(db, version.id)).map((e) => e.allocation)).toEqual([
      'Risk on',
      'Risk on',
    ]);
  });

  it('annotates a corrected stand-in once, also for a version skipped in the resolving run', async () => {
    const { db, version, runId } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const aaa = (await symbolId(db, 'AAA'))!;
    const aaa2 = (await symbolId(db, 'AAA2'))!;
    // Stand-ins recorded before the entries are appended (the canonical bars themselves are not
    // needed for the annotation): 01-07's AAA will be corrected 0.5% off, 01-08's AAA2 within
    // the close tolerance.
    const early = '2026-01-07T21:30:00.000Z';
    const standIn = { source: 's', band: 0.001, basis: 'index', createdAt: early };
    await db.insert(schema.standIns).values([
      { ...standIn, symbolId: aaa, date: D[2]!, close: 102.51 },
      { ...standIn, symbolId: aaa2, date: D[3]!, close: 53.0398 },
    ]);
    expect((await forward(db, { runId, sessions, to: D[3]! })).appended).toBe(2);
    const record = await forwardRecord(db, version.id);
    // Run 1 resolves both (after the entries were appended) while the version does not parse:
    // as if a stricter schema refused it (registered versions are immutable; only the test
    // lifts the trigger to simulate it).
    const resolvedAt = new Date(
      Math.max(...record.map((e) => instantOf(e.createdAt))) + 1,
    ).toISOString();
    await db
      .update(schema.standIns)
      .set({ primaryClose: 102, deviation: 102.51 / 102 - 1, resolvedAt })
      .where(eq(schema.standIns.symbolId, aaa));
    await db
      .update(schema.standIns)
      .set({ primaryClose: 53.0398, deviation: 0, resolvedAt })
      .where(eq(schema.standIns.symbolId, aaa2));
    const [row] = await db
      .select()
      .from(schema.strategyVersions)
      .where(eq(schema.strategyVersions.id, version.id));
    const stored = JSON.parse(row!.canonicalJson) as { strategy: typeof strategy };
    const twice = [
      { ticker: 'AAA', weight: 50 },
      { ticker: 'AAA', weight: 50 },
    ];
    const broken = {
      ...stored,
      strategy: {
        ...stored.strategy,
        allocations: [stored.strategy.allocations[0]!, { name: 'Calm', holdings: twice }],
      },
    };
    await db.run(sql`DROP TRIGGER strategy_versions_no_update`);
    const setJson = (json: string) =>
      db
        .update(schema.strategyVersions)
        .set({ canonicalJson: json })
        .where(eq(schema.strategyVersions.id, version.id));
    await setJson(JSON.stringify(broken));
    expect((await forward(db, { runId, sessions, to: D[3]! })).errors).toHaveLength(1);
    expect(await annotateStandInCorrections(db, runId, sessions)).toEqual({
      annotations: 0,
      deferred: [],
      errors: [],
    });
    expect(await annotationsOf(db, version.id, 'stand_in_corrected')).toEqual([]);

    // Run 2: it parses again, and the correction is caught up from the database, once.
    await setJson(row!.canonicalJson);
    expect((await forward(db, { runId, sessions, to: D[3]! })).errors).toEqual([]);
    // The stand-in day's entry and the next one, appended while it was unresolved (its lookback
    // reads the stand-in's close).
    expect(await annotateStandInCorrections(db, runId, sessions)).toEqual({
      annotations: 2,
      deferred: [],
      errors: [],
    });
    const notes = await annotationsOf(db, version.id, 'stand_in_corrected');
    const detail = (recorded: string) => ({
      ticker: 'AAA',
      standInDate: D[2],
      deviation: 102.51 / 102 - 1,
      recordedAllocation: recorded,
      correctedAllocation: recorded,
      differs: false,
    });
    expect(notes.map((n) => [n.date, n.detail])).toEqual([
      [D[2], detail(record[0]!.allocation)],
      [D[3], detail(record[1]!.allocation)],
    ]);
    expect(record.map((e) => e.date)).toEqual([D[2], D[3]]);
    expect((await annotateStandInCorrections(db, runId, sessions)).annotations).toBe(0);
    expect(await annotationsOf(db, version.id, 'stand_in_corrected')).toHaveLength(2);
    // The record itself is untouched.
    expect(await forwardRecord(db, version.id)).toEqual(record);
  });

  it('an entry appended after the stand-in was resolved used the primary: no annotation', async () => {
    const { db, version, runId } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const aaa = (await symbolId(db, 'AAA'))!;
    // Recorded and resolved (1% off) before the forward step ran: the entries used the primary.
    await db.insert(schema.standIns).values({
      symbolId: aaa,
      date: D[2]!,
      source: 's',
      close: 103.02,
      band: 0.001,
      basis: 'index',
      createdAt: '2026-01-07T21:30:00.000Z',
      primaryClose: 102,
      deviation: 103.02 / 102 - 1,
      resolvedAt: '2026-01-08T21:30:00.000Z',
    });
    expect((await forward(db, { runId, sessions, to: D[3]! })).appended).toBe(2);
    expect(await annotateStandInCorrections(db, runId, sessions)).toEqual({
      annotations: 0,
      deferred: [],
      errors: [],
    });
    expect(await annotationsOf(db, version.id, 'stand_in_corrected')).toEqual([]);
  });

  it('stand-in corrections: which entries used the stand-in, compared as instants', () => {
    const s = (over: Partial<ResolvedStandIn> = {}): ResolvedStandIn => ({
      ticker: 'AAA',
      date: '2026-01-07',
      deviation: 0.01,
      runId: 'r1',
      createdAt: '2026-01-07T21:30:00.000Z',
      resolvedRunId: 'r2',
      resolvedAt: '2026-01-08T21:30:00.000Z',
      ...over,
    });
    const entry = (createdAt: string, runId: string | null) => ({
      date: '2026-01-07',
      allocation: 'Risk on',
      createdAt,
      runId,
    });
    // An entry from another run (`r0`) unless named: placed by time.
    const run = (
      createdAt: string,
      corrected: ResolvedStandIn[],
      annotated: { date: string; ticker: unknown; standInDate?: unknown }[] = [],
      runId: string | null = 'r0',
    ) =>
      standInCorrections({
        version: 'Trend (v1)',
        deps: ['AAA', 'AAA2'],
        record: [entry(createdAt, runId)],
        corrected,
        unresolved: [],
        annotated: annotated.map((a) => ({ standInDate: a.date, ...a })),
      });
    const used = '2026-01-08T00:00:00.000Z';
    const after = '2026-01-09T00:00:00.000Z';
    // Run ids first: appended in the resolving run, the primary's bar (even inside the window);
    // in the recording run, the stand-in (even outside it).
    expect(run(used, [s()], [], 'r2')).toEqual({ annotate: [], deferred: [], errors: [] });
    expect(run(after, [s()], [], 'r1').annotate).toHaveLength(1);
    // Run ids decide without reading the timestamps, so a bad one does not block them.
    const unreadable = s({ createdAt: 'x', resolvedAt: '2026-01-08 21:30:00' });
    expect(run('y', [unreadable], [], 'r1')).toMatchObject({ errors: [] });
    expect(run('y', [unreadable], [], 'r1').annotate).toHaveLength(1);
    expect(run('y', [unreadable], [], 'r2')).toEqual({ annotate: [], deferred: [], errors: [] });
    // No run on either side is not the same run: placed by time.
    expect(run(after, [s({ runId: null, resolvedRunId: null })], [], null).annotate).toEqual([]);
    expect(run(used, [s({ runId: null, resolvedRunId: null })], [], null).annotate).toHaveLength(1);
    expect(run(after, [s()], [], null).annotate).toEqual([]);
    expect(run(used, [s()]).annotate).toHaveLength(1);
    // The same instant written with an offset.
    expect(run('2026-01-07T19:00:00.000-05:00', [s()]).annotate).toHaveLength(1);
    // Appended before the stand-in existed, at or after its resolution: the primary's bar.
    expect(run('2026-01-07T21:29:59.999Z', [s()]).annotate).toEqual([]);
    expect(run('2026-01-08T21:30:00.000Z', [s()]).annotate).toEqual([]);
    expect(run('2026-01-08T16:30:00.000-05:00', [s()]).annotate).toEqual([]);
    // Not a dependency, only entries before the stand-in's date, already annotated (for this
    // entry date, ticker and stand-in date).
    expect(run(used, [s({ ticker: 'BBB' })]).annotate).toEqual([]);
    expect(run(used, [s({ date: '2026-01-08' })]).annotate).toEqual([]);
    expect(run(used, [s()], [{ date: '2026-01-07', ticker: 'AAA' }]).annotate).toEqual([]);
    expect(run(used, [s()], [{ date: '2026-01-07', ticker: 'AAA2' }]).annotate).toHaveLength(1);
    expect(
      run(used, [s()], [{ date: '2026-01-07', ticker: 'AAA', standInDate: '2026-01-06' }]).annotate,
    ).toHaveLength(1);
    // A later entry appended while the stand-in was unresolved (its lookback may read it).
    const later = run(used, [s({ date: '2026-01-06' })]);
    expect(later.annotate.map((a) => [a.recorded.date, a.standIn.date])).toEqual([
      ['2026-01-07', '2026-01-06'],
    ]);
    // A timestamp that is not an instant: unknown, an error, nothing annotated on a guess.
    for (const bad of [s({ resolvedAt: '2026-01-08 21:30:00' }), s({ createdAt: 'x' })]) {
      const r = run(used, [bad]);
      expect(r.annotate).toEqual([]);
      expect(r.errors).toEqual([expect.stringContaining('AAA 2026-01-07')]);
    }
    const r = run('2026-01-08 00:00:00', [s()]);
    expect(r.annotate).toEqual([]);
    expect(r.errors).toEqual([expect.stringContaining('Trend (v1) 2026-01-07')]);
    expect(run(used, []).annotate).toEqual([]);
  });

  it('stand-in corrections: every entry that used it, waiting for unresolved stand-ins', () => {
    const standIn: ResolvedStandIn = {
      ticker: 'AAA',
      date: '2026-01-07',
      deviation: 0.01,
      runId: 'r1',
      createdAt: '2026-01-07T21:30:00.000Z',
      resolvedRunId: 'r3',
      resolvedAt: '2026-01-09T21:30:00.000Z',
    };
    const e = (date: string, runId: string) => ({
      date,
      allocation: 'Risk on',
      createdAt: '2026-01-01T00:00:00.000Z',
      runId,
    });
    // D in the recording run, D+1 in the run between, D+2 in the resolving run.
    const record = [e('2026-01-06', 'r0'), e('2026-01-07', 'r1'), e('2026-01-08', 'r2')];
    record[2]!.createdAt = '2026-01-08T21:30:00.000Z';
    record.push(e('2026-01-09', 'r3'));
    const run = (unresolved: { ticker: string; date: string }[]) =>
      standInCorrections({
        version: 'Trend (v1)',
        deps: ['AAA', 'AAA2'],
        record,
        corrected: [standIn],
        unresolved,
        annotated: [],
      });
    expect(run([]).annotate.map((a) => a.recorded.date)).toEqual(['2026-01-07', '2026-01-08']);
    // Another dependency's stand-in still unresolved on D+1: D is annotated, D+1 waits.
    const waiting = run([{ ticker: 'AAA2', date: '2026-01-08' }]);
    expect(waiting.annotate.map((a) => a.recorded.date)).toEqual(['2026-01-07']);
    expect(waiting.deferred).toEqual([
      { date: '2026-01-08', blocking: { ticker: 'AAA2', date: '2026-01-08' } },
    ]);
    // On or before D, from the first entry on: both wait, on the earliest such stand-in.
    expect(
      run([
        { ticker: 'AAA2', date: '2026-01-07' },
        { ticker: 'AAA2', date: '2026-01-06' },
      ]),
    ).toMatchObject({
      annotate: [],
      deferred: [
        { date: '2026-01-07', blocking: { ticker: 'AAA2', date: '2026-01-06' } },
        { date: '2026-01-08', blocking: { ticker: 'AAA2', date: '2026-01-06' } },
      ],
    });
    // Before the first entry (a permanent hole in 2019, or the week before registration): the
    // recorded and the corrected decision read it alike, nothing waits. Nor for a ticker the
    // version does not read.
    for (const u of [
      { ticker: 'AAA2', date: '2019-03-04' },
      { ticker: 'AAA', date: '2026-01-05' },
      { ticker: 'BBB', date: '2026-01-07' },
    ]) {
      expect(run([u])).toMatchObject({ deferred: [] });
      expect(run([u]).annotate).toHaveLength(2);
    }
  });

  it('stand-in closes: the entries that used it while open, once; unknown is never guessed', () => {
    const closed: ClosedStandIn = {
      ticker: 'AAA',
      date: '2026-01-07',
      runId: 'r1',
      createdAt: '2026-01-07T21:30:00.000Z',
      closedAt: '2026-01-09T12:00:00.000Z',
      closeReason: 'primary will not deliver',
    };
    const e = (date: string, createdAt: string, runId: string | null = 'r0') => ({
      date,
      allocation: 'Risk on',
      createdAt,
      runId,
    });
    const record = [
      // Before the stand-in's date; appended before it existed (another run).
      e('2026-01-06', '2026-01-06T21:30:00.000Z'),
      // The recording run: used it whatever the time.
      e('2026-01-07', '2026-01-01T00:00:00.000Z', 'r1'),
      // While open (by time), then after the close (decided knowing it was closed).
      e('2026-01-08', '2026-01-08T21:30:00.000Z'),
      e('2026-01-09', '2026-01-09T21:30:00.000Z'),
    ];
    const run = (
      c: ClosedStandIn[],
      annotated: { date: string; ticker: unknown; standInDate: unknown; closedAt: unknown }[] = [],
      deps = ['AAA', 'AAA2'],
    ) => standInClosures({ version: 'Trend (v1)', deps, record, closed: c, annotated });
    expect(run([closed]).annotate.map((a) => [a.recorded.date, a.standIn.closeReason])).toEqual([
      ['2026-01-07', 'primary will not deliver'],
      ['2026-01-08', 'primary will not deliver'],
    ]);
    expect(run([closed]).errors).toEqual([]);
    // Idempotent per entry date, ticker, stand-in date and close; only the version's tickers.
    const done = { date: '2026-01-07', ticker: 'AAA', standInDate: '2026-01-07' };
    expect(
      run([closed], [{ ...done, closedAt: closed.closedAt }]).annotate.map((a) => a.recorded.date),
    ).toEqual(['2026-01-08']);
    // A re-close (its price changed after the first close): the entries since the previous
    // close and before this one, the recording run's entry not again; the first close's
    // annotations do not count for it.
    const again: ClosedStandIn = {
      ...closed,
      closedAt: '2026-01-09T22:00:00.000Z',
      closeReason: 'revised value checked',
      previousClosedAt: closed.closedAt,
    };
    expect(
      run([closed, again], [{ ...done, closedAt: closed.closedAt }]).annotate.map((a) => [
        a.recorded.date,
        a.standIn.closeReason,
      ]),
    ).toEqual([
      ['2026-01-08', 'primary will not deliver'],
      ['2026-01-09', 'revised value checked'],
    ]);
    expect(run([closed], [], ['AAA2']).annotate).toEqual([]);
    // A timestamp that is not an instant: the recording run's entry still is, the rest unknown.
    const bad = run([{ ...closed, closedAt: '2026-01-09 12:00:00' }]);
    expect(bad.annotate.map((a) => a.recorded.date)).toEqual(['2026-01-07']);
    expect(bad.errors).toEqual([
      expect.stringContaining("AAA 2026-01-07: the stand-in's timestamps"),
    ]);
    // A close without its reason (the database refuses one): an error, nothing annotated.
    const noReason = run([{ ...closed, closeReason: ' ' }]);
    expect(noReason).toEqual({
      annotate: [],
      errors: ['AAA 2026-01-07: closed without a reason; its close is not annotated'],
    });
  });

  it('a closed stand-in is settled: not open, not moved', () => {
    const row = { resolvedAt: null };
    const latest = { source: 's', close: 119 };
    const bar = { standIn: true, source: 's', close: 119 };
    const closedAt = '2026-01-09T12:00:00.000Z';
    expect(isOpenStandIn(row, null, bar)).toBe(true);
    expect(isOpenStandIn(row, latest, bar)).toBe(false);
    expect(isOpenStandIn({ resolvedAt: closedAt }, null, bar)).toBe(false);
    // Closed, but the canonical bar is no longer that stand-in: open again.
    for (const other of [
      { ...bar, close: 119.5 },
      { ...bar, source: 's2' },
      { ...bar, standIn: false },
      undefined,
    ]) {
      expect(isOpenStandIn(row, latest, other)).toBe(true);
    }
    // The latest close decides: a re-close of the new price settles it again.
    expect(isOpenStandIn(row, { source: 's', close: 119.5 }, { ...bar, close: 119.5 })).toBe(false);
  });

  it('reads only ISO 8601 instants with a zone', () => {
    expect(instantOf('2026-01-08T21:30:00.000Z')).toBe(Date.UTC(2026, 0, 8, 21, 30));
    expect(instantOf('2026-01-08T16:30:00-05:00')).toBe(Date.UTC(2026, 0, 8, 21, 30));
    expect(instantOf('2026-01-08 21:30:00')).toBeNaN();
    expect(instantOf('2026-01-08T21:30:00')).toBeNaN();
    expect(instantOf('2026-01-08')).toBeNaN();
    expect(instantOf(null)).toBeNaN();
    expect(instantOf('')).toBeNaN();
  });

  it('a multi-day catch-up records the same entries as one run per day', async () => {
    // The entries' text, with the random ids (version, registration hash) and the chain's own
    // hashes named by position: equal text then means equal hashes for equal ids.
    const record = async (
      db: Awaited<ReturnType<typeof setup>>['db'],
      v: { id: string; hash: string },
    ) => {
      const list = await forwardRecord(db, v.id);
      const names = new Map([
        [v.hash, 'H0'],
        ...list.map((e, i) => [e.hash, `H${i + 1}`] as const),
      ]);
      return list.map((e) => {
        let text = e.payload.split(v.id).join('V');
        for (const [h, n] of names) text = text.split(h).join(n);
        return { text, prevHash: names.get(e.prevHash) };
      });
    };
    const once = await setup();
    await setSetting(once.db, 'forward_records_from', '2026-01-05');
    expect((await forward(once.db, { runId: once.runId, sessions, to: D[4]! })).appended).toBe(3);
    const daily = await setup();
    await setSetting(daily.db, 'forward_records_from', '2026-01-05');
    for (const d of D) await forward(daily.db, { runId: daily.runId, sessions, to: d });
    const a = await record(once.db, once.version);
    expect(a.map((e) => JSON.parse(e.text).date)).toEqual(D.slice(2));
    expect(a).toEqual(await record(daily.db, daily.version));
    expect(await verifyChain(once.db, once.version)).toEqual([]);
    expect(await verifyChain(daily.db, daily.version)).toEqual([]);
  });

  it('a prefix of one read holds the same rows as a read up to that date', async () => {
    const { db } = await setup();
    const { loadRows } = await reader(db, sessions);
    const deps = ['AAA', 'AAA2'];
    const all = await loadRows(deps, D[4]!);
    for (const d of D) expect(upTo(all, d)).toEqual(await loadRows(deps, d));
  });

  it('reads no canonical row on a closed day; one the calendar does not cover is kept (unknown)', async () => {
    const { db } = await setup();
    const aaa = (await symbolId(db, 'AAA'))!;
    // Rows verify no longer builds (requirements 04 "Closed-day bars"), as left from before.
    await db.insert(schema.bars).values([
      { symbolId: aaa, date: '2026-01-03', close: 1, adjClose: 1, source: 'p', status: 'red' },
      { symbolId: aaa, date: '2025-12-31', close: 1, adjClose: 1, source: 'p', status: 'red' },
    ]);
    const { loadRows } = await reader(db, sessions);
    const dates = (await loadRows(['AAA'], D[4]!)).AAA!.map((r) => r.date);
    expect(dates).toEqual(['2025-12-31', ...D]);
  });

  it('a date never sees a later bar', () => {
    const row = (date: string) => ({ date }) as Rows[string][number];
    const rows: Rows = {
      A: D.map(row),
      B: [row(D[0]!), row(D[3]!)],
      C: [],
      L: [row(D[4]!)],
    };
    const dates = (r: Rows) =>
      Object.fromEntries(Object.entries(r).map(([t, l]) => [t, l.map((b) => b.date)]));
    expect(dates(upTo(rows, D[2]!))).toEqual({ A: D.slice(0, 3), B: [D[0]], C: [], L: [] });
    // A date between two bars, before the first and after the last.
    expect(dates(upTo(rows, '2026-01-07')).B).toEqual([D[0]]);
    expect(dates(upTo(rows, '2026-01-01'))).toEqual({ A: [], B: [], C: [], L: [] });
    expect(dates(upTo(rows, '2026-02-01'))).toEqual(dates(rows));
  });

  it('compares signals exactly, numbers within the near-tie rule', () => {
    expect(signalsDiffer({ a: true, v: 1 }, { a: true, v: 1 + 1e-12 })).toEqual([]);
    expect(signalsDiffer({ a: true, v: 1 }, { a: false, v: 1.1 })).toEqual(['a', 'v']);
    expect(signalsDiffer(null, { a: true })).toEqual(['*']);
  });

  it('applies the safe state on a red day', async () => {
    const { db, version, runId } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const s = await forward(db, { runId, sessions, to: D[4]! });
    expect(s).toMatchObject({ appended: 3, safeStateDays: 1 });
    expect(s.today[0]).toMatchObject({ allocation: 'Safe state', dataStatus: 'red' });
    const last = (await forwardRecord(db, version.id)).at(-1)!;
    expect(last).toMatchObject({
      date: '2026-01-09',
      safeStateApplied: true,
      holdings: [{ ticker: 'AAA', weight: 100 }],
    });
    expect(JSON.parse(last.payload).reasons).toContain('AAA2:B.close_match@s');
  });

  it('acceptance: a simulated red day reaches the owner as the safe-state alert', async () => {
    const { db, runId } = await setup();
    await setSetting(db, 'forward_records_from', '2026-01-05');
    const [owner] = await db.select().from(schema.users);
    await addChannel(db, owner!.id, { type: 'fake', target: 't', authSecret: 's'.repeat(32) });
    const texts: string[] = [];
    const notifier: Notifier = {
      info: { key: 'fake', kind: 'notifier', name: 'Fake', termsUrl: 'x', maxLength: 1000 },
      validTarget: () => true,
      send: async (_target, text) => void texts.push(text),
    };
    await forward(db, { runId, sessions, to: D[4]! });
    const quiet = { info() {}, warn() {} };
    await sendStrategyAlerts(db, {
      date: D[4]!,
      sessions,
      notifiers: [notifier],
      authSecret: 's'.repeat(32),
      context: () => ({ http: null as never, now: new Date(), log: quiet }),
      log: quiet,
    });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Trend: safe state for 2026-01-09');
    expect(texts[0]).toContain('Target: AAA 100%.');
    expect(texts[0]).toContain('Trade at the US open on 2026-01-12.');
    expect(texts[0]).toContain('Data health: red');
  });
});

// Requirements 04 "Red in the lookback" and stand-in rule 6: what the signals read before the
// day counts too. 25 sessions; the record has one day, T (the 21st), unless a test adds more.
describe('forward: red and stand-ins in the lookback', () => {
  const S = sessions.between('2026-01-05', '2026-02-06');
  const T = S[20]!;
  const series = (closes: number[]): RawBar[] =>
    closes.map((close, i) => ({
      date: S[i]!,
      open: close,
      high: close,
      low: close,
      close,
      closeIsSplitAdjusted: false,
      volume: 1000,
      divCash: 0,
      splitFactor: 1,
    }));
  // Signals read AAA only; BBB is only held. AAA rises 1 a day: above its 2-day SMA, Risk on.
  const lookback = {
    ...strategy,
    allocations: [
      { name: 'Risk on', when: { all: ['A'] }, holdings: [{ ticker: 'BBB', weight: 100 }] },
      { name: 'Calm', holdings: [{ ticker: 'AAA', weight: 100 }] },
    ],
  };

  /**
   * `gap`: a session AAA's primary lacks (a stand-in from `s` fills it); `from`: the index of
   * AAA's first bar in every source; `closed`: bars AAA's primary also has, on closed days. A
   * second secondary `s2` has a role but no bars. `recordsFrom`: `forward_records_from` (default
   * T); it cannot change once the version is registered.
   */
  async function graded(
    o: {
      gap?: string;
      from?: number;
      closed?: RawBar[];
      closedInSecondary?: boolean;
      recordsFrom?: string;
    } = {},
  ) {
    const db = await testDb();
    await upsertSymbols(db, [
      { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
      { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    ]);
    await seedSourceRoles(db, [
      { key: 'p', dataKind: 'bars', suggestedRole: 'primary' },
      { key: 's', dataKind: 'bars', suggestedRole: 'secondary' },
      { key: 's2', dataKind: 'bars', suggestedRole: 'secondary' },
    ]);
    for (const [ticker, base] of [
      ['AAA', 100],
      ['BBB', 50],
    ] as const) {
      const list = series(S.map((_, i) => base + i)).filter(
        (b) => ticker !== 'AAA' || b.date >= S[o.from ?? 0]!,
      );
      for (const source of ['p', 's']) {
        await storeRawBars(db, {
          symbolId: (await symbolId(db, ticker))!,
          source,
          bars: [
            ...list.filter((b) => !(ticker === 'AAA' && source === 'p' && b.date === o.gap)),
            ...(ticker === 'AAA' && (source === 'p' || o.closedInSecondary)
              ? (o.closed ?? [])
              : []),
          ].sort((a, b) => (a.date < b.date ? -1 : 1)),
          runId: null,
          fetchedAt: 't',
        });
      }
    }
    const owner = await createUser(db, {
      username: 'alex',
      passwordHash: 'scrypt:x',
      totpSecretEnc: 'v1.x',
      totpLastStep: 1,
      backupCodeHashes: ['a'],
      isAdmin: true,
    });
    const version = await registerVersion(db, {
      ownerId: owner,
      name: 'Trend',
      ...testVersion(lookback),
      at: new Date('2026-01-02T00:00:00Z'),
    });
    const runId = await startRun(db, 'daily');
    await verify(db, { runId, sessions, mode: 'full', to: S.at(-1)! });
    await setSetting(db, 'forward_records_from', o.recordsFrom ?? T);
    const ids = { AAA: (await symbolId(db, 'AAA'))!, BBB: (await symbolId(db, 'BBB'))! };
    const bar = (ticker: 'AAA' | 'BBB', date: string) =>
      and(eq(schema.bars.symbolId, ids[ticker]), eq(schema.bars.date, date));
    const record = async (to = T) => {
      await forward(db, { runId, sessions, to });
      return (await forwardRecord(db, version.id)).map((e) => ({
        date: e.date,
        allocation: e.allocation,
        dataStatus: e.dataStatus,
        safeStateApplied: e.safeStateApplied,
        reasons: (JSON.parse(e.payload) as { reasons: string[] }).reasons,
      }));
    };
    return { db, version, runId, ids, bar, record, series };
  }

  it('clean: the normal decision (the control)', async () => {
    const { record } = await graded();
    expect(await record()).toEqual([
      { date: T, allocation: 'Risk on', dataStatus: 'green', safeStateApplied: false, reasons: [] },
    ]);
  });

  it('a red day 3 sessions back on a signal ticker: the safe state, naming it; recompute agrees', async () => {
    const { db, runId, bar, record } = await graded();
    await db.update(schema.bars).set({ status: 'red' }).where(bar('AAA', S[17]!));
    expect(await record()).toEqual([
      {
        date: T,
        allocation: 'Safe state',
        dataStatus: 'red',
        safeStateApplied: true,
        reasons: [`AAA:lookback_red@${S[17]}`],
      },
    ]);
    // Recompute reads the same signals: no difference to annotate.
    expect(await recompute(db, { runId, code: 'c1', sessions })).toMatchObject({
      checked: 1,
      differences: [],
    });
  });

  it('a red day of a ticker only held: the normal decision', async () => {
    const { db, bar, record } = await graded();
    await db.update(schema.bars).set({ status: 'red' }).where(bar('BBB', S[17]!));
    expect((await record())[0]).toMatchObject({ allocation: 'Risk on', dataStatus: 'green' });
  });

  it('the window is the 10 sessions before the day: 10 back is red, 11 back is not', async () => {
    const far = await graded();
    await far.db.update(schema.bars).set({ status: 'red' }).where(far.bar('AAA', S[9]!));
    expect((await far.record())[0]).toMatchObject({ allocation: 'Risk on', dataStatus: 'green' });
    const edge = await graded();
    await edge.db.update(schema.bars).set({ status: 'red' }).where(edge.bar('AAA', S[10]!));
    expect((await edge.record())[0]).toMatchObject({
      allocation: 'Safe state',
      reasons: [`AAA:lookback_red@${S[10]}`],
    });
  });

  it('clears by itself once a later run grades the day again as not red', async () => {
    const { db, bar, record } = await graded();
    await db.update(schema.bars).set({ status: 'red' }).where(bar('AAA', S[17]!));
    await record();
    // The next run's checks grade every canonical bar again (here: green).
    await verify(db, {
      runId: await startRun(db, 'daily'),
      sessions,
      mode: 'daily',
      from: sessions.before(S[21]!, 10),
      to: S[21]!,
    });
    const after = await record(S[21]!);
    // T's entry stays as recorded (append-only); the next day decides normally.
    expect(after.map((e) => [e.date, e.allocation, e.dataStatus])).toEqual([
      [T, 'Safe state', 'red'],
      [S[21], 'Risk on', 'green'],
    ]);
  });

  it('a session in the window with no grade at all is red (not graded is never clean)', async () => {
    const ungradedBar = await graded();
    await ungradedBar.db
      .update(schema.bars)
      .set({ status: null })
      .where(ungradedBar.bar('AAA', S[18]!));
    expect((await ungradedBar.record())[0]).toMatchObject({
      allocation: 'Safe state',
      reasons: [`AAA:lookback_ungraded@${S[18]}`],
    });
    // No canonical bar and no grade for the session (a full pass stores no green row).
    const noBar = await graded();
    await noBar.db.delete(schema.bars).where(noBar.bar('AAA', S[18]!));
    expect((await noBar.record())[0]).toMatchObject({
      allocation: 'Safe state',
      reasons: [`AAA:lookback_ungraded@${S[18]}`],
    });
    // No canonical bar, graded red (the primary missing, no stand-in).
    const missing = await graded();
    await missing.db.delete(schema.bars).where(missing.bar('AAA', S[18]!));
    await missing.db.insert(schema.dataHealth).values({
      runId: missing.runId,
      date: S[18]!,
      symbolId: missing.ids.AAA,
      status: 'red',
      reasons: ['primary_missing'],
    });
    expect((await missing.record())[0]).toMatchObject({
      allocation: 'Safe state',
      reasons: [`AAA:lookback_red@${S[18]}`],
    });
  });

  it('an older unresolved stand-in: yellow when no signal can flip, red when one could; resolved: green', async () => {
    // T reads AAA's S[19] close (119) in its 2-day SMA against T's 120: a band of 0.84% or
    // more could flip it.
    const standIn = async (band: number, resolved = false, closed = false) => {
      const g = await graded();
      await g.db
        .update(schema.bars)
        .set({ standIn: true, source: 's' })
        .where(g.bar('AAA', S[19]!));
      await g.db.insert(schema.standIns).values({
        symbolId: g.ids.AAA,
        date: S[19]!,
        source: 's',
        close: 119,
        band,
        basis: 'index',
        ...(resolved && {
          primaryClose: 119,
          deviation: 0,
          resolvedAt: '2026-02-03T21:30:00.000Z',
        }),
      });
      if (closed) {
        // Closable once a complete daily run is past the refetch window (11 sessions later).
        let past = S[19]!;
        for (let i = 0; i < 11; i++) past = sessions.after(past);
        await finishRun(g.db, await startRun(g.db, 'daily', new Date(), past), {
          ok: true,
          datesProcessed: [past],
        });
        const r = await closeStandIn(g.db, {
          ticker: 'AAA',
          date: S[19]!,
          username: 'alex',
          reason: 'primary will not deliver',
          sessions,
          lockDir: mkdtempSync(join(tmpdir(), 'saku-forward-lock-')),
        });
        expect(r).toMatchObject({ ok: true });
      }
      return (await g.record())[0]!;
    };
    expect(await standIn(0.001)).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'yellow',
      reasons: [`AAA:stand_in_lookback@${S[19]}`],
    });
    expect(await standIn(0.05)).toMatchObject({
      allocation: 'Safe state',
      dataStatus: 'red',
      reasons: [`AAA:stand_in_lookback@${S[19]}`, 'AAA:decision_margin'],
    });
    // Resolved (the primary arrived): no longer moved, nothing to say.
    expect(await standIn(0.05, true)).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'green',
      reasons: [],
    });
    // Closed by an admin (rule 5): settled the same way; its price stays and is read as it is.
    expect(await standIn(0.05, false, true)).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'green',
      reasons: [],
    });
  });
  it('a closed stand-in whose secondary is revised: graded again, open again; a late primary is compared with the price used', async () => {
    const D0 = S[19]!;
    const g = await graded({ gap: D0 });
    let past = D0;
    for (let i = 0; i < 11; i++) past = sessions.after(past);
    await finishRun(g.db, await startRun(g.db, 'daily', new Date(), past), {
      ok: true,
      datesProcessed: [past],
    });
    const closed = await closeStandIn(g.db, {
      ticker: 'AAA',
      date: D0,
      username: 'alex',
      reason: 'primary will not deliver',
      sessions,
      lockDir: mkdtempSync(join(tmpdir(), 'saku-forward-lock-')),
    });
    expect(closed).toMatchObject({ ok: true });
    const closedAt = (closed as { closedAt: string }).closedAt;
    expect(await unresolvedStandIns(g.db)).toEqual([]);
    // The secondary revises its D0 bar: the day is built from 119.2, not the closed 119.
    const revised = (close: number) =>
      series(S.map((_, i) => 100 + i)).map((b) =>
        b.date === D0 ? { ...b, open: close, high: close, low: close, close } : b,
      );
    await storeRawBars(g.db, {
      symbolId: g.ids.AAA,
      source: 's',
      bars: revised(119.2),
      runId: null,
      fetchedAt: 't2',
    });
    const again = await startRun(g.db, 'daily', new Date(Date.now() + 60_000));
    const checked = await verify(g.db, { runId: again, sessions, mode: 'full', to: S.at(-1)! });
    expect(checked.closedChanged).toEqual([
      {
        ticker: 'AAA',
        date: D0,
        closed: { source: 's', close: 119, closedAt },
        now: { source: 's', close: 119.2 },
      },
    ]);
    const [bar] = await g.db.select().from(schema.bars).where(g.bar('AAA', D0));
    expect(bar).toMatchObject({ standIn: true, close: 119.2, status: 'yellow' });
    const [grade] = await g.db
      .select()
      .from(schema.dataHealth)
      .where(and(eq(schema.dataHealth.symbolId, g.ids.AAA), eq(schema.dataHealth.date, D0)))
      .orderBy(desc(schema.dataHealth.id))
      .limit(1);
    expect(grade!.reasons).toContain('stand_in_closed_changed@s');
    // Open again: corrections wait on it and the decision-margin test moves it.
    expect(await unresolvedStandIns(g.db)).toEqual([{ ticker: 'AAA', date: D0 }]);
    expect((await g.record())[0]!.reasons).toContain(`AAA:stand_in_lookback@${D0}`);
    expect(bar!.standInBand).toEqual(expect.any(Number));
    // The row keeps what was closed.
    const row = async () =>
      (
        await g.db
          .select()
          .from(schema.standIns)
          .where(and(eq(schema.standIns.symbolId, g.ids.AAA), eq(schema.standIns.date, D0)))
      )[0]!;
    expect(await row()).toMatchObject({ close: 119, closeReason: 'primary will not deliver' });
    // The primary delivers 119 after all: compared with 119.2, the price the canonical bar used.
    await storeRawBars(g.db, {
      symbolId: g.ids.AAA,
      source: 'p',
      bars: revised(119),
      runId: null,
      fetchedAt: 't3',
    });
    const late = await startRun(g.db, 'daily', new Date(Date.now() + 120_000));
    await verify(g.db, { runId: late, sessions, mode: 'full', to: S.at(-1)! });
    const resolved = await row();
    expect(resolved).toMatchObject({ close: 119, primaryClose: 119, resolvedRunId: late });
    expect(resolved.closedAt).not.toBeNull();
    expect(resolved.deviation).toBeCloseTo(1 - 119 / 119.2, 12);
  });

  it('a reopened stand-in is margin-tested with the band of the current build, not the closed one', async () => {
    const D0 = S[19]!;
    const reopened = async (current: number) => {
      const g = await graded({ gap: D0 });
      let past = D0;
      for (let i = 0; i < 11; i++) past = sessions.after(past);
      await finishRun(g.db, await startRun(g.db, 'daily', new Date(), past), {
        ok: true,
        datesProcessed: [past],
      });
      // The band when it was closed (frozen with the row and the close): narrow.
      await g.db
        .update(schema.standIns)
        .set({ band: 0.001 })
        .where(and(eq(schema.standIns.symbolId, g.ids.AAA), eq(schema.standIns.date, D0)));
      const closed = await closeStandIn(g.db, {
        ticker: 'AAA',
        date: D0,
        username: 'alex',
        reason: 'primary will not deliver',
        sessions,
        lockDir: mkdtempSync(join(tmpdir(), 'saku-forward-lock-')),
      });
      expect(closed).toMatchObject({ ok: true });
      await storeRawBars(g.db, {
        symbolId: g.ids.AAA,
        source: 's',
        bars: g
          .series(S.map((_, i) => 100 + i))
          .map((b) =>
            b.date === D0 ? { ...b, open: 119.2, high: 119.2, low: 119.2, close: 119.2 } : b,
          ),
        runId: null,
        fetchedAt: 't2',
      });
      const again = await startRun(g.db, 'daily', new Date(Date.now() + 60_000));
      await verify(g.db, { runId: again, sessions, mode: 'full', to: S.at(-1)! });
      const [bar] = await g.db.select().from(schema.bars).where(g.bar('AAA', D0));
      // This build's band and basis are stored with the canonical stand-in bar.
      expect(bar).toMatchObject({ standIn: true, close: 119.2 });
      expect(bar!.standInBand).toEqual(expect.any(Number));
      expect(bar!.standInBasis).toEqual(expect.any(String));
      // The current build's band, set here to what the test needs.
      await g.db.update(schema.bars).set({ standInBand: current }).where(g.bar('AAA', D0));
      return (await g.record())[0]!;
    };
    expect(await reopened(0.001)).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'yellow',
      reasons: [`AAA:stand_in_lookback@${D0}`],
    });
    expect(await reopened(0.05)).toMatchObject({
      allocation: 'Safe state',
      dataStatus: 'red',
      reasons: [`AAA:stand_in_lookback@${D0}`, 'AAA:decision_margin'],
    });
  });

  it('a stand-in a later run refuses: its canonical bar is removed, the day and the days after it are red', async () => {
    const D0 = S[10]!;
    // Records from D0 (set before anything is recorded: the date cannot change once registered).
    const g = await graded({ gap: D0, recordsFrom: D0 });
    // The first (full) check accepted s's bar for D0: a canonical stand-in, yellow. It counts as
    // the bootstrap for the health report.
    await g.db
      .update(schema.jobRuns)
      .set({ jobType: 'bootstrap' })
      .where(eq(schema.jobRuns.id, g.runId));
    await finishRun(g.db, g.runId, { ok: true, datesProcessed: [S.at(-1)!] });
    const [stood] = await g.db.select().from(schema.bars).where(g.bar('AAA', D0));
    expect(stood).toMatchObject({ standIn: true, source: 's', status: 'yellow' });
    // A second secondary now disagrees on D0 by 1%: the stand-in is refused. The daily run's
    // window (10 sessions before its target, S[14]) leaves D0 out, so only the removal stores
    // D0's red grade.
    await storeRawBars(g.db, {
      symbolId: g.ids.AAA,
      source: 's2',
      bars: series(S.map((_, i) => 100 + i)).map((b) =>
        b.date === D0 ? { ...b, close: b.close * 1.01, high: b.high! * 1.01 } : b,
      ),
      runId: null,
      fetchedAt: 't',
    });
    const daily = await startRun(g.db, 'daily', new Date(Date.now() + 60_000));
    const checked = await verify(g.db, {
      runId: daily,
      sessions,
      mode: 'daily',
      from: sessions.before(S.at(-1)!, 10),
      to: S.at(-1)!,
    });
    await finishRun(g.db, daily, { ok: true, datesProcessed: [S.at(-1)!] });
    expect(checked.removedCanonical).toEqual([
      { ticker: 'AAA', date: D0, source: 's', standIn: true, close: 110, status: 'yellow' },
    ]);
    expect(await g.db.select().from(schema.bars).where(g.bar('AAA', D0))).toEqual([]);
    // The stand-in record and the raw bars stay.
    expect(
      await g.db.select().from(schema.standIns).where(eq(schema.standIns.symbolId, g.ids.AAA)),
    ).toHaveLength(1);
    // `pnpm health` shows D0 as the daily run graded it now, not the bootstrap's yellow.
    const [report] = await healthReport(g.db, { dates: [D0], sessions });
    expect(report).toMatchObject({ run: { id: daily }, overall: { status: 'red' } });
    expect(report!.symbols).toEqual([
      {
        ticker: 'AAA',
        grade: { status: 'red', reasons: expect.arrayContaining(['primary_missing']) },
      },
    ]);
    // D0 itself (catch-up from D0) and every day after it in the window: the safe state.
    const record = await g.record();
    expect(record.map((e) => e.date)).toEqual(S.slice(10, 21));
    expect(record.every((e) => e.allocation === 'Safe state' && e.dataStatus === 'red')).toBe(true);
    expect(record[0]!.reasons).toContain('AAA:primary_missing');
    expect(record.at(-1)!.reasons).toContain(`AAA:lookback_red@${D0}`);
  });

  it('a window session with no canonical bar is red whatever its stored grade says', async () => {
    const { db, runId, ids, bar, record } = await graded();
    // As if a run stopped after removing the bar: the latest stored grade is an older yellow.
    await db.delete(schema.bars).where(bar('AAA', S[18]!));
    await db.insert(schema.dataHealth).values({
      runId,
      date: S[18]!,
      symbolId: ids.AAA,
      status: 'yellow',
      reasons: ['stand_in@s'],
    });
    expect((await record())[0]).toMatchObject({
      allocation: 'Safe state',
      dataStatus: 'red',
      reasons: [`AAA:lookback_missing@${S[18]}`],
    });
  });

  it('a primary bar on a closed day in the window: not read, so the normal decision (its day stays red)', async () => {
    // Saturday 01-31, between S[19] and T, far above both (were it read, T would be below its
    // 2-day SMA: Calm, and its red grade in the window the safe state).
    const saturday = { ...series([1000])[0]!, date: '2026-01-31' };
    const { db, ids, record } = await graded({ closed: [saturday] });
    expect(await record()).toEqual([
      { date: T, allocation: 'Risk on', dataStatus: 'green', safeStateApplied: false, reasons: [] },
    ]);
    const gradedSat = await db
      .select()
      .from(schema.dataHealth)
      .where(
        and(eq(schema.dataHealth.symbolId, ids.AAA), eq(schema.dataHealth.date, '2026-01-31')),
      );
    expect(gradedSat.map((h) => h.status)).toEqual(['red']);
  });

  for (const c of [
    { event: { splitFactor: 2 }, name: 'a 2:1 split' },
    { event: { divCash: 1 }, name: 'a dividend' },
  ]) {
    for (const closedInSecondary of [false, true]) {
      it(`${c.name} on a Saturday primary bar${closedInSecondary ? ' (the secondary dates it Saturday too)' : ''}: the next session red, the safe state`, async () => {
        // Saturday 01-31, between S[19] and T: its event is in no canonical bar, so T (the
        // session after it) is red, and the day after T reads it in its re-check window.
        const saturday = { ...series([119])[0]!, date: '2026-01-31', ...c.event };
        const { record } = await graded({ closed: [saturday], closedInSecondary });
        expect(await record()).toEqual([
          {
            date: T,
            allocation: 'Safe state',
            dataStatus: 'red',
            safeStateApplied: true,
            reasons: expect.arrayContaining(['AAA:closed_day_event@2026-01-31']),
          },
        ]);
        expect((await record(S[21]!)).at(-1)).toMatchObject({
          date: S[21],
          safeStateApplied: true,
          reasons: expect.arrayContaining([`AAA:lookback_red@${T}`]),
        });
      });
    }
  }

  it('a canonical row stored on a closed day in the window (left from before) is not read', async () => {
    const { db, ids, record } = await graded();
    await db.insert(schema.bars).values({
      symbolId: ids.AAA,
      date: '2026-01-31',
      close: 1000,
      adjClose: 10,
      source: 'p',
      status: 'red',
    });
    expect(await record()).toEqual([
      { date: T, allocation: 'Risk on', dataStatus: 'green', safeStateApplied: false, reasons: [] },
    ]);
  });

  it("a window session before the ticker's first canonical bar counts for nothing", async () => {
    // AAA's history starts at S[15]: T's window (S[10]-S[19]) has 5 sessions before it.
    const { record } = await graded({ from: 15 });
    expect(await record()).toEqual([
      { date: T, allocation: 'Risk on', dataStatus: 'green', safeStateApplied: false, reasons: [] },
    ]);
  });

  it('a daily check after a full one grades every canonical bar: no NULL status is left', async () => {
    const { db, record } = await graded();
    await db.update(schema.bars).set({ status: null });
    await verify(db, {
      runId: await startRun(db, 'daily'),
      sessions,
      mode: 'daily',
      from: sessions.before(T, 10),
      to: T,
    });
    const statuses = await db
      .select({ date: schema.bars.date, status: schema.bars.status })
      .from(schema.bars)
      .where(lte(schema.bars.date, T));
    expect(statuses.length).toBe(2 * 21);
    expect(statuses.filter((r) => r.status === null)).toEqual([]);
    expect((await record())[0]).toMatchObject({ allocation: 'Risk on', dataStatus: 'green' });
  });

  it('a stand-in correction keeps a day still red in the safe state (lookback red)', async () => {
    const { db, version, runId, ids, bar, record } = await graded();
    await db.update(schema.bars).set({ status: 'red' }).where(bar('AAA', S[17]!));
    // T's AAA bar was a stand-in in this run, corrected 1% by the primary in a later one.
    await db.insert(schema.standIns).values({
      symbolId: ids.AAA,
      date: T,
      source: 's',
      close: 120 * 1.01,
      band: 0.001,
      basis: 'index',
      runId,
    });
    expect((await record())[0]).toMatchObject({ allocation: 'Safe state' });
    await db
      .update(schema.standIns)
      .set({
        primaryClose: 120,
        deviation: 0.01,
        resolvedAt: new Date(Date.now() + 1000).toISOString(),
        resolvedRunId: await startRun(db, 'daily'),
      })
      .where(eq(schema.standIns.symbolId, ids.AAA));
    expect(await annotateStandInCorrections(db, null, sessions)).toMatchObject({ annotations: 1 });
    const [a] = await annotationsOf(db, version.id, 'stand_in_corrected');
    expect(a!.detail).toMatchObject({
      recordedAllocation: 'Safe state',
      correctedAllocation: 'Safe state',
      differs: false,
    });
  });
});
