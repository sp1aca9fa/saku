import { randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PASSWORD_COST,
  hashCost,
  hashPassword,
  needsRehash,
  upgradeHash,
  verifyPassword,
} from './password';

// Low costs keep these tests fast; one test runs at the real cost.
const OLD = { N: 2 ** 4, r: 8, p: 1 };
const NEW = { N: 2 ** 6, r: 8, p: 1 };
const NEWER = { N: 2 ** 7, r: 8, p: 1 };
const PW = 'correct horse battery staple';

const b64 = (b: Buffer) => b.toString('base64url');
const opts = (c: typeof OLD) => ({ ...c, maxmem: 256 * 1024 * 1024 });

/** A plain hash built by hand, as the code before the upgrade stored it. */
function legacyHash(password: string, cost = OLD): { stored: string; salt: Buffer; hash: Buffer } {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, opts(cost));
  return { stored: ['scrypt', cost.N, cost.r, cost.p, b64(salt), b64(hash)].join(':'), salt, hash };
}

async function upgraded(stored: string, target = NEW): Promise<string> {
  const result = await upgradeHash(stored, target);
  if (result.status !== 'upgraded') throw new Error(`expected an upgrade, got ${result.status}`);
  return result.hash;
}

describe('password cost', () => {
  it('is OWASP scrypt minimum: N = 2^17, r = 8, p = 1', () => {
    expect(PASSWORD_COST).toEqual({ N: 131072, r: 8, p: 1 });
  });

  it('hashes new passwords at the current cost by default (real cost)', async () => {
    const stored = await hashPassword(PW);
    expect(stored.startsWith('scrypt:131072:8:1:')).toBe(true);
    expect(hashCost(stored)).toEqual({ N: 131072, r: 8, p: 1 });
    expect(await verifyPassword(PW, stored)).toBe(true);
    expect(await verifyPassword(`${PW}!`, stored)).toBe(false);
    expect(await upgradeHash(stored)).toEqual({ status: 'current' });
    expect(needsRehash(stored)).toBe(false);
    // The default target is the current cost: a legacy N = 2^15 hash needs a rehash.
    expect(needsRehash(legacyHash(PW, { N: 2 ** 15, r: 8, p: 1 }).stored)).toBe(true);
  }, 30_000);

  it('refuses an invalid cost when hashing', async () => {
    await expect(hashPassword(PW, { N: 3, r: 8, p: 1 })).rejects.toThrow();
    await expect(hashPassword(PW, { N: 2 ** 20, r: 8, p: 1 })).rejects.toThrow();
  });
});

describe('password hash upgrade', () => {
  it('keeps an old-cost hash verifying before and after the upgrade', async () => {
    const { stored } = legacyHash(PW);
    expect(await verifyPassword(PW, stored)).toBe(true);
    const wrapped = await upgraded(stored);
    expect(wrapped.startsWith('scrypt-wrap:')).toBe(true);
    expect(wrapped).not.toContain('$');
    expect(hashCost(wrapped)).toEqual(NEW);
    expect(await verifyPassword(PW, wrapped)).toBe(true);
  });

  it('stores current(old(password)) and never the old hash', async () => {
    const { stored, hash: oldHash } = legacyHash(PW);
    const wrapped = await upgraded(stored);
    expect(wrapped).not.toContain(b64(oldHash));
    const parts = wrapped.split(':');
    expect(parts).toHaveLength(4);
    const [n, r, p, salt, length] = parts[2]!.split('.');
    expect([Number(n), Number(r), Number(p), Number(length)]).toEqual([NEW.N, NEW.r, NEW.p, 32]);
    const outer = scryptSync(oldHash, Buffer.from(salt!, 'base64url'), 32, opts(NEW));
    expect(parts[3]).toBe(b64(outer));
  });

  it('verifies a wrapped hash for the right password only', async () => {
    const wrapped = await upgraded(legacyHash(PW).stored);
    expect(await verifyPassword(PW, wrapped)).toBe(true);
    for (const wrong of ['', 'wrong', `${PW} `, PW.toUpperCase()]) {
      expect(await verifyPassword(wrong, wrapped)).toBe(false);
    }
  });

  it('is idempotent, and wraps again only when the target rises', async () => {
    const wrapped = await upgraded(legacyHash(PW).stored);
    expect(await upgradeHash(wrapped, NEW)).toEqual({ status: 'current' });
    expect(await upgradeHash(wrapped, OLD)).toEqual({ status: 'current' });
    const twice = await upgraded(wrapped, NEWER);
    expect(twice.split(':')).toHaveLength(5);
    expect(hashCost(twice)).toEqual(NEWER);
    expect(await verifyPassword(PW, twice)).toBe(true);
    expect(await verifyPassword('wrong', twice)).toBe(false);
    expect(await upgradeHash(twice, NEWER)).toEqual({ status: 'current' });
  });

  it('reports the costs it upgraded between', async () => {
    const result = await upgradeHash(legacyHash(PW).stored, NEW);
    expect(result).toMatchObject({ status: 'upgraded', from: OLD, to: NEW });
  });

  it('upgrades only a hash below the target in N, r or p', async () => {
    expect((await upgradeHash(legacyHash(PW, NEW).stored, NEW)).status).toBe('current');
    expect((await upgradeHash(legacyHash(PW, NEW).stored, { ...NEW, r: 9 })).status).toBe(
      'upgraded',
    );
    expect((await upgradeHash(legacyHash(PW, NEW).stored, { ...NEW, p: 2 })).status).toBe(
      'upgraded',
    );
  });
});

