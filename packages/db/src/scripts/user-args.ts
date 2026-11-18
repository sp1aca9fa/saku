// The arguments and output of `pnpm user` (scripts/user.ts), without side effects so they can be
// tested. Anything not understood is refused with a message, never ignored: an option is never
// taken as a username (`pnpm user create --admin` would otherwise make an account named
// `--admin`; `normalizeUsername` refuses a name starting with `-`).
import { normalizeUsername } from '@saku/auth';
import type { HashUpgradeReport } from '../users';

export const USAGE =
  'Usage: pnpm user list | pnpm user create <username> [--admin] | pnpm user upgrade-hashes';
export const CREATE_USAGE =
  'Usage: pnpm user create <username> [--admin] (3-32 of a-z 0-9 . _ -, not starting with -)';

export type UserArgs =
  | { command: 'list' }
  | { command: 'upgrade-hashes' }
  | { command: 'create'; username: string; isAdmin: boolean };

/** The parsed arguments, or the message to refuse them with. */
export function parseUserArgs(argv: string[]): UserArgs | { error: string } {
  const [command, ...args] = argv;
  if (command === 'list' || command === 'upgrade-hashes')
    return args.length === 0 ? { command } : { error: USAGE };
  if (command !== 'create') return { error: USAGE };
  const [name, ...rest] = args;
  if (rest.some((a) => a !== '--admin')) return { error: CREATE_USAGE };
  const username = normalizeUsername(name ?? '');
  if (!username) return { error: CREATE_USAGE };
  return { command, username, isAdmin: rest.length > 0 };
}

/** What `pnpm user upgrade-hashes` prints, and its exit code: 1 when any stored hash is malformed. */
export function upgradeHashesOutput(report: HashUpgradeReport): {
  lines: string[];
  errors: string[];
  exitCode: 0 | 1;
} {
  const lines = [
    ...report.upgraded.map((u) => `Password hash of ${u} brought to the current cost.`),
    ...report.changed.map(
      (u) =>
        `The password hash of ${u} changed while this ran and was not checked; rerun to check ${u}.`,
    ),
    `${report.current} password hash${report.current === 1 ? '' : 'es'} already at the current cost.`,
  ];
  const errors = report.malformed.map(
    (u) =>
      `Error: the stored password hash of ${u} is not a valid hash and was left as it is; the account needs a new password; no command does this yet.`,
  );
  return { lines, errors, exitCode: errors.length > 0 ? 1 : 0 };
}
