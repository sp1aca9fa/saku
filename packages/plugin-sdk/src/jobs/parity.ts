// testfol parity (requirements 13 "testfol parity", 05 execution; `pnpm verify` and the weekly
// run): Saku's backtest of each exported case on the stored canonical bars, compared with the
// summary stats testfol reported. External golden values catch a misread rule that core and the
// reference would share. A case outside a tolerance is red until the cause is found and
// documented in `docs/parity.md`; tolerances are never widened to make a case pass.
//
// A case is a folder `<dir>/<case>/` (the private `private/test/testfol/`, registry's PARITY_DIR) holding `case.json`:
//   { "strategy": <strategy JSON, execution same_close>, "from": "YYYY-MM-DD", "to": "YYYY-MM-DD",
//     "stats": { "cagr": <fraction>, "maxDrawdown": <negative fraction>, "switches": <integer> } }
// `from` is the first day of testfol's results and must be Saku's first decision day (the warm-up
// covered); `to` is the last (a trading day with stored bars). All three stats are required:
// requirements 13 sets a tolerance for each, so a case without one would overstate parity.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type PointInTime,
  type RawBar,
  type StrategyDay,
  type TradingDate,
  Strategy,
  backtest,
  comparisonsOf,
  rateReadDates,
  strategyTickers,
  evaluate,
  isTradingDate,
  parseTicker,
  readsCashRate,
  signalTickers,
  summary,
} from '@saku/core';
import { type CheckResult, MAX_STALE_DAYS, type Sessions, seriesHealthAtOpen } from '@saku/data';
import type { Db } from '@saku/db';
import { cashPointInTime, cashRateOf, cashReadAt } from './cash';
import { reader } from './forward';

export const PARITY_CHECK = 'testfol_parity';

/**
 * Requirements 13: CAGR +/- 0.3 percentage points and max drawdown +/- 1.0 percentage points
 * (absolute, on fractions), switches +/- 5% of testfol's count. 5% of a small count is under one
 * switch, so the switch tolerance is at least 1 (spec "Assumed").
 */
export const PARITY_TOLERANCE = {
  cagr: 0.003,
  maxDrawdown: 0.01,
  switchesRelative: 0.05,
  switchesMin: 1,
} as const;

/** Requirements 13: SPY's real history, so cases start on or after 1993-02-01. */
export const EARLIEST_START = '1993-02-01';

/** testfol names its simulated (backfilled) histories `<TICKER>SIM`; those are not real data. */
const SIMULATED = /SIM$/i;

export interface ParityStats {
  cagr: number;
  maxDrawdown: number;
  /** Trades after the first entry (Saku: any change of the held holdings). */
  switches: number;
}

export interface ParityCase {
  strategy: Strategy;
  from: TradingDate;
  to: TradingDate;
  stats: ParityStats;
}

