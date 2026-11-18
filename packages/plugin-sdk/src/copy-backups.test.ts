import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { toKeep } from '@saku/db/backup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Absolute path of a tool on the real PATH (undefined when absent).
function which(tool: string): string | undefined {
  for (const d of (process.env.PATH ?? '').split(':')) {
    const f = join(d, tool);
    if (d && existsSync(f)) return f;
  }
  return undefined;
}
const bashPath = which('bash') ?? 'bash';

const SCRIPT = join(import.meta.dirname, '../../../ops/copy-backups.sh');

// Fake ssh: ignores options and host, runs the command inside the fake server's home.
const FAKE_SSH = `#!/usr/bin/env bash
if [ -e "$FAKE_DIR/ssh-fails" ]; then exit 255; fi
if [ -e "$FAKE_DIR/ssh-garbage" ]; then echo "not a listing"; exit 0; fi
for last; do :; done
cd "$FAKE_DIR/server" || exit 255
# ssh-cut: the listing loses its last line (the end marker), as a cut-off connection would.
if [ -e "$FAKE_DIR/ssh-cut" ]; then bash -c "$last" | sed '$d'; exit 0; fi
bash -c "$last"
`;

// Fake rsync: copies the server's saku-*.db.gz files to the destination (keeping mtimes and
// skipping identical ones, like rsync -a), skipping empty files when --min-size=1 is given and
// removing destination files the server lacks when --delete is given. rsync-fails: exits 23
// before copying anything.
const FAKE_RSYNC = `#!/usr/bin/env bash
echo "$*" >>"$FAKE_DIR/rsync-calls"
if [ -e "$FAKE_DIR/rsync-fails" ]; then echo "rsync error: some files could not be transferred" >&2; exit 23; fi
del=0; inc=0; exc=0; min=0
for a in "$@"; do
  [ "$a" = "--delete" ] && del=1
  [ "$a" = "--include=saku-*.db.gz" ] && inc=1
  [ "$a" = "--exclude=*" ] && exc=1
  [ "$a" = "--min-size=1" ] && min=1
done
[ $inc = 1 ] && [ $exc = 1 ] || exit 2
args=("$@"); src="\${args[$# - 2]}"; dst="\${args[$# - 1]}"
srcdir="$FAKE_DIR/server/\${src#*:}"
for f in "$srcdir"/saku-*.db.gz; do
  [ -e "$f" ] || continue
  [ $min = 1 ] && [ ! -s "$f" ] && continue
  b="$(basename "$f")"
  if [ -e "$dst$b" ] && cmp -s "$f" "$dst$b" && [ "$(stat -c %Y "$f")" = "$(stat -c %Y "$dst$b")" ]; then continue; fi
  cp -p "$f" "$dst$b"
done
if [ $del = 1 ]; then
  for f in "$dst"saku-*.db.gz; do
    [ -e "$f" ] || continue
    [ -e "$srcdir/$(basename "$f")" ] || rm -f "$f"
  done
fi
`;

// Fake sqlite3: "ok" unless the file says BAD.
const FAKE_SQLITE = `#!/usr/bin/env bash
if grep -q BAD "$1"; then echo "malformed"; else echo ok; fi
`;

// Fake date: FAKE_TODAY answers \`date +%F\` (the script's "today"); everything else is the real date.
const FAKE_DATE = `#!/usr/bin/env bash
if [ -n "\${FAKE_TODAY:-}" ] && [ "$*" = "+%F" ]; then echo "$FAKE_TODAY"; exit 0; fi
exec "$REAL_DATE" "$@"
`;

// Fake powershell.exe: records its arguments (the script is the last one).
const FAKE_POWERSHELL = `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$FAKE_DIR/powershell-args"
`;

