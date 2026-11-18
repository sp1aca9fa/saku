// A job that records a run (requirements 04, 05, 11, 12): bootstrap, daily, weekly or checks.
// Ingest, checks, then for the daily run the forward records, alerts, recompute and timestamp;
// the weekly run refetches the full history (revisions reported), recomputes and runs layer E,
// as `pnpm verify` (the checks job) does over the stored data. The run
// is complete only when every step finished for every item; an incomplete or failed run alerts
// the admins and sends no heartbeat. The CLI (`cli/jobs.ts`) adds the lock, backups and the
// heartbeat through the hooks.
import type { TradingDate } from '@saku/core';
import { Sessions } from '@saku/data';
import {
  type Db,
  activeSymbols,
  finishRun,
  getSetting,
  revisionsOfRun,
  seedSourceRoles,
  sourceRolesOf,
  startRun,
} from '@saku/db';
import { diskWarns, measureDisk, type Statfs } from './disk';
import {
  type LoadedPlugins,
  allInfos,
  dividendListingLagsOf,
  issuerPublishesOf,
  savePluginInfos,
} from '../registry';
import { DATA_KIND, assignedOnly, dataKindOf, unassigned } from '../roles';
import type { Logger, PluginContext, PluginInfo } from '../types';
import {
  type AlertOptions,
  sendDataHealthAdmin,
  sendDiskSpace,
  sendIntegrityFailed,
  sendJobFailure,
  sendParityFailed,
  sendRecheckAlerts,
  sendRecomputeDiffers,
  sendRevisions,
  sendStandInClosures,
  sendStandInCorrections,
  sendStandInReopened,
  sendStrategyAlerts,
} from './alerts';
import { anchor } from './anchor';
import { annotateStandInClosures, annotateStandInCorrections, forward, recompute } from './forward';
import {
  DAILY_OVERLAP,
  countsForRun,
  ingest,
  issuerAvailability,
  type SourceReport,
  supportedBy,
} from './ingest';
import { integrity } from './integrity';
import { notComparedLines } from './issuer';
import { parity, recordRemovals, removalLine } from './parity';
import { type IssuerAvailability, storeRunChecks, verify } from './verify';

export interface RunOptions {
  job: 'bootstrap' | 'daily' | 'weekly' | 'checks';
  target: TradingDate;
  sessions: Sessions;
  /** The cash series' business days; a run without it fails before any request. */
  seriesSessions: Sessions | undefined;
  now: Date;
  /**
   * When the run started its work, read after it acquired the jobs lock (requirements 04 "Red
   * re-check before execution": decides whether this run is the last check before a re-check
   * deadline). A run that started late (the machine busy or asleep) is judged from when it really
   * started, never from the timer's tick: start + period is at or after the next tick, so a later
   * check is counted only when one surely comes before the deadline. Default: `now`.
   */
  start?: Date;
  /**
   * The run's clock: the fetch time stored with values (`known_at` of a value without a
   * publication time) and the time the checks look from (values known by then count), read in
   * that order, so a value fetched by the run is known to its checks. Default: the system clock.
   */
  clock?: () => Date;
  log: Logger;
  context: (info: PluginInfo) => PluginContext;
  alerting: AlertOptions;
  tsa: { authorities: string[]; caFile?: string };
  /** The checked-out commit (named in recompute annotations). */
  code: string;
  /** The database URL whose disk the daily run checks (none: not checked). */
  databaseUrl?: string;
  /** For tests: replaces the disk's statfs. */
  statfs?: Statfs;
  /**
   * The testfol parity cases (`private/test/testfol`); missing: every past case is red, and with
   * none no results (docs/parity.md).
   */
  parityDir?: string;
  /** Before the weekly refetch rewrites stored history (the backup); a throw fails the run. */
  beforeRefetch?: () => Promise<void>;
  /** After the steps of a daily run, complete or not (the backup); a throw fails the run. */
  afterDaily?: () => Promise<void>;
  /** On a complete daily or weekly run (stamp, heartbeat); returns whether the heartbeat was sent. */
  onComplete?: (job: 'daily' | 'weekly') => Promise<boolean>;
  /**
   * A red re-check run (requirements 04 "Red re-check before execution"): the daily job again for
   * a day already processed, while a re-check is open (`cli/jobs.ts`). The same steps; recorded as
   * a re-check run (the A1 gate counting leaves it out); `onComplete` is not called (the day's
   * stamp and heartbeat belong to its own run, so the heartbeat keeps its meaning).
   */
  recheck?: boolean;
}

