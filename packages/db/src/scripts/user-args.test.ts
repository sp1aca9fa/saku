import { describe, expect, it } from 'vitest';
import { CREATE_USAGE, USAGE, parseUserArgs, upgradeHashesOutput } from './user-args';

describe('pnpm user arguments', () => {
  it('parses list and create', () => {
    expect(parseUserArgs(['list'])).toEqual({ command: 'list' });
    expect(parseUserArgs(['upgrade-hashes'])).toEqual({ command: 'upgrade-hashes' });
    expect(parseUserArgs(['create', 'Alex'])).toEqual({
      command: 'create',
      username: 'alex',
      isAdmin: false,
    });
    expect(parseUserArgs(['create', 'alex', '--admin'])).toEqual({
      command: 'create',
      username: 'alex',
      isAdmin: true,
    });
  });

  it('never takes an option as the username', () => {
    for (const name of ['--admin', '--help', '-h', '-alex', ' -alex', '-']) {
      expect(parseUserArgs(['create', name])).toEqual({ error: CREATE_USAGE });
      expect(parseUserArgs(['create', name, '--admin'])).toEqual({ error: CREATE_USAGE });
    }
    expect(parseUserArgs(['create', '--admin', 'alex'])).toEqual({ error: CREATE_USAGE });
  });

  it('refuses anything else it does not understand', () => {
    expect(parseUserArgs([])).toEqual({ error: USAGE });
    expect(parseUserArgs(['remove', 'alex'])).toEqual({ error: USAGE });
    expect(parseUserArgs(['list', 'extra'])).toEqual({ error: USAGE });
    expect(parseUserArgs(['upgrade-hashes', 'alex'])).toEqual({ error: USAGE });
    expect(parseUserArgs(['upgrade-hashes', '--dry-run'])).toEqual({ error: USAGE });
    expect(parseUserArgs(['create'])).toEqual({ error: CREATE_USAGE });
    expect(parseUserArgs(['create', 'alex', '-admin'])).toEqual({ error: CREATE_USAGE });
    expect(parseUserArgs(['create', 'alex', 'bob'])).toEqual({ error: CREATE_USAGE });
    expect(parseUserArgs(['create', 'ab'])).toEqual({ error: CREATE_USAGE });
    // Names with a dash inside stay allowed.
    expect(parseUserArgs(['create', 'a-b'])).toMatchObject({ username: 'a-b' });
  });
});

describe('pnpm user upgrade-hashes output', () => {
  const empty = { upgraded: [], changed: [], malformed: [], current: 0 };

  it('exits 0 and names each upgraded account', () => {
    expect(upgradeHashesOutput({ ...empty, upgraded: ['alex'], current: 1 })).toEqual({
      lines: [
        'Password hash of alex brought to the current cost.',
        '1 password hash already at the current cost.',
      ],
      errors: [],
      exitCode: 0,
    });
    expect(upgradeHashesOutput(empty).lines).toEqual([
      '0 password hashes already at the current cost.',
    ]);
  });

  it('asks for a rerun for each hash changed meanwhile', () => {
    const out = upgradeHashesOutput({ ...empty, changed: ['blair'] });
    expect(out.lines[0]).toContain('rerun to check blair');
    expect(out.exitCode).toBe(0);
  });

  it('exits 1 for a malformed hash and says no command resets it yet', () => {
    const out = upgradeHashesOutput({ ...empty, upgraded: ['alex'], malformed: ['casey'] });
    expect(out.exitCode).toBe(1);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toContain('casey');
    expect(out.errors[0]).toContain('the account needs a new password; no command does this yet');
    expect(out.lines[0]).toContain('alex');
  });
});