/** A layer E result, for one case. */
export type ParityResult = CheckResult & { caseName: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates a parsed `case.json`: the case, or every reason it is refused. */
export function parseCase(raw: unknown): { case: ParityCase } | { errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw)) return { errors: ['case.json must be a JSON object'] };
  const unknownKeys = (o: Record<string, unknown>, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) errors.push(`${where}: unknown key "${k}"`);
    }
  };
  unknownKeys(raw, ['strategy', 'from', 'to', 'stats'], 'case');

  let strategy: Strategy | undefined;
  const parsed = Strategy.safeParse(raw.strategy);
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      errors.push(`strategy.${i.path.join('.')}: ${i.message}`.replace(/\.:/, ':'));
    }
  } else {
    strategy = parsed.data;
    // Requirements 05/13: parity uses testfol's timing; an omitted execution means next_open.
    if (strategy.execution !== 'same_close') {
      errors.push(
        `strategy.execution: must be "same_close" (testfol's timing), not "${strategy.execution}"`,
      );
    }
    for (const t of strategyTickers(strategy)) {
      if (SIMULATED.test(parseTicker(t).base)) {
        errors.push(`strategy: ${t} is a simulated history; use the real ticker (SPY, not SPYSIM)`);
      }
    }
    // docs/parity.md "A case": every indicator operand writes `totalReturn` out, since an omitted
    // one reads the plain price while testfol's "Use total return" is a setting of each signal; a
    // fixed level (threshold) has none (the schema refuses one there), and a holding is no operand.
    strategy.signals.forEach((s, i) => {
      comparisonsOf(s).forEach((c, j) => {
        for (const side of ['left', 'right'] as const) {
          const o = c[side];
          if ('indicator' in o && o.totalReturn === undefined) {
            const where = s.type === 'compare' ? `${side}` : `members.${j}.${side}`;
            errors.push(
              `strategy.signals.${i}.${where}: write totalReturn out (true or false, as the testfol signal's "Use total return")`,
            );
          }
        }
      });
    });
  }

  const date = (key: 'from' | 'to') => {
    const v = raw[key];
    if (typeof v !== 'string' || !isTradingDate(v)) {
      errors.push(`${key}: must be a date written YYYY-MM-DD`);
      return undefined;
    }
    return v;
  };
  const from = date('from');
  const to = date('to');
  if (from && from < EARLIEST_START) {
    errors.push(`from: ${from} is before ${EARLIEST_START} (SPY's real history)`);
  }
  if (from && to && from >= to) errors.push(`to: ${to} must be after from (${from})`);

  let stats: ParityStats | undefined;
  if (!isObject(raw.stats)) errors.push('stats: must be an object');
  else {
    const s = raw.stats;
    unknownKeys(s, ['cagr', 'maxDrawdown', 'switches'], 'stats');
    const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    if (!finite(s.cagr) || s.cagr <= -1) {
      errors.push('stats.cagr: must be a fraction above -1 (0.153 for 15.3%)');
    }
    if (!finite(s.maxDrawdown) || s.maxDrawdown > 0 || s.maxDrawdown < -1) {
      errors.push('stats.maxDrawdown: must be a negative fraction (-0.35 for a 35% drawdown)');
    }
    if (!(Number.isInteger(s.switches) && Number(s.switches) >= 0)) {
      errors.push(
        "stats.switches: required, a whole number (testfol's switch count; requirements 13 compares it)",
      );
    }
    stats = {
      cagr: s.cagr as number,
      maxDrawdown: s.maxDrawdown as number,
      switches: s.switches as number,
    };
  }
  if (errors.length > 0 || !strategy || !from || !to || !stats) return { errors };
  return { case: { strategy, from, to, stats } };
}

export interface StatComparison {
  stat: 'cagr' | 'maxDrawdown' | 'switches';
  ours: number;
  theirs: number;
  difference: number;
  tolerance: number;
  within: boolean;
}

/** Each stat against the tolerances; a NaN value of ours is never within. */
export function compareStats(
  ours: { cagr: number; maxDrawdown: number; switches: number },
  theirs: ParityStats,
): StatComparison[] {
  const one = (
    stat: StatComparison['stat'],
    a: number,
    b: number,
    tolerance: (b: number) => number,
  ): StatComparison => {
    const difference = a - b;
    const tol = tolerance(b);
    return {
      stat,
      ours: a,
      theirs: b,
      difference,
      tolerance: tol,
      within: Math.abs(difference) <= tol,
    };
  };
  return [
    one('cagr', ours.cagr, theirs.cagr, () => PARITY_TOLERANCE.cagr),
    one('maxDrawdown', ours.maxDrawdown, theirs.maxDrawdown, () => PARITY_TOLERANCE.maxDrawdown),
    one('switches', ours.switches, theirs.switches, (b) =>
      Math.max(PARITY_TOLERANCE.switchesMin, PARITY_TOLERANCE.switchesRelative * b),
    ),
  ];
}

