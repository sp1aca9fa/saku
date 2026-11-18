// The A1 gate (stage-a, pre-registered), over every NYSE session in the range (from the
// calendar), not only the sessions that had a run:
//   - the primary succeeds on every trading day (after retries);
//   - at least one secondary is available on >= 95% of days;
//   - layer B passes on >= 99% of days where a secondary was available;
//   - layer C passes on >= 99% of days;
//   - every failure explained (the non-green results are listed for that).
// How each session is measured (docs/data-pipeline.md "Gate counting"):
//   - Only daily runs that finished (success or failed) and stored check results for the date
//     count. A failed run (incomplete, e.g. a secondary down) counts by what it stored, so a
//     secondary's outage is measured as secondary availability, not as a primary failure.
//   - The primary and layer B: from the latest such run targeting the date. A secondary is
//     available when any such run targeting the date got its bars.
//   - Layer C: the day's own run's layer C results (what was decided on) all green, and the
//     index results for the date from the latest such run whose window (DAILY_OVERLAP sessions
//     before its target through the target) covers it all green, so the next run's index check
//     for the date counts and a failure at decision time is never dropped by a later correction.
//     A fund with an index and no index result for the date is not passed. It is pending only
//     while a future daily run can still bring it: no later finished run covering the date has
//     stored results for it, and the open session's run window (DAILY_OVERLAP sessions before
//     `open` through `open`, the earliest any future daily run reaches) still covers the date.
//     Otherwise it is judged: layer C not passed, "index result never arrived". Without `open`,
//     no future run is known, so nothing waits.
//   - A session without a run is failed everywhere (`no_run`), except the `open` session (the
//     daily target whose run window has not closed): pending while no run for it has finished.
//   - The verdict covers the sessions before the first pending one ("passed through <date>");
//     the later ones are listed, never counted as passed. Unknown never reads as passing.
//   - Passed needs at least GATE.sessions judged sessions (stage-a A1: daily runs over 20 trading
//     days); fewer is "not passed yet", whatever the ratios.
// `firstRun` (`pnpm spike --to`, the owner's C79 (1a) reading offered as an option of the tool,
// not a choice of reading): the window is judged once, exactly `from` through `to` (at most
// GATE.sessions sessions, `spikeTo`), keeping the pre-registered rules (stage-a A1):
//   1. A date's own runs are its finished daily runs that stored results for it (re-check runs
//      left out), by start time, then id. Its day runs are its own runs up to and including the
//      first that finished as success (the scheduled run and its hourly reruns), or all of them
//      when none succeeded. A run started after that success is not one of the day's runs.
//   2. The primary succeeded when any day run meets the per-run count ("after retries"); a
//      secondary is available when any own run got its bars ("any run that day"), so a run started
//      after the day's success counts for availability, and only for that.
//   3. Layer B and the day's own layer C results come from the last day run (the run the day was
//      decided on); `runId` is that run. The open date is pending while no day run succeeded.
//   4. Only the run each target was decided on grades index results. For each target whose
//      window covers the date, earliest first: the date itself, its `runId`; another target, its
//      finished runs up to and including the first success, the last of them (the open target
//      only once one of its runs succeeded). Each fund's index result for the date comes from the
//      first of those runs that stored one for THAT fund, kept also for a fund no longer active. A
//      yellow `index_unavailable` counts as that fund's grading (the check ran and could not
//      compare): stricter, unknown never passes, so a later green `index_match` does not rescue
//      the date. A counted fund with an index (active, live) waits while it has no index result
//      and the window of the earlier of the open session and the latest started daily run's
//      target still covers the date; after that, "index result never arrived".
//   5. A daily run (any status) whose target is before that of a run started earlier is left out:
//      targets only move forward, and such a run could change a date already judged. The verdict
//      is "final" only once a daily run for the open session has started (`awaiting`).
// So a later run never changes a final verdict while daily targets only move forward (older-target
// runs are left out, rule 5) and a run for the daily target has started.
// Pending is as above. The report also names, per session, the symbols without a primary bar of
// their own (C79's per-symbol question; informational, no verdict changes), and carries its window
// and the configuration it was judged with.
import { type Json, type TradingDate, canonicalJson, isTradingDate } from '@saku/core';
import { checkAsRead, type Sessions } from '@saku/data';
import { type Db, activeSymbols, schema, sha256 } from '@saku/db';
import { and, asc, eq } from 'drizzle-orm';
import { DAILY_OVERLAP } from './ingest';

