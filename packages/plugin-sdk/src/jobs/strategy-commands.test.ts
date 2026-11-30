import {
  CURRENT_MODEL,
  type Json,
  LEGACY_MODEL,
  REGISTRATION_MODEL,
  Strategy,
  strategyRefusals,
} from '@saku/core';
import { translator } from '@saku/content';
import { Sessions } from '@saku/data';
import { finishRun, schema, setSetting, startRun, symbolId, upsertSymbols } from '@saku/db';
import { refusalNote } from '../cli/version-refusal';
import { parseVersion } from './forward';
import { refusalLines } from './registration';
import { storeRawVersion, testDb } from '@saku/db/testing';
import { eq } from 'drizzle-orm';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lock } from './lock';
import {
  checkStrategy,
  previewRegistration,
  recomputeRecords,
  registerStrategy,
} from './strategy-commands';

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2025-01-01',
  validTo: '2026-12-31',
  holidays: [],
});
const D = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'] as const;
const strategy = (execution = 'next_open') =>
  Strategy.parse({
    name: 'Test',
    account: 'taxable',
    execution,
    safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    allocations: [{ name: 'All', holdings: [{ ticker: 'AAA', weight: 100 }] }],
  });
/** The strategy as a file writes it: the parsed one without the model parse adds (re-parsed). */
const draft = (execution = 'next_open') => {
  const { model: _model, ...written } = strategy(execution);
  return written;
};

const BROKER_COSTS = '{"slippageBps":"5","feePct":"0.1","fxSpreadPct":"0.2"}';

/** A database whose only symbol passed a full check through the last date. */
async function passed() {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
  ]);
  const id = (await symbolId(db, 'AAA'))!;
  await db
    .insert(schema.bars)
    .values(
      D.map((date) => ({ symbolId: id, date, close: 1, source: 'p', status: 'green' as const })),
    );
  await setSetting(db, 'forward_records_from', D[0]);
  // The test strategy omits every cost: the install's are used (requirements 05 "Costs").
  await setSetting(db, 'broker_costs', BROKER_COSTS);
  const run = await startRun(db, 'checks');
  await db
    .insert(schema.healthCoverage)
    .values({ runId: run, symbolId: id, fromDate: D[0], toDate: D[3] });
  await db.insert(schema.dataHealth).values(
    D.map((date) => ({
      runId: run,
      date,
      symbolId: null,
      status: 'green' as const,
      reasons: [],
    })),
  );
  await finishRun(db, run, { ok: true, datesProcessed: [D[3]] });
  return db;
}

const lockDir = () => join(mkdtempSync(join(tmpdir(), 'saku-register-test-')), 'locks');

