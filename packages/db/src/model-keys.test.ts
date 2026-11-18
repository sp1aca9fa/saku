// The version freeze in the database (docs/indicators.md "Version freeze", *Storage*):
// - migration 0024 adds `model_keys` to versions already stored, add-only: each reads 0, and its
//   hashed text, hash and forward entries stay byte-identical, with the chain still verifying and
//   the append-only triggers still in force;
// - registerVersion requires `modelKeys`, accepts only REGISTRATION_MODEL's number with a model
//   equal to CURRENT_MODEL ("registration writes CURRENT's number"), and refuses a strategy the
//   stored reading refuses.
import {
  CURRENT_MODEL,
  LEGACY_MODEL,
  REGISTRATION_MODEL,
  Strategy,
  canonicalJson,
} from '@saku/core';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from './client';
import { MIGRATIONS_FOLDER } from './migrate';
import { strategyVersions } from './schema';
import { type Version, appendForward, registerVersion, sha256, verifyChain } from './strategies';
import { testDb, testVersion } from './testing';

// Core's current model replaced, on demand, by one that differs from the legacy model (in this
// build the two have the same values, so a model that parses always equals CURRENT_MODEL without
// it); its bands value is added to the values the key-set table computes, so it parses.
const core = vi.hoisted(() => ({ otherCurrent: false }));
vi.mock('../../core/src/strategy/engine-model', async (load) => {
  const actual = await load<typeof import('../../core/src/strategy/engine-model')>();
  const other = Object.freeze({ ...actual.CURRENT_MODEL, bands: 'points' as never });
  const table = Object.freeze({
    ...actual.MODEL_KEY_SETS,
    bands: Object.freeze({ ...actual.MODEL_KEY_SETS.bands!, values: ['relative', 'points'] }),
  });
  return {
    ...actual,
    get CURRENT_MODEL() {
      return core.otherCurrent ? other : actual.CURRENT_MODEL;
    },
    get MODEL_KEY_SETS() {
      return core.otherCurrent ? table : actual.MODEL_KEY_SETS;
    },
  };
});
afterEach(() => {
  core.otherCurrent = false;
});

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
    const edited = v.canonicalJson.replace('"bands":"relative"', '"bands":"points"');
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
    ['no model with modelKeys 1', LEGACY_STRATEGY, 1, /no model is stored/],
    ['a negative modelKeys', LEGACY_STRATEGY, -1, /modelKeys is -1; registration writes/],
    ['a fractional modelKeys', LEGACY_STRATEGY, 0.5, /modelKeys is 0\.5; registration writes/],
    [
      'an unknown model value',
      { ...LEGACY_STRATEGY, model: { ...CURRENT_MODEL, bands: 'points' } },
      1,
      /not a value this build computes/,
    ],
    [
      'an unknown model key',
      { ...LEGACY_STRATEGY, model: { ...CURRENT_MODEL, floor: 'none' } },
      1,
      /unknown model key/,
    ],
    ['a strategy that does not parse', { a: 1 }, 1, /does not read as a stored version/],
  ])('refuses %s, storing nothing', async (_, strategy, modelKeys, error) => {
    const db = await testDb();
    await expect(
      registerVersion(db, { ownerId: null, name: 'X', strategy: strategy as never, modelKeys }),
    ).rejects.toThrow(error);
    expect(await db.select().from(strategyVersions)).toEqual([]);
  });

  it.each([
    ['modelKeys 0 (a row as before the freeze)', 0],
    ['modelKeys 2', 2],
  ])('refuses %s: registration writes the current number, storing nothing', async (_, n) => {
    const db = await testDb();
    for (const strategy of [LEGACY_STRATEGY, testVersion().strategy]) {
      await expect(
        registerVersion(db, {
          ownerId: null,
          name: 'X',
          strategy: strategy as never,
          modelKeys: n,
        }),
      ).rejects.toThrow(new RegExp(`modelKeys is ${n}; registration writes .* 1`));
    }
    expect(await db.select().from(strategyVersions)).toEqual([]);
  });

  it('under a current model that differs from the legacy one: only the current model registers', async () => {
    const db = await testDb();
    core.otherCurrent = true;
    expect(CURRENT_MODEL.bands).toBe('points');
    // A model that parses with modelKeys 1 but is not the current one: refused.
    await expect(
      registerVersion(db, {
        ownerId: null,
        name: 'X',
        strategy: { ...LEGACY_STRATEGY, model: { ...LEGACY_MODEL } } as never,
        modelKeys: 1,
      }),
    ).rejects.toThrow(
      "registerVersion: the strategy's model is not the current model (bands relative, current points)",
    );
    expect(await db.select().from(strategyVersions)).toEqual([]);
    // The strategy carrying the (injected) current model: registered, frozen to it.
    const v = await registerVersion(db, { ownerId: null, name: 'New', ...testVersion('New') });
    expect(v.modelKeys).toBe(1);
    expect(JSON.parse(v.canonicalJson).strategy.model).toEqual({
      ...LEGACY_MODEL,
      bands: 'points',
    });
  });
});
