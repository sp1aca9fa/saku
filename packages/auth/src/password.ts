import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export interface ScryptCost {
  N: number;
  r: number;
  p: number;
}

/**
 * The current cost: OWASP's scrypt minimum, N = 2^17, r = 8, p = 1 (requirements 12, Auth row;
 * read: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). It
 * needs 128 * N * r bytes = 128 MiB, so `MAX_MEM` is 256 MiB. Hashes made before 2026-11-18 used
 * N = 2^15; `upgradeHash` brings them to this cost without the password.
 */
export const PASSWORD_COST: Readonly<ScryptCost> = Object.freeze({ N: 2 ** 17, r: 8, p: 1 });
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
/** Verification refuses a stored cost that needs more memory than this (no hash we made does). */
const MAX_MEM = 256 * 1024 * 1024;

/**
 * Stored formats (self-describing; no `$` characters, because Next.js expands `$VAR` inside .env
 * files):
 * - `scrypt:N:r:p:<salt>:<hash>`: hash = scrypt(password, salt, N, r, p).
 * - `scrypt-wrap:<layer>:<layer>[:<layer>...]:<hash>`, each layer `N.r.p.<salt>.<length>`, in
 *   the order they apply: the first layer hashes the password, each next one hashes the previous
 *   layer's bytes, and the last one's bytes are `<hash>`. Made by `upgradeHash` from a hash below
 *   the current cost, so verification costs at least the current cost without asking anyone for
 *   their password.
 * Salts and hashes are base64url (which has no `.` or `:`).
 */
interface Layer extends ScryptCost {
  salt: Buffer;
  length: number;
}

interface Parsed {
  layers: Layer[];
  hash: Buffer;
}

const INT = /^[1-9][0-9]{0,9}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

function parseInt32(text: string): number | null {
  if (!INT.test(text)) return null;
  const n = Number(text);
  return n <= 0xffffffff ? n : null;
}

