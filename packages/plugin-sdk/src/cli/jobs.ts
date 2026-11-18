// `pnpm bootstrap` and `pnpm daily` (requirements 04, 12). Runs only on the server.
//
//   pnpm bootstrap         full history from every source (first install, new symbols)
//   pnpm daily             once per trading day, at the first check after the day's data is
//                          final; exits at once when the day is done (the hourly timer calls it),
//                          unless a red day waits for its re-check: then the daily job runs again
//                          for it (a re-check run) until its final instruction (requirements 04)
//   pnpm daily --force     run again for the latest final day
//   pnpm weekly            full-history refetch (revisions reported), checks, recompute, layer E
//   pnpm monthly           the audit report of the previous month (and earlier ones never
//                          stored), stored and sent in short form to the admins (jobs/monthly.ts)
//   pnpm verify            layers A-C over the full history and layer E (core vs reference,
//                          incremental vs full, testfol parity cases in private/test/testfol)
//                          on the stored data, no fetching
//   pnpm checks            the same as pnpm verify (its A1 name)
//   pnpm probe             A1: the last sessions of one ticker from every bar source, to a log
//   pnpm probe --report [--from <YYYY-MM-DD>] [--file <path>]
//                          A1: the probe file as a table (first seen and last change per bar
//                          source and date, minutes after the close: 16:00 New York, or 13:00
//                          on an early close from the NYSE calendar); no request
//   pnpm spike             A1: the gate, every NYSE session from the first daily run to the
//                          latest final day (a session without a run fails; the latest one is
//                          pending until its run finishes); passed needs 20 judged sessions
//   pnpm spike --from <YYYY-MM-DD>
//                          the same, counted from the first NYSE session on or after the date
//                          (earlier sessions are neither listed nor counted; the report says how
//                          many sessions with daily runs it left out and how many of them failed)
//   pnpm spike [--from <YYYY-MM-DD>] --to <YYYY-MM-DD>
//                          the window judged once (C79 (1a) as an option): exactly the sessions
//                          from the start through that session (on or before the daily target,
//                          at most 20 sessions); the primary from the day's scheduled run and its
//                          retries up to the first success, availability from any daily run of
//                          the day, layer B from the run the day was decided on, each fund's index
//                          check from the first run that graded it; prints the configuration, the
//                          run ids per session, "final" only when nothing is pending, and a
//                          SHA-256 of the data
// Any other argument after the job name is refused (cli/jobs-args.ts).
import { Sessions } from '@saku/data';
import { tradingDateOf } from '@saku/core';
import { join } from 'node:path';
import { activeSymbols, createDb } from '@saku/db';
import { backupDatabase, backupDir, localDay, pruneBackups } from '@saku/db/backup';
import { dbConfigFromEnv, findRepoRoot, loadRootEnv } from '@saku/db/env';
import { exitIfUnmigrated } from '@saku/db/migrate';
import { codeVersion } from '../code-version';
import { sendHeartbeat } from '../jobs/heartbeat';
import { dailyCheck, dailyPings } from '../jobs/daily-check';
import { lock } from '../jobs/lock';
import { jobLogger } from '../jobs/log';
import { probe } from '../jobs/probe';
import { runJob } from '../jobs/run';
import {
  GATE,
  type SpikeReport,
  spikeFrom,
  spikeHash,
  spikeReport,
  spikeStart,
  spikeTo,
  verdict,
  windowVerdict,
} from '../jobs/spike';
import { dailyAfterOf, dailyTarget } from '../jobs/target';
import {
  allInfos,
  loadPlugins,
  notifierContexts,
  PARITY_DIR,
  pluginContext,
  providerUsageStore,
  savePluginInfos,
  savedPluginInfos,
} from '../registry';
import { assertServerOnly } from '../server-only';
import { USAGE, parseJobArgs } from './jobs-args';

