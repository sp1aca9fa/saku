// testfol parity (requirements 13 "testfol parity", 05 execution; `pnpm verify` and the weekly
// run): Saku's backtest of each exported case on the stored canonical bars, compared with the
// summary stats testfol reported. External golden values catch a misread rule that core and the
// reference would share. A case outside a tolerance is red until the cause is found and
// documented in `docs/parity.md`; tolerances are never widened to make a case pass.
//
// The cases folder (`<dir>`, the private `private/test/testfol/`, registry's PARITY_DIR; docs/parity.md,
// opening paragraphs): every entry but `removed.json` and names starting with `.` is a case, a
// folder `<dir>/<case>/` named only with A-Z, a-z, 0-9, _ and - (a symlink or a non-folder is red,
// so is an invalid name, and two names equal ignoring letter case are both red). A case stored by
// an earlier run (the past cases: the message prefixes up to the first ": " of every stored
// `testfol_parity` row, names failing the rule ignored) that is missing from this run is red, a
// missing cases folder included, until `removed.json` (a hand-written list of
// { "name", "reason", "date" }) records its removal; an invalid removed.json is red and removes
// nothing, and a present case listed there is red. A case folder holds exactly one of `case.yaml`
// (requirements 13) or `case.json` among its files named case.* (any letter case), read by the
// strategy file reader (`parseStrategyYaml`, `parseStrategyJson`; duplicate keys refused):
//   { "strategy": <strategy, execution same_close>, "from": "YYYY-MM-DD", "to": "YYYY-MM-DD",
//     "stats": { "cagr": <fraction>, "maxDrawdown": <negative fraction>, "switches": <integer> },
//     "testfolTickers": { "<holding>": "<the ticker as testfol ran it>", ... } }
// `testfolTickers` (docs/parity.md "A case") is required when the strategy may hold a ticker
// with parameters, and then names every holding but cash; a leveraged one (L not 1) writes E, SW
// and SP in the strategy (L < 0 refused for now), and its testfol ticker writes FR=CASHX and the same L, E, SW and SP.
// `from` is the first day of testfol's results and must be Saku's first decision day (the warm-up
// covered); `to` is the last (a trading day with stored bars). All three stats are required:
// requirements 13 sets a tolerance for each, so a case without one would overstate parity.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
  isCash,
  isTradingDate,
  parseTicker,
  readsCashRate,
  signalTickers,
  summary,
  syntheticProblem,
} from '@saku/core';
import { type CheckResult, MAX_STALE_DAYS, type Sessions, seriesHealthAtOpen } from '@saku/data';
import { type Db, schema } from '@saku/db';
import { eq } from 'drizzle-orm';
import { parseStrategyJson, parseStrategyYaml } from '../cli/strategy-file';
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

/** Validates a parsed `case.yaml` or `case.json`: the case, or every reason it is refused. */
export function parseCase(raw: unknown): { case: ParityCase } | { errors: string[] } {
  const errors: string[] = [];
  if (!isObject(raw))
    return { errors: ['the case must be an object (keys strategy, from, to, ...)'] };
  const unknownKeys = (o: Record<string, unknown>, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) errors.push(`${where}: unknown key "${k}"`);
    }
  };
  unknownKeys(raw, ['strategy', 'from', 'to', 'stats', 'testfolTickers'], 'case');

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
    // docs/parity.md "A case": every indicator operand writes `totalReturn` out, as testfol's "Use
    // total return" is a setting of each signal. An omitted value would read by the engine model
    // (total return under the current one), so a case that left it out would change meaning with
    // a later model, without any edit to the case. This is a raw presence check on purpose: it
    // reads whether the field is written, never the model's reading of it. A fixed level
    // (threshold) has none (the schema refuses one there), and a holding is no operand.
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
    // A holding the strategy's engine model does not compute (`testfol`: 0 < L < 1) is refused
    // here, before any run (requirements 05; core `syntheticProblem`).
    const model = strategy.model;
    const holdings = [
      ...strategy.allocations.flatMap((a) => a.holdings),
      ...strategy.safeState.holdings,
    ];
    for (const t of model ? new Set(holdings.map((h) => h.ticker)) : []) {
      const problem = syntheticProblem(model!.synthetic, t);
      if (problem !== undefined) errors.push(`strategy: ${problem}`);
    }
    errors.push(...testfolTickerErrors(strategy, raw.testfolTickers));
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

