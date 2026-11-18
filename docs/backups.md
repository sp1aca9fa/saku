# Backups

## What is backed up

The whole database (one SQLite file): market data, check results, runs, strategies, forward
records, users and their encrypted alert targets. Not backed up: `.env` (keep it and especially
`AUTH_SECRET` in a password manager; a restored database needs the same `AUTH_SECRET`) and the
logs.

## Where and when

- Each daily run writes `saku-<YYYY-MM-DD>.db.gz` (the date in the server's time zone) to
  `~/.local/share/saku/backups/`, after its steps. The weekly run also makes one before it
  refetches full history. `pnpm backup` makes one now.
- A consistent snapshot is taken (`VACUUM INTO`), checked with SQLite's integrity check, then
  compressed. The file appears whole or not at all; a copy that fails the check is not kept and
  the run fails.
- Kept: the newest 30 backups (one per date; dates with no backup, such as days the server was off, do not count), plus the first backup of each of the 12 newest months. Older ones are
  removed.
- Folders can be moved with `SAKU_DATA_DIR` or `SAKU_BACKUP_DIR` in `.env`. To move the backups:
  - stop the timers (`sudo ops/safe-shutdown.sh --no-poweroff`) and move the existing backups
    into the new folder;
  - set `SAKU_REMOTE_BACKUP_DIR` on the PC to the server's new backups folder (`SAKU_BACKUP_DIR`,
    else `backups` in `SAKU_DATA_DIR`; absolute, or relative to the ssh user's home), in a file a
    WSL login shell reads (`~/.profile`, or `~/.bash_profile` when it exists; the task runs
    `bash -lc`);
  - start the timers again.

  Without the variable, the copy keeps reading the old folder. An old folder left in place is
  copied as it stood, so the newest backup on the PC stops changing. A removed one makes every
  copy fail (an rsync error in the log). If new backups start in an empty folder without the old
  ones, the next copy after it holds 3 deletes the PC's earlier history (not built yet: see
  "Off-machine copy").

## Off-machine copy

A backup on the same machine does not survive losing the machine. `ops/copy-backups.sh` copies
the server's backups to the PC you read results on, over ssh (the ssh host must log in with a key, no password, and already be a known host: the script never prompts, not even to accept a new host key, so run `ssh <server>` once by hand in WSL first, since the task uses WSL's `~/.ssh/known_hosts`), and keeps an analysis copy there (the newest backup,
unpacked) for read-only tools.

```bash
ops/copy-backups.sh <server> [folder]            # copy now
ops/copy-backups.sh install <server> [folder]    # Windows, from WSL: register the scheduled task
```

- `install` registers (or replaces) the Windows task `saku-backup-copy`: it runs 10 minutes after
  logon and every 6 hours from 00:30 while you are signed in to Windows  (the task runs only in your session), catches up after sleep, and runs in a
  hidden console (`conhost --headless`, an option Microsoft does not document: if a window opens at each run, report it). The folder is made absolute and stored in the task.