export const GATE = {
  /** Judged sessions needed before the gate can pass (stage-a A1: 20 trading days). */
  sessions: 20,
  secondaryAvailability: 0.95,
  layerB: 0.99,
  layerC: 0.99,
} as const;

export interface SpikeDay {
  date: string;
  /**
   * The run layer B and the day's own layer C are read from (as built, also the primary): the
   * latest own run; `firstRun`: the run the day was decided on; null: none finished with results.
   */
  runId: string | null;
  /**
   * As built: the run the index results are read from (the latest finished run covering the date
   * that stored results for it). `firstRun`: null; the index results come fund by fund from the
   * runs in `layerCRunIds`.
   */
  layerCRunId: string | null;
  /** `firstRun` only: the runs each fund's index result was read from, sorted by id. */
  layerCRunIds?: string[];
  /** `no_run`: failed without a run; `pending`: the open session, no run finished yet. */
  reason?: 'no_run' | 'pending';
  primaryOk: boolean;
  /** Secondary source -> some run for the day had its bar for every symbol it covers. */
  available: Record<string, boolean>;
  layerBPass: boolean;
  layerCPass: boolean;
  /** Layer C waits for an index result a later run can still bring (not judged yet). */
  layerCPending?: boolean;
  /** Why layer C failed without a non-green result: no future run can bring the index result. */
  layerCReason?: 'index_never_arrived';
  /**
   * `firstRun` only, when the primary passed as counted: the symbols active on the date with no
   * non-red primary `bar_valid` result of their own (informational; C79's question).
   */
  primaryUncovered?: string[];
  nonGreen: {
    layer: string;
    check: string;
    source: string | null;
    status: string;
    message: string | null;
    /** The run that stored it (the day's own run, or the later one that checked the index). */
    runId: string;
  }[];
}

export interface SpikeReport {
  days: SpikeDay[];
  primaryOkDays: number;
  availability: Record<string, number>;
  layerB: { days: number; passed: number };
  layerC: { days: number; passed: number };
  /** The last session the verdict covers (the day before the first pending one). */
  through?: TradingDate;
  /** Sessions after `through`, listed but not judged yet (from the first pending one on). */
  pending: number;
  /** Sessions the verdict covers (through `through`). */
  judged: number;
  /** The ratios (primary every day, availability, layers B and C) met over the judged sessions. */
  ratiosMet: boolean;
  /** The numeric gate: the ratios met over at least GATE.sessions judged sessions. */
  passed: boolean;
  /**
   * With `from`: the sessions before it that a daily run targeted (any status), neither listed
   * nor counted, and how many of them failed some part of the gate (`dayFailed`).
   */
  leftOut?: { from: TradingDate; sessions: number; failed: number; notJudged: number };
  /** `firstRun` only: the window judged once (sessions `from` through `to`). */
  window?: { from: TradingDate; to: TradingDate };
  /** `firstRun` only: what the window was judged with (as configured when the report runs). */
  configuration?: SpikeConfiguration;
  /**
   * `firstRun` only: the daily target (`open`) when no daily run for it has started yet, so a
   * rerun for an earlier session can still come (rule 5); the verdict is not final then.
   */
  awaiting?: TradingDate;
}

