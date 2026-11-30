// The version freeze in the database (docs/indicators.md "Version freeze", *Storage*):
// - migration 0024 adds `model_keys` to versions already stored, add-only: each reads 0, and its
//   hashed text, hash and forward entries stay byte-identical, with the chain still verifying and
//   the append-only triggers still in force;
// - registerVersion requires `modelKeys`, accepts only REGISTRATION_MODEL's number (key set 2
//   from the totalreturn-default build) with a model equal to CURRENT_MODEL ("registration writes
//   CURRENT's number"), and refuses a strategy the stored reading refuses (a set-1 model lacking
//   `omittedTotalReturn` included).
import {
  CURRENT_MODEL,
  type Json,
  LEGACY_MODEL,
  REGISTRATION_MODEL,
  Strategy,
  canonicalJson,
  parseStoredStrategy,
} from '@saku/core';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from './client';
import { MIGRATIONS_FOLDER } from './migrate';
import { strategyVersions } from './schema';
import { type Version, appendForward, registerVersion, sha256, verifyChain } from './strategies';
import { testDb, testVersion } from './testing';

const temp: string[] = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

/** The migrations folder with its journal cut after `lastTag` (the state before a migration). */
function folderThrough(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'saku-migrations-'));
  temp.push(dir);
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const path = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { tag: string }[] };
  const end = journal.entries.findIndex((e) => e.tag === lastTag);
  expect(end).toBeGreaterThanOrEqual(0);
  journal.entries = journal.entries.slice(0, end + 1);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

/** The model key set 1 registered (the freeze build): the current model without its key-set-2 key. */
const SET1_MODEL = (() => {
  const { omittedTotalReturn: _key, ...m } = CURRENT_MODEL;
  return m;
})();

/** As registration stored a version before the freeze: the parsed output, with no `model`. */
const LEGACY_STRATEGY = (() => {
  const { model: _model, ...s } = Strategy.parse({
    name: 'Old',
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    costs: { slippageBps: 1, feePct: 0 },
    signals: [],
    allocations: [{ name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] }],
  });
  return s;
})();