/** testfol's ticker text as `testfolTickers` gives it: base, L, E, SW, SP and FR as written. */
interface TestfolTicker {
  base: string;
  values: Partial<Record<'L' | 'E' | 'SW' | 'SP', number>>;
  fr?: string;
}

const TESTFOL_BASE = /^[^\s?&=%]+$/;
const TESTFOL_DECIMAL = /^-?\d+(\.\d+)?$/;
const TESTFOL_NUMERIC = ['L', 'E', 'SW', 'SP'] as const;
type TestfolNumeric = (typeof TESTFOL_NUMERIC)[number];

/**
 * Reads a ticker as testfol writes it (read: https://testfol.io/help "By default, L is 1 ... SW
 * is 1.1, and SP is sgn(L) * 0.4%."; "FR can be set to EFFRX, CASHX/TBILL, CASHCAD"): `BASE` or
 * `BASE?k=v&...`, k one of L, E, SW, SP (plain decimals) or FR (a name), each at most once.
 * Anything else is refused with the reason, never read loosely.
 */
function readTestfolTicker(text: string): TestfolTicker | { error: string } {
  const q = text.indexOf('?');
  const base = q < 0 ? text : text.slice(0, q);
  if (!TESTFOL_BASE.test(base)) return { error: `"${text}" has no readable base ticker` };
  const out: TestfolTicker = { base, values: {} };
  if (q < 0) return out;
  const seen = new Set<string>();
  for (const part of text.slice(q + 1).split('&')) {
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    const value = eq < 0 ? '' : part.slice(eq + 1);
    if (seen.has(key)) return { error: `"${text}" gives ${key} twice` };
    seen.add(key);
    if (key === 'FR') {
      if (!/^[A-Z0-9]+$/.test(value)) return { error: `"${text}": FR must name a rate` };
      out.fr = value;
    } else if ((TESTFOL_NUMERIC as readonly string[]).includes(key)) {
      if (!TESTFOL_DECIMAL.test(value)) {
        return { error: `"${text}": ${key} must be a plain decimal number` };
      }
      out.values[key as TestfolNumeric] = Number(value) + 0;
    } else {
      return { error: `"${text}": unknown testfol parameter "${key}" (L, E, SW, SP and FR only)` };
    }
  }
  return out;
}

/**
 * The `testfolTickers` rules (docs/parity.md "A case"): a case compares like for like only when
 * testfol ran each holding with the costs Saku computes. A leveraged holding (L not 1) writes E,
 * SW and SP in the strategy (testfol's defaults left to Saku would differ by about 0.2 x the cash
 * rate + 0.88 points a year, which can hide inside the tolerance; E so that no case rests on
 * Saku's reading of testfol's E default); L < 0 is refused until testfol's sign of a written SP
 * is checked. testfol's ticker for it writes `FR=CASHX` (testfol's 3-month T-bill series; Saku finances with the T-bill rate, DTB3)
 * and the same L, E, SW and SP as the strategy, each written in both or in neither. Required when
 * the strategy may hold a ticker with parameters (an allocation's or the safe state's); then
 * every holding but cash is named, and a name that is no holding is refused (a misspelling).
 */
