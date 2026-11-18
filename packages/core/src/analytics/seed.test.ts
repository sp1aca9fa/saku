// Seeds from SHA-256 (docs/analytics.md "Seeding"; docs/robustness-score.md D7): the FIPS 180-4
// examples and the contract's check values.
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../canonical';
import {
  GOAL_PROJECTION_SEED_NAME,
  draftHash,
  goalProjectionSeed,
  seedFromText,
  sha256Hex,
  utf8Bytes,
  versionSeed,
} from './seed';

describe('SHA-256', () => {
  it('the FIPS 180-4 examples', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256Hex('a'.repeat(1_000_000))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });
  it('padding at the block edges: 55, 56 and 64 bytes', () => {
    // Values from an independent implementation (sha256sum).
    expect(sha256Hex('a'.repeat(55))).toBe(
      '9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318',
    );
    expect(sha256Hex('a'.repeat(56))).toBe(
      'b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a',
    );
    expect(sha256Hex('a'.repeat(64))).toBe(
      'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb',
    );
  });
  it('UTF-8: 1 to 4 bytes per character; a lone surrogate is U+FFFD', () => {
    expect([...utf8Bytes('aé日\u{1f600}')]).toEqual([
      0x61, 0xc3, 0xa9, 0xe6, 0x97, 0xa5, 0xf0, 0x9f, 0x98, 0x80,
    ]);
    expect([...utf8Bytes('\ud800x\udc00')]).toEqual([0xef, 0xbf, 0xbd, 0x78, 0xef, 0xbf, 0xbd]);
  });
});

describe('seeds', () => {
  it('the contract check values', () => {
    expect(seedFromText('abc')).toBe(3128432319);
    expect(seedFromText('saku-robustness-known-answer-1')).toBe(1828355675);
    expect(seedFromText('saku-robustness-known-answer-2')).toBe(1448957386);
    expect(seedFromText('saku-robustness-validation-1')).toBe(1795700050);
    expect(sha256Hex('saku-robustness-known-answer-1').slice(0, 8)).toBe('6cfa7e5b');
    expect(sha256Hex('saku-robustness-known-answer-2').slice(0, 8)).toBe('565d55ca');
    expect(sha256Hex('saku-robustness-validation-1').slice(0, 8)).toBe('6b083552');
  });
  it('a version seed hashes "<hash>:<name>"; the goal projection is named goalProjection', () => {
    const hash = sha256Hex('a made-up version');
    expect(versionSeed(hash, 'P')).toBe(seedFromText(`${hash}:P`));
    expect(GOAL_PROJECTION_SEED_NAME).toBe('goalProjection');
    expect(goalProjectionSeed(hash)).toBe(seedFromText(`${hash}:goalProjection`));
    expect(versionSeed(hash, 'P')).not.toBe(versionSeed(hash, 'S'));
  });
  it('refuses a hash that is not as stored, and an empty name', () => {
    const hash = sha256Hex('x');
    expect(() => versionSeed(hash.toUpperCase(), 'P')).toThrow();
    expect(() => versionSeed(hash.slice(1), 'P')).toThrow();
    expect(() => versionSeed(`${hash}0`, 'P')).toThrow();
    expect(() => versionSeed(hash, '')).toThrow();
  });
  it('a draft uses the SHA-256 of its canonical JSON: key order does not matter', () => {
    const a = { name: 'demo', rules: [1, 2.5, 'x'], nested: { b: true, a: null } };
    const b = { nested: { a: null, b: true }, rules: [1, 2.5, 'x'], name: 'demo' };
    expect(draftHash(a)).toBe(sha256Hex(canonicalJson(a)));
    expect(draftHash(a)).toBe(draftHash(b));
    expect(draftHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(goalProjectionSeed(draftHash(a))).toBe(seedFromText(`${draftHash(a)}:goalProjection`));
  });
});
