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
- Kept: the newest 30 backups (one per date; dates with no backup, such as days the server was off, do not count), plus the first backup of each of the 12 newest months (months with no backup do not count either). Older ones are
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
  copied as it stood, so the newest backup on the PC stops changing, and once that backup is more
  than 5 days before today's date on the PC, every copy fails with "more than 5 days old" in the
  log. A removed one makes every copy fail (the log says
  the server's backups could not be listed). If new backups start in an empty folder without the
  old ones, the PC keeps its earlier history wherever the retention rule keeps it (see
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
- Folder for the copies: the argument, else `SAKU_COPY_DIR`, else `~/backups/saku`. It must never be this machine's own backups folder (`backups` in its data folder, or `SAKU_BACKUP_DIR`). There, local development backups would mix with the server's: a local backup and the server's backup of the same date would overwrite each other, the copy's pruning would count the local dates in the history, and a local backup's pruning would delete server copies (not built yet: a folder given as the argument or in `SAKU_COPY_DIR` is not checked).
- Remote folder: `SAKU_REMOTE_BACKUP_DIR`, else `.local/share/saku/backups` (relative to the ssh
  user's home). Only non-empty `saku-*.db.gz` files are copied: an empty server file never
  replaces a PC copy. A damaged non-empty one still replaces the PC copy of its date (the
  server's integrity check makes that rare).
- Each run goes in this order:
  1. List the server's non-empty backups. If the listing fails (ssh error, missing folder) or is
     malformed or cut off (a line that is not a `saku-*.db.gz` name, or the end marker missing), the run
     stops without copying or deleting. If the server holds no backup dated on or before
     tomorrow, nothing is copied or deleted, the analysis copy is left as it was, and the run
     fails ("the server holds no backup" in the log; any backup dated after tomorrow is named
     there, see step 4). An undated `saku-*.db.gz` is copied, never deleted and never used.
  2. Copy. If copying fails, nothing is deleted, the analysis copy is left as it was, and the run
     fails ("copying failed" in the log).
  3. Prune. The copy never mirrors the server's deletions. The PC applies the server's retention
     rule (above: the newest 30 backups, one per date, plus the first backup of each of the 12
     newest months) to the dates held on the PC and on the server together, and deletes a PC
     file only when the rule does not keep its date and the server does not hold it. Each
     deleted name is logged. Files not named `saku-<YYYY-MM-DD>.db.gz` are never deleted.
     Backups dated after tomorrow on either side are left out of the rule and never deleted
     (step 4).
  4. Check the age. If the server's newest backup dated on or before tomorrow is more than 5 days
     before today's date on the PC (5 days old passes, 6 fails; a server behind the PC's time
     zone after a Monday holiday reaches 5 when no Sunday backup was made, as before the A1
     gate, when the weekly run is off, and 3 with it), the log says "the server's newest backup is <date>,
     more than 5 days old": the server's backups have stopped arriving. A backup dated after
     tomorrow on the server or here (a wrong server clock) is named in the log, used for nothing
     and never deleted. Once the server's clock is right, delete that file on the server and in
     the PC's copy folder; until then every run fails. In both cases the run fails after step 5.
  5. Refresh the analysis copy (below), also when step 4 found a problem.
  6. Exit: 0, or 1 on any failure above. A failure shows in the log. The Windows task's "Last
     Run Result" should show it too (not checked yet: the task runs the script through
     `conhost --headless`, which may not pass its exit code on). Nothing notifies you.
- After a lost or wiped server disk: optionally (safest), rename the PC's copy folder (for
  example to `~/backups/saku-before-disk-loss`) before the server runs again, and restore from
  the renamed folder. A reinstalled server has a new host key, so the copy fails until you accept
  it: if you rename, do it before you accept. Without renaming, the copy keeps the history from
  before the loss only while the retention rule over both sides' dates keeps it: as new backups
  arrive, the old dates leave the newest 30, and later the 12 newest months, and are pruned. A
  renamed folder keeps them all.
- Analysis copy: `SAKU_ANALYSIS_DB`, else `analysis/saku.db` in the data folder (`SAKU_DATA_DIR`, which replaces the `saku` folder as in the app, else `saku` under `$XDG_DATA_HOME` or `~/.local/share`). It is refreshed only when the
  newest local backup (by the date in its name; names without a date and dates after tomorrow are
  not used) is newer. The backup is unpacked to a `.part` file, checked with SQLite's
  integrity check (if `sqlite3` is installed; otherwise the log says the check was skipped), then
  moved into place. If that fails, the old copy stays and the run exits with an error.
- The script refuses to run when `CI` or `VERCEL` is set.
- Log: `copy-backups.log` in the state folder (`SAKU_STATE_DIR`, which replaces the `saku` folder, else `saku` under `$XDG_STATE_HOME` or `~/.local/state`), one dated header per run, each deleted name, the number of local backups and the
  newest name, and the reason of any failure. Check now and then that the newest name is recent:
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