let dir: string;
let home: string;
let server: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'saku-copy-')));
  home = join(dir, 'home');
  server = join(dir, 'server', 'backups');
  mkdirSync(home);
  mkdirSync(server, { recursive: true });
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of [
    ['ssh', FAKE_SSH],
    ['rsync', FAKE_RSYNC],
    ['sqlite3', FAKE_SQLITE],
    ['powershell.exe', FAKE_POWERSHELL],
    ['date', FAKE_DATE],
  ] as const) {
    writeFileSync(join(dir, 'bin', name), body);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function serverBackup(name: string, content = 'db ' + name) {
  writeFileSync(join(server, name), gzipSync(content));
}

const nameOf = (day: string) => `saku-${day}.db.gz`;

// `n` consecutive dates from `start` (YYYY-MM-DD, calendar arithmetic in UTC).
function days(start: string, n: number): string[] {
  const t = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) =>
    new Date(t + i * 86_400_000).toISOString().slice(0, 10),
  );
}

// Writes PC copies (a valid gzip, older than any server file so the analysis step ignores them).
function pcBackups(list: string[], folder = defaultCopies()) {
  mkdirSync(folder, { recursive: true });
  for (const d of list) {
    const f = join(folder, nameOf(d));
    writeFileSync(f, gzipSync('pc ' + d));
    utimesSync(f, new Date('2000-01-01'), new Date('2000-01-01'));
  }
}

const held = (folder = defaultCopies()) => readdirSync(folder).sort();

function run(args: string[], extra: Record<string, string> = {}, path?: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: path ?? `${join(dir, 'bin')}:${process.env.PATH}`,
    HOME: home,
    FAKE_DIR: dir,
    SAKU_REMOTE_BACKUP_DIR: 'backups',
    REAL_DATE: which('date') ?? 'date',
    FAKE_TODAY: '2026-01-03',
    ...extra,
  };
  for (const k of [
    'CI',
    'VERCEL',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'SAKU_DATA_DIR',
    'SAKU_STATE_DIR',
    'SAKU_COPY_DIR',
    'SAKU_ANALYSIS_DB',
    'SAKU_REMOTE_BACKUP_DIR_UNSET',
    'WSL_DISTRO_NAME',
  ]) {
    if (!(k in extra)) delete env[k];
  }
  return spawnSync(bashPath, [SCRIPT, ...args], { encoding: 'utf8', env, cwd: dir });
}

const defaultCopies = () => join(home, 'backups', 'saku');
const analysis = () => join(home, '.local', 'share', 'saku', 'analysis', 'saku.db');
const log = () => readFileSync(join(home, '.local', 'state', 'saku', 'copy-backups.log'), 'utf8');