export function testfolTickerErrors(strategy: Strategy, given: unknown): string[] {
  const errors: string[] = [];
  const held = [
    ...new Set(
      [...strategy.allocations.flatMap((a) => a.holdings), ...strategy.safeState.holdings]
        .map((h) => h.ticker)
        .filter((t) => !isCash(t)),
    ),
  ];
  const withParameters = held.filter((t) => parseTicker(t).base !== t);
  for (const t of withParameters) {
    const p = parseTicker(t);
    if (p.leverage < 0) {
      // A written SP with L < 0 is refused by the ticker grammar until testfol's sign of it is
      // checked, so such a case cannot write all three (docs/parity.md "A case").
      errors.push(
        `strategy: ${t} has L below 0: such a case is refused until testfol's sign of a written SP is checked`,
      );
    } else if (
      p.leverage !== 1 &&
      (p.expensePct === undefined || p.swap === undefined || p.spreadPct === undefined)
    ) {
      errors.push(
        `strategy: ${t} must write E, SW and SP as testfol ran them (such as ${p.base}?L=${p.leverage}&E=0.9&SW=1.1&SP=0.4, with the values testfol ran); testfol's defaults are not to hide inside the tolerance`,
      );
    }
  }
  if (given === undefined) {
    if (withParameters.length > 0) {
      errors.push(
        `testfolTickers: required, since the strategy holds ${withParameters.join(', ')}: each holding (cash left out) as testfol ran it, such as {"SPY?L=3&E=0.9&SW=1.1&SP=0.4": "SPY?L=3&E=0.9&SW=1.1&SP=0.4&FR=CASHX"}`,
      );
    }
    return errors;
  }
  if (!isObject(given)) {
    errors.push('testfolTickers: must be an object from each holding to its testfol ticker');
    return errors;
  }
  for (const key of Object.keys(given)) {
    if (!held.includes(key)) {
      errors.push(`testfolTickers: "${key}" is not a holding of the strategy (cash is left out)`);
    }
  }
  for (const t of held) {
    const text = given[t];
    if (typeof text !== 'string') {
      errors.push(`testfolTickers: "${t}" needs its testfol ticker as text`);
      continue;
    }
    const theirs = readTestfolTicker(text);
    if ('error' in theirs) {
      errors.push(`testfolTickers.${t}: ${theirs.error}`);
      continue;
    }
    const ours = parseTicker(t);
    if (theirs.base !== ours.base) {
      errors.push(`testfolTickers.${t}: testfol ran ${theirs.base}, not ${ours.base}`);
    }
    const written: Record<TestfolNumeric, number | undefined> = {
      L: ours.base === t ? undefined : ours.leverage,
      E: ours.expensePct,
      SW: ours.swap,
      SP: ours.spreadPct,
    };
    for (const key of TESTFOL_NUMERIC) {
      // L 1 is testfol's default: written or not, the same fund. The others as written.
      const a = key === 'L' ? (written.L ?? 1) : written[key];
      const b = key === 'L' ? (theirs.values.L ?? 1) : theirs.values[key];
      if (a !== b) {
        errors.push(
          `testfolTickers.${t}: ${key} differs (Saku ${a ?? 'not written'}, testfol ${b ?? 'not written'})`,
        );
      }
    }
    if (ours.leverage !== 1 && theirs.fr !== 'CASHX') {
      errors.push(
        `testfolTickers.${t}: a leveraged ticker runs in testfol with FR=CASHX (the 3-month T-bill series Saku's cash rate matches), not ${theirs.fr === undefined ? "testfol's default rate" : `FR=${theirs.fr}`}`,
      );
    } else if (ours.leverage === 1 && theirs.fr !== undefined && theirs.fr !== 'CASHX') {
      errors.push(`testfolTickers.${t}: FR=${theirs.fr} is not the rate Saku uses (CASHX)`);
    }
  }
  return errors;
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

/** docs/parity.md: a case folder name holds only A-Z, a-z, 0-9, _ and - (so never ": "). */
export const CASE_NAME = /^[A-Za-z0-9_-]+$/;

/** The hand-written record of removed cases, in the cases folder (docs/parity.md). */
export const REMOVED_FILE = 'removed.json';

export interface Removal {
  name: string;
  reason: string;
  date: TradingDate;
}

/**
 * Reads `removed.json` (docs/parity.md, opening paragraphs): a JSON list of
 * { "name", "reason", "date" }, each name a valid case name listed once, a non-empty reason and a
 * YYYY-MM-DD date. Anything else is every reason it is invalid (then it removes nothing). Read by
 * the strategy file's JSON reader, so a duplicate key (which JSON.parse would resolve silently) is
 * refused too, and so is a key other than the three (a misspelling is never ignored).
 */
export function parseRemoved(text: string): { removals: Removal[] } | { errors: string[] } {
  const read = parseStrategyJson(text);
  if ('error' in read) return { errors: [`not valid JSON (${read.error})`] };
  if (!Array.isArray(read.value)) {
    return { errors: ['must be a list of { "name", "reason", "date" }'] };
  }
  const errors: string[] = [];
  const removals: Removal[] = [];
  const seen = new Set<string>();
  read.value.forEach((e: unknown, i) => {
    const at = `entry ${i + 1}`;
    if (!isObject(e)) {
      errors.push(`${at}: must be an object { "name", "reason", "date" }`);
      return;
    }
    for (const k of Object.keys(e)) {
      if (!['name', 'reason', 'date'].includes(k)) errors.push(`${at}: unknown key "${k}"`);
    }
    const { name, reason, date } = e;
    let ok = true;
    if (typeof name !== 'string' || !CASE_NAME.test(name)) {
      errors.push(`${at}: name must be a case name (A-Z, a-z, 0-9, _ and - only)`);
      ok = false;
    } else if (seen.has(name)) {
      errors.push(`${at}: ${name} is listed twice`);
      ok = false;
    } else seen.add(name);
    if (typeof reason !== 'string' || reason.trim() === '') {
      errors.push(`${at}: reason must be a non-empty text`);
      ok = false;
    }
    if (typeof date !== 'string' || !isTradingDate(date)) {
      errors.push(`${at}: date must be a date written YYYY-MM-DD`);
      ok = false;
    }
    if (ok)
      removals.push({ name: name as string, reason: reason as string, date: date! as string });
  });
  return errors.length > 0 ? { errors } : { removals };
}

/**
 * The past cases (docs/parity.md): the distinct message prefixes up to the first ": " over every
 * stored `testfol_parity` row of every run, the missing ones included; a prefix that fails the
 * name rule (such as "removed.json is invalid") is no case. Read only.
 */
export async function pastCases(db: Db): Promise<string[]> {
  const rows = await db
    .select({ message: schema.checkResults.message })
    .from(schema.checkResults)
    .where(eq(schema.checkResults.checkName, PARITY_CHECK));
  const names = new Set<string>();
  for (const { message } of rows) {
    const cut = message?.indexOf(': ') ?? -1;
    if (cut < 0) continue;
    const name = message!.slice(0, cut);
    if (CASE_NAME.test(name)) names.add(name);
  }
  return [...names].sort();
}

/** How the run logs an honored removal, every run (docs/parity.md). */
export const removalLine = (r: Removal) => `${r.name}: removed ${r.date}: ${r.reason}`;

export const CASE_REMOVED_ACTION = 'parity.case_removed';

/**
 * Appends an activity log row `parity.case_removed` (name, date, reason) for each honored removal
 * the log does not hold yet (once per name and date), so the removal stays on record even when
 * removed.json was never committed (docs/parity.md). The log is append-only: nothing is updated.
 * Returns the removals appended.
 */
export async function recordRemovals(db: Db, removals: Removal[]): Promise<Removal[]> {
  if (removals.length === 0) return [];
  const logged = await db
    .select({ detail: schema.activityLog.detail })
    .from(schema.activityLog)
    .where(eq(schema.activityLog.action, CASE_REMOVED_ACTION));
  const seen = new Set(
    logged.map(({ detail }) => {
      const d = (isObject(detail) ? detail : {}) as { name?: unknown; date?: unknown };
      return JSON.stringify([d.name, d.date]);
    }),
  );
  const fresh = removals.filter((r) => !seen.has(JSON.stringify([r.name, r.date])));
  if (fresh.length === 0) return [];
  await db.insert(schema.activityLog).values(
    fresh.map((r) => ({
      actor: 'system',
      action: CASE_REMOVED_ACTION,
      detail: { name: r.name, date: r.date, reason: r.reason },
    })),
  );
  return fresh;
}

/** An entry of the cases folder that is a case, by name. */
interface Entry {
  name: string;
  /** A real folder (not a symlink, not a file). */
  folder: boolean;
}

/** What the cases folder holds: its case entries and removed.json, or why it is missing. */
type CasesFolder =
  | { missing: string }
  | { entries: Entry[]; removed?: { removals: Removal[] } | { errors: string[] } };

function readCasesFolder(dir: string | undefined): CasesFolder {
  if (!dir) return { missing: 'no cases folder is set' };
  if (!existsSync(dir)) return { missing: `the cases folder ${dir} is missing` };
  if (!statSync(dir).isDirectory()) return { missing: `${dir} is not a folder` };
  const entries: Entry[] = [];
  let removed: { removals: Removal[] } | { errors: string[] } | undefined;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    if (e.name === REMOVED_FILE) {
      // Never followed: a link would put the reasons outside the private repo's history.
      if (!e.isFile()) {
        removed = { errors: ['not a file (a symlink or a folder)'] };
        continue;
      }
      try {
        removed = parseRemoved(readFileSync(join(dir, e.name), 'utf8'));
      } catch (err) {
        removed = {
          errors: [`cannot be read (${err instanceof Error ? err.message : String(err)})`],
        };
      }
      continue;
    }
    // Dirent does not follow a symlink: a symlink to a folder is not a case folder.
    entries.push({ name: e.name, folder: e.isDirectory() });
  }
  return {
    entries: entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    removed,
  };
}