assertServerOnly();
loadRootEnv();
// Every argument after the job name must be a known flag of that job; anything else is refused.
const args = parseJobArgs(process.argv.slice(2));
if ('error' in args) {
  console.error(args.error);
  process.exit(1);
}
const { job, force } = args;
if (job === 'probe' && args.report) {
  // A local file and the NYSE calendar table only: no lock, no database, no request.
  const { probeReport, readProbeFile } = await import('../jobs/probe-report');
  const { stateDir } = await import('@saku/db/env');
  const read = readProbeFile(args.file ?? join(stateDir(), 'probe.jsonl'));
  const xnys = (await loadPlugins()).calendars
    .flatMap((c) => c.calendars)
    .find((c) => c.id === 'xnys');
  console.log(
    probeReport({
      ...read,
      ...(args.from !== undefined && { from: args.from }),
      ...(xnys && { sessions: new Sessions(xnys) }),
    }),
  );
  process.exit(0);
}
// `pnpm spike --from <date>`: the counted range starts at the first session on or after it.
const spikeFromArg = args.from;
// `pnpm spike --to <date>`: the window judged once (C79 (1a) as an option, `spikeReport` firstRun).
const spikeToArg = args.to;
const log = jobLogger(job);

const held = lock('jobs');
if ('heldBy' in held) {
  log.info(`Another job is running (process ${held.heldBy}); exiting.`);
  process.exit(0);
}

const db = createDb(dbConfigFromEnv());
await exitIfUnmigrated(db);
const plugins = await loadPlugins();
const calendar = plugins.calendars.flatMap((c) => c.calendars).find((c) => c.id === 'xnys');
if (!calendar) throw new Error('No xnys calendar plug-in is loaded.');
const sessions = new Sessions(calendar);
// Business days of the cash series (FRED's DTB3 follows the Federal Reserve holidays).
const fed = plugins.calendars.flatMap((c) => c.calendars).find((c) => c.id === 'us-fed');
const seriesSessions = fed ? new Sessions(fed) : undefined;
const now = new Date();
// The time a session's data counts as final: the daily target and the plug-ins use the same.
const finalAfter = dailyAfterOf(process.env.SAKU_DAILY_AFTER);
const target = dailyTarget(sessions, now, finalAfter);

if (job === 'spike') {
  // Through the current daily target: a session without a run fails, except the target while its
  // run window is open (pending).
  const from = spikeFromArg === undefined ? undefined : spikeFrom(sessions, spikeFromArg, target);
  if (from !== undefined && 'error' in from) {
    console.error(from.error);
    console.error(USAGE);
    held.release();
    process.exit(1);
  }
  const to =
    spikeToArg === undefined
      ? undefined
      : spikeTo(sessions, spikeToArg, { start: from?.date ?? (await spikeStart(db)), target });
  if (to !== undefined && 'error' in to) {
    console.error(to.error);
    console.error(USAGE);
    held.release();
    process.exit(1);
  }
  console.log(
    spikeMarkdown(
      await spikeReport(db, {
        sessions,
        to: to === undefined ? target : to.date,
        open: target,
        ...(from !== undefined && { from: from.date }),
        ...(to !== undefined && { firstRun: true }),
      }),
    ),
  );
  held.release();
  process.exit(0);
}

if (job === 'probe') {
  const ticker = process.env.SAKU_PROBE_TICKER?.trim() || (await activeSymbols(db))[0]?.ticker;
  if (!ticker) throw new Error('No symbols: run pnpm symbols import first.');
  const today = sessions.onOrBefore(tradingDateOf(now));
  // Saved first, like a run: a provider id the probe sends under is remembered when it changes.
  for (const line of await savePluginInfos(db, allInfos(plugins), now)) log.warn(line);
  const lines = await probe(plugins, {
    ticker,
    from: sessions.before(today, 2),
    to: today,
    context: (info) => pluginContext(info, log, { usage: providerUsageStore(db), finalAfter }),
    saved: await savedPluginInfos(db),
  });
  for (const l of lines.filter((l) => l.error)) log.warn(`probe ${l.source}: ${l.error}`);
  held.release();
  process.exit(0);
}