export interface RunResult {
  runId: string;
  ok: boolean;
  error?: string;
}

export async function runJob(db: Db, plugins: LoadedPlugins, o: RunOptions): Promise<RunResult> {
  const { job, target, sessions, log, alerting, now } = o;
  const runId = await startRun(db, job, now, target, { recheck: o.recheck === true });
  let ok = false;
  let error: string | undefined;
  let heartbeatSent = false;
  let health: string | undefined;
  // What did not finish (source keys, steps) and what failed (one line each, in run order):
  // job_runs.error and the admins' alert list them all (the alert counts what it cannot show).
  const incomplete: string[] = [];
  const markIncomplete = (what: string) => {
    if (!incomplete.includes(what)) incomplete.push(what);
  };
  const failures: string[] = [];
  const collected = () => [
    ...(incomplete.length ? [`incomplete: ${incomplete.join(', ')}`] : []),
    ...failures,
  ];
  /**
   * What stopped the run itself (a thrown error, a run row not recorded), one line each: the
   * alert lists these right after the "incomplete:" line, so they are never among the lines
   * counted as "and N more".
   */
  const stopped: string[] = [];
  try {
    const infos = allInfos(plugins);
    // A saved description that cannot be read is left as saved: its provider's sources stop in
    // the ingest (history unknown) and the admins hear which row to restore (docs/plugins.md).
    const kept = await savePluginInfos(db, infos, now);
    if (kept.length > 0) {
      log.warn('Plug-in descriptions left as saved', { kept });
      markIncomplete('plug-in descriptions');
      failures.push(...kept);
    }
    await seedSourceRoles(
      db,
      infos.flatMap((i) =>
        dataKindOf(i)
          ? [{ key: i.key, dataKind: dataKindOf(i)!, suggestedRole: i.suggestedRole }]
          : [],
      ),
    );
    if (plugins.missing.length > 0) log.info(`Not present: ${plugins.missing.join(', ')}`);
    // Roles are seeded once per data kind; a plug-in added later is unused (neither fetched nor
    // checked) until the admin assigns it (pnpm sources set).
    const roles = await sourceRolesOf(db);
    const idle = unassigned(infos, roles);
    if (idle.length > 0) {
      log.warn(`Loaded but not used (no role): ${idle.map((i) => i.key).join(', ')}`);
    }
    // An issuer source with a role but no loaded plug-in (the private package absent or failed
    // to load) fetches nothing; verify grades it unavailable (yellow) rather than staying silent.
    const absent = roles.filter(
      (r) =>
        r.dataKind === DATA_KIND.issuer &&
        !infos.some((i) => i.key === r.pluginKey && dataKindOf(i) === r.dataKind),
    );
    if (absent.length > 0) {
      log.warn(
        `Issuer source with a role but no plug-in loaded: ${absent.map((r) => r.pluginKey).join(', ')}`,
      );
    }
    const used = assignedOnly(plugins, roles);
    const sourceCalendars = declaredCalendars(plugins, infos, log);
    log.info(`${job} for ${target}`, { runId });

    // Before any request: the cash series is checked on this calendar.
    const checkedSessions =
      o.seriesSessions ??
      fail('No us-fed calendar plug-in is loaded (the cash series is checked on it).');
    /** Versions the forward step named as not parsing (recompute does not name them again). */
    const notParsing = new Set<string>();
    /** Series and FX values the sources now report differently (bar revisions are in the db). */
    let valueRevisions: Parameters<typeof sendRevisions>[1]['revisions'] = [];
    /** The current engine must reproduce the record, or each difference is annotated and told. */
    const recomputeAndTell = async () => {
      // Stand-ins an admin closed (requirements 04 stand-in rule 5): the entries that used one
      // are annotated (never edited) and their owners told once, caught up like corrections.
      const k = await annotateStandInClosures(db, runId);
      if (k.annotations > 0) log.info(`Stand-in closes: ${k.annotations} new annotations`);
      if (k.errors.length > 0) {
        log.warn('Stand-in closes not annotated', { errors: k.errors });
        markIncomplete('stand-in closes');
        failures.push(...k.errors);
      }
      const ks = await sendStandInClosures(db, alerting);
      if (ks.sent > 0) log.info(`Stand-in close alerts: ${ks.sent} sent`);
      if (ks.failed.length > 0) {
        log.warn('Stand-in close alerts not delivered', { failed: ks.failed });
        markIncomplete('alerts');
      }
      if (ks.errors.length > 0) {
        log.warn('Stand-in close annotations not told', { errors: ks.errors });
        markIncomplete('stand-in alerts');
        failures.push(...ks.errors);
      }
      // First the corrected stand-ins (a day one explains is not a recompute difference, so a
      // stand-in this run resolved never reads as "the engine decides differently").
      const c = await annotateStandInCorrections(db, runId, sessions);
      log.info(`Stand-in corrections: ${c.annotations} new annotations`);
      // A correction waiting for another unresolved stand-in is annotated by a later run. After
      // the weekly full refetch a stand-in still unresolved is not one a source is late with:
      // the run is incomplete, the admins told which stand-in holds which days back.
      if (c.deferred.length > 0) {
        log.info(`Stand-in corrections waiting: ${c.deferred.length}`, { deferred: c.deferred });
        if (job === 'weekly') {
          markIncomplete('stand-in corrections waiting');
          const byBlocking = new Map<string, string[]>();
          for (const d of c.deferred) {
            const k = `${d.blocking.ticker} ${d.blocking.date}`;
            byBlocking.set(k, [...(byBlocking.get(k) ?? []), `${d.version} ${d.date}`]);
          }
          for (const [k, days] of byBlocking) {
            failures.push(
              `${k}: stand-in still unresolved after the full refetch; corrections wait for it ` +
                `(${days.join(', ')})`,
            );
          }
        }
      }
      // Whether an entry used a corrected stand-in is unknown: nothing annotated on a guess;
      // the run is incomplete and the admins hear which.
      if (c.errors.length > 0) {
        log.warn('Stand-in corrections not checked', { errors: c.errors });
        markIncomplete('stand-in corrections');
        failures.push(...c.errors);
      }
      // Each correction told to the people who got that day's signal (the version's owner, the
      // admins for a library version), every one not yet delivered, also from earlier runs.
      const s = await sendStandInCorrections(db, alerting);
      if (s.sent > 0) log.info(`Stand-in correction alerts: ${s.sent} sent`);
      if (s.failed.length > 0) {
        log.warn('Stand-in correction alerts not delivered', { failed: s.failed });
        markIncomplete('alerts');
      }
      if (s.errors.length > 0) {
        log.warn('Stand-in correction annotations not told', { errors: s.errors });
        markIncomplete('stand-in alerts');
        failures.push(...s.errors);
      }
      // Days whose correction waits are not compared yet (their difference is that correction).
      const r = await recompute(db, { runId, code: o.code, waiting: c.deferred, sessions });
      log.info(`Recomputed ${r.checked} recorded days: ${r.differences.length} new differences`);
      if (r.differences.length > 0) {
        log.warn('The engine decides recorded days differently', { differences: r.differences });
      }
      if (r.errors.length > 0) {
        log.warn('Recompute could not evaluate', { errors: r.errors });
        markIncomplete('recompute');
        // Each version named with its reason, like the forward step's; a version that step
        // already named as not parsing in this run is not repeated.
        for (const e of r.errors) {
          if (e.kind === 'parse' && notParsing.has(e.version)) continue;
          failures.push(
            e.kind === 'parse'
              ? `${e.version}: definition does not parse: ${e.error}`
              : `${e.version}: recompute could not evaluate: ${e.error}`,
          );
        }
      }
      // Every annotated difference not yet told (also those found by `pnpm strategy recompute`).
      const told = await sendRecomputeDiffers(db, alerting);
      if (told.failed.length > 0) markIncomplete('alerts');
    };
    if (job === 'weekly') await o.beforeRefetch?.();
    // Layer D: what each issuer source supports; a fetching run adds what it did not deliver.
    const tickers = (await activeSymbols(db)).map((s) => s.ticker);
    let issuers: IssuerAvailability[] = used.issuers.map((source) => ({
      source: source.info.key,
      supported: supportedBy(source, tickers).supported,
      unavailable: [],
    }));
    if (job !== 'checks') {
      const reports = await ingest(db, used, {
        // The weekly run refetches the full history; changes go to the revision log.
        mode: job === 'daily' ? 'daily' : 'bootstrap',
        to: target,
        sessions,
        runId,
        log,
        context: o.context,
        ...(o.clock && { now: o.clock }),
      });
      for (const r of reports) {
        log.info(summary(r), {
          source: r.source,
          failed: r.failed,
          missing: r.missing,
          ...(Object.keys(r.revisedValues).length > 0 && { revisedValues: r.revisedValues }),
          ...(Object.keys(r.withdrawnValues).length > 0 && {
            withdrawnValues: r.withdrawnValues,
          }),
          ...(Object.keys(r.beforeSpan).length > 0 && { beforeSpan: r.beforeSpan }),
          ...(Object.keys(r.afterSpan).length > 0 && { afterSpan: r.afterSpan }),
        });
      }
      // Changed values and withdrawn ones (the source no longer has a value for the date) are
      // told as different kinds: a withdrawal is never described as a new value.
      const told = (
        r: (typeof reports)[number],
        byItem: Record<string, string[]>,
        kind: 'changed' | 'withdrawn',
      ) =>
        Object.entries(byItem).map(([item, dates]) => ({
          ticker: item,
          source: r.source,
          field: r.kind === 'fx' || r.kind === 'tax_fx' ? 'rate' : 'value',
          count: dates.length,
          from: dates.reduce((a, b) => (b < a ? b : a)),
          to: dates.reduce((a, b) => (b > a ? b : a)),
          kind,
        }));
      valueRevisions = reports.flatMap((r) => [
        ...told(r, r.revisedValues, 'changed'),
        ...told(r, r.withdrawnValues, 'withdrawn'),
      ]);
      const failing = reports.filter((r) => r.stopped || r.failed.length > 0);
      for (const r of failing.filter(countsForRun)) markIncomplete(r.source);
      // Best effort (issuer data): logged, graded yellow by verify (the fund's staleness and the
      // day's `issuer_unavailable`, which the admins are told), the run still complete.
      for (const r of failing.filter((x) => !countsForRun(x))) {
        log.warn(`${r.kind} ${r.source} incomplete (best effort; graded yellow, admins told)`, {
          failed: r.failed,
          ...(r.stopped && { stopped: r.stopped }),
        });
      }
      issuers = issuerAvailability(reports);
    }

    // Checks run whatever the sources did: a missing source is itself a finding.
    const checked = await verify(db, {
      runId,
      sessions,
      to: target,
      seriesSessions: checkedSessions,
      now: o.clock?.() ?? new Date(),
      issuers,
      sourceCalendars,
      // What each loaded issuer source declares it publishes (layer D compares only those).
      issuerPublishes: issuerPublishesOf(used.issuers),
      // Bar sources that list dividends late (C20), whatever their role.
      dividendListingLags: dividendListingLagsOf(plugins.bars),
      ...(job === 'daily'
        ? { mode: 'daily' as const, from: sessions.before(target, DAILY_OVERLAP) }
        : { mode: 'full' as const }),
    });
    log.info(`Checks: ${checked.results} results`, {
      byStatus: checked.byStatus,
      stored: checked.stored,
    });
    health = checked.health;
    if (checked.toleranceInvalid) {
      log.warn('issuer_nav_tolerance does not parse: layer D observes premiums only (yellow)');
    }
    if (checked.toleranceUnmatched.length > 0) {
      log.warn(
        `issuer_nav_tolerance names no active symbol: ${checked.toleranceUnmatched.join(', ')}`,
      );
    }
    // Issuer values in another currency than the fund's: not compared (C15 (a)), told here.
    for (const line of notComparedLines(checked.navNotCompared)) log.warn(line);
    log.info(`Data health on ${target}: ${checked.health}`, { standIns: checked.standIns });
    // Canonical bars are derived: one the build no longer produced was removed (verify), each
    // named here; its raw bars, revision log and stand-in record stay.
    for (const r of checked.removedCanonical) {
      log.warn(
        `${r.ticker} ${r.date}: canonical bar removed, the checks no longer build it ` +
          `(was ${r.standIn ? 'a stand-in' : 'a bar'} from ${r.source}, close ${r.close}, ` +
          `${r.status ?? 'ungraded'}); the day is read through its grade`,
      );
    }
    // A closed stand-in (rule 5) whose day the checks now build from another price, or refuse:
    // no longer settled; the admins read it here and in the day's grade.
    for (const c of checked.closedChanged) {
      log.warn(
        `${c.ticker} ${c.date}: the stand-in closed at ${c.closed.close} from ${c.closed.source} ` +
          (c.now
            ? `is now ${c.now.close} from ${c.now.source} (stand_in_closed_changed)`
            : 'is now refused (no canonical bar)') +
          '; it is open again for the decision-margin test and the corrections',
      );
      // The admins, once per close and new price (after the A1 gate): check it, close again.
      const told = await sendStandInReopened(db, {
        ...alerting,
        ticker: c.ticker,
        standInDate: c.date,
        closed: c.closed,
        now: c.now,
      });
      if (told.failed.length > 0) markIncomplete('alerts');
    }
    for (const s of checked.standInsOff) {
      log.warn(
        `${s.ticker} ${s.date}: the stand-in was off the primary by ${(100 * s.deviation).toFixed(3)}%`,
      );
    }

    // Forward records (A2; nothing before forward_records_from is set, the A1 gate).
    if (job === 'daily') {
      const f = await forward(db, {
        runId,
        sessions,
        to: target,
        // Requirements 04 "Red re-check before execution": the run's start (after the jobs lock)
        // decides whether this is the last check before a deadline; the step's clock whether it
        // is past one.
        start: o.start ?? now,
        now: o.clock?.() ?? new Date(),
      });
      if (f.skipped) log.info(`Forward records: ${f.skipped}`);
      else {
        log.info(
          `Forward records: ${f.appended} new entries, ${f.safeStateDays} on the safe state`,
        );
        for (const t of f.today) log.info(`${t.version}: ${t.allocation} (${t.dataStatus})`, t);
        // A red day waiting for its re-check is data, not a failure: the run stays complete.
        for (const r of f.rechecks) {
          log.info(
            `${r.version}: ${r.date} red, ${r.opened ? 're-check opened' : 'still red'}; ` +
              `re-graded hourly until ${r.deadline}`,
          );
        }
        for (const r of f.finals) log.info(`${r.version}: ${r.date} re-check final: ${r.outcome}`);
        // Recorded on a yellow FX (late or single source): computed with a visible warning.
        if (f.warnings.length > 0)
          log.warn('Forward: recorded with warnings', { warnings: f.warnings });
        if (f.problems.length > 0) {
          log.warn('Forward: days not recorded', { problems: f.problems });
          markIncomplete('forward');
          failures.push(...f.problems);
        }
        // A stored version that no longer parses was skipped: the run is not complete, and the
        // admins' job-failure alert names each version and why (its days are caught up once the
        // definition parses again).
        if (f.errors.length > 0) {
          log.warn('Forward: versions that do not parse were skipped', { errors: f.errors });
          markIncomplete('forward');
          for (const e of f.errors) {
            notParsing.add(e.version);
            failures.push(`${e.version}: definition does not parse: ${e.error}`);
          }
        }
        // Re-check messages first (a final before the next day's alert, which is compared with
        // it), then the day alerts. Undelivered alerts are retried at the next check (sent ones
        // are not repeated).
        // The run's clock: an alert made after its execution point says it applied then.
        const told = { ...alerting, sessions, clock: o.clock?.() ?? new Date() };
        const rechecked = await sendRecheckAlerts(db, { ...told, runId });
        log.info(`Re-check alerts: ${rechecked.sent} sent`, { failed: rechecked.failed });
        if (rechecked.failed.length > 0) markIncomplete('alerts');
        const sent = await sendStrategyAlerts(db, told);
        log.info(`Alerts: ${sent.sent} sent`, { failed: sent.failed });
        if (sent.failed.length > 0) markIncomplete('alerts');
        await recomputeAndTell();
        const a = await anchor(db, { date: target, ...o.tsa });
        if (a.status === 'anchored') log.info(`Chain heads timestamped by ${a.authority}`);
        else if (a.status === 'skipped') log.warn(`Chain heads not timestamped: ${a.reason}`);
        else {
          log.warn('Timestamping failed', { errors: a.errors });
          markIncomplete('timestamp');
        }
      }
      if (checked.health !== 'green') {
        const sent = await sendDataHealthAdmin(db, {
          ...alerting,
          health: checked.health,
          reasons: checked.reasons,
        });
        if (sent.failed.length > 0) markIncomplete('alerts');
      }
    }

    if (job === 'daily' && o.databaseUrl) {
      // A failed measurement is logged; it never fails the run.
      try {
        const disk = await measureDisk(o.databaseUrl, o.statfs);
        if (!disk) log.warn('Disk space not measured (the database is not a file)');
        else if (diskWarns(disk)) {
          const sent = await sendDiskSpace(db, { ...alerting, disk });
          if (sent.failed.length > 0) {
            if (await getSetting(db, 'forward_records_from')) markIncomplete('alerts');
            else {
              // Before the A1 gate an undelivered operational alert is only logged: an
              // incomplete run is rerun hourly, and a later run of the day can change what the
              // gate counting (spike) judges as built (with --to, layer B comes from the run the
              // day was decided on), so a broken admin channel must not fail a gate day.
              // Not recorded as sent, so it is tried again at the next daily run.
              const line =
                'Disk alert not delivered (before the A1 gate; the run is not held for it)';
              log.warn(line, { failed: sent.failed });
            }
          }
        }
      } catch (e) {
        log.warn('Disk space not measured', { error: String(e) });
      }
    }

    if (job === 'weekly') {
      // Layer G: the record against the corrected data, then what the full refetch changed.
      await recomputeAndTell();
      const revisions = [...(await revisionsOfRun(db, runId)), ...valueRevisions];
      log.info(`Revisions: ${revisions.reduce((n, r) => n + r.count, 0)}`, { revisions });
      if (revisions.length > 0) {
        const sent = await sendRevisions(db, { ...alerting, runId, revisions });
        if (sent.failed.length > 0) markIncomplete('alerts');
      }
      // A day the refetch turned non-green (told once per day, as the daily run tells it).
      if (checked.health !== 'green') {
        const sent = await sendDataHealthAdmin(db, {
          ...alerting,
          health: checked.health,
          reasons: checked.reasons,
        });
        if (sent.failed.length > 0) markIncomplete('alerts');
      }
    }
    if (job === 'weekly' || job === 'checks') {
      // Layer E on the stored data: core vs reference, incremental vs full, testfol parity.
      const results = await integrity(db, { to: target, sessions });
      await storeRunChecks(db, runId, results);
      for (const r of results) {
        log.info(`Layer E ${r.check}: ${r.status}`, { message: r.message });
        if (r.status === 'green') continue;
        failures.push(`${r.check} failed: ${r.message ?? ''}`);
        const sent = await sendIntegrityFailed(db, {
          ...alerting,
          check: r.check,
          versionId: r.versionId,
          detail: r.message ?? '',
        });
        if (sent.failed.length > 0) markIncomplete('alerts');
      }
      // External golden values: the testfol cases the owner exported (requirements 13).
      // The cash rate is graded on the calendar the run checks it on.
      const { results: cases, removed } = await parity(db, {
        dir: o.parityDir,
        to: target,
        sessions,
        seriesSessions: checkedSessions,
      });
      // docs/parity.md: an honored removal is no check result (it fails nothing, counted neither
      // checked nor passed); it is logged every run, and the first run that honors it appends an
      // activity log row.
      for (const r of removed) log.info(`testfol parity: ${removalLine(r)}`);
      await recordRemovals(db, removed);
      if (cases.length === 0 && removed.length === 0) {
        log.info('testfol parity: no cases (none exported yet)');
      } else {
        const passed = cases.filter((r) => r.status === 'green').length;
        log.info(
          `testfol parity summary: ${passed} of ${cases.length} green` +
            (removed.length > 0 ? `; ${removed.length} removed (not checked, not a pass)` : ''),
        );
      }
      // Every case in full, green included (ours, testfol's, difference, window).
      await storeRunChecks(db, runId, cases, { all: true });
      for (const r of cases) {
        log.info(`Layer E ${r.check}: ${r.status}`, { message: r.message });
        if (r.status === 'green') continue;
        failures.push(`${r.check} failed: ${r.message ?? ''}`);
        const sent = await sendParityFailed(db, {
          ...alerting,
          caseName: r.caseName,
          detail: r.message ?? '',
        });
        if (sent.failed.length > 0) markIncomplete('alerts');
      }
    }

    // The run is done when every source answered for every item (issuer sources aside) and the
    // backup was made.
    if (job === 'daily') await o.afterDaily?.();
    ok = incomplete.length === 0 && failures.length === 0;
    if (!ok) error = collected().join('; ');
    if (ok && !o.recheck && (job === 'daily' || job === 'weekly'))
      heartbeatSent = (await o.onComplete?.(job)) ?? false;
  } catch (e) {
    ok = false;
    const thrown = fullText(e);
    log.warn('Run failed', { error: thrown });
    // What failed before the throw is kept; job_runs.error keeps the run order with the thrown
    // error last, in full (its stack and cause).
    stopped.push(alertLine(e));
    error = [...collected(), thrown].join('; ');
  } finally {
    try {
      await finishRun(db, runId, { ok, error, datesProcessed: [target], heartbeatSent });
    } catch (e) {
      // Still tell the admins below; the run row stays as started.
      ok = false;
      log.warn('Run not recorded', { error: fullText(e) });
      stopped.push(`run not recorded: ${alertLine(e)}`);
    }
    if (!ok) {
      // The "incomplete:" line first, then what stopped the run, then each failure in run order.
      const c = collected();
      const lead = incomplete.length > 0 ? 1 : 0;
      try {
        const sent = await sendJobFailure(db, {
          ...alerting,
          job,
          failures: [...c.slice(0, lead), ...stopped, ...c.slice(lead)],
          ...(health && { health }),
        });
        if (sent.failed.length) log.warn('Admin alert not delivered', { failed: sent.failed });
      } catch (e) {
        log.warn('Admin alert failed', { error: String(e) });
      }
    }
  }
  log.info(ok ? `${job} done` : `${job} not complete: ${error}`);
  return { runId, ok, ...(error && { error }) };
}

