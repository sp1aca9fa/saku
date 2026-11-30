// `pnpm strategy register` and `pnpm strategy recompute` (cli/strategy.ts), as functions the tests
// call. Both hold the jobs lock, so they never run during a job: registration reads check results
// and bar grades a run may be rewriting, and recompute writes append-only annotations a run writes
// too (a race could store one twice or compute on half-rebuilt bars). The CLI prints the output
// and exits with the code.
import {
  REGISTRATION_MODEL,
  type Strategy,
  type TradingDate,
  dependencies,
  isCash,
  parseTicker,
  syntheticParams,
} from '@saku/core';
import type { Sessions } from '@saku/data';
import { type Translate, translator } from '@saku/content';
import { type Db, getSetting, registerVersion } from '@saku/db';
import { annotateStandInCorrections, recompute } from './forward';
import { costsLine, effectiveCosts } from './costs';
import { lock } from './lock';
import { refusalLines, registrationReport } from './registration';

export interface CommandOutput {
  exitCode: 0 | 1;
  stdout: string[];
  stderr: string[];
}

const refused = (message: string): CommandOutput => ({
  exitCode: 1,
  stdout: [],
  stderr: [message],
});

/** Runs `fn` holding the jobs lock, or refuses while a job holds it. */
async function withJobsLock(
  lockDir: string | undefined,
  fn: () => Promise<CommandOutput>,
): Promise<CommandOutput> {
  const held = lockDir ? lock('jobs', lockDir) : lock('jobs');
  if ('heldBy' in held) {
    return refused(`A job is running (process ${held.heldBy}); try again when it is done.`);
  }
  try {
    return await fn();
  } finally {
    held.release();
  }
}

/** Registration's inputs, shared by `register` and `check --registration`. */
interface RegistrationInput {
  strategy: Strategy;
  /** The latest session whose data is final now (`dailyTarget`). */
  through: TradingDate;
  /** The market calendar. */
  sessions: Sessions;
  /** The jobs lock's folder (default: the state dir's). */
  lockDir?: string;
}

const problemList = (problems: string[]) => problems.map((p) => `- ${p}`).join('\n');
/** Information that does not refuse (bars on closed days, left out), printed either way. */
const noteLines = (t: Translate, notes: string[]) =>
  notes.length > 0 ? [t('registration.notes'), ...notes.map((n) => `- ${n}`)] : [];
/** Said in the install's primary language (content), as registration's own texts are. */
const installTranslator = async (db: Db) =>
  translator((await getSetting(db, 'primary_language')) ?? 'en');

/**
 * The engine model registration freezes into the version (docs/indicators.md "Version freeze"),
 * with its key-set number: what `register` would store.
 */
const modelLine = (t: Translate) =>
  t('registration.modelLine', {
    ...REGISTRATION_MODEL.model,
    modelKeys: REGISTRATION_MODEL.modelKeys,
  });

/** A number as the preview shows it: at most 6 decimals, no float noise (0.333 x 3 is 0.999). */
const shown = (x: number) => String(Number(x.toFixed(6)) + 0);

/**
 * One line per synthetic holding (allocations and safe state) that leaves E, SW or SP unwritten:
 * the values the frozen model computes it with (docs/indicators.md "Synthetic leverage"), E's
 * default labeled as Saku's reading of testfol's default (requirements 05). At L 1 only E is
 * named, since SW and SP do not apply. With E written (and L not 1) the line says E is as written
 * and names only SW's and SP's defaults as testfol's, since E's default does not apply.
 */
const syntheticDefaultLines = (t: Translate, strategy: Strategy) => {
  const tickers = [
    ...new Set(
      [...strategy.allocations.flatMap((a) => a.holdings), ...strategy.safeState.holdings].map(
        (h) => h.ticker,
      ),
    ),
  ];
  return tickers.flatMap((ticker) => {
    if (isCash(ticker)) return [];
    const parsed = parseTicker(ticker);
    if (parsed.base === ticker) return [];
    const p = syntheticParams(REGISTRATION_MODEL.model.synthetic, parsed);
    // L 1 finances nothing (the formula's SW x (L - 1) term is 0): only E applies.
    if (parsed.leverage === 1) {
      if (parsed.expensePct !== undefined) return [];
      return [t('registration.syntheticDefaultsExpense', { ticker, expense: shown(p.expensePct) })];
    }
    if ([parsed.expensePct, parsed.swap, parsed.spreadPct].every((v) => v !== undefined)) return [];
    const key =
      parsed.expensePct === undefined
        ? 'registration.syntheticDefaults'
        : 'registration.syntheticDefaultsWrittenExpense';
    return [
      t(key, {
        ticker,
        expense: shown(p.expensePct),
        swap: shown(p.swap),
        spread: shown(p.spreadPct),
      }),
    ];
  });
};

/**
 * What `register` would say, without registering: the same problems from the same function,
 * under the same lock. Writes nothing.
 */
export function previewRegistration(db: Db, o: RegistrationInput): Promise<CommandOutput> {
  return withJobsLock(o.lockDir, async () => {
    const { problems, notes, costs } = await registrationReport(db, o.strategy, {
      through: o.through,
      sessions: o.sessions,
    });
    const t = await installTranslator(db);
    if (problems.length > 0 || !costs) {
      return {
        ...refused(`${t('registration.wouldNotRegister')}\n${problemList(problems)}`),
        stdout: noteLines(t, notes),
      };
    }
    return {
      exitCode: 0,
      stdout: [
        t('registration.ready'),
        costsLine(costs),
        modelLine(t),
        ...syntheticDefaultLines(t, o.strategy),
        ...noteLines(t, notes),
      ],
      stderr: [],
    };
  });
}