describe('copy and prune', () => {
  it('never passes --delete, and keeps a PC-only file the retention rule keeps', () => {
    pcBackups(['2020-01-01']);
    for (const d of ['01', '02', '03']) serverBackup(`saku-2026-01-${d}.db.gz`);
    serverBackup('other-2026-01-04.db.gz');
    expect(run(['srv']).status).toBe(0);
    expect(held()).toEqual([
      'saku-2020-01-01.db.gz',
      'saku-2026-01-01.db.gz',
      'saku-2026-01-02.db.gz',
      'saku-2026-01-03.db.gz',
    ]);
    expect(readFileSync(join(dir, 'rsync-calls'), 'utf8')).not.toContain('--delete');
    expect(log()).toContain('4 backup(s) here, newest saku-2026-01-03.db.gz');
    expect(log()).not.toContain('deleted');
  });

  it('deletes what the rule drops, logs each name, never a file the server holds', () => {
    // PC: one date per month for 2021-01..2022-12, 30 daily dates from 2023-06-01, and 2020-04-01.
    // Server: 2020-05-10 (the rule over the union drops it: not among the 30 newest, its month is
    // not among the 12 newest months) and 2023-06-30 (newest).
    const monthly = Array.from({ length: 24 }, (_, i) => {
      const y = 2021 + Math.floor(i / 12);
      return `${y}-${String((i % 12) + 1).padStart(2, '0')}-15`;
    });
    pcBackups(['2020-04-01', ...monthly, ...days('2023-06-01', 29)]);
    serverBackup(nameOf('2020-05-10'));
    serverBackup(nameOf('2023-06-30'));
    const union = ['2020-04-01', '2020-05-10', ...monthly, ...days('2023-06-01', 30)];
    const keep = toKeep(union);
    expect(keep.has('2020-05-10')).toBe(false); // the fixture does exercise the server guard
    const r = run(['srv'], { FAKE_TODAY: '2023-06-30' });
    expect(r.status).toBe(0);
    const expected = [...keep, '2020-05-10'].map(nameOf).sort();
    expect(held()).toEqual(expected);
    const dropped = union.filter((d) => !keep.has(d) && d !== '2020-05-10');
    expect(dropped.length).toBeGreaterThan(5);
    for (const d of dropped) {
      expect(log()).toContain(
        `deleted ${nameOf(d)} (not kept by the retention rule, not on the server)`,
      );
    }
    expect(log()).not.toContain('deleted saku-2020-05-10');
  });

  it('after a disk loss (server holds 2 new backups) keeps the history the rule keeps', () => {
    const old = days('2025-01-01', 40);
    pcBackups(old);
    serverBackup(nameOf('2026-01-02'));
    serverBackup(nameOf('2026-01-03'));
    expect(run(['srv']).status).toBe(0);
    const keep = toKeep([...old, '2026-01-02', '2026-01-03']);
    for (const d of keep) expect(existsSync(join(defaultCopies(), nameOf(d)))).toBe(true);
    expect(held()).toEqual([...keep].map(nameOf).sort());
    expect(held()).toContain('saku-2025-01-01.db.gz'); // first of its month
    expect(held().length).toBe(31); // 30 newest + 2025-01-01
    expect(readFileSync(analysis(), 'utf8')).toBe('db saku-2026-01-03.db.gz');
  });

  it('copies only non-empty server files: an empty one never replaces a good PC copy', () => {
    pcBackups(['2026-01-01']);
    const pc = join(defaultCopies(), nameOf('2026-01-01'));
    const before = readFileSync(pc);
    writeFileSync(join(server, nameOf('2026-01-01')), ''); // same date as the PC's good copy
    writeFileSync(join(server, nameOf('2026-01-02')), ''); // no PC counterpart
    serverBackup(nameOf('2026-01-03'));
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(join(dir, 'rsync-calls'), 'utf8')).toContain('--min-size=1');
    expect(readFileSync(pc)).toEqual(before);
    expect(held()).toEqual([nameOf('2026-01-01'), nameOf('2026-01-03')]);
  });

  // The PC holds every date of the set but the newest, which only the server holds; afterwards the
  // PC must hold exactly toKeep(set) of packages/db/src/backup.ts.
  function parity(set: string[]) {
    const sorted = [...new Set(set)].sort();
    const newest = sorted[sorted.length - 1]!;
    rmSync(defaultCopies(), { recursive: true, force: true });
    rmSync(server, { recursive: true, force: true });
    mkdirSync(server, { recursive: true });
    mkdirSync(defaultCopies(), { recursive: true });
    pcBackups(sorted.slice(0, -1));
    serverBackup(nameOf(newest));
    const r = run(['srv'], { FAKE_TODAY: newest });
    expect(r.status).toBe(0);
    expect(held()).toEqual([...toKeep(sorted)].map(nameOf).sort());
  }

  it('keeps exactly what toKeep keeps (more than 30 dates, more than 12 months, gaps)', () => {
    parity(days('2024-12-10', 45)); // over 30, crossing a month and a year
    parity(days('2023-01-01', 450)); // over 12 months of daily backups
    // Gaps: a fixed pseudo-random subset of four years (months whose first backup is late, empty months).
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    parity(days('2021-01-01', 1461).filter(() => rand() < 0.08));
    parity(days('2022-02-03', 2).concat(days('2022-09-20', 31))); // a long gap
  });

  it('keeps exactly what toKeep keeps (a single month, a single date)', () => {
    parity(days('2025-07-01', 31).filter((_, i) => i % 3 === 1));
    parity(['2025-07-14']);
  });
});