/**
 * The one case file of a case folder (docs/parity.md "A case"): the entries named case.* in any
 * letter case must be exactly one, `case.yaml` or `case.json` (a file); else why it is refused,
 * naming them (which one counts would be a guess).
 */
function caseFile(folder: string): { file: 'case.yaml' | 'case.json' } | { error: string } {
  const named = readdirSync(folder)
    .filter((n) => /^case\./i.test(n))
    .sort();
  if (named.length === 0) return { error: 'no case.yaml or case.json in the folder' };
  const only = named[0]!;
  if (named.length > 1 || (only !== 'case.yaml' && only !== 'case.json')) {
    return {
      error: `the folder holds ${named.join(', ')}: exactly one case file, case.yaml or case.json, is read (which one counts would be a guess)`,
    };
  }
  if (!lstatSync(join(folder, only)).isFile())
    return { error: `${only} is not a file (a symlink or a folder)` };
  return { file: only };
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

/** What a parity pass gives: the results to store, and the removals honored. */
export interface ParityRun {
  /**
   * One result per case (present, or a past case missing), and one for an invalid removed.json;
   * empty without cases and past cases.
   */
  results: ParityResult[];
  /**
   * Each honored removal (a past case missing from this run and listed in removed.json): no check
   * result, so it fails nothing and is counted neither checked nor passed (`removalLine`).
   */
  removed: Removal[];
}

/**
 * Every case in `dir` on the stored data, one result each. The cases folder's rules (docs/parity.md,
 * opening paragraphs) come first: removed.json, the past cases (each missing one red unless
 * removed), the entries' names and kinds; each runnable case is then read from its one case file.
 * Decisions come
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
): Promise<ParityRun> {
  const folder = readCasesFolder(o.dir);
  const past = await pastCases(db);
  const red = (caseName: string, message: string): ParityResult => ({
    caseName,
    layer: 'E',
    check: PARITY_CHECK,
    date: o.to,
    status: 'red',
    tolerance: 1,
    message,
  });
  const lead: ParityResult[] = [];
  const out: ParityResult[] = [];
  const removed: Removal[] = [];

  const entries = 'missing' in folder ? [] : folder.entries;
  // An invalid removed.json removes nothing: every missing past case stays red.
  let removals = new Map<string, Removal>();
  if (!('missing' in folder) && folder.removed) {
    if ('errors' in folder.removed) {
      lead.push(
        red(
          REMOVED_FILE,
          `${REMOVED_FILE} is invalid: ${folder.removed.errors.join('; ')} (it removes nothing)`,
        ),
      );
    } else removals = new Map(folder.removed.removals.map((r) => [r.name, r]));
  }
  // Names are compared exactly; two equal ignoring letter case are both red (a copy on a
  // case-insensitive disk would merge them).
  const folded = new Map<string, string[]>();
  for (const e of entries.filter((x) => CASE_NAME.test(x.name))) {
    const k = e.name.toLowerCase();
    folded.set(k, [...(folded.get(k) ?? []), e.name]);
  }
  const runnable: string[] = [];
  for (const e of entries) {
    const same = folded.get(e.name.toLowerCase()) ?? [];
    if (!CASE_NAME.test(e.name)) {
      // The reason first (docs/parity.md): its prefix fails the name rule, so a stored row of an
      // entry that is no case never becomes a past case.
      out.push(
        red(
          e.name,
          `invalid case name: ${e.name} (a case folder name holds only A-Z, a-z, 0-9, _ and -)`,
        ),
      );
    } else if (!e.folder) {
      out.push(
        red(e.name, `not a case folder: ${e.name} (a symlink or not a folder; a case is a folder)`),
      );
    } else if (same.length > 1) {
      out.push(
        red(
          e.name,
          `${e.name}: names equal ignoring letter case (${same.join(', ')}): rename all but one`,
        ),
      );
    } else if (removals.has(e.name)) {
      out.push(red(e.name, `${e.name}: listed in removed.json: delete the entry to run it`));
    } else runnable.push(e.name);
  }
  const present = new Set(entries.map((e) => e.name));
  for (const name of past.filter((n) => !present.has(n))) {
    const r = removals.get(name);
    if (r) {
      removed.push(r);
      continue;
    }
    const where = 'missing' in folder ? folder.missing : 'not in the cases folder';
    out.push(
      red(
        name,
        `${name}: missing: stored by an earlier run, not in this run (${where}); restore it, or record its removal with the reason in removed.json`,
      ),
    );
  }

  if (runnable.length > 0) out.push(...(await runCases(db, o, runnable)));
  out.sort((a, b) => (a.caseName < b.caseName ? -1 : a.caseName > b.caseName ? 1 : 0));
  return { results: [...lead, ...out], removed };
}

/** Each named case folder of `o.dir`, read and run on the stored data (see `parity`). */
async function runCases(
  db: Db,
  o: { dir: string | undefined; to: TradingDate; sessions: Sessions; seriesSessions: Sessions },
  names: string[],
): Promise<ParityResult[]> {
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
    const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

    const folder = join(o.dir!, name);
    let read: { value: unknown } | { error: string };
    let file: string;
    try {
      const picked = caseFile(folder);
      if ('error' in picked) {
        refuse(picked.error);
        continue;
      }
      file = picked.file;
      const text = readFileSync(join(folder, file), 'utf8');
      read = file === 'case.yaml' ? parseStrategyYaml(text) : parseStrategyJson(text);
    } catch (e) {
      refuse(`the case file cannot be read (${errorText(e)})`);
      continue;
    }
    if ('error' in read) {
      refuse(`${file} cannot be read (${read.error.split('\n').join('; ')})`);
      continue;
    }
    const parsed = parseCase(read.value);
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
          : '') +
        (run.floored?.length
          ? `; floored at -100%: ${run.floored.length} days (first ${run.floored[0]!.ticker} on ${run.floored[0]!.date})`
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
