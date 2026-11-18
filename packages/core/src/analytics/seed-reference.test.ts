// Core seeds against the reference (node's SHA-256, its own canonical JSON) on random texts and
// JSON values (fixed generator, so the cases are the same each run).
import {
  refDraftHash,
  refGoalProjectionSeed,
  refSeedOfText,
  refSha256Hex,
  type RefJson,
} from '@saku/reference';
import { describe, expect, it } from 'vitest';
import { createRng } from './random';
import { draftHash, goalProjectionSeed, seedFromText, sha256Hex } from './seed';

const rng = createRng(20261118, 0);
/** Characters of 1 to 4 UTF-8 bytes, with valid surrogate pairs. */
const pool = ['a', 'Z', '0', ':', ' ', '"', '\\', '\n', 'é', '日', '€', '\u{1f600}'];
const randomText = (max: number) =>
  Array.from({ length: rng.int(max + 1) }, () => pool[rng.int(pool.length)]!).join('');
const randomJson = (depth: number): RefJson => {
  const kind = rng.int(depth > 2 ? 4 : 6);
  if (kind === 0) return null;
  if (kind === 1) return rng.float() < 0.5;
  if (kind === 2) return (rng.float() - 0.5) * 10 ** (rng.int(40) - 20);
  if (kind === 3) return randomText(8);
  if (kind === 4) return Array.from({ length: rng.int(4) }, () => randomJson(depth + 1));
  const o: Record<string, RefJson> = {};
  for (let i = rng.int(5); i > 0; i--) o[randomText(4)] = randomJson(depth + 1);
  return o;
};

describe('seeds: core against the reference', () => {
  it('SHA-256 and the seed of 300 random texts up to 200 characters', () => {
    for (let n = 0; n < 300; n++) {
      const text = randomText(200);
      expect(sha256Hex(text)).toBe(refSha256Hex(text));
      expect(seedFromText(text)).toBe(refSeedOfText(text));
    }
  });
  it('the draft hash and its goal projection seed of 200 random JSON values', () => {
    for (let n = 0; n < 200; n++) {
      const draft = randomJson(0);
      expect(draftHash(draft)).toBe(refDraftHash(draft));
      expect(goalProjectionSeed(draftHash(draft))).toBe(refGoalProjectionSeed(refDraftHash(draft)));
    }
  });
});