describe('folder precedence', () => {
  it('argument beats SAKU_COPY_DIR beats the default under HOME', () => {
    serverBackup('saku-2026-01-01.db.gz');
    const viaEnv = join(dir, 'env-copies');
    const viaArg = join(dir, 'arg-copies');
    expect(run(['srv', viaArg], { SAKU_COPY_DIR: viaEnv }).status).toBe(0);
    expect(existsSync(join(viaArg, 'saku-2026-01-01.db.gz'))).toBe(true);
    expect(existsSync(viaEnv)).toBe(false);
    expect(run(['srv'], { SAKU_COPY_DIR: viaEnv }).status).toBe(0);
    expect(existsSync(join(viaEnv, 'saku-2026-01-01.db.gz'))).toBe(true);
    expect(existsSync(defaultCopies())).toBe(false);
    expect(run(['srv']).status).toBe(0);
    expect(existsSync(join(defaultCopies(), 'saku-2026-01-01.db.gz'))).toBe(true);
  });
});

describe('analysis copy', () => {
  it('is created, left alone when not newer, rewritten when newer', () => {
    serverBackup('saku-2026-01-01.db.gz', 'first');
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('first');

    writeFileSync(analysis(), 'marker');
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('marker');

    serverBackup('saku-2026-01-02.db.gz', 'second');
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('second');
    expect(existsSync(`${analysis()}.part`)).toBe(false);
  });

  it('carries the backup mtime: older than now but newer than the copy refreshes', () => {
    serverBackup('saku-2026-01-01.db.gz', 'first');
    utimesSync(
      join(server, 'saku-2026-01-01.db.gz'),
      new Date('2020-01-01'),
      new Date('2020-01-01'),
    );
    expect(run(['srv']).status).toBe(0);
    expect(statSync(analysis()).mtime.toISOString()).toBe('2020-01-01T00:00:00.000Z');

    serverBackup('saku-2026-01-02.db.gz', 'second');
    utimesSync(
      join(server, 'saku-2026-01-02.db.gz'),
      new Date('2021-01-01'),
      new Date('2021-01-01'),
    );
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('second');
    expect(statSync(analysis()).mtime.toISOString()).toBe('2021-01-01T00:00:00.000Z');

    // Unchanged: left alone.
    writeFileSync(analysis(), 'marker');
    utimesSync(analysis(), new Date('2021-01-01'), new Date('2021-01-01'));
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('marker');
  });

  it('refreshes when the same backup is rewritten with a later mtime', () => {
    const f = join(server, 'saku-2026-01-01.db.gz');
    serverBackup('saku-2026-01-01.db.gz', 'v1');
    utimesSync(f, new Date('2020-01-01'), new Date('2020-01-01'));
    expect(run(['srv']).status).toBe(0);
    serverBackup('saku-2026-01-01.db.gz', 'v2');
    utimesSync(f, new Date('2020-06-01'), new Date('2020-06-01'));
    expect(run(['srv']).status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('v2');
  });

  it('removes a leftover -wal and -shm of the old copy', () => {
    serverBackup('saku-2026-01-01.db.gz', 'first');
    expect(run(['srv']).status).toBe(0);
    writeFileSync(`${analysis()}-wal`, 'w');
    writeFileSync(`${analysis()}-shm`, 's');
    serverBackup('saku-2026-01-02.db.gz', 'second');
    utimesSync(
      join(server, 'saku-2026-01-02.db.gz'),
      new Date('2099-01-01'),
      new Date('2099-01-01'),
    );
    expect(run(['srv']).status).toBe(0);
    expect(existsSync(`${analysis()}-wal`)).toBe(false);
    expect(existsSync(`${analysis()}-shm`)).toBe(false);
  });

  it('honors SAKU_ANALYSIS_DB and SAKU_DATA_DIR (replaces the saku folder)', () => {
    serverBackup('saku-2026-01-01.db.gz', 'x');
    const a = join(dir, 'custom', 'a.db');
    expect(run(['srv'], { SAKU_ANALYSIS_DB: a }).status).toBe(0);
    expect(readFileSync(a, 'utf8')).toBe('x');
    const data = join(dir, 'data');
    expect(run(['srv'], { SAKU_DATA_DIR: data }).status).toBe(0);
    expect(readFileSync(join(data, 'analysis', 'saku.db'), 'utf8')).toBe('x');
  });

  it('keeps the old copy when the newest backup is not a valid gzip', () => {
    serverBackup('saku-2026-01-01.db.gz', 'good');
    expect(run(['srv']).status).toBe(0);
    writeFileSync(join(server, 'saku-2026-01-02.db.gz'), 'not gzip at all');
    const r = run(['srv']);
    expect(r.status).not.toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('good');
    expect(existsSync(`${analysis()}.part`)).toBe(false);
    expect(log()).toContain('could not unpack saku-2026-01-02.db.gz');
  });

  it('keeps the old copy when the integrity check fails', () => {
    serverBackup('saku-2026-01-01.db.gz', 'good');
    expect(run(['srv']).status).toBe(0);
    serverBackup('saku-2026-01-02.db.gz', 'BAD');
    expect(run(['srv']).status).not.toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('good');
    expect(existsSync(`${analysis()}.part`)).toBe(false);
    expect(log()).toContain('integrity check failed for saku-2026-01-02.db.gz');
  });

  it('skips the integrity check, with a log line, when sqlite3 is missing', () => {
    // A PATH with only the fake bin dir (no sqlite3) plus links to the tools the script needs.
    const only = join(dir, 'only-bin');
    mkdirSync(only);
    for (const t of readdirSync(join(dir, 'bin'))) {
      if (t !== 'sqlite3') symlinkSync(join(dir, 'bin', t), join(only, t));
    }
    for (const t of [
      'env',
      'bash',
      'awk',
      'gunzip',
      'gzip',
      'mkdir',
      'ls',
      'sort',
      'tail',
      'wc',
      'basename',
      'dirname',
      'rm',
      'mv',
      'touch',
      'cat',
      'cmp',
      'cp',
      'stat',
      'find',
      'realpath',
      'sed',
    ]) {
      const f = which(t);
      if (f) symlinkSync(f, join(only, t));
    }
    rmSync(join(dir, 'bin', 'sqlite3'));
    serverBackup('saku-2026-01-01.db.gz', 'BAD');
    expect(run(['srv'], {}, only).status).toBe(0);
    expect(log()).toContain('integrity check skipped');
    expect(readFileSync(analysis(), 'utf8')).toBe('BAD');
  });
});

describe('failures and refusals', () => {
  // 35 PC dates (2025-01-01..02-04): the rule keeps the newest 30 and 2025-01-01, so a run that
  // went on would delete 2025-01-02..05.
  const prunable = () => pcBackups(days('2025-01-01', 35));

  it('aborts without copying or deleting when ssh fails', () => {
    prunable();
    serverBackup('saku-2026-01-01.db.gz');
    writeFileSync(join(dir, 'ssh-fails'), '');
    expect(run(['srv']).status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(existsSync(analysis())).toBe(false);
    expect(held().length).toBe(35);
    expect(log()).toContain("could not list the server's backups");
  });

  it('aborts without copying or deleting when the listing is malformed', () => {
    prunable();
    serverBackup('saku-2026-01-01.db.gz');
    writeFileSync(join(dir, 'ssh-garbage'), '');
    expect(run(['srv']).status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(held().length).toBe(35);
    expect(log()).toContain("listing is malformed ('not a listing')");
  });

  it('aborts without copying or deleting when the listing is cut off (no end marker)', () => {
    prunable();
    for (const d of ['01', '02', '03']) serverBackup(`saku-2026-01-${d}.db.gz`);
    writeFileSync(join(dir, 'ssh-cut'), '');
    expect(run(['srv']).status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(held().length).toBe(35);
    expect(log()).toContain(
      "the server's backup listing is cut off (no end marker): nothing copied or deleted",
    );
  });

  it('aborts when the remote folder does not exist', () => {
    prunable();
    rmSync(server, { recursive: true });
    expect(run(['srv']).status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(held().length).toBe(35);
  });

  it('refuses to run when CI or VERCEL is set', () => {
    for (const k of ['CI', 'VERCEL']) {
      const r = run(['srv'], { [k]: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('refuses to run');
    }
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
  });

  it('rejects a remote folder with whitespace or shell metacharacters before any ssh', () => {
    serverBackup('saku-2026-01-01.db.gz');
    for (const bad of ['a b', 'a;rm', '$(x)', "a'b", 'a*']) {
      const r = run(['srv'], { SAKU_REMOTE_BACKUP_DIR: bad });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('SAKU_REMOTE_BACKUP_DIR');
    }
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
  });

  it('fails without copying or deleting when the server holds no non-empty dated backup', () => {
    prunable();
    for (const d of ['01', '02', '03']) writeFileSync(join(server, `saku-2026-01-${d}.db.gz`), '');
    serverBackup('saku-latest.db.gz'); // not dated: not a backup of the rule
    mkdirSync(join(analysis(), '..'), { recursive: true });
    writeFileSync(analysis(), 'marker');
    expect(run(['srv']).status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(held().length).toBe(35);
    expect(readFileSync(analysis(), 'utf8')).toBe('marker');
    expect(log()).toContain('the server holds no backup');
  });

  it('copies and prunes, then fails, when the newest server backup is over 5 days old', () => {
    prunable();
    serverBackup(nameOf('2025-02-04'));
    const r = run(['srv'], { FAKE_TODAY: '2025-02-10' }); // 6 days
    expect(r.status).toBe(1);
    expect(held()).toContain(nameOf('2025-02-04'));
    expect(held()).not.toContain(nameOf('2025-01-02')); // pruned as usual
    expect(log()).toContain('deleted saku-2025-01-02.db.gz');
    expect(readFileSync(analysis(), 'utf8')).toBe('db saku-2025-02-04.db.gz');
    expect(log()).toContain("the server's newest backup is 2025-02-04, more than 5 days old");
    expect(run(['srv'], { FAKE_TODAY: '2025-02-09' }).status).toBe(0); // 5 days
  });

  it('accepts a newest backup exactly 5 days old, across a month end', () => {
    serverBackup(nameOf('2024-02-26'));
    serverBackup(nameOf('2024-02-20'));
    expect(run(['srv'], { FAKE_TODAY: '2024-03-02' }).status).toBe(0); // leap year: 5 days
    expect(run(['srv'], { FAKE_TODAY: '2024-03-03' }).status).toBe(1);
    expect(log()).toContain("the server's newest backup is 2024-02-26, more than 5 days old");
    expect(log().match(/more than 5 days old/g)?.length).toBe(1);
  });

  const future = (name: string, where: string) =>
    `${name} (${where}) is dated after tomorrow (2025-02-05): not used, not deleted; delete it on the server and here once the server's clock is right`;

  it('accepts a backup dated tomorrow; leaves dates after it out of the rule, keeps them, fails', () => {
    serverBackup(nameOf('2025-02-05'));
    expect(run(['srv'], { FAKE_TODAY: '2025-02-04' }).status).toBe(0); // tomorrow: time zones
    expect(log()).not.toContain('dated after tomorrow');
    rmSync(join(home, '.local'), { recursive: true, force: true });
    prunable();
    pcBackups(['2025-03-01']); // PC only, from an earlier wrong clock
    serverBackup(nameOf('2025-02-06')); // 2 days ahead
    const r = run(['srv'], { FAKE_TODAY: '2025-02-04' });
    expect(r.status).toBe(1);
    // Kept: exactly the rule over the valid dates (the future ones displace nothing), plus both
    // future files.
    const valid = days('2025-01-01', 36); // PC 2025-01-01..02-04, server 02-05
    const keep = toKeep(valid);
    expect(keep.has('2025-01-07')).toBe(true); // displaced if the future dates counted
    expect(held()).toEqual([...keep, '2025-02-06', '2025-03-01'].map(nameOf).sort());
    expect(log()).toContain('deleted saku-2025-01-02.db.gz');
    expect(readFileSync(analysis(), 'utf8')).toBe('db saku-2025-02-05.db.gz');
    expect(log()).toContain(future(nameOf('2025-02-06'), 'on both'));
    expect(log()).toContain(future(nameOf('2025-03-01'), 'here'));
    expect(log()).toContain('newest saku-2025-02-05.db.gz');
    expect(log()).not.toContain('more than 5 days old');
  });

  it('treats a server holding only future-dated backups as holding none', () => {
    prunable();
    serverBackup(nameOf('2025-02-07'));
    serverBackup(nameOf('2025-02-08'));
    mkdirSync(join(analysis(), '..'), { recursive: true });
    writeFileSync(analysis(), 'marker');
    const r = run(['srv'], { FAKE_TODAY: '2025-02-04' });
    expect(r.status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(false);
    expect(held()).toEqual(days('2025-01-01', 35).map(nameOf));
    expect(readFileSync(analysis(), 'utf8')).toBe('marker');
    expect(log()).toContain(
      'the server holds no backup dated on or before 2025-02-05: nothing copied or deleted',
    );
    expect(log()).toContain(future(nameOf('2025-02-07'), 'on the server'));
    expect(log()).toContain(future(nameOf('2025-02-08'), 'on the server'));
    expect(log()).not.toContain('deleted saku-');
  });

  it('still fails for a future file left only here, and the analysis copy follows valid dates', () => {
    // The server's clock was fixed and its future file deleted; the PC still holds its copy.
    pcBackups(['2025-02-20']);
    utimesSync(
      join(defaultCopies(), nameOf('2025-02-20')),
      new Date('2099-01-01'),
      new Date('2099-01-01'),
    );
    serverBackup(nameOf('2025-02-04'));
    const r = run(['srv'], { FAKE_TODAY: '2025-02-04' });
    expect(r.status).toBe(1);
    expect(held()).toEqual([nameOf('2025-02-04'), nameOf('2025-02-20')]);
    expect(readFileSync(analysis(), 'utf8')).toBe('db saku-2025-02-04.db.gz');
    expect(log()).toContain(future(nameOf('2025-02-20'), 'here'));
  });

  it('uses only dated names for the analysis copy and never deletes an undated one', () => {
    mkdirSync(defaultCopies(), { recursive: true });
    writeFileSync(join(defaultCopies(), 'saku-latest.db.gz'), gzipSync('pc latest'));
    serverBackup('saku-latest.db.gz', 'server latest');
    serverBackup('saku-before-upgrade.db.gz', 'server before upgrade');
    pcBackups(days('2024-01-01', 40));
    serverBackup(nameOf('2025-02-03'), 'dated');
    const r = run(['srv'], { FAKE_TODAY: '2025-02-04' });
    expect(r.status).toBe(0);
    expect(readFileSync(analysis(), 'utf8')).toBe('dated');
    expect(held()).toContain('saku-latest.db.gz');
    expect(held()).toContain('saku-before-upgrade.db.gz');
    expect(log()).toContain('newest saku-2025-02-03.db.gz');
  });

  it('lists a symlinked remote folder (find gets the folder with a trailing slash)', () => {
    rmSync(server, { recursive: true });
    const real = join(dir, 'server', 'real-backups');
    mkdirSync(real);
    symlinkSync(real, server);
    serverBackup(nameOf('2026-01-02'));
    expect(run(['srv']).status).toBe(0);
    expect(held()).toEqual([nameOf('2026-01-02')]);
    expect(readFileSync(analysis(), 'utf8')).toBe('db saku-2026-01-02.db.gz');
  });

  it('fails without deleting or refreshing when copying fails', () => {
    prunable();
    serverBackup(nameOf('2025-02-05'));
    mkdirSync(join(analysis(), '..'), { recursive: true });
    writeFileSync(analysis(), 'marker');
    writeFileSync(join(dir, 'rsync-fails'), '');
    const r = run(['srv'], { FAKE_TODAY: '2025-02-05' });
    expect(r.status).toBe(1);
    expect(existsSync(join(dir, 'rsync-calls'))).toBe(true);
    expect(held()).toEqual(days('2025-01-01', 35).map(nameOf));
    expect(readFileSync(analysis(), 'utf8')).toBe('marker');
    expect(log()).toContain(
      'copying failed (rsync): nothing deleted, analysis copy left as it was',
    );
    expect(log()).not.toContain('deleted saku-');
  });

  it('uses the real local date when nothing fakes it', () => {
    const utc = (back: number) =>
      new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    serverBackup(nameOf(utc(10)));
    expect(run(['srv'], { FAKE_TODAY: '', TZ: 'UTC' }).status).toBe(1);
    serverBackup(nameOf(utc(0)));
    expect(run(['srv'], { FAKE_TODAY: '', TZ: 'UTC' }).status).toBe(0);
  });

  it('needs a host', () => {
    expect(run([]).status).not.toBe(0);
  });
});

describe('install', () => {
  const ps = () => readFileSync(join(dir, 'powershell-args'), 'utf8');

  it('registers the hidden task with the resolved folder and the schedule', () => {
    const r = run(['install', 'srv', 'rel/copies'], { WSL_DISTRO_NAME: 'TestDistro' });
    expect(r.status).toBe(0);
    const text = ps();
    expect(text).toContain("-TaskName 'saku-backup-copy'");
    expect(text).toContain("-Execute 'conhost.exe'");
    expect(text).toContain('--headless wsl.exe -d TestDistro -- bash -lc');
    expect(text).toContain(
      `${SCRIPT.replace('/packages/plugin-sdk/src/../../../', '/')} srv ${join(dir, 'rel/copies')}`,
    );
    expect(text).toContain("$logon.Delay = 'PT10M'");
    expect(text).toContain('-Once -At 00:30 -RepetitionInterval (New-TimeSpan -Hours 6)');
    for (const flag of [
      '-StartWhenAvailable',
      '-RunOnlyIfNetworkAvailable',
      '-AllowStartIfOnBatteries',
      '-DontStopIfGoingOnBatteries',
      '-ExecutionTimeLimit (New-TimeSpan -Minutes 30)',
      '-MultipleInstances IgnoreNew',
      '-LogonType Interactive -RunLevel Limited',
    ]) {
      expect(text).toContain(flag);
    }
  });

  it('refuses outside WSL and unsafe characters', () => {
    const noDistro = run(['install', 'srv']);
    expect(noDistro.status).not.toBe(0);
    const space = run(['install', 'srv', 'a folder'], { WSL_DISTRO_NAME: 'TestDistro' });
    expect(space.status).toBe(1);
    expect(space.stderr).toContain('refuses');
    expect(run(['install', 'a b', 'x'], { WSL_DISTRO_NAME: 'TestDistro' }).status).toBe(1);
    expect(run(['install', 'srv'], { WSL_DISTRO_NAME: "Test'Distro" }).status).toBe(1);
    expect(existsSync(join(dir, 'powershell-args'))).toBe(false);
  });
});
