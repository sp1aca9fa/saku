import { Sessions } from '@saku/data';
import { finishRun, schema, seedSourceRoles, startRun, symbolId, upsertSymbols } from '@saku/db';
import { testDb } from '@saku/db/testing';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  GATE,
  type SpikeDay,
  type SpikeReport,
  spikeFrom,
  spikeHash,
  spikeReport,
  spikeStart,
  spikeTo,
  verdict,
  windowVerdict,
} from './spike';

type Result = typeof schema.checkResults.$inferInsert;

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2025-12-01',
  validTo: '2026-12-31',
  holidays: [],
});

type Db = Awaited<ReturnType<typeof testDb>>;
let clock = 0;

/** A daily run for `target` storing results per date (its window); started in call order. */
async function runFor(
  db: Db,
  target: string,
  byDate: Record<string, Omit<Result, 'runId' | 'date'>[]>,
  o: { ok?: boolean; finished?: boolean } = {},
) {
  const runId = await startRun(
    db,
    'daily',
    new Date(Date.UTC(2026, 0, 1) + ++clock * 1000),
    target,
  );
  if (o.finished !== false)
    await finishRun(db, runId, { ok: o.ok ?? true, datesProcessed: [target] });
  for (const [date, results] of Object.entries(byDate)) {
    if (results.length)
      await db.insert(schema.checkResults).values(results.map((r) => ({ ...r, runId, date })));
  }
  return runId;
}

const day = (
  db: Db,
  date: string,
  results: Omit<Result, 'runId' | 'date'>[],
  o: { ok?: boolean; finished?: boolean } = {},
) => runFor(db, date, { [date]: results }, o);

async function setup(o: { indexed?: boolean } = {}) {
  const db = await testDb();
  await upsertSymbols(db, [
    {
      ticker: 'AAA',
      tier: 0,
      assetClass: 'equity',
      currency: 'USD',
      leverageFactor: 1,
      ...(o.indexed && { indexSeries: 'IDX' }),
    },
  ]);
  await seedSourceRoles(db, [
    { key: 'p', dataKind: 'bars', suggestedRole: 'primary' },
    { key: 's', dataKind: 'bars', suggestedRole: 'secondary' },
  ]);
  return { db, aaa: (await symbolId(db, 'AAA'))! };
}

const ok = (
  layer: 'A' | 'B' | 'C',
  checkName: string,
  source: string | null = null,
): Omit<Result, 'runId' | 'date'> => ({
  layer,
  checkName,
  source,
  status: 'green',
});