describe('needsRehash', () => {
  it('is true for a wrapped hash, even one at the target', async () => {
    const wrapped = await upgraded(legacyHash(PW).stored, NEW);
    expect(hashCost(wrapped)).toEqual(NEW);
    expect(needsRehash(wrapped, NEW)).toBe(true);
    expect(needsRehash(wrapped, OLD)).toBe(true);
  });

  it('is true for a plain hash below the target in N, r or p, false at or above it', () => {
    const plain = legacyHash(PW, NEW).stored;
    expect(needsRehash(plain, NEW)).toBe(false);
    expect(needsRehash(plain, OLD)).toBe(false);
    expect(needsRehash(plain, NEWER)).toBe(true);
    expect(needsRehash(plain, { ...NEW, r: 9 })).toBe(true);
    expect(needsRehash(plain, { ...NEW, p: 2 })).toBe(true);
  });

  it('is false for a malformed hash (it verifies no password)', () => {
    for (const stored of ['', 'scrypt:x', 'bcrypt:a:b:c:d:e']) {
      expect(needsRehash(stored, NEW), stored).toBe(false);
    }
  });
});

describe('malformed stored hashes', () => {
  it('are refused by verify, never upgraded, and have no cost', async () => {
    const { salt, hash } = legacyHash(PW);
    const s = b64(salt);
    const h = b64(hash);
    const wrapped = await upgraded(legacyHash(PW).stored);
    const [, inner, outer, wrappedHash] = wrapped.split(':') as [string, string, string, string];
    const tamperedByte = Buffer.from(hash);
    tamperedByte[0]! ^= 1;
    const bad = [
      '',
      'scrypt:x',
      'bcrypt:a:b:c:d:e',
      `scrypt:16:8:1:${s}`,
      `scrypt:16:8:1:${s}:${h}:extra`,
      `Scrypt:16:8:1:${s}:${h}`,
      `scrypt:15:8:1:${s}:${h}`, // N not a power of 2
      `scrypt:1:8:1:${s}:${h}`,
      `scrypt:0x10:8:1:${s}:${h}`,
      `scrypt:1e1:8:1:${s}:${h}`,
      `scrypt:016:8:1:${s}:${h}`,
      `scrypt:16:0:1:${s}:${h}`,
      `scrypt:16:8:0:${s}:${h}`,
      `scrypt:16:8:-1:${s}:${h}`,
      `scrypt:${2 ** 20}:8:1:${s}:${h}`, // more memory than verification allows
      `scrypt:16:8:1::${h}`,
      `scrypt:16:8:1:${s.slice(0, 10)}:${h}`, // salt under 16 bytes
      `scrypt:16:8:1:${s}:`,
      `scrypt:16:8:1:${s}:${h.slice(0, 20)}`, // hash under 32 bytes
      `scrypt:16:8:1:${s}:${h.slice(0, -1)}+`,
      `scrypt:16:8:1:${s}=:${h}`,
      `scrypt-wrap:${inner}:${wrappedHash}`, // one layer only
      `scrypt-wrap:${inner}:${outer.replace(/\.32$/, '.33')}:${wrappedHash}`, // length mismatch
      `scrypt-wrap:${inner.replace(/\.32$/, '')}:${outer}:${wrappedHash}`,
      `scrypt-wrap:${inner}.x:${outer}:${wrappedHash}`,
      `scrypt-wrap:${inner}:${outer}`,
      `scrypt:${inner}:${outer}:${wrappedHash}`,
    ];
    for (const stored of bad) {
      expect(await verifyPassword(PW, stored), stored).toBe(false);
      expect(await upgradeHash(stored, NEW), stored).toEqual({ status: 'malformed' });
      expect(hashCost(stored), stored).toBeNull();
      expect(needsRehash(stored, NEW), stored).toBe(false);
    }
    // Well formed but not made from this password (a changed byte, a hash from elsewhere): no
    // upgrade can tell without the password, and verification refuses them.
    for (const stored of [
      `scrypt:16:8:1:${s}:${b64(tamperedByte)}`,
      `scrypt-wrap:${inner}:${outer}:${h}`,
      `scrypt-wrap:${outer}:${inner}:${wrappedHash}`, // layers swapped
    ]) {
      expect(await verifyPassword(PW, stored), stored).toBe(false);
    }
    // The untampered texts the cases come from are valid, so each case fails for its own reason.
    expect(await verifyPassword(PW, `scrypt:16:8:1:${s}:${h}`)).toBe(true);
    expect(await verifyPassword(PW, wrapped)).toBe(true);
  });
});