/**
 * The calendars sources declare (expected gaps), by source key; a declared one not loaded is
 * warned about and counts no day as closed. Shared with `pnpm drill`, which checks as a run does.
 */
export function declaredCalendars(
  plugins: LoadedPlugins,
  infos: PluginInfo[],
  log: Logger,
): Record<string, Sessions> {
  const loadedCalendars = plugins.calendars.flatMap((c) => c.calendars);
  const sourceCalendars: Record<string, Sessions> = {};
  for (const info of infos) {
    if (!info.calendar || (info.kind !== 'fx' && info.kind !== 'series')) continue;
    const calendar = loadedCalendars.find((c) => c.id === info.calendar);
    if (calendar) sourceCalendars[info.key] = new Sessions(calendar);
    else log.warn(`${info.key} declares calendar ${info.calendar}, which is not loaded`);
  }
  return sourceCalendars;
}

/**
 * An error in full for job_runs.error and the log: its stack (or message), then its causes'
 * (up to 5 deep, so a cause chain that loops still ends).
 */
function fullText(e: unknown, depth = 0): string {
  const text = e instanceof Error ? (e.stack ?? e.message) : String(e);
  return e instanceof Error && e.cause !== undefined && depth < 5
    ? `${text}\nCaused by: ${fullText(e.cause, depth + 1)}`
    : text;
}

