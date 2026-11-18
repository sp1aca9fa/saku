// Reference seeds (docs/analytics.md "Seeding"; docs/robustness-score.md D7), written from the
// contract: SHA-256 of the UTF-8 text `<version hash>:<name>` (a draft: the SHA-256 of its RFC
// 8785 canonical JSON in place of the hash; a fixed text: as it is), the first 4 bytes read
// big-endian. The digest is node's (server only), the canonical JSON this file's own.
import { createHash } from 'node:crypto';

export type RefJson = null | boolean | number | string | RefJson[] | { [key: string]: RefJson };

export function refSha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** `seed` of a text: the first 4 digest bytes, big-endian, unsigned. */
export function refSeedOfText(text: string): number {
  return createHash('sha256').update(text, 'utf8').digest().readUInt32BE(0);
}

/** A string as JSON; RFC 8785 inputs are I-JSON, so a lone surrogate (not UTF-8 encodable) throws. */
function text(s: string): string {
  if (Buffer.from(s, 'utf8').toString('utf8') !== s) {
    throw new Error('refCanonicalJson: a string is not valid Unicode.');
  }
  return JSON.stringify(s);
}

/**
 * RFC 8785 canonical JSON: object members sorted by their names' UTF-16 code units, no
 * whitespace, strings and numbers serialized as ECMAScript does (RFC 8785 section 3.2.2 adopts
 * ECMAScript's Number serialization); a non-finite number is not JSON and throws.
 */
export function refCanonicalJson(value: RefJson): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return text(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('refCanonicalJson: a number is not finite.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(refCanonicalJson).join(',')}]`;
  const names = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    // Default sort compares UTF-16 code units, the order RFC 8785 section 3.2.3 sets.
    .sort();
  return `{${names.map((k) => `${text(k)}:${refCanonicalJson(value[k]!)}`).join(',')}}`;
}

/** The seed of use `name` of a version, its hash as stored (64 lowercase hex digits). */
export function refVersionSeed(versionHash: string, name: string): number {
  if (!/^[0-9a-f]{64}$/.test(versionHash)) {
    throw new Error('refVersionSeed: the version hash is 64 lowercase hex digits.');
  }
  if (name.length === 0) throw new Error('refVersionSeed: the name is empty.');
  return refSeedOfText(`${versionHash}:${name}`);
}

/** A draft's stand-in for the version hash. */
export function refDraftHash(draft: RefJson): string {
  return refSha256Hex(refCanonicalJson(draft));
}

/** The goal projection's seed: name "goalProjection" (its stream is the path index). */
export function refGoalProjectionSeed(versionHash: string): number {
  return refVersionSeed(versionHash, 'goalProjection');
}
