// Reference seeds: the contract's check values (docs/analytics.md "Seeding", robustness score D7).
import { describe, expect, it } from 'vitest';
import {
  refCanonicalJson,
  refDraftHash,
  refGoalProjectionSeed,
  refSeedOfText,
  refSha256Hex,
  refVersionSeed,
} from './seed';

describe('reference seeds', () => {
  it('the contract check values', () => {
    expect(refSha256Hex('abc').slice(0, 8)).toBe('ba7816bf');
    expect(refSeedOfText('abc')).toBe(3128432319);
    expect(refSeedOfText('saku-robustness-known-answer-1')).toBe(1828355675);
    expect(refSeedOfText('saku-robustness-known-answer-2')).toBe(1448957386);
    expect(refSeedOfText('saku-robustness-validation-1')).toBe(1795700050);
  });
  it('"<hash>:<name>", the goal projection named goalProjection; a hash not as stored throws', () => {
    const hash = refSha256Hex('a made-up version');
    expect(refGoalProjectionSeed(hash)).toBe(refSeedOfText(`${hash}:goalProjection`));
    expect(() => refVersionSeed(hash.toUpperCase(), 'P')).toThrow();
    expect(() => refVersionSeed(hash, '')).toThrow();
  });
  it('canonical JSON: sorted names by UTF-16 units, ECMAScript numbers, no whitespace', () => {
    // RFC 8785 section 3.2.3: "€" (U+20AC) sorts before "😀" (U+1F600 as
    // surrogates) by code units, though after it by code points.
    expect(refCanonicalJson({ b: [1e21, 0.1, -0], a: 'x', '😀': 1, '€': 2 })).toBe(
      '{"a":"x","b":[1e+21,0.1,0],"€":2,"😀":1}',
    );
    expect(() => refCanonicalJson({ a: Number.NaN })).toThrow();
    expect(() => refCanonicalJson('\ud800')).toThrow();
    expect(refDraftHash({ b: 1, a: 2 })).toBe(refSha256Hex('{"a":2,"b":1}'));
  });
});