if (job === 'monthly') {
  // The audit report (jobs/monthly.ts): its own run record, then the monthly heartbeat.
  const { declaredLimits, installTimeZone } = await import('../jobs/audit');
  const { runMonthly } = await import('../jobs/monthly');
  const { SYSTEM_CA } = await import('../jobs/anchor');
  let ok = false;
  try {
    const r = await runMonthly(db, {
      now,
      timeZone: await installTimeZone(db),
      sessions,
      finalAfter,
      limits: declaredLimits([...allInfos(plugins), ...plugins.notifiers.map((n) => n.info)]),
      caFile: process.env.SAKU_TSA_CAFILE?.trim() || SYSTEM_CA,
      alerting: {
        notifiers: plugins.notifiers,
        authSecret: process.env.AUTH_SECRET?.trim() ?? '',
        context: notifierContexts(log, providerUsageStore(db)),
        log,
      },
      log,
      onComplete: () => heartbeat('HEALTHCHECK_MONTHLY_URL'),
    });
    ok = r.ok;
  } catch (e) {
    log.warn('Run could not start or finish', { error: String(e) });
  } finally {
    held.release();
  }
  process.exit(ok ? 0 : 1);
}

// From here on, the jobs that record a run: one run of the job for a target.
const runOnce = (o: {
  target: string;
  recheck: boolean;
  onComplete: (job: 'daily' | 'weekly') => Promise<boolean>;
}) =>
  runJob(db, plugins, {
    job: job === 'verify' ? 'checks' : (job as 'bootstrap' | 'daily' | 'weekly' | 'checks'),
    target: o.target,
    sessions,
    seriesSessions,
    now,
    // The time the run starts its work: read here, with the jobs lock held (taken above; a run
    // that finds it held exits), never the timer's tick. It decides whether this run is the last
    // re-check before a deadline (requirements 04 "Red re-check before execution").
    start: new Date(),
    log,
    context: (info) => pluginContext(info, log, { finalAfter }),
    alerting: {
      date: o.target,
      notifiers: plugins.notifiers,
      authSecret: process.env.AUTH_SECRET?.trim() ?? '',
      context: notifierContexts(log, providerUsageStore(db)),
      log,
    },
    tsa: {
      authorities: (process.env.SAKU_TSA_URLS ?? '')
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean),
      ...(process.env.SAKU_TSA_CAFILE?.trim() && { caFile: process.env.SAKU_TSA_CAFILE.trim() }),
    },
    code: codeVersion(),
    databaseUrl: dbConfigFromEnv().url,
    parityDir: join(findRepoRoot(), PARITY_DIR),
    beforeRefetch: backup,
    afterDaily: backup,
    recheck: o.recheck,
    onComplete: o.onComplete,
  });

let code = 1;
try {
  if (job === 'daily') {
    // The hourly check (jobs/daily-check.ts): the daily or re-check run, the session ping tried
    // again, the heartbeat keep-alive on a day done (requirements 04 row H).
    code = await dailyCheck(db, {
      sessions,
      finalAfter,
      force,
      now,
      log,
      run: runOnce,
      // The check's URL is its secret: the warning gives the reason and cause code without it.
      ...dailyPings(process.env, (url, check) => sendHeartbeat(url, check, log)),
    });
  } else {
    // The weekly run has its own check and no stamp; runJob calls onComplete for no other job.
    const result = await runOnce({
      target,
      recheck: false,
      onComplete: async (ran) => ran === 'weekly' && heartbeat('HEALTHCHECK_WEEKLY_URL'),
    });
    code = result.ok ? 0 : 1;
  }
} catch (e) {
  log.warn('Run could not start or finish', { error: String(e) });
} finally {
  held.release();
}
process.exit(code);
/** A checked copy of the database, before the weekly refetch and after the daily steps. */
async function backup() {
  const b = await backupDatabase(dbConfigFromEnv().url, backupDir(), localDay(now));
  await pruneBackups(backupDir());
  log.info(`Backup ${b.file} (${(b.bytes / 1e6).toFixed(1)} MB)`);
}