function parseB64(text: string, minBytes: number): Buffer | null {
  if (!B64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  // Round trip: refuses text with stray bits that decode to the same bytes as other text.
  if (bytes.length < minBytes || bytes.toString('base64url') !== text) return null;
  return bytes;
}

/** A layer is valid when Node's scrypt accepts it within `MAX_MEM`: N a power of 2 above 1. */
function validCost(c: ScryptCost): boolean {
  const { N, r, p } = c;
  if (N < 2 || !Number.isInteger(Math.log2(N)) || r < 1 || p < 1) return false;
  // Node needs 128 * N * r bytes for V and 128 * r * p for B (plus a little); keep well inside.
  return 128 * r * (N + p + 2) <= MAX_MEM;
}

function parseLayer(fields: string[], length: number | null): Layer | null {
  const [n, r, p, saltText] = fields;
  const N = parseInt32(n ?? '');
  const R = parseInt32(r ?? '');
  const P = parseInt32(p ?? '');
  const salt = parseB64(saltText ?? '', SALT_LENGTH);
  if (N === null || R === null || P === null || salt === null || length === null) return null;
  const layer = { N, r: R, p: P, salt, length };
  return validCost(layer) && length >= KEY_LENGTH ? layer : null;
}

/** Returns null for anything that is not exactly one of the formats above. */
function parse(stored: string): Parsed | null {
  const parts = stored.trim().split(':');
  if (parts[0] === 'scrypt') {
    if (parts.length !== 6) return null;
    const hash = parseB64(parts[5]!, KEY_LENGTH);
    if (!hash) return null;
    const layer = parseLayer(parts.slice(1, 5), hash.length);
    return layer ? { layers: [layer], hash } : null;
  }
  if (parts[0] === 'scrypt-wrap') {
    if (parts.length < 4) return null;
    const hash = parseB64(parts[parts.length - 1]!, KEY_LENGTH);
    if (!hash) return null;
    const layers: Layer[] = [];
    for (const text of parts.slice(1, -1)) {
      const fields = text.split('.');
      if (fields.length !== 5) return null;
      const layer = parseLayer(fields.slice(0, 4), parseInt32(fields[4]!));
      if (!layer) return null;
      layers.push(layer);
    }
    if (layers[layers.length - 1]!.length !== hash.length) return null;
    return { layers, hash };
  }
  return null;
}

function format(parsed: Parsed): string {
  const { layers, hash } = parsed;
  if (layers.length === 1) {
    const [l] = layers as [Layer];
    return ['scrypt', l.N, l.r, l.p, l.salt.toString('base64url'), hash.toString('base64url')].join(
      ':',
    );
  }
  const text = layers.map((l) => [l.N, l.r, l.p, l.salt.toString('base64url'), l.length].join('.'));
  return ['scrypt-wrap', ...text, hash.toString('base64url')].join(':');
}

function run(input: string | Buffer, l: Layer): Promise<Buffer> {
  return scryptAsync(input, l.salt, l.length, { N: l.N, r: l.r, p: l.p, maxmem: MAX_MEM });
}

/** At or above the target in each of N, r and p (the last layer is what an attacker must redo). */
function meets(c: ScryptCost, target: ScryptCost): boolean {
  return c.N >= target.N && c.r >= target.r && c.p >= target.p;
}

/** `cost` is for tests only (a low cost keeps them fast); callers use the default. */
export async function hashPassword(
  password: string,
  cost: ScryptCost = PASSWORD_COST,
): Promise<string> {
  const layer = { ...cost, salt: randomBytes(SALT_LENGTH), length: KEY_LENGTH };
  if (!validCost(layer)) throw new Error('Invalid scrypt cost.');
  return format({ layers: [layer], hash: await run(password, layer) });
}

/** False for a wrong password and for any stored text that is not a well-formed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) return false;
  try {
    let value: string | Buffer = password;
    for (const layer of parsed.layers) value = await run(value, layer);
    return timingSafeEqual(value as Buffer, parsed.hash);
  } catch {
    return false;
  }
}

/** The stored hash's effective cost (its last layer), or null when it is malformed. */
export function hashCost(stored: string): ScryptCost | null {
  const parsed = parse(stored);
  if (!parsed) return null;
  const { N, r, p } = parsed.layers[parsed.layers.length - 1]!;
  return { N, r, p };
}

/**
 * Whether a stored hash should be replaced by a plain hash of the password at `target`, which
 * only a correct password allows (the D1 sign-in does it right after one): true for a
 * `scrypt-wrap` hash (it verifies slower than a plain hash at the current cost, so the account
 * stays distinguishable by timing until it is rehashed) and for a hash whose last layer is below
 * the target. False for a malformed hash: it verifies no password, so there is nothing to rehash.
 * `target` is for tests only; callers use the default.
 */
export function needsRehash(stored: string, target: ScryptCost = PASSWORD_COST): boolean {
  const parsed = parse(stored);
  if (!parsed) return false;
  return parsed.layers.length > 1 || !meets(parsed.layers[parsed.layers.length - 1]!, target);
}

export type UpgradeResult =
  | { status: 'current' }
  | { status: 'upgraded'; hash: string; from: ScryptCost; to: ScryptCost }
  | { status: 'malformed' };

/**
 * Brings a stored hash to `target` without the password, by hashing its bytes again at `target`
 * (a new `scrypt-wrap` layer, new salt). Idempotent: a hash already at the target is left as it
 * is. A malformed hash is never rewritten (it verifies nothing before or after).
 * `target` is for tests only; callers use the default.
 */
export async function upgradeHash(
  stored: string,
  target: ScryptCost = PASSWORD_COST,
): Promise<UpgradeResult> {
  const parsed = parse(stored);
  if (!parsed) return { status: 'malformed' };
  const last = parsed.layers[parsed.layers.length - 1]!;
  if (meets(last, target)) return { status: 'current' };
  const layer = { ...target, salt: randomBytes(SALT_LENGTH), length: KEY_LENGTH };
  if (!validCost(layer)) throw new Error('Invalid scrypt cost.');
  const hash = format({ layers: [...parsed.layers, layer], hash: await run(parsed.hash, layer) });
  // Self-check before anyone stores it: the new text parses back to the same layers and its last
  // layer, run on the old hash's bytes, gives the new hash.
  const back = parse(hash);
  if (
    !back ||
    back.layers.length !== parsed.layers.length + 1 ||
    !timingSafeEqual(await run(parsed.hash, back.layers[back.layers.length - 1]!), back.hash)
  ) {
    throw new Error('Password hash upgrade failed its self-check.');
  }
  return {
    status: 'upgraded',
    hash,
    from: { N: last.N, r: last.r, p: last.p },
    to: { N: target.N, r: target.r, p: target.p },
  };
}
