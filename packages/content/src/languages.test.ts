import { describe, expect, it } from 'vitest';
import { languageReport } from './languages';

describe('languageReport', () => {
  it('passes for the files as they are', () => {
    expect(languageReport().failed).toBe(false);
  });

  it('lists missing keys and fails when an install language misses one', () => {
    const r = languageReport(['en', 'ja', 'pt'], (c) => (c === 'ja' ? ['a.b'] : []));
    expect(r.failed).toBe(true);
    expect(r.lines).toContain('  a.b');
    expect(r.lines[1]).toContain('ja');
  });

  it('does not fail when only a non-install language misses a text', () => {
    const r = languageReport(['en', 'ja', 'pt'], (c) => (c === 'pt' ? ['x'] : []));
    expect(r.failed).toBe(false);
    expect(r.lines).toContain('  x');
  });
});