export interface SpikeConfiguration {
  /** The bars primary (null: none configured). */
  primary: string | null;
  /** The bars secondaries, sorted. */
  secondaries: string[];
  /** The counted (active) symbols, by ticker. */
  symbols: { ticker: string; inceptionDate: string | null; indexSeries: string | null }[];
}

type Result = typeof schema.checkResults.$inferSelect;
const isIndexResult = (r: Result) => r.layer === 'C' && r.checkName.startsWith('index_');

export async function spikeReport(
  db: Db,
  o: {
    sessions: Sessions;
    from?: TradingDate;
    to?: TradingDate;
    /** The session whose daily run window is still open (the current daily target). */
    open?: TradingDate;
    /** The window judged once under C79 (1a) (`pnpm spike --to`); the rules in the header. */
    firstRun?: boolean;
  },
): Promise<SpikeReport> {
  const roles = await db
    .select()
    .from(schema.sourceRoles)
    .where(eq(schema.sourceRoles.dataKind, 'bars'));
  const primary = roles.find((r) => r.role === 'primary')?.pluginKey;
  const secondaries = roles.filter((r) => r.role === 'secondary').map((r) => r.pluginKey);
  const symbols = await activeSymbols(db);

  // Every daily run, oldest first; those that finished and stored results for their target. A red
  // re-check run (requirements 04, after the gate) is the daily job again for a day already
  // processed: left out, so the day's own runs stay what is counted.
  const all = await dailyRuns(db);
  // `firstRun`: ties in start time broken by id, so "first" is always the same run.
  const ordered = o.firstRun
    ? [...all].sort((a, b) =>
        a.startedAt !== b.startedAt
          ? a.startedAt < b.startedAt
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      )
    : all;
  const resultsOf = async (runId: string, date: TradingDate): Promise<Result[]> =>
    db
      .select()
      .from(schema.checkResults)
      .where(and(eq(schema.checkResults.runId, runId), eq(schema.checkResults.date, date)));
  const finished: {
    id: string;
    target: TradingDate;
    from: TradingDate | undefined;
    /** Finished as success (`firstRun`: ends the day runs). */
    ok: boolean;
  }[] = [];
  // `firstRun` (rule 5): the latest target among the daily runs started so far (any status,
  // unfinished included); a run targeting an earlier date is left out.
  let latestTarget: TradingDate | undefined;
  for (const r of ordered) {
    const target = r.datesProcessed?.[0];
    if (!target) continue;
    if (o.firstRun) {
      const older = latestTarget !== undefined && target < latestTarget;
      if (!older) latestTarget = target;
      if (older) continue;
    }
    if (r.finishedAt === null) continue;
    let from: TradingDate | undefined;
    try {
      from = o.sessions.before(target, DAILY_OVERLAP);
    } catch {
      from = undefined; // Outside the calendar: covers its target only.
    }
    finished.push({ id: r.id, target, from, ok: r.status === 'success' });
  }

  // The range: given, else from the earliest daily run's target (any status: a run that crashed
  // still marks the start) to the latest target of a finished run.
  const targets = runTargets(all);
  const from = o.from ?? targets.sort()[0];
  const to =
    o.to ??
    finished
      .map((r) => r.target)
      .sort()
      .at(-1);
  const dates = from && to && from <= to ? o.sessions.between(from, to) : [];
  // The earliest date a future daily run can still cover: the open session's window start (a
  // future run targets `open` or later). Outside the calendar a run covers its target only (as
  // `finished` above). No `open`: no future run is known, nothing can still arrive. `firstRun`
  // (rule 5): a future run counts only with a target at or after the latest started one, so the
  // window of the earlier of `open` and that target.
  let reachable: TradingDate | undefined;
  if (o.open) {
    const edge =
      o.firstRun && latestTarget !== undefined && latestTarget < o.open ? latestTarget : o.open;
    try {
      reachable = o.sessions.before(edge, DAILY_OVERLAP);
    } catch {
      reachable = edge;
    }
  }
  // `firstRun` (rule 5): no daily run for the daily target has started yet.
  const awaiting =
    o.firstRun && o.open !== undefined && !targets.includes(o.open) ? o.open : undefined;

  // One session, judged as the rules above say.
  const judge = async (date: TradingDate): Promise<SpikeDay> => {
    // Runs targeting the date that stored results for it, latest last.
    const own: { id: string; ok: boolean; rs: Result[] }[] = [];
    for (const r of finished.filter((x) => x.target === date)) {
      const rs = await resultsOf(r.id, date);
      if (rs.length > 0) own.push({ id: r.id, ok: r.ok, rs });
    }
    const empty = Object.fromEntries(secondaries.map((s) => [s, false]));
    if (own.length === 0) {
      const pending = date === o.open;
      return {
        date,
        runId: null,
        layerCRunId: null,
        reason: pending ? 'pending' : 'no_run',
        primaryOk: false,
        available: empty,
        layerBPass: false,
        layerCPass: false,
        nonGreen: [],
      };
    }
    // `firstRun` (rule 1): the day runs, up to and including the first success (all of them when
    // none succeeded). As built every own run is a day run.
    const firstOk = own.findIndex((r) => r.ok);
    const dayRuns = o.firstRun && firstOk >= 0 ? own.slice(0, firstOk + 1) : own;
    // The run the primary (as built), layer B and the day's own layer C are read from: the latest
    // day run (`firstRun`: the run the day was decided on, rule 3; as built: the latest own run).
    const { id: runId, rs } = dayRuns.at(-1)!;
    const live = symbols.filter((s) => !s.inceptionDate || s.inceptionDate <= date);
    const primaryBarsOf = (x: Result[]) =>
      x.filter((r) => r.checkName === 'bar_valid' && r.source === primary && r.status !== 'red');
    const countOk = (x: Result[]) => primaryBarsOf(x).length >= live.length;
    const available: Record<string, boolean> = {};
    // A secondary is available in a run when it was compared on the date (a close result) and
    // lacked no symbol's bar: `secondary_missing`, or, in results stored before that code
    // existed, a `close_match` with the message 'no secondary bar' (`checkAsRead`). In any own
    // run (rule 2; as built every own run is a day run).
    for (const s of secondaries) {
      available[s] = own.some(({ rs: x }) => {
        const compared = x
          .filter((r) => r.source === s)
          .map(checkAsRead)
          .filter((c) => c === 'close_match' || c === 'secondary_missing');
        return compared.length > 0 && !compared.includes('secondary_missing');
      });
    }
    const ownC = rs.filter((r) => r.layer === 'C');
    const layerBPass = rs.filter((r) => r.layer === 'B').every((r) => r.status === 'green');
    const nonGreenOf = (x: Result[]) =>
      x
        .filter((r) => r.status !== 'green')
        .map((r) => ({
          layer: r.layer,
          // A missing secondary bar stored before `secondary_missing` reads as that check.
          check: checkAsRead(r),
          source: r.source,
          status: r.status,
          message: r.message,
          runId: r.runId,
        }));
    const covers = (r: (typeof finished)[number]) =>
      r.target === date || (r.target > date && r.from !== undefined && r.from <= date);
    const resultsCovering = (r: (typeof finished)[number]) =>
      r.target === date ? own.find((y) => y.id === r.id)?.rs : resultsOf(r.id, date);

    if (o.firstRun) {
      // Rule 2: the primary from any day run.
      const passing = dayRuns.filter((r) => countOk(r.rs));
      const primaryOk = passing.length > 0;
      // Rule 4: each fund's index result from the decided-on run of the earliest covering target
      // that stored one for it (`finished` is in start-time, then id, order). Every graded fund is
      // kept, also one no longer active (its result is still the date's grading).
      const funds = live.filter((s) => s.indexSeries);
      const graded = new Map<number | null, Result[]>();
      const coveringTargets = [...new Set(finished.filter(covers).map((r) => r.target))].sort();
      for (const t of coveringTargets) {
        let decided: string | undefined;
        if (t === date) {
          if (!(t === o.open && firstOk < 0)) decided = runId;
        } else {
          const runsOfT = finished.filter((x) => x.target === t);
          const k = runsOfT.findIndex((x) => x.ok);
          // The open target grades only once one of its runs succeeded (the fund waits).
          if (t === o.open && k < 0) continue;
          decided = (k >= 0 ? runsOfT[k] : runsOfT.at(-1))?.id;
        }
        if (decided === undefined) continue;
        const x = t === date ? rs : await resultsOf(decided, date);
        const byFund = new Map<number | null, Result[]>();
        for (const y of x.filter(isIndexResult))
          byFund.set(y.symbolId, [...(byFund.get(y.symbolId) ?? []), y]);
        for (const [f, g] of byFund) if (!graded.has(f)) graded.set(f, g);
      }
      const index = [...graded.values()].flat();
      const missingIndex = funds.some((f) => !graded.has(f.id));
      // Waits only while a future daily run can still cover the date (rule 4).
      const waits = missingIndex && reachable !== undefined && reachable <= date;
      // Informational (C79): over the day runs that met the count, the live symbols none of them
      // has a non-red primary bar of its own for.
      const uncovered = primaryOk
        ? live
            .filter(
              (s) => !passing.some((r) => primaryBarsOf(r.rs).some((b) => b.symbolId === s.id)),
            )
            .map((s) => s.ticker)
        : [];
      // Rule 3: the open date is pending while none of its day runs succeeded (a retry can come).
      const dayPending = date === o.open && firstOk < 0;
      return {
        date,
        runId,
        layerCRunId: null,
        layerCRunIds: [...new Set(index.map((r) => r.runId))].sort(),
        ...(dayPending && { reason: 'pending' as const }),
        primaryOk,
        available,
        layerBPass,
        // The day's own layer C results (from the run decided on) and each fund's first index
        // grading must all be green.
        layerCPass:
          !missingIndex &&
          ownC.every((r) => r.status === 'green') &&
          index.every((r) => r.status === 'green'),
        ...(waits && { layerCPending: true }),
        ...(missingIndex && !waits && { layerCReason: 'index_never_arrived' as const }),
        ...(uncovered.length > 0 && { primaryUncovered: uncovered.sort() }),
        // Index results from the run decided on are already in `rs`.
        nonGreen: nonGreenOf([...rs, ...index.filter((r) => r.runId !== runId)]),
      };
    }

    // As built: the index check for the date from the latest finished run covering it that stored
    // results for it (the next run checks the date once the index is published).
    let cRun: { id: string; rs: Result[] } = { id: runId, rs };
    let laterCovering = false;
    for (const r of finished) {
      if (!covers(r)) continue;
      const x = await resultsCovering(r);
      if (!x || x.length === 0) continue;
      cRun = { id: r.id, rs: x };
      if (r.target > date) laterCovering = true;
    }
    const index = cRun.id === runId ? [] : cRun.rs.filter(isIndexResult);
    const indexNow = cRun.rs.filter(isIndexResult);
    // A fund with an index needs an index result for the date (index_match, or index_unavailable).
    const missingIndex = live
      .filter((s) => s.indexSeries)
      .some((s) => !indexNow.some((r) => r.symbolId === s.id));
    const waits = missingIndex && !laterCovering && reachable !== undefined && reachable <= date;
    return {
      date,
      runId,
      layerCRunId: cRun.id,
      primaryOk: countOk(rs),
      available,
      layerBPass,
      // The day's own run (what was decided on) and the later index check must both be green: a
      // failure at decision time is never dropped by a later correction.
      layerCPass:
        !missingIndex &&
        ownC.every((r) => r.status === 'green') &&
        indexNow.every((r) => r.status === 'green'),
      ...(waits && { layerCPending: true }),
      ...(missingIndex && !waits && { layerCReason: 'index_never_arrived' as const }),
      nonGreen: nonGreenOf([...rs, ...index]),
    };
  };

  const days: SpikeDay[] = [];
  for (const date of dates) days.push(await judge(date));

  // The verdict covers the sessions before the first pending one (judged through the day before);
  // later sessions are listed, never counted as passed.
  const firstPending = days.findIndex((d) => d.reason === 'pending' || d.layerCPending);
  const counted = firstPending < 0 ? days : days.slice(0, firstPending);
  const through = counted.at(-1)?.date;
  const n = counted.length;
  const availability: Record<string, number> = {};
  for (const s of secondaries)
    availability[s] = n ? counted.filter((d) => d.available[s]).length / n : 0;
  // Layer B counts the days a secondary was available (a day without a run had none).
  const withSecondary = counted.filter((d) => Object.values(d.available).some(Boolean));
  const layerB = {
    days: withSecondary.length,
    passed: withSecondary.filter((d) => d.layerBPass).length,
  };
  const layerC = { days: n, passed: counted.filter((d) => d.layerCPass).length };
  const primaryOkDays = counted.filter((d) => d.primaryOk).length;
  const pending = days.length - n;
  const ratiosMet =
    n > 0 &&
    primaryOkDays === n &&
    Object.values(availability).some((a) => a >= GATE.secondaryAvailability) &&
    layerB.days > 0 &&
    layerB.passed / layerB.days >= GATE.layerB &&
    layerC.passed / layerC.days >= GATE.layerC;
  const passed = ratiosMet && n >= GATE.sessions;

  // `from` given: say what it leaves out, so a start chosen after bad days is visible.
  let leftOut: SpikeReport['leftOut'];
  if (o.from !== undefined) {
    const start = o.from;
    const earlier = [...new Set(targets.filter((t) => t < start))].filter((t) => {
      try {
        return o.sessions.isSession(t);
      } catch {
        return false; // Outside the calendar: not a session the gate could count.
      }
    });
    let failed = 0;
    let notJudged = 0;
    for (const date of earlier) {
      const d = await judge(date);
      if (d.reason === 'pending' || d.layerCPending) notJudged++;
      else if (dayFailed(d)) failed++;
    }
    leftOut = { from: start, sessions: earlier.length, failed, notJudged };
  }
  return {
    days,
    ...(through !== undefined && { through }),
    primaryOkDays,
    availability,
    layerB,
    layerC,
    pending,
    judged: n,
    ratiosMet,
    passed,
    ...(leftOut && { leftOut }),
    ...(o.firstRun && from !== undefined && to !== undefined
      ? {
          ...(awaiting !== undefined && { awaiting }),
          window: { from, to },
          configuration: {
            primary: primary ?? null,
            secondaries: [...secondaries].sort(),
            symbols: symbols
              .map((s) => ({
                ticker: s.ticker,
                inceptionDate: s.inceptionDate ?? null,
                indexSeries: s.indexSeries ?? null,
              }))
              .sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0)),
          },
        }
      : {}),
  };
}

