import { PASSWORD_COST, upgradeHash, type ScryptCost } from '@saku/auth';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import type { Db } from './client';
import { activityLog, backupCodes, users } from './schema';

export interface NewUser {
  username: string;
  passwordHash: string;
  totpSecretEnc: string;
  /** The last TOTP step used during setup, so that code cannot be used again to sign in. */
  totpLastStep: number;
  backupCodeHashes: string[];
  isAdmin: boolean;
}

export async function getUserByUsername(db: Db, username: string) {
  const [user] = await db.select().from(users).where(eq(users.username, username));
  return user;
}

/** Creates a set-up account with its backup codes, logged as an admin task. */
export async function createUser(db: Db, input: NewUser, actor = 'cli'): Promise<string> {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        username: input.username,
        passwordHash: input.passwordHash,
        totpSecretEnc: input.totpSecretEnc,
        totpLastStep: input.totpLastStep,
        isAdmin: input.isAdmin,
      })
      .returning({ id: users.id });
    await tx
      .insert(backupCodes)
      .values(input.backupCodeHashes.map((codeHash) => ({ userId: user!.id, codeHash })));
    await tx.insert(activityLog).values({
      actor,
      action: 'user.create',
      detail: { userId: user!.id, username: input.username, isAdmin: input.isAdmin },
    });
    return user!.id;
  });
}

export async function listUsers(db: Db) {
  return db
    .select({
      username: users.username,
      isAdmin: users.isAdmin,
      disabledAt: users.disabledAt,
      setUp: users.totpSecretEnc,
      createdAt: users.createdAt,
    })
    .from(users)
    .orderBy(asc(users.username));
}

export interface HashUpgradeReport {
  upgraded: string[];
  /**
   * Usernames whose stored hash changed between the read and the write: left as the other writer
   * stored it, not checked by this run (a rerun checks it).
   */
  changed: string[];
  /** Usernames whose stored hash is not a well-formed hash: left untouched, it verifies nothing. */
  malformed: string[];
  current: number;
}

/**
 * Brings every stored password hash below the current cost to it (requirements 12, Auth row:
 * before the D1 sign-in goes public), wrapping it at the current cost so nobody is locked out
 * and no password is needed. Idempotent; run by `pnpm user upgrade-hashes` (actor `cli`). Each
 * rewrite is logged under `actor` and only replaces the exact hash it read (a hash changed
 * meanwhile is reported in `changed` and left for the next run). `target` is for tests only.
 */
export async function upgradePasswordHashes(
  db: Db,
  actor: string,
  target: ScryptCost = PASSWORD_COST,
): Promise<HashUpgradeReport> {
  const report: HashUpgradeReport = { upgraded: [], changed: [], malformed: [], current: 0 };
  const rows = await db
    .select({ id: users.id, username: users.username, passwordHash: users.passwordHash })
    .from(users)
    .where(isNotNull(users.passwordHash))
    .orderBy(asc(users.username));
  for (const row of rows) {
    const result = await upgradeHash(row.passwordHash!, target);
    if (result.status === 'current') report.current++;
    else if (result.status === 'malformed') report.malformed.push(row.username);
    else {
      const written = await db.transaction(async (tx) => {
        const done = await tx
          .update(users)
          .set({ passwordHash: result.hash })
          .where(and(eq(users.id, row.id), eq(users.passwordHash, row.passwordHash!)))
          .returning({ id: users.id });
        if (done.length === 0) return false;
        await tx.insert(activityLog).values({
          actor,
          action: 'user.password_hash_upgrade',
          detail: { userId: row.id, username: row.username, from: result.from, to: result.to },
        });
        return true;
      });
      (written ? report.upgraded : report.changed).push(row.username);
    }
  }
  return report;
}