- Folder for the copies: the argument, else `SAKU_COPY_DIR`, else `~/backups/saku`. It must never be this machine's own backups folder (`backups` in its data folder, or `SAKU_BACKUP_DIR`). There, the copy would delete local development backups the server lacks, and a local backup's pruning would delete server copies (not built yet: a folder given as the argument or in `SAKU_COPY_DIR` is not checked).
- Remote folder: `SAKU_REMOTE_BACKUP_DIR`, else `.local/share/saku/backups` (relative to the ssh
  user's home). Only `saku-*.db.gz` files are copied.
- The copy mirrors the server's pruning (`--delete`), but only when the server holds 3 or more
  non-empty backups. With fewer (a new or wiped disk) nothing is deleted here and the log says so. If the
  count itself fails (ssh error), the run stops without copying or deleting.
- After a lost or wiped server disk, rename the PC's copy folder (for example to
  `~/backups/saku-before-disk-loss`) before the server runs again, and restore from the renamed
  folder. A reinstalled server has a new host key, so the copy fails until you accept it: rename the folder before you do. Once the server holds 3 backups again, the next copy deletes on the PC every file the
  server lacks, which is the whole history from before the loss (not built yet: the copy keeps files by the server's retention rule instead of mirroring).
- Analysis copy: `SAKU_ANALYSIS_DB`, else `analysis/saku.db` in the data folder (`SAKU_DATA_DIR`, which replaces the `saku` folder as in the app, else `saku` under `$XDG_DATA_HOME` or `~/.local/share`). It is refreshed only when the
  newest local backup is newer. The backup is unpacked to a `.part` file, checked with SQLite's
  integrity check (if `sqlite3` is installed; otherwise the log says the check was skipped), then
  moved into place. If that fails, the old copy stays and the run exits with an error.
- The script refuses to run when `CI` or `VERCEL` is set.
- Log: `copy-backups.log` in the state folder (`SAKU_STATE_DIR`, which replaces the `saku` folder, else `saku` under `$XDG_STATE_HOME` or `~/.local/state`), one dated header per run, the number of local backups and the
  newest name. Check now and then that the newest name is recent:
  `tail -n 20 ~/.local/state/saku/copy-backups.log`.

## Restore

Restoring only ever writes a new database file; it never overwrites an existing one.

Restore the newest backup that passes the integrity check. An older one loses every forward entry
recorded after it. The next runs then record those days again from data known later, which is not
what was signaled (not built yet: a daily run records no day before its window, the latest final
session and the 10 before it; today it records such a day as a red safe-state day unless its bars
were fetched again first, so a gap over 10 sessions takes `pnpm bootstrap` before the daily run).
`pnpm strategy verify` still passes today, because the restored copy holds its own chain and
anchors (once its anchor-time check is built, it reports the days recorded again as not
timestamped in time).

```bash
# Stop every Saku timer (daily, weekly, monthly, update) and wait for a running job; nothing is powered off.
sudo ops/safe-shutdown.sh --no-poweroff
# Copy the backups folder aside (the next run replaces the backup file of its date; SAKU_BACKUP_DIR or SAKU_DATA_DIR/backups when set):
cp -a ~/.local/share/saku/backups ~/saku-backups-before-restore
# Move the broken database aside (see below), then:
pnpm restore ~/saku-backups-before-restore/saku-2026-01-15.db.gz
```

`pnpm restore <file>` writes to the configured database (`DATABASE_URL`, else `saku.db` in the
data folder), which must not exist: move the broken one aside first, together with any `-wal`,
`-shm` or `-journal` file beside it (never delete them before the restored copy works).
Give `pnpm restore` absolute paths (not built yet: today a relative path is read from `packages/db`). `pnpm restore <file> <target>` writes to another path instead; the commands below read the
configured database, so point `DATABASE_URL` at that path before running them. The restored file
is checked with SQLite's integrity check. Then:

```bash
pnpm db:migrate        # brings an older backup up to the current schema
pnpm health            # the last graded days are there
pnpm strategy verify   # every chain and anchor
pnpm bootstrap         # only when the backup is more than 10 sessions old: refetches the gap
pnpm daily --force     # refetches the window and redoes the latest day now (its stamp lives outside the database)
# then the timer start command that ops/safe-shutdown.sh --no-poweroff printed
```

Do not run `pnpm daily --force` in the hour before an open re-check's deadline (`docs/running.md`,
"Red re-check runs"): it would be that re-check's last check.

The daily backup is taken before its run is marked finished, so a restored copy shows that run as
unfinished. The keep-alive is held back and `pnpm spike` counts no complete run for that day until
`pnpm daily --force` reruns it (not built yet: the next run marks such a row interrupted).
Forward records are append-only and hash-chained: `pnpm strategy verify` recomputes every chain
after a restore.
