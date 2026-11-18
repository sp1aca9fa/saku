import { hashCost, hashPassword, verifyPassword } from '@saku/auth';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityLog, backupCodes, users } from './schema';
import { testDb } from './testing';
import { createUser, getUserByUsername, listUsers, upgradePasswordHashes } from './users';

// A hook run inside `upgradeHash`, between the upgrade's read and its write, to simulate another
// writer; unset, `upgradeHash` is the real one.
const hooks = vi.hoisted(() => ({ duringUpgrade: null as null | (() => Promise<void>) }));
vi.mock('@saku/auth', async (importOriginal) => {
  const auth = await importOriginal<typeof import('@saku/auth')>();
  return {
    ...auth,
    upgradeHash: async (...args: Parameters<typeof auth.upgradeHash>) => {
      const result = await auth.upgradeHash(...args);
      await hooks.duringUpgrade?.();
      return result;
    },
  };
});
afterEach(() => {
  hooks.duringUpgrade = null;
});

const input = {
  username: 'alex',
  passwordHash: 'scrypt:x',
  totpSecretEnc: 'v1.x',
  totpLastStep: 100,
  backupCodeHashes: ['a', 'b'],
  isAdmin: true,
};

describe('users', () => {
  it('creates an account with its backup codes and logs it', async () => {
    const db = await testDb();
    const id = await createUser(db, input);
    expect((await getUserByUsername(db, 'alex'))?.id).toBe(id);
    expect(await db.select().from(backupCodes).where(eq(backupCodes.userId, id))).toHaveLength(2);
    const [log] = await db.select().from(activityLog);
    expect(log).toMatchObject({ actor: 'cli', action: 'user.create' });
    expect(await listUsers(db)).toMatchObject([{ username: 'alex', isAdmin: true }]);
  });

  it('writes nothing when the username is taken', async () => {
    const db = await testDb();
    await createUser(db, input);
    await expect(createUser(db, { ...input, backupCodeHashes: ['c'] })).rejects.toThrow();
    expect(await db.select().from(backupCodes)).toHaveLength(2);
    expect(await db.select().from(activityLog)).toHaveLength(1);
  });
});

describe('password hash upgrade', () => {
  // Low costs keep the test fast; the real cost is tested in @saku/auth.
  const OLD = { N: 2 ** 4, r: 8, p: 1 };
  const NEW = { N: 2 ** 6, r: 8, p: 1 };

  it('brings every old hash to the target, logs each, and is idempotent', async () => {
    const db = await testDb();
    const oldHash = await hashPassword('alex password 1', OLD);
    const newHash = await hashPassword('blair password 2', NEW);
    await createUser(db, { ...input, username: 'alex', passwordHash: oldHash });
    await createUser(db, { ...input, username: 'blair', passwordHash: newHash });
    await createUser(db, { ...input, username: 'casey', passwordHash: 'scrypt:x' });
    await db.insert(users).values({ username: 'drew' }); // not set up: no hash

    expect(await upgradePasswordHashes(db, 'cli', NEW)).toEqual({
      upgraded: ['alex'],
      changed: [],
      malformed: ['casey'],
      current: 1,
    });
    const alex = (await getUserByUsername(db, 'alex'))!.passwordHash!;
    expect(hashCost(alex)).toEqual(NEW);
    expect(await verifyPassword('alex password 1', alex)).toBe(true);
    expect(await verifyPassword('alex password 2', alex)).toBe(false);
    expect((await getUserByUsername(db, 'blair'))!.passwordHash).toBe(newHash);
    expect((await getUserByUsername(db, 'casey'))!.passwordHash).toBe('scrypt:x');
    expect((await getUserByUsername(db, 'drew'))!.passwordHash).toBeNull();
    const logs = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, 'user.password_hash_upgrade'));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      actor: 'cli',
      detail: { username: 'alex', from: OLD, to: NEW },
    });

    expect(await upgradePasswordHashes(db, 'cli', NEW)).toEqual({
      upgraded: [],
      changed: [],
      malformed: ['casey'],
      current: 2,
    });
    expect((await getUserByUsername(db, 'alex'))!.passwordHash).toBe(alex);
    expect(
      await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.action, 'user.password_hash_upgrade')),
    ).toHaveLength(1);
  });

  it('does nothing on an install with no accounts', async () => {
    const db = await testDb();
    expect(await upgradePasswordHashes(db, 'cli', NEW)).toEqual({
      upgraded: [],
      changed: [],
      malformed: [],
      current: 0,
    });
    expect(await db.select().from(activityLog)).toHaveLength(0);
  });

  it('reports a hash changed between its read and its write, and leaves it as written', async () => {
    const db = await testDb();
    await createUser(db, {
      ...input,
      username: 'alex',
      passwordHash: await hashPassword('a', OLD),
    });
    const other = await hashPassword('alex password 2', NEW);
    hooks.duringUpgrade = async () => {
      await db.update(users).set({ passwordHash: other }).where(eq(users.username, 'alex'));
    };
    expect(await upgradePasswordHashes(db, 'cli', NEW)).toEqual({
      upgraded: [],
      changed: ['alex'],
      malformed: [],
      current: 0,
    });
    expect((await getUserByUsername(db, 'alex'))!.passwordHash).toBe(other);
    expect(
      await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.action, 'user.password_hash_upgrade')),
    ).toHaveLength(0);
    hooks.duringUpgrade = null;
    // The rerun checks it: the other writer's hash is current.
    expect(await upgradePasswordHashes(db, 'cli', NEW)).toMatchObject({ changed: [], current: 1 });
  });
});
