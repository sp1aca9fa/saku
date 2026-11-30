// Layer E on stored data: core vs reference and incremental vs full over the canonical bars.
import {
  CURRENT_MODEL,
  LEGACY_MODEL,
  type RawBar,
  evaluate,
  parseStoredStrategy,
} from '@saku/core';
import { Sessions } from '@saku/data';
import { createUser, registerVersion, schema, setSetting, storeFx, upsertSymbols } from '@saku/db';
import { storeRawVersion, testDb, testVersion } from '@saku/db/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyPlugins } from '../registry';
import type { BarSource } from '../types';
import { integrity } from './integrity';
import { runJob } from './run';
import { cashRates, fakeNotifier, quiet, testInfo } from './testkit';

const reference = vi.hoisted(() => ({ flip: false, otherModel: false, extraKey: false }));
vi.mock('@saku/reference', async (load) => {
  const actual = await load<typeof import('@saku/reference')>();
  return {
    ...actual,
    // A reference that disagrees on one day, to see the check fail.
    refEvaluate: (...args: Parameters<typeof actual.refEvaluate>) => {
      const days = actual.refEvaluate(...args);
      if (reference.flip) days[days.length - 5]!.allocation = 'Flipped';
      return days;
    },
    // A reference that reads another model than core's, to see the model compared first.
    refReadModel: (...args: Parameters<typeof actual.refReadModel>) => {
      const read = actual.refReadModel(...args);
      if (!('model' in read)) return read;
      if (reference.otherModel) {
        const bands = read.model.bands === 'points' ? 'relative' : 'points';
        return { model: { ...read.model, bands } };
      }
      // A key core's model does not have (as a reference a key set ahead would read).
      if (reference.extraKey) return { model: { ...read.model, floor: 'none' } as never };
      return read;
    },
  };
});
afterEach(() => {
  reference.flip = false;
  reference.otherModel = false;
  reference.extraKey = false;
});

/** A stored strategy with its model left out (a version stored with none). */
const withoutModel = ({ model: _model, ...s }: Record<string, unknown>) => s;

const sessions = new Sessions({
  id: 't',
  version: 't',
  validFrom: '2024-01-01',
  validTo: '2026-12-31',
  holidays: [],
});
const TARGET = '2026-01-16';
const DATES = sessions.between('2024-06-03', TARGET);

/** A wavy walk, so the trend signal switches several times. */
const closes = DATES.map((_, i) => 100 * (1 + 0.15 * Math.sin(i / 15)) * 1.0003 ** i);
/** A day whose bars come without a low (a range volatility has no value over it). */
const NO_LOW = DATES[DATES.length - 8]!;
const source = (key: string): BarSource => ({
  info: testInfo(key, 'bar'),
  async fetchBars(_ticker, from, to) {
    return DATES.flatMap((date, i): RawBar[] =>
      date >= from && date <= to
        ? [
            {
              date,
              open: closes[i - 1] ?? closes[i]!,
              high: Math.max(closes[i]!, closes[i - 1] ?? 0) * 1.001,
              ...(date !== NO_LOW && {
                low: Math.min(closes[i]!, closes[i - 1] ?? Infinity) * 0.999,
              }),
              close: closes[i]!,
              closeIsSplitAdjusted: false,
              volume: 1000,
              divCash: i % 63 === 62 ? 0.4 : 0,
              splitFactor: 1,
            },
          ]
        : [],
    );
  },
});