/**
 * `pnpm strategy check` after the file's summary: the costs it would run with and whether it is
 * valid. Unknown costs (a cost omitted with no usable `broker_costs`) exit 1, never read as 0, and
 * so does any refusal of the strategy check (core `strategyRefusals`: the strategy parses, but its
 * meaning is not settled or not built yet, or a comparison can never change). With
 * `registration`, every reason register would refuse is listed (`previewRegistration`), the
 * unknown costs and the refusals among them, and the exit is 1 when there is any.
 */
export async function checkStrategy(
  db: Db,
  strategy: Strategy,
  registration?: Omit<RegistrationInput, 'strategy'>,
): Promise<CommandOutput> {
  const costs = await effectiveCosts(db, strategy);
  const known = !('problem' in costs);
  const t = await installTranslator(db);
  const refusals = refusalLines(t, strategy);
  const lines = known
    ? [
        costsLine(costs),
        `${strategy.name}: ${refusals.length ? '' : 'valid; '}depends on ${dependencies(strategy).join(', ')}.`,
      ]
    : [];
  if (!registration) {
    const stderr = [
      ...(known ? [] : [`Costs not known: ${(costs as { problem: string }).problem}`]),
      ...(refusals.length ? [`${t('strategyCheck.refused')}\n${problemList(refusals)}`] : []),
    ];
    return { exitCode: stderr.length ? 1 : 0, stdout: lines, stderr };
  }
  const out = await previewRegistration(db, { strategy, ...registration });
  // The preview repeats the costs line when ready; printed once.
  const preview = out.stdout.filter((l) => !lines.includes(l));
  return { ...out, stdout: [...lines, ...preview] };
}

/**
 * Registers the strategy when nothing refuses it (registration.ts); otherwise every reason. The
 * version stores the effective costs (the install's `broker_costs` for each the file omits), so a
 * later settings change never changes it.
 */
export function registerStrategy(
  db: Db,
  o: {
    strategy: Strategy;
    ownerId: string | null;
    /** The latest session whose data is final now (`dailyTarget`). */
    through: TradingDate;
    /** The market calendar. */
    sessions: Sessions;
    /** The jobs lock's folder (default: the state dir's). */
    lockDir?: string;
  },
): Promise<CommandOutput> {
  return withJobsLock(o.lockDir, async () => {
    const { problems, notes, costs } = await registrationReport(db, o.strategy, {
      through: o.through,
      sessions: o.sessions,
    });
    const t = await installTranslator(db);
    // `costs` is there whenever nothing refuses (an unknown cost is a problem); checked anyway.
    if (problems.length > 0 || !costs) {
      return {
        ...refused(`${t('registration.notRegistered')}\n${problemList(problems)}`),
        stdout: noteLines(t, notes),
      };
    }
    // The version freeze (docs/indicators.md "Version freeze"): the effective costs and the
    // current engine model are written into the strategy before it is hashed, and the model's
    // key-set number beside it (one core pair, so the two never disagree).
    const v = await registerVersion(db, {
      ownerId: o.ownerId,
      name: costs.strategy.name,
      strategy: { ...costs.strategy, model: { ...REGISTRATION_MODEL.model } },
      costsResolved: true,
      modelKeys: REGISTRATION_MODEL.modelKeys,
    });
    return {
      exitCode: 0,
      stdout: [
        `Registered ${o.strategy.name}: version ${v.id}, hash ${v.hash}.`,
        'Its forward record starts with the first close after now.',
        costsLine(costs),
        ...noteLines(t, notes),
      ],
      stderr: [],
    };
  });
}

/**
 * The current engine against every recorded day: corrected stand-ins first, as the runs do (a day
 * one explains is not a recompute difference), then the differences annotated. Exit 1 when there
 * is a difference or something could not be checked.
 */
export function recomputeRecords(
  db: Db,
  o: { code: string; sessions: Sessions; lockDir?: string },
): Promise<CommandOutput> {
  return withJobsLock(o.lockDir, async () => {
    const out: string[] = [];
    const c = await annotateStandInCorrections(db, null, o.sessions);
    if (c.annotations) out.push(`${c.annotations} stand-in corrections annotated.`);
    out.push(...c.errors);
    const r = await recompute(db, {
      runId: null,
      code: o.code,
      waiting: c.deferred,
      sessions: o.sessions,
    });
    for (const d of r.differences) {
      out.push(`${d.version} ${d.date}: recorded ${d.recorded}, now ${d.now} (annotated)`);
    }
    for (const e of r.errors) {
      const what = e.kind === 'parse' ? 'definition does not parse' : 'could not evaluate';
      out.push(`${e.version}: ${what} (${e.error})`);
    }
    if (r.differences.length) out.push('The next daily run alerts the admins.');
    out.push(`${r.checked} recorded days, ${r.differences.length} new differences.`);
    const bad = r.differences.length || r.errors.length || c.errors.length;
    return { exitCode: bad ? 1 : 0, stdout: out, stderr: [] };
  });
}