// Every daily run, oldest first, red re-check runs left out (see `spikeReport`).
const dailyRuns = (db: Db) =>
  db
    .select()
    .from(schema.jobRuns)
    .where(and(eq(schema.jobRuns.jobType, 'daily'), eq(schema.jobRuns.recheck, false)))
    .orderBy(asc(schema.jobRuns.startedAt));

const runTargets = (runs: { datesProcessed: string[] | null }[]) =>
  runs.flatMap((r) => (r.datesProcessed?.[0] ? [r.datesProcessed[0]] : []));

/**
 * The first session the gate counts without `--from`: the earliest daily run's target, any status
 * (as `spikeReport`). Undefined: no daily run yet.
 */
export async function spikeStart(db: Db): Promise<TradingDate | undefined> {
  return runTargets(await dailyRuns(db)).sort()[0];
}

/**
 * A judged session that misses some part of the gate: the primary, no secondary available, a
 * layer B or layer C result not green (or an index result that never arrived), no run. A session
 * still pending is not judged, so not counted as failed.
 */
export function dayFailed(d: SpikeDay): boolean {
  if (d.reason === 'pending' || d.layerCPending) return false;
  const anySecondary = Object.values(d.available).some(Boolean);
  return !d.primaryOk || !anySecondary || !d.layerBPass || !d.layerCPass;
}

