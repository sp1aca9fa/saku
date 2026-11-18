import { describe, expect, it } from 'vitest';
import { parseMeasureArgs } from './measure-args';

describe('parseMeasureArgs', () => {
  it('reads opens', () => {
    expect(parseMeasureArgs(['opens'])).toEqual({ what: 'opens' });
  });

  it('refuses nothing, an unknown measurement and extra arguments', () => {
    const error = (args: string[]) => {
      const r = parseMeasureArgs(args);
      return 'error' in r ? r.error : undefined;
    };
    expect(error([])).toMatch(/^Usage: pnpm measure opens/);
    expect(error(['closes'])).toMatch(/Unknown measurement closes/);
    expect(error(['opens', '--from', '2026-01-05'])).toMatch(/Unknown argument --from/);
  });
});