describe('registerStrategy', () => {
  it('registers when nothing refuses it, and releases the lock', async () => {
    const db = await passed();
    const dir = lockDir();
    const out = await registerStrategy(db, {
      strategy: strategy(),
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: dir,
    });
    expect(out.exitCode).toBe(0);
    expect(out.stdout[0]).toMatch(/^Registered Test: version /);
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(1);
    expect(existsSync(join(dir, 'jobs.lock'))).toBe(false);
  });

  it('prints closed-day bars as a note, registered or refused', async () => {
    const db = await passed();
    const id = (await symbolId(db, 'AAA'))!;
    // A canonical row on a Saturday (left from before): no signal reads it.
    await db
      .insert(schema.bars)
      .values({ symbolId: id, date: '2026-01-03', close: 1, source: 'p', status: 'red' });
    const note = [
      'Note:',
      '- AAA: 1 bar on days the market was closed, excluded (no signal reads them): 2026-01-03.',
    ];
    const o = { ownerId: null, through: D[3], sessions };
    const refused = await registerStrategy(db, {
      ...o,
      strategy: strategy('same_close'),
      lockDir: lockDir(),
    });
    expect(refused).toMatchObject({ exitCode: 1, stdout: note });
    const out = await registerStrategy(db, { ...o, strategy: strategy(), lockDir: lockDir() });
    expect(out.exitCode).toBe(0);
    expect(out.stdout.slice(-2)).toEqual(note);
  });

  it('refuses with a non-zero exit and registers nothing when there is a problem', async () => {
    const db = await passed();
    const out = await registerStrategy(db, {
      strategy: strategy('same_close'),
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(/^Not registered:\n- same_close trades at a close/);
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
  });

  it('refuses while a job holds the lock, without reading or registering', async () => {
    const db = await passed();
    const dir = lockDir();
    // Held by another live process (the test runner's parent).
    const held = lock('jobs', dir, process.ppid);
    expect('release' in held).toBe(true);
    const out = await registerStrategy(db, {
      strategy: strategy(),
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: dir,
    });
    expect(out).toEqual({
      exitCode: 1,
      stdout: [],
      stderr: [`A job is running (process ${process.ppid}); try again when it is done.`],
    });
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
    expect(existsSync(join(dir, 'jobs.lock'))).toBe(true);
  });

  // docs/indicators.md "Version freeze": an indicator without totalReturn passes check
  // and registers as written, under key set 2: the hashed text keeps it absent and the stored
  // version reads it back as total return.
  it('registers an indicator without totalReturn as written, under key set 2', async () => {
    const db = await passed();
    const left = { indicator: 'volatility', ticker: 'AAA', length: 2 };
    const s = Strategy.parse({
      ...draft(),
      signals: [{ id: 'A', type: 'compare', left, op: '<', right: { threshold: 25 } }],
      allocations: [
        { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
        { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    expect(s.signals[0]).not.toHaveProperty('left.totalReturn');
    const checked = await checkStrategy(db, s, { through: D[3], sessions, lockDir: lockDir() });
    expect(checked.stderr).toEqual([]);
    expect(checked.exitCode).toBe(0);
    expect(checked.stdout.slice(-2)).toEqual(['Ready to register.', MODEL_LINE]);
    const out = await registerStrategy(db, {
      strategy: s,
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(out.stderr).toEqual([]);
    expect(out.exitCode).toBe(0);
    const [v] = await db.select().from(schema.strategyVersions);
    expect(v!.modelKeys).toBe(2);
    expect(v!.canonicalJson).not.toContain('"totalReturn"');
    expect(JSON.parse(v!.canonicalJson).strategy.signals[0].left).toEqual(left);
    const read = parseVersion(v!);
    expect(read).toHaveProperty('strategy');
    const stored = (read as { strategy: Strategy }).strategy;
    expect(stored.model).toEqual(CURRENT_MODEL);
    expect(stored.model.omittedTotalReturn).toBe('total-return');
    expect(stored.signals[0]).not.toHaveProperty('left.totalReturn');
  });
});

describe('registerStrategy costs', () => {
  const o = { ownerId: null, through: D[3], sessions };
  const stored = async (db: Awaited<ReturnType<typeof passed>>) => {
    const [v] = await db.select().from(schema.strategyVersions);
    return v!;
  };

  it("stores the install's costs for those omitted; a later settings change leaves it as registered", async () => {
    const db = await passed();
    const out = await registerStrategy(db, { ...o, strategy: strategy(), lockDir: lockDir() });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain(
      "Costs: slippageBps 5, feePct 0.1, fxSpreadPct 0.2 (applies only to conversions to and from CASH_BASE) (from the install's broker_costs: slippageBps, feePct, fxSpreadPct)",
    );
    const v = await stored(db);
    const costs = { slippageBps: 5, feePct: 0.1, fxSpreadPct: 0.2 };
    expect(JSON.parse(v.canonicalJson).strategy.costs).toEqual(costs);
    // The version freeze: the current model is in the hashed text, its key-set number beside it.
    expect(JSON.parse(v.canonicalJson).strategy.model).toEqual(CURRENT_MODEL);
    expect(v.modelKeys).toBe(REGISTRATION_MODEL.modelKeys);
    // The stored version parses unchanged (forward.ts reads it as registered).
    expect(parseVersion(v)).toEqual({ strategy: { ...strategy(), costs } });

    await setSetting(db, 'broker_costs', '{"slippageBps":"50","feePct":"1","fxSpreadPct":"2"}');
    const after = await stored(db);
    expect(after.canonicalJson).toBe(v.canonicalJson);
    expect(after.hash).toBe(v.hash);
    expect(parseVersion(after)).toEqual({ strategy: { ...strategy(), costs } });
  });

  it("keeps the strategy's own costs and takes only the omitted ones", async () => {
    const db = await passed();
    const own = Strategy.parse({ ...draft(), costs: { slippageBps: 0, fxSpreadPct: 0.5 } });
    const out = await registerStrategy(db, { ...o, strategy: own, lockDir: lockDir() });
    expect(out.stdout).toContain(
      "Costs: slippageBps 0, feePct 0.1, fxSpreadPct 0.5 (applies only to conversions to and from CASH_BASE) (from the install's broker_costs: feePct)",
    );
    expect(JSON.parse((await stored(db)).canonicalJson).strategy.costs).toEqual({
      slippageBps: 0,
      feePct: 0.1,
      fxSpreadPct: 0.5,
    });
  });

  it('refuses and registers nothing when a cost is omitted and the install has none', async () => {
    const db = await passed();
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, 'broker_costs'));
    const out = await registerStrategy(db, { ...o, strategy: strategy(), lockDir: lockDir() });
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(
      /^Not registered:\n- The strategy leaves out costs\.slippageBps, costs\.feePct, costs\.fxSpreadPct and the install has no broker costs set/,
    );
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
    // Stated in the file, nothing is read from the install.
    const full = Strategy.parse({
      ...draft(),
      costs: { slippageBps: 1, feePct: 0, fxSpreadPct: 0 },
    });
    const ok = await registerStrategy(db, { ...o, strategy: full, lockDir: lockDir() });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain(
      'Costs: slippageBps 1, feePct 0, fxSpreadPct 0 (applies only to conversions to and from CASH_BASE)',
    );
  });
});

describe('checkStrategy (pnpm strategy check)', () => {
  const N = '(applies only to conversions to and from CASH_BASE)';
  const noCosts = async () => {
    const db = await passed();
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, 'broker_costs'));
    return db;
  };

  it('prints the costs and valid; exit 1 when a cost is not known', async () => {
    expect(await checkStrategy(await passed(), strategy())).toEqual({
      exitCode: 0,
      stdout: [
        `Costs: slippageBps 5, feePct 0.1, fxSpreadPct 0.2 ${N} (from the install's broker_costs: slippageBps, feePct, fxSpreadPct)`,
        'Test: valid; depends on AAA.',
      ],
      stderr: [],
    });
    const out = await checkStrategy(await noCosts(), strategy());
    expect(out.exitCode).toBe(1);
    expect(out.stdout).toEqual([]);
    expect(out.stderr).toEqual([
      expect.stringMatching(/^Costs not known: The strategy leaves out/),
    ]);
  });

  it('with --registration lists every reason, the unknown costs among them, exit 1', async () => {
    const db = await noCosts();
    const out = await checkStrategy(db, strategy('same_close'), {
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(out.exitCode).toBe(1);
    expect(out.stdout).toEqual([]);
    expect(out.stderr[0]).toMatch(
      /^Would not register:\n- The strategy leaves out costs\.slippageBps.*\n- same_close trades at a close/,
    );
    // Ready: the costs line once, then valid, then ready.
    const ok = await checkStrategy(await passed(), strategy(), {
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toEqual([
      expect.stringMatching(/^Costs: /),
      'Test: valid; depends on AAA.',
      'Ready to register.',
      MODEL_LINE,
    ]);
  });
});

/** The preview's model line (docs/indicators.md "Version freeze"): what register stores. */
const MODEL_LINE =
  'Engine model frozen into the version: bands points, synthetic leverage testfol, rebalancing drift, total-return basis first-day, an indicator without totalReturn reads total-return (key set 2). A later change to these settings does not reach this version; other engine changes, such as a fix to a calculation error, can (days already recorded stay as signaled).';

describe('previewRegistration', () => {
  const input = (execution: string, dir: string) => ({
    strategy: strategy(execution),
    through: D[3],
    sessions,
    lockDir: dir,
  });

  it('lists the problems with exit 1 and registers nothing', async () => {
    const db = await passed();
    const out = await previewRegistration(db, input('same_close', lockDir()));
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(/^Would not register:\n- same_close trades at a close/);
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
  });

  it('says ready with exit 0 and registers nothing', async () => {
    const db = await passed();
    const dir = lockDir();
    const out = await previewRegistration(db, input('next_open', dir));
    expect(out).toEqual({
      exitCode: 0,
      stdout: [
        'Ready to register.',
        "Costs: slippageBps 5, feePct 0.1, fxSpreadPct 0.2 (applies only to conversions to and from CASH_BASE) (from the install's broker_costs: slippageBps, feePct, fxSpreadPct)",
        MODEL_LINE,
      ],
      stderr: [],
    });
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
    expect(existsSync(join(dir, 'jobs.lock'))).toBe(false);
  });

  it("names the E, SW and SP a synthetic holding runs with, E labeled as Saku's reading", async () => {
    const db = await passed();
    const lev = (ticker: string) =>
      Strategy.parse({
        ...draft(),
        allocations: [{ name: 'All', holdings: [{ ticker, weight: 100 }] }],
      });
    const out = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=3&SW=1'),
    });
    expect(out.stdout).toContain(
      "AAA?L=3&SW=1 runs with E 1% a year, SW 1 and SP 0.4% a year; each one the ticker does not write is the default. The defaults are general, not figures for this fund: SW's and SP's are testfol's, from its holdings analysis of several popular leveraged funds, and E's is Saku's reading of testfol's default expense (0.5% a year per point of leverage above 1, 0.333% per point below 0).",
    );
    // E written: said as written, and only SW's and SP's defaults are named (as testfol's).
    const expense = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=3&E=0.9'),
    });
    expect(expense.stdout).toContain(
      "AAA?L=3&E=0.9 runs with E 0.9% a year as written, SW 1.1 and SP 0.4% a year; each of SW and SP the ticker does not write is the default. The defaults are general, not figures for this fund: testfol's, from its holdings analysis of several popular leveraged funds.",
    );
    expect(expense.stdout.some((l) => l.includes("Saku's reading"))).toBe(false);
    // E and SW written, inverse: only SP is a default (negative for an inverse fund).
    const inverse = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=-2&E=0.9&SW=1.2'),
    });
    expect(inverse.stdout).toContain(
      "AAA?L=-2&E=0.9&SW=1.2 runs with E 0.9% a year as written, SW 1.2 and SP -0.4% a year; each of SW and SP the ticker does not write is the default. The defaults are general, not figures for this fund: testfol's, from its holdings analysis of several popular leveraged funds.",
    );
    // All three written: nothing to name.
    const all = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=3&E=0.9&SW=1.1&SP=0.4'),
    });
    expect(all.stdout.some((l) => l.includes('runs with E'))).toBe(false);
    // L 1 finances nothing: only E is named, and nothing when E is written.
    const unlevered = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=1&SW=1.1'),
    });
    expect(unlevered.stdout).toContain(
      "AAA?L=1&SW=1.1 runs with E 0% a year, the default, since the ticker does not write it; at L 1 nothing is financed, so SW and SP do not apply. E's default is Saku's reading of testfol's default expense (0.5% a year per point of leverage above 1, 0.333% per point below 0), not a figure testfol states for this fund.",
    );
    expect(unlevered.stdout.some((l) => l.includes(' SW 1'))).toBe(false);
    const written = await previewRegistration(db, {
      ...input('next_open', lockDir()),
      strategy: lev('AAA?L=1&E=0.2'),
    });
    expect(written.stdout.some((l) => l.includes('runs with E'))).toBe(false);
  });

  it("says ready, would not register and its notes in the install's primary language", async () => {
    const db = await passed();
    await setSetting(db, 'primary_language', 'ja');
    const ja = translator('ja');
    const ready = await previewRegistration(db, input('next_open', lockDir()));
    expect(ready.exitCode).toBe(0);
    expect(ready.stdout[0]).toBe(ja('registration.ready'));
    expect(ready.stdout[0]).not.toBe('Ready to register.');
    expect(ready.stdout).toContain(
      ja('registration.modelLine', {
        ...REGISTRATION_MODEL.model,
        modelKeys: REGISTRATION_MODEL.modelKeys,
      }),
    );
    const id = (await symbolId(db, 'AAA'))!;
    // A canonical row on a Saturday: a note, refused or not.
    await db
      .insert(schema.bars)
      .values({ symbolId: id, date: '2026-01-03', close: 1, source: 'p', status: 'red' });
    const out = await previewRegistration(db, input('same_close', lockDir()));
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toEqual([
      `${ja('registration.wouldNotRegister')}\n- ${ja('registration.sameCloseRefused')}`,
    ]);
    expect(out.stdout[0]).toBe(ja('registration.notes'));
    const registered = await registerStrategy(db, {
      strategy: strategy('same_close'),
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(registered.stderr).toEqual([
      `${ja('registration.notRegistered')}\n- ${ja('registration.sameCloseRefused')}`,
    ]);
    expect(registered.stdout[0]).toBe(ja('registration.notes'));
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
  });

  it('refuses while a job holds the lock', async () => {
    const db = await passed();
    const dir = lockDir();
    lock('jobs', dir, process.ppid);
    const out = await previewRegistration(db, input('next_open', dir));
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(/^A job is running/);
  });
});

describe('recomputeRecords', () => {
  it('refuses while a job holds the lock', async () => {
    const db = await testDb();
    const dir = lockDir();
    lock('jobs', dir, process.ppid);
    const out = await recomputeRecords(db, { code: 'test', sessions, lockDir: dir });
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(/^A job is running/);
  });

  it('runs and releases the lock when no job holds it', async () => {
    const db = await testDb();
    const dir = lockDir();
    const out = await recomputeRecords(db, { code: 'test', sessions, lockDir: dir });
    expect(out).toEqual({
      exitCode: 0,
      stdout: ['0 recorded days, 0 new differences.'],
      stderr: [],
    });
    expect(existsSync(join(dir, 'jobs.lock'))).toBe(false);
  });
});

// Strategy check refusals (core `strategyRefusals`): refused by `pnpm strategy check` and by
// registration, never at parse, and never applied to a stored version when it is read.
describe('strategy check refusals, at check and at registration', () => {
  const tr = (o: Record<string, unknown>) => ({ ticker: 'AAA', totalReturn: true, ...o });
  /** The test strategy with one compare signal (AAA while it is true), or other fields. */
  const written = (o: { compare?: Record<string, unknown>; account?: string; cash?: string }) => ({
    name: 'Test',
    account: o.account ?? 'taxable',
    safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals: o.compare ? [{ id: 'A', type: 'compare', op: '>', ...o.compare }] : [],
    allocations: [
      ...(o.compare
        ? [{ name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] }]
        : []),
      { name: 'Out', holdings: [{ ticker: o.cash ?? 'CASH_USD', weight: 100 }] },
    ],
  });
  const CASES: [string, ReturnType<typeof written>][] = [
    [
      'trPriceAgainstLevel',
      written({ compare: { left: tr({ indicator: 'price' }), right: { threshold: 100 } } }),
    ],
    [
      'twoFunds',
      written({
        compare: {
          left: tr({ indicator: 'price' }),
          right: tr({ indicator: 'sma', ticker: 'BBB', length: 5 }),
        },
      }),
    ],
    [
      'plainAgainstTotalReturn',
      written({
        compare: {
          left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
          right: tr({ indicator: 'sma', length: 5 }),
        },
      }),
    ],
    ['cashBase', written({ cash: 'CASH_BASE' })],
    ['account', written({ account: 'tax_free' })],
    [
      'ownHighLow',
      written({
        compare: { left: tr({ indicator: 'price' }), right: tr({ indicator: 'high', length: 20 }) },
      }),
    ],
    [
      'smaAgainstHighLow',
      written({
        compare: {
          left: tr({ indicator: 'sma', length: 20 }),
          right: tr({ indicator: 'high', length: 50 }),
        },
      }),
    ],
    [
      'drawdownEdge',
      written({ compare: { left: tr({ indicator: 'drawdown' }), right: { threshold: 0 } } }),
    ],
    [
      'volatilityEdge',
      written({
        compare: {
          left: tr({ indicator: 'volatility', length: 20 }),
          op: '<',
          right: { threshold: 0 },
        },
      }),
    ],
    [
      'belowFloor',
      written({
        compare: { left: tr({ indicator: 'return', length: 5 }), right: { threshold: -100 } },
      }),
    ],
    [
      'pointsVolatilityEdge',
      written({
        compare: {
          left: tr({ indicator: 'volatility', length: 20 }),
          op: '<',
          right: { threshold: 20 },
          tolerancePct: 25,
        },
      }),
    ],
    [
      'pointsDrawdownEdge',
      written({
        compare: {
          left: tr({ indicator: 'drawdown', length: 20 }),
          right: { threshold: -3 },
          tolerancePct: 5,
        },
      }),
    ],
    [
      'pointsBelowFloor',
      written({
        compare: {
          left: tr({ indicator: 'return', length: 20 }),
          right: { threshold: -95 },
          tolerancePct: 5,
        },
      }),
    ],
    [
      'pointsBandTooWide',
      written({
        compare: {
          left: tr({ indicator: 'drawdown', length: 20 }),
          right: tr({ indicator: 'drawdown', ticker: 'BBB' }),
          tolerancePct: 100,
        },
      }),
    ],
    [
      'highLowPair',
      written({
        compare: {
          left: tr({ indicator: 'high', length: 50 }),
          right: tr({ indicator: 'low', length: 20 }),
        },
      }),
    ],
    [
      'identicalOperands',
      written({
        compare: {
          left: tr({ indicator: 'sma', length: 5 }),
          right: tr({ indicator: 'sma', length: 5 }),
        },
      }),
    ],
    ['twoLevels', written({ compare: { left: { threshold: 5 }, right: { threshold: 3 } } })],
    [
      'volatilityAgainstDrawdown',
      written({
        compare: {
          left: tr({ indicator: 'volatility', length: 20 }),
          right: tr({ indicator: 'drawdown', ticker: 'BBB' }),
        },
      }),
    ],
    [
      'drawdownPair',
      written({
        compare: {
          left: tr({ indicator: 'drawdown', length: 20 }),
          right: tr({ indicator: 'drawdown', length: 50 }),
        },
      }),
    ],
    [
      'drawdownAgainstReturn',
      written({
        compare: {
          left: tr({ indicator: 'drawdown', length: 21 }),
          op: '<',
          right: tr({ indicator: 'return', length: 20 }),
        },
      }),
    ],
    [
      'returnTotalAgainstPlain',
      written({
        compare: {
          left: tr({ indicator: 'return', length: 20 }),
          right: { indicator: 'return', ticker: 'AAA', length: 20, totalReturn: false },
        },
      }),
    ],
    [
      'lengthOne',
      written({
        compare: { left: tr({ indicator: 'sma', length: 1 }), right: tr({ indicator: 'price' }) },
      }),
    ],
    [
      'band100',
      written({
        compare: {
          left: tr({ indicator: 'price' }),
          right: tr({ indicator: 'sma', length: 5 }),
          tolerancePct: 150,
        },
      }),
    ],
  ];
  const en = translator('en');

  it.each(CASES)('%s: refused at check and registration, still parses', async (code, w) => {
    const s = Strategy.parse(w);
    const refusals = strategyRefusals(s);
    expect(refusals.map((r) => r.code)).toEqual([code]);
    const lines = refusalLines(en, s);
    // The reason in the content, with its values, after where it is (none: the whole strategy).
    const text = en(`strategyCheck.${code}`, refusals[0]!.values);
    expect(lines).toEqual([
      refusals[0]!.path.length
        ? `${refusals[0]!.path.join('.')}: ${text}`
        : text.replace(/^./, (c) => c.toUpperCase()),
    ]);
    expect(lines[0]).not.toMatch(/[{}]/);
    const db = await passed();
    const checked = await checkStrategy(db, s);
    expect(checked.exitCode).toBe(1);
    // Not called valid while refused.
    expect(checked.stdout).toContainEqual(expect.stringMatching(/^Test: depends on /));
    expect(checked.stderr).toEqual([`${en('strategyCheck.refused')}\n- ${lines[0]}`]);
    // With --registration: among the reasons register would give.
    const preview = await checkStrategy(db, s, { through: D[3], sessions, lockDir: lockDir() });
    expect(preview.exitCode).toBe(1);
    expect(preview.stderr[0]).toContain(`\n- ${lines[0]}`);
    const out = await registerStrategy(db, {
      strategy: s,
      ownerId: null,
      through: D[3],
      sessions,
      lockDir: lockDir(),
    });
    expect(out.exitCode).toBe(1);
    expect(out.stderr[0]).toMatch(/^Not registered:\n/);
    expect(out.stderr[0]).toContain(`\n- ${lines[0]}`);
    expect(await db.select().from(schema.strategyVersions)).toHaveLength(0);
  });

  it('names where it is and says it in the install language', async () => {
    const s = Strategy.parse(CASES.find(([c]) => c === 'trPriceAgainstLevel')![1]);
    expect(refusalLines(en, s)).toEqual([`signals.0: ${en('strategyCheck.trPriceAgainstLevel')}`]);
    // A refusal of the whole strategy has no path and starts with a capital.
    expect(refusalLines(en, Strategy.parse(written({ cash: 'CASH_BASE' })))).toEqual([
      expect.stringMatching(/^The strategy may hold cash in the base currency \(CASH_BASE\)/),
    ]);
    const db = await passed();
    await setSetting(db, 'primary_language', 'ja');
    const ja = translator('ja');
    expect((await checkStrategy(db, s)).stderr).toEqual([
      `${ja('strategyCheck.refused')}\n- signals.0: ${ja('strategyCheck.trPriceAgainstLevel')}`,
    ]);
    expect(ja('strategyCheck.trPriceAgainstLevel')).not.toBe(
      en('strategyCheck.trPriceAgainstLevel'),
    );
  });

  // totalreturn-default: a draft reads an omitted totalReturn as total return (the current
  // model), so an omitted operand is no refusal of its own (totalReturnOmitted is gone), and the
  // C26 rules read it as written `true` (docs/indicators.md "Series" *Omitted*, through the commands).
  it('an omitted totalReturn is refused only where written `true` would be', () => {
    const omitted = (o: Record<string, unknown>) => ({ ticker: 'AAA', ...o });
    const pairs: [string, ReturnType<typeof written>, ReturnType<typeof written>][] = [
      [
        'trPriceAgainstLevel',
        written({ compare: { left: omitted({ indicator: 'price' }), right: { threshold: 100 } } }),
        written({ compare: { left: tr({ indicator: 'price' }), right: { threshold: 100 } } }),
      ],
      [
        'plainAgainstTotalReturn',
        written({
          compare: {
            left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
            right: omitted({ indicator: 'sma', length: 5 }),
          },
        }),
        written({
          compare: {
            left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
            right: tr({ indicator: 'sma', length: 5 }),
          },
        }),
      ],
      [
        'returnTotalAgainstPlain',
        written({
          compare: {
            left: omitted({ indicator: 'return', length: 20 }),
            right: { indicator: 'return', ticker: 'AAA', length: 20, totalReturn: false },
          },
        }),
        written({
          compare: {
            left: tr({ indicator: 'return', length: 20 }),
            right: { indicator: 'return', ticker: 'AAA', length: 20, totalReturn: false },
          },
        }),
      ],
    ];
    for (const [code, w, twin] of pairs) {
      const s = Strategy.parse(w);
      expect(s.model.omittedTotalReturn, code).toBe('total-return');
      expect(
        strategyRefusals(s).map((r) => r.code),
        code,
      ).toEqual([code]);
      expect(refusalLines(en, s), code).toEqual(refusalLines(en, Strategy.parse(twin)));
    }
    // A percent operand omitted against a level: no refusal (it read the price only before, and
    // was refused as omitted then).
    const calm = Strategy.parse(
      written({
        compare: {
          left: omitted({ indicator: 'volatility', length: 20 }),
          op: '<',
          right: { threshold: 25 },
        },
      }),
    );
    expect(strategyRefusals(calm)).toEqual([]);
    expect(refusalLines(en, calm)).toEqual([]);
  });

  it('a points band whose edge a percentage never crosses: refused with why, in en and ja', () => {
    const s = Strategy.parse(CASES.find(([c]) => c === 'pointsVolatilityEdge')![1]);
    expect(refusalLines(en, s)).toEqual([
      'signals.0: a volatility (0 or above) is compared with a level of 20 with a tolerance of ' +
        "25 percentage points: the band's lower edge, 20 - 25, is at 0, below it, or within the " +
        'tie room of 0 (a crossing must clear an edge by more than 1e-9 x the larger of the ' +
        "tolerance and the level's size), and the volatility never goes below 0, so the " +
        'comparison never changes, or changes at most once. Use a smaller tolerance or a higher ' +
        'level.',
    ]);
    const ja = translator('ja');
    expect(refusalLines(ja, s)).toEqual([
      `signals.0: ${ja('strategyCheck.pointsVolatilityEdge', { level: 20, tolerance: 25 })}`,
    ]);
    expect(refusalLines(ja, s)[0]).toContain('許容幅 25');
    // The same tolerance with a level its lower edge stays above: allowed (a points band).
    const allowed = Strategy.parse(
      written({
        compare: {
          left: tr({ indicator: 'volatility', length: 20 }),
          op: '<',
          right: { threshold: 30 },
          tolerancePct: 25,
        },
      }),
    );
    expect(refusalLines(en, allowed)).toEqual([]);
  });

  // A sweep variant of a legacy version keeps relative bands (docs/analytics.md "Parameter
  // sweep"); the same lines name the refusal, in each language.
  it('a tolerance on a percent comparison under the legacy model: refused with why', () => {
    const s = {
      ...Strategy.parse(
        written({
          compare: {
            left: tr({ indicator: 'drawdown', length: 20 }),
            right: { threshold: -20 },
            tolerancePct: 2,
          },
        }),
      ),
      model: LEGACY_MODEL,
    };
    expect(refusalLines(en, s)).toEqual([
      `signals.0: ${en('strategyCheck.relativePercentBand', { tolerance: 2 })}`,
    ]);
    expect(refusalLines(en, s)[0]).toContain('a tolerance of 2% is set');
    const ja = translator('ja');
    expect(refusalLines(ja, s)[0]).toContain('許容幅 2%');
    expect(refusalLines(ja, s)[0]).not.toMatch(/[{}]/);
  });

  it('lists every refusal at once, with the unknown costs', async () => {
    const db = await passed();
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, 'broker_costs'));
    const s = Strategy.parse({
      ...CASES.find(([c]) => c === 'trPriceAgainstLevel')![1],
      account: 'other',
    });
    const out = await checkStrategy(db, s);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toEqual([
      expect.stringMatching(/^Costs not known: /),
      `${en('strategyCheck.refused')}\n${refusalLines(en, s)
        .map((l) => `- ${l}`)
        .join('\n')}`,
    ]);
    expect(refusalLines(en, s)).toHaveLength(2);
  });

  it('a stored version is never refused when it is read', async () => {
    const db = await passed();
    // Registered before these rules (or written to the table directly): each still parses as
    // stored, with no refusal note in `pnpm strategy list`.
    for (const [, w] of CASES) {
      const v = await storeRawVersion(db, {
        modelKeys: 0,
        ownerId: null,
        name: 'Old',
        strategy: w as Json,
      });
      const read = parseVersion(v);
      expect(read).toHaveProperty('strategy');
      expect(refusalNote(v)).toBeUndefined();
    }
  });
});