type VerdictInput = Pick<
  SpikeReport,
  'judged' | 'passed' | 'through' | 'primaryOkDays' | 'availability' | 'layerB' | 'layerC'
>;

// Shares shown rounded down to 0.1%, so an unmet share never reads as reaching its threshold.
const down = (x: number) => `${Math.floor(1000 * x) / 10}%`;
const threshold = (x: number) => `${Math.round(1000 * x) / 10}%`;

/** The gate ratios not met over the judged sessions, in words (none judged: none). */
export function unmetRatios(r: VerdictInput): string[] {
  const n = r.judged;
  if (n === 0) return [];
  const out: string[] = [];
  if (r.primaryOkDays < n) out.push(`primary ok ${down(r.primaryOkDays / n)} < 100%`);
  const best = Math.max(0, ...Object.values(r.availability));
  if (!(best >= GATE.secondaryAvailability))
    out.push(`secondary available ${down(best)} < ${threshold(GATE.secondaryAvailability)}`);
  if (r.layerB.days === 0) out.push('layer B not measured (no session with a secondary)');
  else if (!(r.layerB.passed / r.layerB.days >= GATE.layerB))
    out.push(`layer B ${down(r.layerB.passed / r.layerB.days)} < ${threshold(GATE.layerB)}`);
  if (!(r.layerC.passed / r.layerC.days >= GATE.layerC))
    out.push(`layer C ${down(r.layerC.passed / r.layerC.days)} < ${threshold(GATE.layerC)}`);
  return out;
}