async function setup(o: { cash?: boolean; legacy?: boolean } = {}) {
  const db = await testDb();
  await upsertSymbols(db, [
    { ticker: 'AAA', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
    { ticker: 'BBB', tier: 0, assetClass: 'equity', currency: 'USD', leverageFactor: 1 },
  ]);
  const owner = await createUser(db, {
    username: 'alex',
    passwordHash: 'x',
    totpSecretEnc: 'x',
    totpLastStep: 1,
    backupCodeHashes: ['a'],
    isAdmin: true,
  });
  await setSetting(db, 'forward_records_from', '2026-01-02');
  // Frozen as registration stores it, or stored as before the freeze (no model, model_keys 0).
  const definition = {
    name: 'Trend',
    account: 'taxable',
    costs: { slippageBps: 5 },
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    signals: [
      {
        id: 'A',
        type: 'compare',
        left: { indicator: 'price', ticker: 'AAA', totalReturn: true },
        op: '>',
        right: { indicator: 'sma', ticker: 'AAA', length: 20, totalReturn: true },
      },
    ],
    allocations: [
      { name: 'Risk on', when: { all: ['A'] }, holdings: [{ ticker: 'AAA?L=2', weight: 100 }] },
      { name: 'Calm', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    ],
  };
  if (o.legacy) {
    // A percent band whose states differ between the models (drawdown > -20, t 2: relative
    // -20 +- 0.4 under LEGACY, -22 to -18 points under CURRENT), so reading a stored legacy
    // version under the current model would change its days.
    definition.signals.push({
      id: 'D',
      type: 'compare',
      left: { indicator: 'drawdown', ticker: 'AAA', totalReturn: false },
      op: '>',
      right: { threshold: -20 },
      tolerancePct: 2,
    } as never);
    definition.allocations[0]!.when = { all: ['A', 'D'] };
  }
  if (o.legacy) {
    await storeRawVersion(db, {
      modelKeys: 0,
      ownerId: owner,
      name: 'Trend',
      strategy: definition,
    });
  } else {
    await registerVersion(db, { ownerId: owner, name: 'Trend', ...testVersion(definition) });
  }
  const ctx = () => ({ http: null as never, now: new Date('2026-01-17T01:30:00Z'), log: quiet });
  const r = await runJob(
    db,
    {
      ...emptyPlugins(),
      bars: [source('p'), source('s')],
      series: o.cash === false ? [] : [cashRates(sessions, DATES, TARGET)],
    },
    {
      job: 'bootstrap',
      target: TARGET,
      sessions,
      seriesSessions: sessions,
      now: new Date('2026-01-17T01:30:00Z'),
      log: quiet,
      context: ctx,
      alerting: {
        date: TARGET,
        notifiers: [fakeNotifier().notifier],
        authSecret: 'x'.repeat(32),
        context: ctx,
        log: quiet,
      },
      tsa: { authorities: [] },
      code: 'test',
    },
  );
  return { db, ok: r.ok, owner, definition };
}

describe('integrity (layer E)', () => {
  it('core and reference agree, and each sampled day equals the full pass', async () => {
    const { db, ok } = await setup();
    expect(ok).toBe(true);
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.check, r.status])).toEqual([
      ['core_vs_reference', 'green'],
      ['incremental_vs_full', 'green'],
    ]);
    expect(results[0]!.deviation).toBeLessThanOrEqual(1e-9);
  });

  it('a version stored before the freeze (no model, model_keys 0) agrees too', async () => {
    const { db, ok } = await setup({ legacy: true });
    expect(ok).toBe(true);
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.check, r.status])).toEqual([
      ['core_vs_reference', 'green'],
      ['incremental_vs_full', 'green'],
    ]);
  });

  // The build's current model differs from the legacy one (points bands): a version stored before
  // the freeze still reads the legacy model, which the reference reads too (docs/indicators.md
  // "Version freeze", *No `model`*).
  it('a version stored before the freeze is green under a current model that differs', async () => {
    const { db, ok, definition } = await setup({ legacy: true });
    expect(ok).toBe(true);
    expect(CURRENT_MODEL.bands).toBe('points');
    expect(CURRENT_MODEL).not.toEqual(LEGACY_MODEL);
    // The stored strategy's days differ between the two models (its percent band), so a green
    // check here means both core and the reference read it as LEGACY.
    const stored = parseStoredStrategy(structuredClone(definition), 0).data!;
    expect(stored.model).toEqual(LEGACY_MODEL);
    const bars = { AAA: await source('p').fetchBars('AAA', DATES[0]!, TARGET, undefined as never) };
    const legacyDays = evaluate(stored, bars).map((d) => d.signals.D);
    const currentDays = evaluate({ ...stored, model: CURRENT_MODEL }, bars).map((d) => d.signals.D);
    expect(legacyDays).toHaveLength(currentDays.length);
    expect(legacyDays).not.toEqual(currentDays);
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.check, r.status, r.message])).toEqual([
      ['core_vs_reference', 'green', expect.anything()],
      ['incremental_vs_full', 'green', expect.anything()],
    ]);
  });

  it('core and the reference reading different models is red, before any day is compared', async () => {
    const { db } = await setup();
    reference.otherModel = true;
    const [ref, inc] = await integrity(db, { to: TARGET, sessions });
    expect(ref).toMatchObject({ check: 'core_vs_reference', status: 'red' });
    expect(ref!.message).toMatch(/model differs \(core bands points, .*; reference bands relative/);
    expect(inc).toMatchObject({ check: 'incremental_vs_full', status: 'green' });
  });

  it('a key on one side only is named in the model difference', async () => {
    const { db } = await setup();
    reference.extraKey = true;
    const [ref] = await integrity(db, { to: TARGET, sessions });
    expect(ref).toMatchObject({ check: 'core_vs_reference', status: 'red' });
    expect(ref!.message).toContain(
      'model differs (core bands points, floor (none), omittedTotalReturn total-return, ' +
        'rebalance drift, synthetic testfol, totalReturnBasis first-day; reference bands ' +
        'points, floor none, omittedTotalReturn total-return, rebalance drift, synthetic ' +
        'testfol, totalReturnBasis first-day)',
    );
  });

  // docs/indicators.md "Series" *Omitted* (core vs reference, CLAUDE.md "Reference
  // implementation"): a version registered under key set 2 with its indicator operands omitted.
  // Core and the reference each read an omitted totalReturn by the stored model (total return
  // under key set 2); the omitted days equal the twin written `true` and differ from the twin
  // written `false`, so a green check means both read total return.
  it('a key-set-2 version with omitted totalReturn agrees, both reading total return', async () => {
    const { db, owner } = await setup();
    const omitted = {
      name: 'Omitted',
      account: 'taxable',
      costs: { slippageBps: 5 },
      safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: { indicator: 'price', ticker: 'AAA' },
          op: '>',
          right: { indicator: 'sma', ticker: 'AAA', length: 20 },
        },
        {
          id: 'R',
          type: 'compare',
          left: { indicator: 'return', ticker: 'AAA', length: 5 },
          op: '>',
          right: { threshold: 0 },
        },
      ],
      allocations: [
        {
          name: 'Risk on',
          when: { all: ['A', 'R'] },
          holdings: [{ ticker: 'AAA?L=2', weight: 100 }],
        },
        { name: 'Calm', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    };
    const v = await registerVersion(db, {
      ownerId: owner,
      name: 'Omitted',
      ...testVersion(omitted),
    });
    expect(v.modelKeys).toBe(2);
    expect(v.canonicalJson).not.toContain('"totalReturn"');
    const stored = parseStoredStrategy(JSON.parse(v.canonicalJson).strategy, v.modelKeys).data!;
    expect(stored.model.omittedTotalReturn).toBe('total-return');
    // The twins: every operand written out, as `true` and as `false`.
    const twin = (value: boolean) => ({
      ...stored,
      signals: stored.signals.map((s) =>
        s.type !== 'compare'
          ? s
          : {
              ...s,
              left: { ...s.left, totalReturn: value },
              right: 'indicator' in s.right ? { ...s.right, totalReturn: value } : s.right,
            },
      ),
    });
    const bars = { AAA: await source('p').fetchBars('AAA', DATES[0]!, TARGET, undefined as never) };
    const days = (s: typeof stored) =>
      evaluate(s, bars).map((d) => [d.date, d.allocation, d.signals]);
    expect(days(stored)).toEqual(days(twin(true) as typeof stored));
    expect(days(stored)).not.toEqual(days(twin(false) as typeof stored));
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.message!.split(' (')[0], r.check, r.status])).toEqual([
      ['Trend', 'core_vs_reference', 'green'],
      ['Trend', 'incremental_vs_full', 'green'],
      ['Omitted', 'core_vs_reference', 'green'],
      ['Omitted', 'incremental_vs_full', 'green'],
    ]);
    expect(results[2]!.deviation).toBeLessThanOrEqual(1e-9);
  });

  it('a version with model_keys 1 and no model is red on both checks', async () => {
    const { db, owner } = await setup();
    const [stored] = await db.select().from(schema.strategyVersions);
    const broken = await storeRawVersion(db, {
      modelKeys: 1,
      ownerId: owner,
      name: 'Unread',
      strategy: { ...withoutModel(JSON.parse(stored!.canonicalJson).strategy), name: 'Unread' },
    });
    const results = await integrity(db, { to: TARGET, sessions });
    const mine = results.filter((r) => r.message?.includes('no model is stored'));
    expect(mine.map((r) => [r.check, r.status])).toEqual([
      ['core_vs_reference', 'red'],
      ['incremental_vs_full', 'red'],
    ]);
    expect(broken.modelKeys).toBe(1);
  });

  it('a disagreement is red and names the day', async () => {
    const { db } = await setup();
    reference.flip = true;
    const [ref] = await integrity(db, { to: TARGET, sessions });
    expect(ref).toMatchObject({ check: 'core_vs_reference', status: 'red' });
    expect(ref!.message).toMatch(/allocation .* vs Flipped/);
  });

  // docs/indicators.md "Costs": a version registered after C2's cost freeze with a cost omitted
  // is a fault (red, named), never run as 0; one registered before still reads it as 0.
  it('a post-C2 version with an omitted cost is red for that reason; a pre-C2 one is not', async () => {
    const { db, owner } = await setup();
    const definition = {
      name: 'Frozen',
      account: 'taxable',
      costs: { slippageBps: 5 },
      safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      signals: [],
      allocations: [{ name: 'All', holdings: [{ ticker: 'AAA', weight: 100 }] }],
    };
    await registerVersion(db, {
      ownerId: owner,
      name: 'Frozen',
      ...testVersion(definition),
      costsResolved: true,
    });
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.message!.split(' (')[0], r.check, r.status])).toEqual([
      ['Trend', 'core_vs_reference', 'green'],
      ['Trend', 'incremental_vs_full', 'green'],
      ['Frozen', 'core_vs_reference', 'red'],
      ['Frozen', 'incremental_vs_full', 'red'],
    ]);
    expect(results[2]!.message).toMatch(
      /core could not evaluate: Error: costs not resolved: feePct/,
    );
  });

  // A stored strategy may leave `signals` out (core's schema reads none); the reference, given the
  // stored text, reads it the same (never a false red).
  it('a stored version without `signals` agrees', async () => {
    const { db, owner } = await setup();
    const definition = {
      name: 'No signals',
      account: 'taxable',
      costs: { slippageBps: 5, feePct: 0 },
      safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      allocations: [{ name: 'All', holdings: [{ ticker: 'AAA?L=2', weight: 100 }] }],
    };
    const v = await registerVersion(db, {
      ownerId: owner,
      name: 'No signals',
      ...testVersion(definition),
      costsResolved: true,
    });
    expect(JSON.parse(v.canonicalJson).strategy).not.toHaveProperty('signals');
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.message!.split(' (')[0], r.check, r.status])).toEqual([
      ['Trend', 'core_vs_reference', 'green'],
      ['Trend', 'incremental_vs_full', 'green'],
      ['No signals', 'core_vs_reference', 'green'],
      ['No signals', 'incremental_vs_full', 'green'],
    ]);
  });

  it('without a cash rate: a 1x strategy still agrees; one that needs cash is red alone', async () => {
    const { db, owner } = await setup({ cash: false });
    await registerVersion(db, {
      ownerId: owner,
      name: 'Always in',
      ...testVersion({
        name: 'Always in',
        account: 'taxable',
        safeState: { holdings: [{ ticker: 'AAA', weight: 100 }] },
        evaluation: { frequency: 'daily' },
        signals: [
          {
            id: 'A',
            type: 'compare',
            left: { indicator: 'price', ticker: 'AAA', totalReturn: false },
            op: '>',
            right: { indicator: 'sma', ticker: 'AAA', length: 20, totalReturn: false },
          },
        ],
        allocations: [
          { name: 'Up', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
          { name: 'Down', holdings: [{ ticker: 'AAA', weight: 100 }] },
        ],
      }),
    });
    const results = await integrity(db, { to: TARGET, sessions });
    expect(results.map((r) => [r.message!.split(' (')[0], r.check, r.status])).toEqual([
      ['Trend', 'core_vs_reference', 'red'],
      ['Trend', 'incremental_vs_full', 'red'],
      ['Always in', 'core_vs_reference', 'green'],
      ['Always in', 'incremental_vs_full', 'green'],
    ]);
    expect(results[0]!.message).toMatch(/core could not evaluate/);
  });

  // docs/indicators.md "Days without a decision": a session without a decision holds the safe
  // state, here a ticker no allocation holds; its bars are loaded (no "No bars for BBB").
  it('a version holding CASH_BASE: core and reference get the same base inputs and agree', async () => {
    const { db, owner } = await setup();
    await setSetting(db, 'base_currency', 'XXX');
    await db
      .insert(schema.sourceRoles)
      .values({ dataKind: 'fx', pluginKey: 'fp', role: 'primary', position: 0 });
    // A rate for each session, published the evening before (known before its open).
    await storeFx(db, {
      source: 'fp',
      kind: 'valuation',
      rates: DATES.map((date, i) => ({
        pair: 'USDXXX',
        date,
        rate: 150 * (1 + 0.05 * Math.sin(i / 7)),
        publishedAt: `${sessions.between('2024-01-01', date).at(-2) ?? '2024-01-01'}T22:00:00Z`,
      })),
      fetchedAt: '2026-01-17T00:00:00Z',
    });
    await registerVersion(db, {
      ownerId: owner,
      name: 'Deposit',
      costsResolved: true,
      ...testVersion({
        name: 'Deposit',
        account: 'taxable',
        costs: { slippageBps: 5, feePct: 0.1, fxSpreadPct: 0.3 },
        safeState: { holdings: [{ ticker: 'CASH_BASE', weight: 100 }] },
        evaluation: { frequency: 'daily' },
        signals: [
          {
            id: 'A',
            type: 'compare',
            left: { indicator: 'price', ticker: 'AAA', totalReturn: true },
            op: '>',
            right: { indicator: 'sma', ticker: 'AAA', length: 20, totalReturn: true },
          },
        ],
        allocations: [
          { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
          {
            name: 'Out',
            holdings: [
              { ticker: 'CASH_BASE', weight: 70 },
              { ticker: 'CASH_USD', weight: 30 },
            ],
          },
        ],
      }),
    });
    const statuses = async () =>
      (await integrity(db, { to: TARGET, sessions }))
        .filter((r) => r.message!.startsWith('Deposit'))
        .map((r) => [r.check, r.status, r.message]);
    // No deposit rate yet: core cannot value CASH_BASE (never 0), so both checks are red.
    expect(await statuses()).toEqual([
      ['core_vs_reference', 'red', expect.stringMatching(/No deposit rate known/)],
      ['incremental_vs_full', 'red', expect.stringMatching(/No deposit rate known/)],
    ]);
    // Entered before the history it covers (point in time: a rate added later is not known on
    // earlier dates, so this test writes it as if entered then).
    await db.insert(schema.depositRates).values({
      ratePct: '0.4',
      fromDate: DATES[0]!,
      currency: 'XXX',
      actor: 't',
      createdAt: '2024-01-01T00:00:00.000Z',
    });
    expect(await statuses()).toEqual([
      ['core_vs_reference', 'green', expect.any(String)],
      ['incremental_vs_full', 'green', expect.any(String)],
    ]);
  }, 30_000);

  it('a safe state no allocation holds, over a session without a decision', async () => {
    const { db, owner } = await setup();
    await registerVersion(db, {
      ownerId: owner,
      name: 'Range',
      ...testVersion({
        name: 'Range',
        account: 'taxable',
        safeState: { holdings: [{ ticker: 'BBB', weight: 100 }] },
        evaluation: { frequency: 'daily' },
        signals: [
          {
            id: 'A',
            type: 'compare',
            left: {
              indicator: 'volatility',
              method: 'parkinson',
              ticker: 'AAA',
              length: 1,
              totalReturn: false,
            },
            op: '<',
            right: { threshold: 1e6 },
          },
        ],
        allocations: [
          { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
          { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
        ],
      }),
    });
    const results = await integrity(db, { to: TARGET, sessions });
    const range = results.filter((r) => r.message!.startsWith('Range'));
    expect(range.map((r) => [r.check, r.status, r.message])).toEqual([
      ['core_vs_reference', 'green', expect.not.stringMatching(/No bars/)],
      ['incremental_vs_full', 'green', expect.not.stringMatching(/No bars/)],
    ]);
  });
});