const pct = (x: number) => `${(100 * x).toFixed(2)}%`;
const pp = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}pp`;

function statLine(c: StatComparison): string {
  const label = { cagr: 'CAGR', maxDrawdown: 'max drawdown', switches: 'switches' }[c.stat];
  const verdict = c.within ? 'ok' : 'OUTSIDE';
  if (c.stat === 'switches') {
    const d = c.difference;
    return `${label} ours ${c.ours}, testfol ${c.theirs}, ${d >= 0 ? '+' : ''}${d} (+/-${c.tolerance.toFixed(1)}): ${verdict}`;
  }
  return `${label} ours ${pct(c.ours)}, testfol ${pct(c.theirs)}, ${pp(c.difference)} (+/-${(100 * c.tolerance).toFixed(1)}pp): ${verdict}`;
}

/** The case folders under `dir`, by name; none when the folder does not exist. */
export function caseFolders(dir: string | undefined): string[] {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
}

/** A dependency's days from its first stored bar to `to` that are not green (latest grade). */
interface WindowHealth {
  ticker: string;
  /** Red, never graded, or a session without a stored bar: the case is refused. */
  bad: TradingDate[];
  yellow: TradingDate[];
}

/**
 * A strategy that can hold cash or a financed holding, in an allocation or its safe state
 * (docs/parity.md "How Saku computes the case": the backtest holds the safe state on a session
 * without a decision, so its holdings may read the cash rate too).
 */
export const usesCashRate = (strategy: Strategy) =>
  [...strategy.allocations.flatMap((a) => a.holdings), ...strategy.safeState.holdings].some((h) =>
    readsCashRate(h.ticker),
  );

/** The cash rate's freshness over the days a case's backtest may read it (`cashRateDays`). */
interface CashHealth {
  /** No value, more than MAX_STALE_DAYS business days behind, or not countable: refused. */
  bad: { date: TradingDate; why: string }[];
  yellow: TradingDate[];
}

/**
 * The days a case's backtest may read the cash rate on, all graded: every decision day of the
 * window, every session after the first, and every covered day between two sessions (a date
 * that is no session on which a ticker it may hold has a bar: cash, financing and leverage
 * accrue there too; docs/indicators.md "Returns").
 */
export function cashRateDays(
  strategy: Strategy,
  days: StrategyDay[],
  bars: Record<string, RawBar[]>,
): TradingDate[] {
  return [
    ...new Set([...days.map((d) => d.date), ...rateReadDates({ strategy, days, bars })]),
  ].sort();
}

/**
 * The cash rate as the backtest reads it on each of `dates` (the value known at `cashReadAt`,
 * the instant `cashRateOf` uses), graded on the cash series' own calendar by `seriesHealthAtOpen`
 * (04 "Point-in-time series"). A day, or its last known value, outside that calendar's valid
 * range is unknown: refused, never green, and the message says which was outside.
 */
export function cashHealth(
  dates: TradingDate[],
  values: PointInTime,
  calendar: Sessions,
): CashHealth {
  const h: CashHealth = { bad: [], yellow: [] };
  for (const d of dates) {
    const last = values.asOf(d, cashReadAt(d))?.date;
    const g = seriesHealthAtOpen(calendar, d, last);
    const { version, validFrom, validTo } = calendar.calendar;
    if (g.status === 'unknown') {
      h.bad.push({
        date: d,
        why:
          g.outside === 'date'
            ? `outside the cash calendar ${version} (${validFrom} to ${validTo})`
            : last! < validFrom
              ? `last value ${last} is before the cash calendar ${version} (from ${validFrom})`
              : `last value ${last} is after the decision day`,
      });
    } else if (g.status === 'red') {
      h.bad.push({
        date: d,
        why:
          last === undefined
            ? 'no value known'
            : `last value ${last}, ${g.behind} business days behind`,
      });
    } else if (g.status === 'yellow') h.yellow.push(d);
  }
  return h;
}

/**
 * Every case in `dir` on the stored data, one result each (none without cases). Decisions come
 * from the whole stored history up to `to` (indicators and bands warm up on earlier data); the
 * equity curve runs from `from`, which must be the first decision day, to `to`.
 *
 * Data health (requirements 04: never a confident number on doubtful data), from each
 * dependency's first stored bar through `to`: warm-up bars feed the indicators, and band state
 * carries from the first decision, so a bad day before `from` can change the curve too. Each
 * canonical bar carries its latest grade (set by every verify run). A red or ungraded bar, or a
 * session of `sessions` without a stored bar, refuses the case; yellow days are computed and
 * counted in the message, the status still follows the tolerances.
 *
 * A case whose holdings (an allocation's or the safe state's) read the cash rate (`usesCashRate`)
 * is graded on it too, on every day
 * from `from` to `to` the backtest may read it on (`cashRateDays`: decision days, sessions and
 * covered days between them; the indicators and bands never read it, so warm-up days are not
 * graded): no cash source, no value,
 * more than MAX_STALE_DAYS business days behind, or a day outside the cash series' calendar
 * (`seriesSessions`) refuses the case; yellow days are counted in the message.
 */
export async function parity(
  db: Db,
  o: { dir: string | undefined; to: TradingDate; sessions: Sessions; seriesSessions: Sessions },
): Promise<ParityResult[]> {
  const names = caseFolders(o.dir);
  if (names.length === 0) return [];
  const { loadRows, barsOf } = await reader(db, o.sessions);
  // Loaded once: each read is in memory, through asOf.
  const cash = await cashPointInTime(db);
  const cashRate = cashRateOf(cash);
  const out: ParityResult[] = [];

  for (const name of names) {
    // Deviation: the worst |difference| / tolerance over the stats (1 = at the edge).
    const result = (
      status: 'green' | 'red',
      message: string,
      deviation?: number,
    ): ParityResult => ({
      caseName: name,
      layer: 'E',
      check: PARITY_CHECK,
      date: o.to,
      status,
      ...(deviation !== undefined && { deviation }),
      tolerance: 1,
      message: `${name}: ${message}`,
    });
    const refuse = (why: string) => out.push(result('red', `cannot run: ${why}`));

    const file = join(o.dir!, name, 'case.json');
    if (!existsSync(file)) {
      refuse('no case.json in the folder');
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      refuse(`case.json is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    const parsed = parseCase(raw);
    if ('errors' in parsed) {
      refuse(`invalid case: ${parsed.errors.join('; ')}`);
      continue;
    }
    const c = parsed.case;

    try {
      // Every ticker it may hold, the safe state's included (backtest sessions).
      const deps = strategyTickers(c.strategy);
      const rows = await loadRows(deps, c.to);
      // The stored history must cover the case: a later first bar would compare other years.
      const gaps: string[] = [];
      for (const t of deps) {
        const first = rows[t]?.[0]?.date;
        if (!first) gaps.push(`no stored bars for ${t}`);
        else if (first > c.from) gaps.push(`stored ${t} starts ${first}, after from (${c.from})`);
      }
      if (gaps.length > 0) {
        refuse(gaps.join('; '));
        continue;
      }

      const health: WindowHealth[] = deps.map((t) => {
        const byDate = new Map(rows[t]!.map((r) => [r.date, r.status]));
        // Every session and every stored bar (rows are up to `to`), from the first stored bar.
        const dates = [
          ...new Set([...o.sessions.between(rows[t]![0]!.date, c.to), ...byDate.keys()]),
        ].sort();
        const h: WindowHealth = { ticker: t, bad: [], yellow: [] };
        for (const d of dates) {
          const status = byDate.get(d);
          if (status === 'yellow') h.yellow.push(d);
          else if (status !== 'green') h.bad.push(d);
        }
        return h;
      });
      const bad = health.filter((h) => h.bad.length > 0);
      if (bad.length > 0) {
        refuse(
          bad
            .map(
              (h) =>
                `${h.ticker} has ${h.bad.length} red, ungraded or missing days from its first stored bar (warm-up days count) to ${c.to} (first ${h.bad[0]})`,
            )
            .join('; '),
        );
        continue;
      }

      const bars = barsOf(rows);
      const days: StrategyDay[] = evaluate(c.strategy, bars).filter((d) => d.date >= c.from);
      const start = days[0]?.date;
      const end = days.at(-1)?.date;
      if (!start || days.length < 2) {
        refuse(`fewer than two decision days from ${c.from} to ${c.to}`);
        continue;
      }
      if (start !== c.from) {
        refuse(`first decision ${start} is after from ${c.from}; warm-up not covered`);
        continue;
      }
      // docs/parity.md "How Saku computes the case" (requirements 05 "Deviation from testfol"): a
      // session from `from` to `to` without a decision refuses the case, since Saku would hold
      // the safe state there while testfol errors. The sessions are the calendar's and every
      // stored bar's date of a ticker it reads (the backtest's sessions), so neither is missed.
      // canonicalBars already drops bars on closed days and the health check above refuses a
      // session without a bar, so the "no stored bar" reason below is defence in depth: no test
      // reaches it today.
      const decided = new Set(days.map((d) => d.date));
      const undecided = [
        ...new Set([
          ...o.sessions.between(c.from, c.to),
          ...deps.flatMap((t) => rows[t]!.map((r) => r.date)),
        ]),
      ]
        .filter((d) => d >= c.from && d <= c.to && !decided.has(d))
        .sort();
      if (undecided.length > 0) {
        const first = undecided[0]!;
        const noBar = signalTickers(c.strategy).filter(
          (t) => !rows[t]!.some((r) => r.date === first),
        );
        const why =
          noBar.length > 0
            ? `no stored bar for ${noBar.join(', ')}`
            : 'a signal has no value that day';
        refuse(
          `no decision on ${undecided.length} ${undecided.length === 1 ? 'session' : 'sessions'} from ${c.from} to ${c.to} (first ${first}: ${why}); Saku would hold the safe state there, while testfol errors`,
        );
        continue;
      }
      if (end !== c.to) {
        refuse(`no decision on ${c.to} (the last is ${end}); to must be a stored trading day`);
        continue;
      }
      let cashYellow: TradingDate[] = [];
      if (usesCashRate(c.strategy)) {
        if (!cash) {
          refuse(
            'the strategy holds cash or a leveraged ticker, and no series source declares the USD cash rate',
          );
          continue;
        }
        const h = cashHealth(cashRateDays(c.strategy, days, bars), cash.values, o.seriesSessions);
        if (h.bad.length > 0) {
          const first = h.bad[0]!;
          refuse(
            `the cash rate (${cash.series}@${cash.source}) is unknown or more than ${MAX_STALE_DAYS} business days behind on ${h.bad.length} days it is read from ${start} to ${end} (first ${first.date}: ${first.why})`,
          );
          continue;
        }
        cashYellow = h.yellow;
      }
      // A parity case is testfol's run: a cost it omits is one testfol did not charge (0).
      const run = backtest({
        strategy: c.strategy,
        days,
        bars,
        cashRate,
        omittedCostsAsZero: true,
      });
      const s = summary(run.points);
      // Fewer than 2 priced points, or a wiped-out curve, give no CAGR or drawdown (never 0):
      // nothing to compare.
      if (s.cagr === undefined || s.maxDrawdown === undefined) {
        refuse(
          `no CAGR or drawdown from ${start} to ${end} (fewer than two priced points, or the curve is wiped out)`,
        );
        continue;
      }
      const stats = compareStats(
        { cagr: s.cagr, maxDrawdown: s.maxDrawdown, switches: run.switches },
        c.stats,
      );
      const red = stats.some((x) => !x.within);
      const deviation = Math.max(...stats.map((x) => Math.abs(x.difference) / x.tolerance));
      const yellow = health.filter((h) => h.yellow.length > 0);
      const notes =
        (yellow.length
          ? `; yellow days (warm-up days count): ${yellow.map((h) => `${h.ticker} ${h.yellow.length} (first ${h.yellow[0]})`).join(', ')}`
          : '') +
        (cashYellow.length
          ? `; cash rate 2 to ${MAX_STALE_DAYS} business days behind: ${cashYellow.length} days it is read (first ${cashYellow[0]})`
          : '');
      out.push(
        result(
          red ? 'red' : 'green',
          `same_close (not achievable), ${start} to ${end}: ${stats.map(statLine).join('; ')}${notes}`,
          // NaN (an unknown value of ours) is stored as unknown, never as a small deviation.
          Number.isFinite(deviation) ? deviation : undefined,
        ),
      );
    } catch (e) {
      refuse(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}