/**
 * The verdict line. Below GATE.sessions judged sessions it is always "not passed yet", naming any
 * ratio unmet so far; from there "passed through <date>" or "not passed", with the count.
 */
export function verdict(r: VerdictInput): string {
  if (r.judged < GATE.sessions) {
    const unmet = unmetRatios(r);
    return `not passed yet: ${r.judged} of ${GATE.sessions} sessions judged${unmet.length ? ` (${unmet.join(', ')} so far)` : ''}`;
  }
  const count = `${r.judged} sessions judged, gate needs ${GATE.sessions}`;
  if (r.passed && r.through) return `passed through ${r.through} (${count})`;
  const unmet = unmetRatios(r);
  return `not passed (${count}${unmet.length ? `; ${unmet.join(', ')}` : ''})`;
}

/**
 * `pnpm spike --to`: the verdict of the window judged once. Not final while a session in it is
 * pending: how many sessions from the first pending one on are not counted yet (and how many of
 * those are pending themselves), with the verdict over the sessions before; nor while no daily
 * run for the daily target has started (`awaiting`, rule 5). Final: the verdict,
 * except a window under GATE.sessions sessions, which cannot pass whatever it holds.
 */
export function windowVerdict(
  r: VerdictInput & Pick<SpikeReport, 'pending' | 'days' | 'awaiting'>,
): string {
  const s = (n: number) => `${n} session${n === 1 ? '' : 's'}`;
  if (r.pending > 0) {
    const tail = r.days.slice(r.days.length - r.pending);
    const pendingNow = tail.filter((d) => d.reason === 'pending' || d.layerCPending).length;
    return `not final: ${s(r.pending)} from ${tail[0]?.date} on not counted yet (${pendingNow} pending); ${verdict(r)}`;
  }
  // Rule 5: until a run for the daily target starts, a rerun for an earlier session can come.
  if (r.awaiting !== undefined)
    return `not final: no daily run for the daily target ${r.awaiting} has started yet, so a rerun for an earlier session can still come; ${verdict(r)}`;
  if (r.days.length < GATE.sessions)
    return `final; not passed: the window holds ${s(r.days.length)}, the gate needs ${GATE.sessions}`;
  return `final; ${verdict(r)}`;
}