/**
 * An error's first line for the admins' alert. A database error whose first line is the SQL text
 * ("Failed query: ...") says nothing about why: its cause's first line is shown instead (the full
 * text, both included, stays in job_runs.error and the log).
 */
function alertLine(e: unknown): string {
  const first = (x: unknown) =>
    (x instanceof Error ? (x.stack ?? x.message) : String(x)).split('\n')[0]!;
  const line = first(e);
  return e instanceof Error && e.cause !== undefined && /^(\w+: )?Failed query:/.test(line)
    ? first(e.cause)
    : line;
}

function summary(r: SourceReport): string {
  const parts = [`${r.kind} ${r.source}: ${r.ok.length} ok`];
  if (r.failed.length) parts.push(`${r.failed.length} failed`);
  if (r.stopped) parts.push(`stopped (${r.stopped})`);
  parts.push(`${r.inserted} new, ${r.revised} revised, ${r.readjustments} re-adjustments`);
  const count = (by: Record<string, number>) => Object.values(by).reduce((n, c) => n + c, 0);
  const before = count(r.beforeSpan);
  const after = count(r.afterSpan);
  if (before > 0) parts.push(`${before} stored dates before the served span (kept)`);
  if (after > 0) parts.push(`${after} stored dates after the requested end (kept)`);
  return parts.join(', ');
}

function fail(message: string): never {
  throw new Error(message);
}