describe('migration 0024 (model_keys) on versions already stored', () => {
  it('adds model_keys 0 and leaves every stored byte, the chain and the triggers as they were', async () => {
    const db = createDb({ url: 'file::memory:' });
    await migrate(db, { migrationsFolder: folderThrough('0023_forward_records_from_guard') });
    const columns = async () =>
      (await db.all<{ name: string }>(sql`PRAGMA table_info(strategy_versions)`)).map(
        (c) => c.name,
      );
    expect(await columns()).not.toContain('model_keys');

    // A version and its forward entries as stored before the freeze (raw SQL for the version).
    const registeredAt = '2026-03-02T22:00:00.000Z';
    const text = canonicalJson({
      kind: 'registration',
      owner: null,
      name: 'Old',
      registeredAt,
      strategy: LEGACY_STRATEGY,
    });
    await db.run(
      sql`INSERT INTO strategy_versions (id, owner_id, strategy_id, name, canonical_json, registered_at, hash, costs_resolved)
          VALUES ('old-version', NULL, NULL, 'Old', ${text}, ${registeredAt}, ${sha256(text)}, 1)`,
    );
    const pre = { id: 'old-version', name: 'Old', hash: sha256(text) } as Version;
    for (const [i, date] of ['2026-03-03', '2026-03-04', '2026-03-05'].entries()) {
      await appendForward(
        db,
        pre,
        {
          date,
          allocation: 'Cash',
          holdings: [{ ticker: 'CASH_USD', weight: 100 }],
          safeStateApplied: false,
          dataStatus: 'green',
          equity: 1 + i / 1000,
          detail: { signals: {}, execution: 'next_open' },
        },
        null,
      );
    }
    const snapshot = async () => ({
      versions: await db.all(
        sql`SELECT id, owner_id, strategy_id, name, canonical_json, registered_at, hash, costs_resolved FROM strategy_versions`,
      ),
      entries: await db.all(sql`SELECT * FROM forward_entries ORDER BY version_id, date`),
    });
    const before = await snapshot();
    expect(before.versions).toHaveLength(1);
    expect(before.entries).toHaveLength(3);

    // The server's update: the rest of the migrations (0024 only).
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    expect(await columns()).toContain('model_keys');
    expect(await snapshot()).toEqual(before);
    const [row] = await db.select().from(strategyVersions);
    expect(row!.modelKeys).toBe(0);
    expect(row!.canonicalJson).toBe(text);
    expect(row!.hash).toBe(sha256(text));
    expect(await verifyChain(db, row!)).toEqual([]);

    // Still append-only.
    await expect(
      db.run(sql`UPDATE strategy_versions SET model_keys = 1 WHERE id = 'old-version'`),
    ).rejects.toThrow();
    await expect(db.run(sql`DELETE FROM strategy_versions`)).rejects.toThrow();
    await expect(db.run(sql`UPDATE forward_entries SET equity = 2`)).rejects.toThrow();
    await expect(db.run(sql`DELETE FROM forward_entries`)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });
});

describe('registerVersion and the engine model', () => {
  it('stores the model in the hashed text and model_keys beside it', async () => {
    const db = await testDb();
    const v = await registerVersion(db, { ownerId: null, name: 'New', ...testVersion('New') });
    expect(v.modelKeys).toBe(REGISTRATION_MODEL.modelKeys);
    expect(JSON.parse(v.canonicalJson).strategy.model).toEqual(CURRENT_MODEL);
    expect(v.hash).toBe(sha256(v.canonicalJson));
    expect(await verifyChain(db, v)).toEqual([]);
  });

  // The model is in the hashed text: editing it (past the append-only trigger, as a hand edit
  // could) breaks the registration hash.
  it('an edited model breaks the registration hash', async () => {
    const db = await testDb();
    const v = await registerVersion(db, { ownerId: null, name: 'New', ...testVersion('New') });
    await db.run(sql`DROP TRIGGER strategy_versions_no_update`);
    const edited = v.canonicalJson.replace('"bands":"points"', '"bands":"relative"');
    expect(edited).not.toBe(v.canonicalJson);
    await db.run(sql`UPDATE strategy_versions SET canonical_json = ${edited} WHERE id = ${v.id}`);
    const [row] = await db.select().from(strategyVersions);
    expect(await verifyChain(db, row!)).toContain('registration hash');
  });

  it('requires modelKeys (no default)', async () => {
    const db = await testDb();
    const { strategy } = testVersion();
    await expect(
      registerVersion(db, { ownerId: null, name: 'X', strategy } as unknown as Parameters<
        typeof registerVersion
      >[1]),
    ).rejects.toThrow(/modelKeys is required/);
    expect(await db.select().from(strategyVersions)).toEqual([]);
  });

  it.each([
    ['no model with modelKeys 2', LEGACY_STRATEGY, 2, /no model is stored/],
    ['a negative modelKeys', LEGACY_STRATEGY, -1, /modelKeys is -1; registration writes/],
    ['a fractional modelKeys', LEGACY_STRATEGY, 0.5, /modelKeys is 0\.5; registration writes/],
    [
      'an unknown model value',
      { ...LEGACY_STRATEGY, model: { ...CURRENT_MODEL, bands: 'absolute' } },
      2,
      /not a value this build computes/,
    ],
    [
      'an unknown model key',
      { ...LEGACY_STRATEGY, model: { ...CURRENT_MODEL, floor: 'none' } },
      2,
      /unknown model key/,
    ],
    [
      'an unknown omittedTotalReturn value',
      { ...LEGACY_STRATEGY, model: { ...CURRENT_MODEL, omittedTotalReturn: 'tr' } },
      2,
      /model\.omittedTotalReturn: .*not a value this build computes/,
    ],
    // Key set 2 holds omittedTotalReturn: a set-1 model (the key-set-1 CURRENT, without it) does
    // not read as a key-set-2 version (docs/indicators.md "Version freeze" *Key sets*).
    [
      'a set-1 model lacking omittedTotalReturn',
      { ...LEGACY_STRATEGY, model: SET1_MODEL },
      2,
      /does not read as a stored version: model\.omittedTotalReturn: /,
    ],
    ['a strategy that does not parse', { a: 1 }, 2, /does not read as a stored version/],
  ])('refuses %s, storing nothing', async (_, strategy, modelKeys, error) => {
    const db = await testDb();
    await expect(
      registerVersion(db, { ownerId: null, name: 'X', strategy: strategy as never, modelKeys }),
    ).rejects.toThrow(error);
    expect(await db.select().from(strategyVersions)).toEqual([]);
  });

  // Registration writes key set 2 (totalreturn-default): 0 and 1 are earlier builds' numbers,
  // 3 a later one; each is refused whatever model the strategy carries.
  it.each([
    ['modelKeys 0 (a row as before the freeze)', 0],
    ['modelKeys 1 (a row as the freeze build registered it)', 1],
    ['modelKeys 3', 3],
  ])('refuses %s: registration writes the current number, storing nothing', async (_, n) => {
    const db = await testDb();
    expect(REGISTRATION_MODEL.modelKeys).toBe(2);
    const set1 = { ...LEGACY_STRATEGY, model: SET1_MODEL };
    for (const strategy of [LEGACY_STRATEGY, set1, testVersion().strategy]) {
      await expect(
        registerVersion(db, {
          ownerId: null,
          name: 'X',
          strategy: strategy as never,
          modelKeys: n,
        }),
      ).rejects.toThrow(new RegExp(`modelKeys is ${n}; registration writes .* 2`));
    }
    expect(await db.select().from(strategyVersions)).toEqual([]);
  });

  // The build's current model differs from the legacy one (points bands, testfol synthetic, an
  // omitted totalReturn reading total return): only the current model registers, never the
  // legacy model a version stored before the freeze reads.
  it('under a current model that differs from the legacy one: only the current model registers', async () => {
    const db = await testDb();
    expect(CURRENT_MODEL.bands).toBe('points');
    expect(LEGACY_MODEL.bands).toBe('relative');
    expect(CURRENT_MODEL.omittedTotalReturn).toBe('total-return');
    expect(LEGACY_MODEL.omittedTotalReturn).toBe('price');
    // A model that parses with modelKeys 2 but is not the current one: refused.
    await expect(
      registerVersion(db, {
        ownerId: null,
        name: 'X',
        strategy: { ...LEGACY_STRATEGY, model: { ...LEGACY_MODEL } } as never,
        modelKeys: 2,
      }),
    ).rejects.toThrow(
      "registerVersion: the strategy's model is not the current model (bands relative, current points; omittedTotalReturn price, current total-return; synthetic saku-v0, current testfol); registration freezes CURRENT_MODEL.",
    );
    expect(await db.select().from(strategyVersions)).toEqual([]);
    // The strategy carrying the current model: registered, frozen to it.
    const v = await registerVersion(db, { ownerId: null, name: 'New', ...testVersion('New') });
    expect(v.modelKeys).toBe(2);
    expect(JSON.parse(v.canonicalJson).strategy.model).toEqual({
      ...LEGACY_MODEL,
      bands: 'points',
      synthetic: 'testfol',
      omittedTotalReturn: 'total-return',
    });
  });

  // docs/indicators.md "Series" *Omitted* and "Version freeze" *Key sets*: an indicator without
  // totalReturn is stored as written (the hashed text keeps it absent) and reads back under key
  // set 2 as total return.
  it('registers an omitted totalReturn as written, read back under key set 2', async () => {
    const db = await testDb();
    const omitted = { indicator: 'volatility', ticker: 'AAA', length: 20 };
    const draft = Strategy.parse({
      name: 'Omitted',
      account: 'taxable',
      safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      evaluation: { frequency: 'daily' },
      costs: { slippageBps: 0, feePct: 0 },
      signals: [{ id: 'A', type: 'compare', left: omitted, op: '<', right: { threshold: 25 } }],
      allocations: [
        { name: 'In', when: { all: ['A'] }, holdings: [{ ticker: 'AAA', weight: 100 }] },
        { name: 'Out', holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
      ],
    });
    // The draft parse keeps it absent (no default written in).
    expect(draft.signals[0]).toMatchObject({ left: omitted });
    expect(draft.signals[0]).not.toHaveProperty('left.totalReturn');
    const v = await registerVersion(db, {
      ownerId: null,
      name: 'Omitted',
      strategy: draft as unknown as Json,
      modelKeys: REGISTRATION_MODEL.modelKeys,
    });
    expect(v.modelKeys).toBe(2);
    expect(v.canonicalJson).not.toContain('"totalReturn"');
    expect(v.canonicalJson).toContain('"omittedTotalReturn":"total-return"');
    const stored = JSON.parse(v.canonicalJson).strategy;
    expect(stored.signals[0].left).toEqual(omitted);
    const read = parseStoredStrategy(stored, v.modelKeys);
    expect(read.success).toBe(true);
    expect(read.data!.model.omittedTotalReturn).toBe('total-return');
    expect(read.data!.signals[0]).not.toHaveProperty('left.totalReturn');
    expect(await verifyChain(db, v)).toEqual([]);
  });
});