/**
 * `pnpm spike --to`: the SHA-256 hex of the report's data, RFC 8785 canonical JSON of the window,
 * the configuration, the per-session rows and the window verdict, so a gate report can cite it.
 * Each row's non-green results are sorted (their stored order is not part of the data), so the
 * same stored data and configuration always give the same hash. Undefined without a window (the
 * as-built report has none).
 */
export function spikeHash(r: SpikeReport): string | undefined {
  if (!r.window) return undefined;
  const days = r.days.map((d) => ({
    ...d,
    nonGreen: d.nonGreen
      .map((g) => canonicalJson(g))
      .sort()
      .map((t) => JSON.parse(t) as Json),
  }));
  return sha256(
    canonicalJson({
      window: r.window,
      configuration: r.configuration ?? null,
      days,
      verdict: windowVerdict(r),
    } as unknown as Json),
  );
}

/**
 * `pnpm spike --to <date>`: the last session of the window judged once. It must be a session from
 * `start` (the counted start: `--from`, else the earliest daily run's target) through the daily
 * target, and at most the GATE.sessions-th session from `start` (the gate window; earlier ones
 * preview it); refused otherwise (not a date, outside the calendar, not a session, after the
 * target, before the start, past the gate window, or no start because no daily run has started).
 */
export function spikeTo(
  sessions: Sessions,
  value: string,
  o: { start: TradingDate | undefined; target: TradingDate },
): { date: TradingDate } | { error: string } {
  if (!isTradingDate(value))
    return { error: `--to needs a date like 2026-11-27 (got "${value}").` };
  let session: boolean;
  try {
    session = sessions.isSession(value);
  } catch {
    return { error: `--to ${value} is outside the trading calendar.` };
  }
  if (!session) return { error: `--to ${value} is not a trading session.` };
  if (value > o.target) return { error: `--to ${value} is after the daily target ${o.target}.` };
  if (o.start === undefined)
    return { error: '--to: no daily run has started yet, so the count has no start.' };
  if (value < o.start) return { error: `--to ${value} is before the counted start ${o.start}.` };
  let window: TradingDate[];
  try {
    window = sessions.between(o.start, value);
  } catch {
    return { error: `--to: the counted start ${o.start} is outside the trading calendar.` };
  }
  const last = window[GATE.sessions - 1];
  if (window.length > GATE.sessions && last !== undefined)
    return {
      error: `--to ${value} is after the ${GATE.sessions}th session from the counted start ${o.start} (${last}); the gate window is ${GATE.sessions} sessions.`,
    };
  return { date: value };
}

/**
 * `pnpm spike --from <date>`: the first session the gate counts (the owner names when the A1 count
 * starts). The first NYSE session on or after `value`; refused when it is not a date, outside the
 * calendar, or after the daily target (nothing to judge).
 */
export function spikeFrom(
  sessions: Sessions,
  value: string,
  target: TradingDate,
): { date: TradingDate } | { error: string } {
  if (!isTradingDate(value))
    return { error: `--from needs a date like 2026-10-30 (got "${value}").` };
  let first: TradingDate;
  try {
    first = sessions.isSession(value) ? value : sessions.after(value);
  } catch {
    return { error: `--from ${value} is outside the trading calendar.` };
  }
  if (value > target || first > target)
    return { error: `--from ${value} is after the daily target ${target}.` };
  return { date: first };
}