/** Pings healthchecks.io after a full success; the missing ping is what raises the alarm. */
async function heartbeat(envName = 'HEALTHCHECK_URL'): Promise<boolean> {
  const url = process.env[envName]?.trim();
  if (!url) return false;
  // The check's URL is its secret: the warning gives the reason and cause code without it.
  return sendHeartbeat(url, envName, log);
}

function spikeMarkdown(r: SpikeReport): string {
  const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
  const sources = Object.keys(r.availability);
  // `--to` (r.window): the runs each session was read from, as an extra column.
  const w = r.window;
  const lines = [
    `| Date | Primary | ${sources.join(' | ')} | Layer B | Layer C | Not green |${w ? ' Runs (decided on; index) |' : ''}`,
    `|---|---|${sources.map(() => '---|').join('')}---|---|---|${w ? '---|' : ''}`,
    ...r.days.map(
      (d) =>
        `| ${d.date} | ${d.reason === 'pending' ? 'pending' : d.primaryOk ? 'ok' : d.reason === 'no_run' ? 'FAILED (no run)' : 'FAILED'} | ${sources.map((s) => (d.available[s] ? 'yes' : 'no')).join(' | ')} | ${d.reason === 'pending' ? 'pending' : d.layerBPass ? 'pass' : 'fail'} | ${d.reason === 'pending' || d.layerCPending ? 'pending' : d.layerCPass ? 'pass' : d.layerCReason === 'index_never_arrived' ? 'fail (index result never arrived)' : 'fail'} | ${d.nonGreen.length} |${w ? ` ${d.runId ?? '-'}; ${d.layerCRunIds?.length ? d.layerCRunIds.join(', ') : '-'} |` : ''}`,
    ),
    '',
    `Judged: ${r.days.length - r.pending} sessions${r.through ? ` through ${r.through}` : ''}. Primary ok: ${r.primaryOkDays}. Without a finished daily run: ${r.days.filter((d) => d.reason === 'no_run' && (!r.through || d.date <= r.through)).length}. Not judged yet (from the first pending session on): ${r.pending}.`,
    `Secondary availability (gate: one >= ${pct(GATE.secondaryAvailability)}): ${sources.map((s) => `${s} ${pct(r.availability[s] ?? 0)}`).join(', ')}.`,
    `Layer B (gate >= ${pct(GATE.layerB)}): ${r.layerB.passed}/${r.layerB.days}. Layer C (gate >= ${pct(GATE.layerC)}): ${r.layerC.passed}/${r.layerC.days}.`,
    ...(r.leftOut
      ? [
          `Counted from ${r.leftOut.from} (--from; ${r.leftOut.sessions} earlier sessions with daily runs left out, ${r.leftOut.failed} of them failed${r.leftOut.notJudged ? `, ${r.leftOut.notJudged} not judged yet` : ''})`,
        ]
      : []),
    ...(w
      ? [
          `Window: ${w.from} through ${w.to} (--to), judged once (C79 (1a)): the primary from the day's scheduled run and its retries up to the first success, availability from any daily run of the day, layer B from the run the day was decided on, each fund's index check from the first run that graded it, at most ${GATE.sessions} sessions.`,
          ...(r.configuration
            ? [
                `Configuration: bars primary ${r.configuration.primary ?? 'none'}; secondaries ${r.configuration.secondaries.join(', ') || 'none'}; symbols ${r.configuration.symbols.map((s) => `${s.ticker} (from ${s.inceptionDate ?? 'unknown'}, index ${s.indexSeries ?? 'none'})`).join(', ') || 'none'} (as configured now).`,
              ]
            : []),
          ...r.days
            .filter((d) => d.primaryUncovered)
            .map(
              (d) =>
                `Info ${d.date}: primary counted ok, but without a primary bar of their own: ${d.primaryUncovered!.join(', ')} (C79; no verdict changes).`,
            ),
          `Numeric gate: ${windowVerdict(r)} (every failure must still be explained).`,
          `Report hash (SHA-256 of the RFC 8785 canonical JSON of the window, configuration, rows and verdict): ${spikeHash(r)}`,
        ]
      : [`Numeric gate: ${verdict(r)} (every failure must still be explained).`]),
  ];
  return lines.join('\n');
}
