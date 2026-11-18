export * from './password';
export * from './totp';
export * from './crypto';
export * from './backup-codes';

/**
 * Usernames: lowercase letters, digits, `.`, `_`, `-`; 3 to 32 characters; never starting with
 * `-`, so a name can never be read as a command-line option.
 */
export function normalizeUsername(input: string): string | null {
  const u = input.trim().toLowerCase();
  return /^[a-z0-9._][a-z0-9._-]{2,31}$/.test(u) ? u : null;
}