describe('spikeReport', () => {
  it('computes the gate from each day’s latest daily run', async () => {
    const db = await testDb();
    await upsertSymbols(db, [
      { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    ]);
    await seedSourceRoles(db, [
      { key: 'p', dataKind: 'bars', suggestedRole: 'primary' },
      { key: 's', dataKind: 'bars', suggestedRole: 'secondary' },
    ]);
    const good = [
      ok('A', 'bar_valid', 'p'),
      ok('B', 'close_match', 's'),
      ok('C', 'leverage_track'),
    ];
    await day(db, '2026-01-05', good);
    // The secondary missed a day: not available, and B is not counted for that day.
    const missed = await day(db, '2026-01-06', [
      ok('A', 'bar_valid', 'p'),
      {
        layer: 'B',
        checkName: 'close_match',
        source: 's',
        status: 'yellow',
        message: 'no secondary bar',
      },
      ok('C', 'leverage_track'),
    ]);
    // A run that stored nothing, then a later rerun for the same date: the rerun counts.
    await day(db, '2026-01-07', []);
    await day(db, '2026-01-07', good);

    const report = await spikeReport(db, { sessions });
    expect(report.days.map((d) => [d.date, d.primaryOk, d.available.s])).toEqual([
      ['2026-01-05', true, true],
      ['2026-01-06', true, false],
      ['2026-01-07', true, true],
    ]);
    expect(report.availability.s).toBeCloseTo(2 / 3, 12);
    expect(report.layerB).toEqual({ days: 2, passed: 2 });
    expect(report.layerC).toEqual({ days: 3, passed: 3 });
    expect(report.passed).toBe(false); // 67% availability is below 95%
    // Stored as `close_match` before `secondary_missing` existed: listed as that check.
    expect(report.days[1]!.nonGreen).toEqual([
      {
        layer: 'B',
        check: 'secondary_missing',
        source: 's',
        status: 'yellow',
        message: 'no secondary bar',
        runId: missed,
      },
    ]);
  });

  // Requirements 04 "Red re-check before execution": a re-check run is the daily job again for a
  // day already processed (after the gate); the gate counting leaves it out.
  it('leaves red re-check runs out: the day is judged by its own runs', async () => {
    const { db } = await setup();
    const bad: Omit<Result, 'runId' | 'date'> = {
      layer: 'B',
      checkName: 'close_match',
      source: 's',
      status: 'red',
    };
    const own = await day(db, '2026-01-05', [ok('A', 'bar_valid', 'p'), bad]);
    const recheck = await startRun(
      db,
      'daily',
      new Date(Date.UTC(2026, 0, 1) + ++clock * 1000),
      '2026-01-05',
      { recheck: true },
    );
    await finishRun(db, recheck, { ok: true, datesProcessed: ['2026-01-05'] });
    await db.insert(schema.checkResults).values(
      [ok('A', 'bar_valid', 'p'), ok('B', 'close_match', 's')].map((r) => ({
        ...r,
        runId: recheck,
        date: '2026-01-05',
      })),
    );
    const report = await spikeReport(db, { sessions });
    expect(report.days.map((d) => [d.date, d.runId, d.layerBPass])).toEqual([
      ['2026-01-05', own, false],
    ]);
  });

  // A missing secondary bar is `secondary_missing` now; results stored before carry it as a
  // `close_match` with the message 'no secondary bar'. Both count the same: the secondary is not
  // available that day (also when another symbol's close was compared), and layer B is not passed.
  const missingBar = {
    current: { checkName: 'secondary_missing', message: 'no secondary bar' },
    stored: { checkName: 'close_match', message: 'no secondary bar' },
  };
  for (const [form, m] of Object.entries(missingBar)) {
    it(`counts a missing secondary bar the same way (${form} form)`, async () => {
      const { db, aaa } = await setup();
      await upsertSymbols(db, [
        { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
      ]);
      const bbb = (await symbolId(db, 'BBB'))!;
      const both = (r: Omit<Result, 'runId' | 'date'>) => [
        { ...r, symbolId: aaa },
        { ...r, symbolId: bbb },
      ];
      const good = [
        ...both(ok('A', 'bar_valid', 'p')),
        ...both(ok('B', 'close_match', 's')),
        ...both(ok('C', 'leverage_track')),
      ];
      const missing = { layer: 'B' as const, source: 's', status: 'yellow' as const, ...m };
      await day(db, '2026-01-05', good);
      // Every symbol's secondary bar missing.
      await day(db, '2026-01-06', [
        ...both(ok('A', 'bar_valid', 'p')),
        ...both(missing),
        ...both(ok('C', 'leverage_track')),
      ]);
      // One symbol's close compared, the other's bar missing.
      await day(db, '2026-01-07', [
        ...both(ok('A', 'bar_valid', 'p')),
        { ...ok('B', 'close_match', 's'), symbolId: aaa },
        { ...missing, symbolId: bbb },
        ...both(ok('C', 'leverage_track')),
      ]);
      const report = await spikeReport(db, { sessions });
      expect(report.days.map((d) => [d.date, d.available.s, d.layerBPass])).toEqual([
        ['2026-01-05', true, true],
        ['2026-01-06', false, false],
        ['2026-01-07', false, false],
      ]);
      expect(report.availability.s).toBeCloseTo(1 / 3, 12);
      expect(report.layerB).toEqual({ days: 1, passed: 1 });
      expect(report.days[2]!.nonGreen.map((r) => [r.check, r.status, r.message])).toEqual([
        ['secondary_missing', 'yellow', 'no secondary bar'],
      ]);
    });
  }

  it('counts every session in the range; one without a finished run fails (no run)', async () => {
    const db = await testDb();
    await upsertSymbols(db, [
      { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    ]);
    await seedSourceRoles(db, [
      { key: 'p', dataKind: 'bars', suggestedRole: 'primary' },
      { key: 's', dataKind: 'bars', suggestedRole: 'secondary' },
    ]);
    const good = [
      ok('A', 'bar_valid', 'p'),
      ok('B', 'close_match', 's'),
      ok('C', 'leverage_track'),
    ];
    await day(db, '2026-01-05', good);
    // 01-06: no run at all. 01-07: a run still going (or crashed): not finished, no run.
    await day(db, '2026-01-07', good, { finished: false });
    // 01-08: a run that finished failed (a source incomplete) counts by what it stored.
    await day(db, '2026-01-08', good, { ok: false });
    // 01-09 and 01-12 (a weekend between): no run, inside the range the caller names.

    const report = await spikeReport(db, { sessions, to: '2026-01-12' });
    expect(report.days.map((d) => [d.date, d.primaryOk, d.reason ?? null])).toEqual([
      ['2026-01-05', true, null],
      ['2026-01-06', false, 'no_run'],
      ['2026-01-07', false, 'no_run'],
      ['2026-01-08', true, null],
      ['2026-01-09', false, 'no_run'],
      ['2026-01-12', false, 'no_run'],
    ]);
    const missing = report.days[1]!;
    expect(missing).toMatchObject({
      runId: null,
      available: { s: false },
      layerBPass: false,
      layerCPass: false,
    });
    expect(report.primaryOkDays).toBe(2);
    expect(report.availability.s).toBeCloseTo(2 / 6, 12);
    expect(report.layerB).toEqual({ days: 2, passed: 2 });
    expect(report.layerC).toEqual({ days: 6, passed: 2 });
    expect(report.passed).toBe(false);
  });

  it('reports nothing measured as not passed', async () => {
    const db = await testDb();
    const report = await spikeReport(db, { sessions });
    expect(report).toMatchObject({ days: [], primaryOkDays: 0, passed: false });
  });

  it('starts at the earliest daily run of any status (a crashed first run counts as no run)', async () => {
    const { db } = await setup();
    const good = [ok('A', 'bar_valid', 'p'), ok('B', 'close_match', 's')];
    await day(db, '2026-01-02', good, { finished: false });
    await day(db, '2026-01-05', good);
    const report = await spikeReport(db, { sessions });
    expect(report.days.map((d) => [d.date, d.reason ?? null])).toEqual([
      ['2026-01-02', 'no_run'],
      ['2026-01-05', null],
    ]);
  });

  it('a secondary is available when any finished run for the day got its bars', async () => {
    const { db } = await setup();
    await day(db, '2026-01-05', [ok('A', 'bar_valid', 'p'), ok('B', 'close_match', 's')], {
      ok: false,
    });
    // A rerun the same day no longer gets the secondary's bar: it was available that day.
    await day(db, '2026-01-05', [
      ok('A', 'bar_valid', 'p'),
      {
        layer: 'B',
        checkName: 'close_match',
        source: 's',
        status: 'yellow',
        message: 'no secondary bar',
      },
    ]);
    const report = await spikeReport(db, { sessions });
    expect(report.days[0]).toMatchObject({ available: { s: true }, layerBPass: false });
    expect(report.availability.s).toBe(1);
  });

  it('a dividend a late-listing secondary has not listed yet: green passes layer B, yellow fails (C20)', async () => {
    const { db } = await setup();
    const pending = (status: 'green' | 'yellow') => ({
      ...ok('B', 'dividend_pending', 's'),
      status,
      message: 'not listed by s yet',
    });
    const base = [ok('A', 'bar_valid', 'p'), ok('B', 'close_match', 's')];
    await day(db, '2026-01-05', [...base, pending('green')]);
    await day(db, '2026-01-06', [...base, pending('yellow')]);
    const report = await spikeReport(db, { sessions });
    expect(report.days.map((d) => [d.date, d.available.s, d.layerBPass])).toEqual([
      ['2026-01-05', true, true],
      ['2026-01-06', true, false],
    ]);
    expect(report.days[1]!.nonGreen).toMatchObject([
      { layer: 'B', check: 'dividend_pending', source: 's', status: 'yellow' },
    ]);
  });

  it('the open session is pending, not failed, until its run finishes', async () => {
    const { db } = await setup();
    const good = [
      ok('A', 'bar_valid', 'p'),
      ok('B', 'close_match', 's'),
      ok('C', 'leverage_track'),
    ];
    await day(db, '2026-01-05', good);
    // The target's run is still going.
    await day(db, '2026-01-06', good, { finished: false });
    const report = await spikeReport(db, { sessions, to: '2026-01-06', open: '2026-01-06' });
    expect(report.days.map((d) => [d.date, d.reason ?? null])).toEqual([
      ['2026-01-05', null],
      ['2026-01-06', 'pending'],
    ]);
    // The verdict covers the judged sessions; the pending one is listed, never counted.
    expect(report.primaryOkDays).toBe(1);
    expect(report.layerC).toEqual({ days: 1, passed: 1 });
    // The ratios hold, but one judged session is far from the 20 the gate needs.
    expect(report).toMatchObject({
      pending: 1,
      through: '2026-01-05',
      judged: 1,
      ratiosMet: true,
      passed: false,
    });
    // Once the window closed (the next target), the same session is a failure.
    const later = await spikeReport(db, { sessions, to: '2026-01-07', open: '2026-01-07' });
    expect(later.days[1]).toMatchObject({ date: '2026-01-06', reason: 'no_run' });
  });

  it("reads layer C from the latest run covering the date, so the next run's index check counts", async () => {
    const { db, aaa } = await setup({ indexed: true });
    const base = [
      { ...ok('A', 'bar_valid', 'p'), symbolId: aaa },
      { ...ok('B', 'close_match', 's'), symbolId: aaa },
    ];
    const index = { ...ok('C', 'index_match', 'idx'), symbolId: aaa };
    // The run for 01-05 has no index value for it yet (published after the run).
    await day(db, '2026-01-05', base);
    // The next daily target (01-06) is open: its run can still check 01-05.
    let report = await spikeReport(db, { sessions, open: '2026-01-06' });
    expect(report.days[0]).toMatchObject({ layerCPass: false, layerCPending: true });
    expect(report).toMatchObject({ pending: 1, passed: false, layerC: { days: 0, passed: 0 } });
    expect(report.through).toBeUndefined();
    // Left out by --from while its index can still arrive: not judged yet, never counted as clean.
    const later = await spikeReport(db, { sessions, open: '2026-01-06', from: '2026-01-06' });
    expect(later.leftOut).toEqual({ from: '2026-01-06', sessions: 1, failed: 0, notJudged: 1 });

    // The next run checks 01-05 in its window; 01-06 now waits for the index.
    const next = await runFor(db, '2026-01-06', {
      '2026-01-05': [...base, index],
      '2026-01-06': base,
    });
    report = await spikeReport(db, { sessions, open: '2026-01-07' });
    expect(report.days.map((d) => [d.date, d.layerCPass, d.layerCPending ?? false])).toEqual([
      ['2026-01-05', true, false],
      ['2026-01-06', false, true],
    ]);
    expect(report.days[0]!.layerCRunId).toBe(next);
    expect(report.layerC).toEqual({ days: 1, passed: 1 });
    expect(report).toMatchObject({ through: '2026-01-05', ratiosMet: true, pending: 1 });

    // A later run that stored nothing for 01-06 did not check it: still pending.
    await runFor(db, '2026-01-07', { '2026-01-07': [...base, index] });
    report = await spikeReport(db, { sessions, open: '2026-01-08' });
    expect(report.days[1]).toMatchObject({ date: '2026-01-06', layerCPending: true });
    // Pending from 01-06 on: 01-07 is listed, not judged, though its own layer C is green.
    expect(report).toMatchObject({ through: '2026-01-05', pending: 2 });

    // A later run that stored 01-06 without an index result: no longer pending, not passed.
    await runFor(db, '2026-01-08', { '2026-01-06': base, '2026-01-08': [...base, index] });
    report = await spikeReport(db, { sessions, open: '2026-01-09' });
    expect(report.days[1]).toMatchObject({
      date: '2026-01-06',
      layerCPass: false,
      layerCReason: 'index_never_arrived',
    });
    expect(report.days[1]!.layerCPending).toBeUndefined();
    // 01-08's own run had its index (the test's simplification): judged through 01-08.
    expect(report.layerC).toEqual({ days: 4, passed: 3 });
    expect(report).toMatchObject({ through: '2026-01-08', pending: 0, passed: false });
  });

  it('a failure at decision time is never dropped by a later index check', async () => {
    const { db, aaa } = await setup({ indexed: true });
    const base = [
      { ...ok('A', 'bar_valid', 'p'), symbolId: aaa },
      { ...ok('B', 'close_match', 's'), symbolId: aaa },
    ];
    const green = { ...ok('C', 'index_match', 'idx'), symbolId: aaa };
    const stale = { ...green, checkName: 'index_unavailable', status: 'yellow' as const };
    // The day's own run could not check the index (yellow); the next run's check is green.
    const own = await day(db, '2026-01-05', [...base, stale]);
    await runFor(db, '2026-01-06', {
      '2026-01-05': [...base, green],
      '2026-01-06': [...base, green],
    });
    let report = await spikeReport(db, { sessions });
    expect(report.days[0]).toMatchObject({ layerCPass: false });
    expect(report.days[0]!.nonGreen).toEqual([
      expect.objectContaining({ check: 'index_unavailable', status: 'yellow', runId: own }),
    ]);

    // Green at decision time, the later index check red: not passed, listed with its run.
    const db2 = (await setup({ indexed: true })).db;
    await day(db2, '2026-01-05', [...base, green]);
    const later = await runFor(db2, '2026-01-06', {
      '2026-01-05': [...base, { ...green, status: 'red' as const }],
      '2026-01-06': [...base, green],
    });
    report = await spikeReport(db2, { sessions });
    expect(report.days[0]).toMatchObject({ layerCPass: false, layerCRunId: later });
    expect(report.days[0]!.nonGreen).toEqual([
      expect.objectContaining({ check: 'index_match', status: 'red', runId: later }),
    ]);
  });

  it('a pending index result stops waiting once no future run can cover the date', async () => {
    const { db, aaa } = await setup({ indexed: true });
    const base = [
      { ...ok('A', 'bar_valid', 'p'), symbolId: aaa },
      { ...ok('B', 'close_match', 's'), symbolId: aaa },
    ];
    const index = { ...ok('C', 'index_match', 'idx'), symbolId: aaa };
    // 01-05 has no index result; 01-06's run stored only its own date; then an outage.
    await day(db, '2026-01-05', base);
    await day(db, '2026-01-06', [...base, index]);

    // Open 01-19: its window (10 sessions before, 01-05, through 01-19) still covers 01-05.
    let report = await spikeReport(db, { sessions, to: '2026-01-19', open: '2026-01-19' });
    expect(report.days[0]).toMatchObject({ date: '2026-01-05', layerCPending: true });
    expect(report.days[0]!.layerCReason).toBeUndefined();
    expect(report).toMatchObject({ judged: 0, pending: 11, passed: false });
    expect(report.through).toBeUndefined();

    // Open 01-20: the earliest any future run reaches is 01-06, so 01-05 is judged not passed,
    // and the later sessions are judged normally (the outage days fail as no run).
    report = await spikeReport(db, { sessions, to: '2026-01-20', open: '2026-01-20' });
    expect(report.days[0]).toMatchObject({
      date: '2026-01-05',
      layerCPass: false,
      layerCReason: 'index_never_arrived',
    });
    expect(report.days[0]!.layerCPending).toBeUndefined();
    expect(report.days[1]).toMatchObject({ date: '2026-01-06', layerCPass: true });
    expect(report.days.slice(2, -1).every((d) => d.reason === 'no_run')).toBe(true);
    expect(report.days.at(-1)).toMatchObject({ date: '2026-01-20', reason: 'pending' });
    expect(report).toMatchObject({
      through: '2026-01-19',
      judged: 11,
      pending: 1,
      layerC: { days: 11, passed: 1 },
      passed: false,
    });

    // Without an open session no future run is known: nothing waits.
    report = await spikeReport(db, { sessions, to: '2026-01-06' });
    expect(report.days[0]).toMatchObject({ layerCReason: 'index_never_arrived' });
    expect(report).toMatchObject({ judged: 2, pending: 0 });
  });

  it('passes only with at least 20 judged sessions', async () => {
    expect(GATE.sessions).toBe(20);
    const { db } = await setup();
    const good = [
      ok('A', 'bar_valid', 'p'),
      ok('B', 'close_match', 's'),
      ok('C', 'leverage_track'),
    ];
    const dates = sessions.between('2026-01-05', '2026-01-30');
    expect(dates).toHaveLength(20);
    const after = async (n: number) => {
      const to = dates[n - 1]!;
      return spikeReport(db, { sessions, to, open: sessions.after(to) });
    };
    for (const d of dates) await day(db, d, good);
    // Three green sessions: every ratio met, not passed.
    expect(await after(3)).toMatchObject({ judged: 3, ratiosMet: true, passed: false });
    expect(await after(19)).toMatchObject({ judged: 19, ratiosMet: true, passed: false });
    expect(await after(20)).toMatchObject({
      judged: 20,
      ratiosMet: true,
      passed: true,
      through: '2026-01-30',
    });
  });

  it('--from starts the count at the first session on or after it; earlier ones are left out', async () => {
    const { db } = await setup();
    const good = [
      ok('A', 'bar_valid', 'p'),
      ok('B', 'close_match', 's'),
      ok('C', 'leverage_track'),
    ];
    // An earlier failing stretch (01-05 without a run, 01-06 primary failed) before the count.
    await day(db, '2026-01-02', good, { finished: false });
    await day(db, '2026-01-06', [ok('B', 'close_match', 's')]);
    await day(db, '2026-01-12', good);
    await day(db, '2026-01-13', good);

    // A Saturday: the count starts at the Monday after.
    const from = spikeFrom(sessions, '2026-01-10', '2026-01-13');
    expect(from).toEqual({ date: '2026-01-12' });
    const report = await spikeReport(db, {
      sessions,
      to: '2026-01-13',
      open: '2026-01-13',
      from: (from as { date: string }).date,
    });
    expect(report.days.map((d) => d.date)).toEqual(['2026-01-12', '2026-01-13']);
    expect(report).toMatchObject({ judged: 2, primaryOkDays: 2, ratiosMet: true });
    // What it left out: the sessions earlier daily runs targeted (01-02 crashed, 01-06 primary
    // failed), both failed.
    expect(report.leftOut).toEqual({ from: '2026-01-12', sessions: 2, failed: 2, notJudged: 0 });
    // Without --from nothing is left out.
    expect((await spikeReport(db, { sessions, to: '2026-01-13' })).leftOut).toBeUndefined();

    // Refused: not a date, outside the calendar, after the target.
    expect(spikeFrom(sessions, '2026-1-12', '2026-01-13')).toHaveProperty('error');
    expect(spikeFrom(sessions, '2026-02-30', '2026-01-13')).toHaveProperty('error');
    expect(spikeFrom(sessions, '2025-06-01', '2026-01-13')).toHaveProperty('error');
    expect(spikeFrom(sessions, '2026-01-14', '2026-01-13')).toHaveProperty('error');
    expect(spikeFrom(sessions, '2026-01-13', '2026-01-13')).toEqual({ date: '2026-01-13' });
  });

  it('words the verdict with the judged count and any ratio unmet so far', () => {
    const met = {
      primaryOkDays: 0,
      availability: { s: 1 },
      layerB: { days: 0, passed: 0 },
      layerC: { days: 0, passed: 0 },
      passed: false,
    };
    const all = (n: number) => ({
      ...met,
      judged: n,
      primaryOkDays: n,
      layerB: { days: n, passed: n },
      layerC: { days: n, passed: n },
    });
    expect(verdict({ ...met, judged: 0 })).toBe('not passed yet: 0 of 20 sessions judged');
    expect(verdict({ ...all(3), through: '2026-01-07' })).toBe(
      'not passed yet: 3 of 20 sessions judged',
    );
    // Ten sessions, the secondary available on 9, layer C passed on 9: named, shares rounded down.
    expect(
      verdict({
        ...all(10),
        availability: { s: 0.9, t: 0.5 },
        layerB: { days: 9, passed: 9 },
        layerC: { days: 10, passed: 9 },
        through: '2026-01-16',
      }),
    ).toBe(
      'not passed yet: 10 of 20 sessions judged (secondary available 90% < 95%, layer C 90% < 99% so far)',
    );
    expect(verdict({ ...all(10), primaryOkDays: 9, layerB: { days: 0, passed: 0 } })).toBe(
      'not passed yet: 10 of 20 sessions judged (primary ok 90% < 100%, layer B not measured (no session with a secondary) so far)',
    );
    // A share just under its threshold never reads as reaching it.
    expect(
      verdict({ ...all(10), layerB: { days: 10, passed: 9.899 }, through: '2026-01-16' }),
    ).toBe('not passed yet: 10 of 20 sessions judged (layer B 98.9% < 99% so far)');
    expect(verdict({ ...all(20), passed: true, through: '2026-01-30' })).toBe(
      'passed through 2026-01-30 (20 sessions judged, gate needs 20)',
    );
    expect(verdict({ ...all(35), layerC: { days: 35, passed: 34 }, through: '2026-02-20' })).toBe(
      'not passed (35 sessions judged, gate needs 20; layer C 97.1% < 99%)',
    );
  });
});

// `pnpm spike --to` (C79 (1a) as an option of the tool): the window judged once; the primary from
// the day runs, availability from any run that day, layer B from the decided-on run, index from
// each target's decided-on run.
describe('spikeReport with firstRun (--to)', () => {
  const indexed = async () => {
    const { db, aaa } = await setup({ indexed: true });
    const base = [
      { ...ok('A', 'bar_valid', 'p'), symbolId: aaa },
      { ...ok('B', 'close_match', 's'), symbolId: aaa },
      ok('C', 'leverage_track'),
    ];
    const index = { ...ok('C', 'index_match', 'idx'), symbolId: aaa };
    return { db, aaa, base, index };
  };
  const missing = (symbolId: number): Omit<Result, 'runId' | 'date'> => ({
    layer: 'B',
    checkName: 'secondary_missing',
    source: 's',
    status: 'yellow',
    symbolId,
  });

  it('reads each session from its day runs; later differing runs change nothing', async () => {
    const { db, aaa, base, index } = await indexed();
    const first = await day(db, '2026-01-05', [...base, index]);
    // The run for the daily target has started (else not final, rule 5).
    await runFor(db, '2026-01-06', {}, { finished: false });
    const opts = { sessions, to: '2026-01-05', open: '2026-01-06', firstRun: true };
    const before = await spikeReport(db, opts);
    expect(before.window).toEqual({ from: '2026-01-05', to: '2026-01-05' });
    expect(before.days).toEqual([
      {
        date: '2026-01-05',
        runId: first,
        layerCRunId: null,
        layerCRunIds: [first],
        primaryOk: true,
        available: { s: true },
        layerBPass: true,
        layerCPass: true,
        nonGreen: [],
      },
    ]);
    expect(windowVerdict(before)).toBe(
      'final; not passed: the window holds 1 session, the gate needs 20',
    );

    // A forced rerun for 01-05 after its success and after the 01-06 run started (secondary bar
    // missing, layer C red; left out, rule 5), then
    // the next daily run with a red index check for 01-05 and a failing day of its own after --to.
    await day(db, '2026-01-05', [
      { ...ok('A', 'bar_valid', 'p'), symbolId: aaa },
      missing(aaa),
      { ...ok('C', 'leverage_track'), status: 'red' },
    ]);
    await runFor(db, '2026-01-06', {
      '2026-01-05': [...base, { ...index, status: 'red' }],
      '2026-01-06': [{ ...ok('B', 'close_match', 's'), status: 'red', symbolId: aaa }],
    });
    const after = await spikeReport(db, opts);
    expect(after.days).toEqual(before.days);
    expect(windowVerdict(after)).toBe(windowVerdict(before));
    expect(spikeHash(after)).toBe(spikeHash(before));
    // Nothing after --to is listed or counted, though a run for 01-06 exists.
    expect(after).toMatchObject({ judged: 1, pending: 0, through: '2026-01-05' });

    // As built, the latest runs count: the same session fails layers B and C; no window, no hash.
    const asBuilt = await spikeReport(db, { sessions, to: '2026-01-05', open: '2026-01-06' });
    expect(asBuilt.days[0]).toMatchObject({ available: { s: true }, layerBPass: false });
    expect(asBuilt.days[0]).toMatchObject({ layerCPass: false });
    expect(asBuilt.window).toBeUndefined();
    expect(asBuilt.configuration).toBeUndefined();
    expect(spikeHash(asBuilt)).toBeUndefined();
  });

  it('a failed scheduled run followed by a successful retry reads the retry', async () => {
    const { db, aaa, base } = await indexed();
    // 20:20: a quota stop, primary short and the secondary missing; 21:20: everything.
    await day(db, '2026-01-05', [missing(aaa)], { ok: false });
    const retry = await day(db, '2026-01-05', base);
    const r = await spikeReport(db, { sessions, to: '2026-01-05', firstRun: true });
    expect(r.days[0]).toMatchObject({
      runId: retry,
      primaryOk: true,
      available: { s: true },
      layerBPass: true,
    });
  });

  it('every run failed: the primary and availability from any of them, layer B from the last', async () => {
    const { db, aaa } = await indexed();
    const bar = { ...ok('A', 'bar_valid', 'p'), symbolId: aaa };
    const close = { ...ok('B', 'close_match', 's'), symbolId: aaa };
    // The primary complete only in the second run, the secondary only in the first.
    await day(db, '2026-01-05', [{ ...bar, status: 'red' }, close], { ok: false });
    await day(db, '2026-01-05', [bar, missing(aaa)], { ok: false });
    const last = await day(db, '2026-01-05', [missing(aaa)], { ok: false });
    const r = await spikeReport(db, { sessions, to: '2026-01-05', firstRun: true });
    expect(r.days[0]).toMatchObject({
      runId: last,
      primaryOk: true,
      available: { s: true },
      layerBPass: false,
    });
    expect(r.days[0]!.reason).toBeUndefined();
  });

  it('a forced run after the day succeeded counts for availability only', async () => {
    const { db, aaa } = await indexed();
    const bar = { ...ok('A', 'bar_valid', 'p'), symbolId: aaa };
    const decided = await day(db, '2026-01-05', [bar, missing(aaa)]);
    // Started after the success: brings the secondary bar and a green layer B.
    await day(db, '2026-01-05', [bar, { ...ok('B', 'close_match', 's'), symbolId: aaa }]);
    const r = await spikeReport(db, { sessions, to: '2026-01-05', firstRun: true });
    // Availability from any run that day; layer B from the run the day was decided on.
    expect(r.days[0]).toMatchObject({ runId: decided, available: { s: true }, layerBPass: false });
    // As built, the latest run and any run count.
    const asBuilt = await spikeReport(db, { sessions, to: '2026-01-05' });
    expect(asBuilt.days[0]).toMatchObject({ available: { s: true }, layerBPass: true });
  });

  it('the open target with only failed runs is pending (a retry can still come)', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', [...base, index]);
    await day(db, '2026-01-06', base, { ok: false });
    const opts = { sessions, to: '2026-01-06', firstRun: true };
    let r = await spikeReport(db, { ...opts, open: '2026-01-06' });
    expect(r.days[1]).toMatchObject({ reason: 'pending' });
    expect(windowVerdict(r)).toBe(
      'not final: 1 session from 2026-01-06 on not counted yet (1 pending); not passed yet: 1 of 20 sessions judged',
    );
    // Once the target moved on, the failed runs are the day's runs: judged, not pending.
    r = await spikeReport(db, { ...opts, open: '2026-01-07' });
    expect(r.days[1]!.reason).toBeUndefined();
    expect(r.days[1]).toMatchObject({ primaryOk: true, layerCPending: true });
  });

  it('takes the index result from the first run that graded it; pending until one can', async () => {
    const { db, base, index } = await indexed();
    // The day's own run has no index value yet; the next target's window still covers 01-05.
    await day(db, '2026-01-05', base);
    const opts = { sessions, to: '2026-01-05', firstRun: true };
    let r = await spikeReport(db, { ...opts, open: '2026-01-06' });
    expect(r.days[0]).toMatchObject({ layerCPass: false, layerCPending: true });
    expect(windowVerdict(r)).toBe(
      'not final: 1 session from 2026-01-05 on not counted yet (1 pending); not passed yet: 0 of 20 sessions judged',
    );

    // A covering run without the fund's index result does not end the wait.
    await runFor(db, '2026-01-06', { '2026-01-05': base });
    r = await spikeReport(db, { ...opts, open: '2026-01-07' });
    expect(r.days[0]).toMatchObject({ layerCPass: false, layerCPending: true });
    // As built, it does: layer C judged, the index result never arrived.
    const asBuilt0 = await spikeReport(db, { sessions, to: '2026-01-05', open: '2026-01-07' });
    expect(asBuilt0.days[0]).toMatchObject({ layerCReason: 'index_never_arrived' });

    const graded = await runFor(db, '2026-01-07', { '2026-01-05': [...base, index] });
    const later = await runFor(db, '2026-01-08', {
      '2026-01-05': [...base, { ...index, status: 'red' }],
    });
    await runFor(db, '2026-01-09', {}, { finished: false });
    r = await spikeReport(db, { ...opts, open: '2026-01-09' });
    expect(r.days[0]).toMatchObject({ layerCRunIds: [graded], layerCPass: true, nonGreen: [] });
    expect(r.days[0]!.layerCPending).toBeUndefined();
    expect(windowVerdict(r)).toBe(
      'final; not passed: the window holds 1 session, the gate needs 20',
    );
    // As built, the latest covering run (the red one) counts.
    const asBuilt = await spikeReport(db, { sessions, to: '2026-01-05', open: '2026-01-09' });
    expect(asBuilt.days[0]).toMatchObject({ layerCRunId: later, layerCPass: false });
  });

  it('an index result that never arrived is final; a later run changes neither verdict nor hash', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', base);
    await runFor(db, '2026-01-06', { '2026-01-05': base });
    await runFor(db, '2026-01-20', {}, { finished: false });
    // 01-20: its window (10 sessions before) starts 01-06, past 01-05.
    const opts = { sessions, to: '2026-01-05', open: '2026-01-20', firstRun: true };
    const r = await spikeReport(db, opts);
    expect(r.days[0]).toMatchObject({ layerCPass: false, layerCReason: 'index_never_arrived' });
    expect(windowVerdict(r)).toBe(
      'final; not passed: the window holds 1 session, the gate needs 20',
    );
    // A later daily run (target 01-20) does not cover 01-05.
    await runFor(db, '2026-01-20', { '2026-01-20': [...base, index] });
    const again = await spikeReport(db, opts);
    expect(again.days).toEqual(r.days);
    expect(spikeHash(again)).toBe(spikeHash(r));
  });

  it('takes each fund’s index result from the first run that graded that fund', async () => {
    const { db, aaa } = await setup({ indexed: true });
    await upsertSymbols(db, [
      {
        ticker: 'BBB',
        tier: 0,
        assetClass: 'equity',
        currency: 'USD',
        leverageFactor: 1,
        indexSeries: 'IDY',
      },
    ]);
    const bbb = (await symbolId(db, 'BBB'))!;
    const own = [aaa, bbb].flatMap((id) => [
      { ...ok('A', 'bar_valid', 'p'), symbolId: id },
      { ...ok('B', 'close_match', 's'), symbolId: id },
    ]);
    const idx = (symbolId: number, status: 'green' | 'red' = 'green') => ({
      ...ok('C', 'index_match', 'idx'),
      symbolId,
      status,
    });
    await day(db, '2026-01-05', own);
    // R1 grades only AAA; R2 grades BBB, and AAA again, red: ignored for AAA.
    const r1 = await runFor(db, '2026-01-06', { '2026-01-05': [idx(aaa)] });
    const r2 = await runFor(db, '2026-01-07', { '2026-01-05': [idx(bbb), idx(aaa, 'red')] });
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-08',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({
      layerCRunIds: [r1, r2].sort(),
      layerCPass: true,
      nonGreen: [],
    });
    expect(r.days[0]!.layerCPending).toBeUndefined();
  });

  it('a yellow index_unavailable is the fund’s grading; a later green does not rescue the date', async () => {
    const { db, aaa, base, index } = await indexed();
    await day(db, '2026-01-05', base);
    const unavailable = {
      layer: 'C' as const,
      checkName: 'index_unavailable',
      source: 'idx',
      status: 'yellow' as const,
      message: 'no index value',
      symbolId: aaa,
    };
    const r1 = await runFor(db, '2026-01-06', { '2026-01-05': [unavailable] });
    await runFor(db, '2026-01-07', { '2026-01-05': [index] });
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-08',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({ layerCPass: false, layerCRunIds: [r1] });
    expect(r.days[0]!.nonGreen).toEqual([
      {
        layer: 'C',
        check: 'index_unavailable',
        source: 'idx',
        status: 'yellow',
        message: 'no index value',
        runId: r1,
      },
    ]);
  });

  it('leaves out a run for an older target started after a run for a later one', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', base);
    const r07 = await runFor(db, '2026-01-07', {
      '2026-01-05': [index],
      '2026-01-07': [...base, index],
    });
    // Started after the 01-07 run: neither a day run of 01-06 nor a grading run for 01-05.
    await runFor(db, '2026-01-06', {
      '2026-01-05': [{ ...index, status: 'red' }],
      '2026-01-06': [...base, index],
    });
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-06',
      open: '2026-01-07',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({ layerCRunIds: [r07], layerCPass: true, nonGreen: [] });
    expect(r.days[1]).toMatchObject({ runId: null, reason: 'no_run' });
  });

  it('a fund waits while the latest started run’s window still covers the date', async () => {
    const { db, base } = await indexed();
    await day(db, '2026-01-05', base);
    await runFor(db, '2026-01-06', { '2026-01-06': base });
    // The daily target 01-20 is past 01-05's reach, but a run for 01-06 can still grade it.
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-20',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({ layerCPass: false, layerCPending: true });
    expect(r.days[0]!.layerCReason).toBeUndefined();
  });

  it('not final while no daily run for the daily target has started', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', [...base, index]);
    const opts = { sessions, to: '2026-01-05', open: '2026-01-06', firstRun: true };
    const r = await spikeReport(db, opts);
    expect(r).toMatchObject({ pending: 0, awaiting: '2026-01-06' });
    expect(windowVerdict(r)).toBe(
      'not final: no daily run for the daily target 2026-01-06 has started yet, so a rerun for an earlier session can still come; not passed yet: 1 of 20 sessions judged',
    );
    await runFor(db, '2026-01-06', {}, { finished: false });
    const started = await spikeReport(db, opts);
    expect(started.awaiting).toBeUndefined();
    expect(windowVerdict(started)).toBe(
      'final; not passed: the window holds 1 session, the gate needs 20',
    );
    // As built, no `awaiting`.
    expect(
      (await spikeReport(db, { sessions, to: '2026-01-05', open: '2026-01-07' })).awaiting,
    ).toBeUndefined();
  });

  it('grades the index only from the run each target was decided on', async () => {
    const graded = async (open: string, all: boolean) => {
      const { db, base, index } = await indexed();
      await day(db, '2026-01-05', base);
      const red = { ...index, status: 'red' as const };
      // 20:20 failed with a red index check, the retry succeeded green, then a forced run red.
      const r1a = await runFor(
        db,
        '2026-01-06',
        { '2026-01-05': [red], '2026-01-06': base },
        { ok: false },
      );
      if (!all) return { db, ids: { r1a } };
      const r1b = await runFor(db, '2026-01-06', { '2026-01-05': [index], '2026-01-06': base });
      await runFor(db, '2026-01-06', { '2026-01-05': [red], '2026-01-06': base });
      await runFor(db, open, {}, { finished: false });
      return { db, ids: { r1a, r1b } };
    };
    const a = await graded('2026-01-07', true);
    const r = await spikeReport(a.db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-07',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({ layerCRunIds: [a.ids.r1b], layerCPass: true, nonGreen: [] });
    // The open target with only its failed run: it grades nothing yet, the fund waits.
    const b = await graded('2026-01-06', false);
    const p = await spikeReport(b.db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-06',
      firstRun: true,
    });
    expect(p.days[0]).toMatchObject({ layerCRunIds: [], layerCPending: true });
  });

  it('keeps the index grading of a fund deactivated since', async () => {
    const { db, aaa } = await setup({ indexed: true });
    await upsertSymbols(db, [
      {
        ticker: 'BBB',
        tier: 0,
        assetClass: 'equity',
        currency: 'USD',
        leverageFactor: 1,
        indexSeries: 'IDY',
      },
    ]);
    const bbb = (await symbolId(db, 'BBB'))!;
    const own = [aaa, bbb].flatMap((id) => [
      { ...ok('A', 'bar_valid', 'p'), symbolId: id },
      { ...ok('B', 'close_match', 's'), symbolId: id },
    ]);
    const idx = (symbolId: number, status: 'green' | 'red') => ({
      ...ok('C', 'index_match', 'idx'),
      symbolId,
      status,
    });
    await day(db, '2026-01-05', own);
    const r1 = await runFor(db, '2026-01-06', {
      '2026-01-05': [idx(aaa, 'green'), idx(bbb, 'red')],
    });
    await db.update(schema.symbols).set({ active: false }).where(eq(schema.symbols.ticker, 'BBB'));
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-05',
      open: '2026-01-07',
      firstRun: true,
    });
    expect(r.days[0]).toMatchObject({ layerCRunIds: [r1], layerCPass: false });
    expect(r.days[0]!.layerCReason).toBeUndefined();
    expect(r.days[0]!.nonGreen).toEqual([
      {
        layer: 'C',
        check: 'index_match',
        source: 'idx',
        status: 'red',
        message: null,
        runId: r1,
      },
    ]);
  });

  it('a pending daily target inside the window reads not final, not passed yet', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', [...base, index]);
    await runFor(db, '2026-01-06', { '2026-01-06': [...base, index] }, { finished: false });
    const r = await spikeReport(db, {
      sessions,
      to: '2026-01-06',
      open: '2026-01-06',
      firstRun: true,
    });
    expect(r.days.map((d) => [d.date, d.reason ?? null])).toEqual([
      ['2026-01-05', null],
      ['2026-01-06', 'pending'],
    ]);
    expect(windowVerdict(r)).toBe(
      'not final: 1 session from 2026-01-06 on not counted yet (1 pending); not passed yet: 1 of 20 sessions judged',
    );
  });

  it('breaks a tie in start time by run id', async () => {
    const { db } = await setup();
    const at = new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();
    // Inserted in reverse id order, so only the sort by id can put run-a first.
    for (const [id, status] of [
      ['run-b', 'red'],
      ['run-a', 'green'],
    ] as const) {
      await db.insert(schema.jobRuns).values({
        id,
        jobType: 'daily',
        startedAt: at,
        finishedAt: at,
        status: 'success',
        datesProcessed: ['2026-01-05'],
      });
      await db.insert(schema.checkResults).values(
        [ok('A', 'bar_valid', 'p'), { ...ok('B', 'close_match', 's'), status }].map((x) => ({
          ...x,
          runId: id,
          date: '2026-01-05',
        })),
      );
    }
    const r = await spikeReport(db, { sessions, to: '2026-01-05', firstRun: true });
    expect(r.days[0]).toMatchObject({ runId: 'run-a', layerBPass: true });
  });

  it('names symbols without a primary bar of their own; the verdict is unchanged', async () => {
    const { db, aaa } = await setup();
    await upsertSymbols(db, [
      { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    ]);
    // Two primary results for AAA, none for BBB: the as-built count passes.
    const bar = { ...ok('A', 'bar_valid', 'p'), symbolId: aaa };
    await day(db, '2026-01-05', [bar, bar, ok('B', 'close_match', 's'), ok('C', 'leverage_track')]);
    const r = await spikeReport(db, { sessions, to: '2026-01-05', firstRun: true });
    expect(r.days[0]).toMatchObject({ primaryOk: true, primaryUncovered: ['BBB'] });
    expect(r.primaryOkDays).toBe(1);
    const asBuilt = await spikeReport(db, { sessions, to: '2026-01-05' });
    expect(asBuilt.days[0]!.primaryUncovered).toBeUndefined();
  });

  it('hashes the same stored data to the same SHA-256, whatever the stored result order', async () => {
    const { db, base, index } = await indexed();
    await day(db, '2026-01-05', [...base, { ...index, status: 'yellow', message: 'late' }]);
    await day(db, '2026-01-06', [...base, index]);
    const opts = { sessions, to: '2026-01-05', open: '2026-01-07', firstRun: true };
    const a = await spikeReport(db, opts);
    const h = spikeHash(a)!;
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(spikeHash(await spikeReport(db, opts))).toBe(h);
    // Another window is other data.
    expect(spikeHash(await spikeReport(db, { ...opts, to: '2026-01-06' }))).not.toBe(h);
    // The non-green results' order is not part of the data.
    const two: SpikeReport = {
      ...a,
      days: [
        {
          ...a.days[0]!,
          nonGreen: [
            ...a.days[0]!.nonGreen,
            { layer: 'B', check: 'x', source: 's', status: 'red', message: null, runId: 'r' },
          ],
        },
      ],
    };
    const reversed = {
      ...two,
      days: [{ ...two.days[0]!, nonGreen: [...two.days[0]!.nonGreen].reverse() }],
    };
    expect(spikeHash(reversed)).toBe(spikeHash(two));
    expect(spikeHash(two)).not.toBe(h);
  });

  it('prints and hashes the configuration it was judged with', async () => {
    const { db, base, index } = await indexed();
    // BBB starts after the window: it changes no row, only the configuration.
    await upsertSymbols(db, [
      {
        ticker: 'BBB',
        tier: 0,
        assetClass: 'equity',
        currency: 'USD',
        leverageFactor: 1,
      },
    ]);
    await db
      .update(schema.symbols)
      .set({ inceptionDate: '2026-06-01' })
      .where(eq(schema.symbols.ticker, 'BBB'));
    await day(db, '2026-01-05', [...base, index]);
    const opts = { sessions, to: '2026-01-05', open: '2026-01-06', firstRun: true };
    const a = await spikeReport(db, opts);
    expect(a.configuration).toEqual({
      primary: 'p',
      secondaries: ['s'],
      symbols: [
        { ticker: 'AAA', inceptionDate: null, indexSeries: 'IDX' },
        { ticker: 'BBB', inceptionDate: '2026-06-01', indexSeries: null },
      ],
    });
    const h = spikeHash(a);

    await db.update(schema.symbols).set({ active: false }).where(eq(schema.symbols.ticker, 'BBB'));
    const b = await spikeReport(db, opts);
    expect(b.days).toEqual(a.days);
    expect(spikeHash(b)).not.toBe(h);

    await db
      .update(schema.sourceRoles)
      .set({ role: 'check' })
      .where(eq(schema.sourceRoles.pluginKey, 's'));
    const c = await spikeReport(db, opts);
    expect(c.configuration!.secondaries).toEqual([]);
    expect(spikeHash(c)).not.toBe(spikeHash(b));
  });

  it('words the window verdict: passed, final but short, not final with a pending tail', () => {
    const n = GATE.sessions;
    const row = (date: string, extra: Partial<SpikeDay> = {}): SpikeDay => ({
      date,
      runId: 'r',
      layerCRunId: null,
      primaryOk: true,
      available: { s: true },
      layerBPass: true,
      layerCPass: true,
      nonGreen: [],
      ...extra,
    });
    const full = sessions.between('2026-01-05', '2026-01-30').map((d) => row(d));
    expect(full).toHaveLength(n);
    const judged = (k: number) => ({
      judged: k,
      passed: k >= n,
      through: full[k - 1]!.date,
      primaryOkDays: k,
      availability: { s: 1 },
      layerB: { days: k, passed: k },
      layerC: { days: k, passed: k },
    });
    expect(windowVerdict({ ...judged(n), days: full, pending: 0 })).toBe(
      'final; passed through 2026-01-30 (20 sessions judged, gate needs 20)',
    );
    expect(windowVerdict({ ...judged(3), passed: false, days: full.slice(0, 3), pending: 0 })).toBe(
      'final; not passed: the window holds 3 sessions, the gate needs 20',
    );
    // Two sessions not counted yet, from the first pending one on; only one of them pending.
    const days = [row('2026-01-05'), row('2026-01-06', { layerCPending: true }), row('2026-01-07')];
    expect(windowVerdict({ ...judged(1), passed: false, days, pending: 2 })).toBe(
      'not final: 2 sessions from 2026-01-06 on not counted yet (1 pending); not passed yet: 1 of 20 sessions judged',
    );
  });

  it('--to takes a session from the start through the daily target; refuses anything else', async () => {
    const o = { start: '2026-01-05', target: '2026-01-13' };
    expect(spikeTo(sessions, '2026-01-05', o)).toEqual({ date: '2026-01-05' });
    expect(spikeTo(sessions, '2026-01-13', o)).toEqual({ date: '2026-01-13' });
    for (const [value, why] of [
      ['2026-1-12', /needs a date/],
      ['2026-02-30', /needs a date/],
      ['2025-06-02', /outside the trading calendar/],
      ['2026-01-10', /not a trading session/],
      ['2026-01-14', /after the daily target/],
      ['2026-01-02', /before the counted start/],
    ] as const)
      expect(spikeTo(sessions, value, o), value).toEqual({ error: expect.stringMatching(why) });
    expect(spikeTo(sessions, '2026-01-05', { start: undefined, target: '2026-01-13' })).toEqual({
      error: expect.stringMatching(/no daily run has started/),
    });

    // At most the 20th session from the start (01-30 here): previews before it are allowed.
    const late = { start: '2026-01-05', target: '2026-02-10' };
    expect(spikeTo(sessions, '2026-01-30', late)).toEqual({ date: '2026-01-30' });
    expect(spikeTo(sessions, '2026-02-02', late)).toEqual({
      error:
        '--to 2026-02-02 is after the 20th session from the counted start 2026-01-05 (2026-01-30); the gate window is 20 sessions.',
    });

    // The default start: the earliest daily run's target, any status (as spikeReport).
    const { db } = await setup();
    expect(await spikeStart(db)).toBeUndefined();
    await day(db, '2026-01-06', [ok('A', 'bar_valid', 'p')]);
    await day(db, '2026-01-02', [], { finished: false });
    expect(await spikeStart(db)).toBe('2026-01-02');
  });
});
