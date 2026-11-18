// Test helpers shared by the packages' tests (not used by the app or jobs).
import { CURRENT_MODEL, type Json, REGISTRATION_MODEL, Strategy, canonicalJson } from '@saku/core';
import { createDb, type Db } from './client';
import { migrateDb } from './migrate';
import { strategyVersions } from './schema';
import { type Version, sha256 } from './strategies';

/** A fresh in-memory database with every migration applied. */
export async function testDb(): Promise<Db> {
  const db = createDb({ url: 'file::memory:' });
  await migrateDb(db);
  return db;
}

/**
 * A registrable strategy and its model's key-set number, as the registration command stores them
 * (frozen: it carries CURRENT_MODEL, with REGISTRATION_MODEL's number), for tests:
 * `registerVersion(db, { ..., ...testVersion() })`. Given a name, a cash-only strategy parsed by
 * core `Strategy` (where the definition does not matter); given a strategy, that strategy as
 * written with the current model added (where the definition matters, its stored text otherwise
 * unchanged).
 */
export function testVersion(of: string | Record<string, unknown> = 'Test'): {
  strategy: Json;
  modelKeys: number;
} {
  if (typeof of !== 'string') {
    return {
      strategy: { ...of, model: { ...CURRENT_MODEL } } as unknown as Json,
      modelKeys: REGISTRATION_MODEL.modelKeys,
    };
  }
  const strategy = Strategy.parse({
    name: of,
    account: 'taxable',
    safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
    evaluation: { frequency: 'daily' },
    costs: { slippageBps: 0, feePct: 0 },
    signals: [],
    allocations: [{ name: 'Cash', holdings: [{ ticker: 'CASH_USD', weight: 100 }] }],
  });
  return { strategy: strategy as unknown as Json, modelKeys: REGISTRATION_MODEL.modelKeys };
}

/**
 * Test-only: a row as an earlier build stored it, inserted without the current reading (the same
 * text and hash registerVersion writes, with no check of `modelKeys`, the model or the strategy).
 * For legacy versions (model_keys 0, no model) and for versions this build's stored reading
 * refuses (versions are immutable, so a stricter rule can refuse an old one), to test how each
 * reader reads, or skips and reports, them. Never used by the app or jobs.
 */
export async function storeRawVersion(
  db: Db,
  o: {
    ownerId: string | null;
    name: string;
    strategy: Json;
    strategyId?: string;
    at?: Date;
    costsResolved?: boolean;
    modelKeys: number;
  },
): Promise<Version> {
  const registeredAt = (o.at ?? new Date()).toISOString();
  const text = canonicalJson({
    kind: 'registration',
    owner: o.ownerId,
    name: o.name,
    registeredAt,
    strategy: o.strategy,
  });
  const [row] = await db
    .insert(strategyVersions)
    .values({
      ownerId: o.ownerId,
      strategyId: o.strategyId ?? null,
      name: o.name,
      canonicalJson: text,
      registeredAt,
      hash: sha256(text),
      costsResolved: o.costsResolved ?? false,
      modelKeys: o.modelKeys,
    })
    .returning();
  return row!;
}
