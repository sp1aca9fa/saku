# Troubleshooting

First look: `pnpm health` (the data-health report; its last line is the verdict, `Verdict: all
green.` or what is not; exit code 1 only for an error, not for a grade) and
`journalctl -u saku-daily -n 100`. Job logs are in `~/.local/state/saku/logs/`. See
`docs/running.md`.

## "Database is missing migration(s)"

A command stopped with `Run pnpm db:migrate first`. The code is newer than the database. Run
`pnpm db:migrate`. After a restore from a backup, run it too.

## A provider answers 403 (or 429, or a challenge page)

A 403 error names the status and URL and carries the provider's reason (an excerpt of at most 200 characters, keys masked); a challenge page served with a 403 counts as a 403. A 429 gives only the status and URL. A challenge page with any other status reads `challenge page at <url>`. Saku stops that
source for the run and never works around a block. The run is incomplete: no stamp, no healthcheck ping; a daily run is retried at the next hourly check; a weekly or bootstrap run is not, so run it again by hand once the cause is fixed, but not while a red re-check is open and its deadline is ahead (`docs/running.md`, "Red re-check runs"). Common reasons: a wrong or expired key (check the variable
in `.env`), a plan that does not include the data requested, a request from a place the provider
blocks, or too many requests. Fix the cause; do not shorten the pause between requests. An issuer source (fund data from the issuer's site) is the exception, here and at a quota stop: its failure leaves the run complete and the day yellow (`issuer_unavailable@<source>`; `docs/data-pipeline.md`, "Fetching").

## "N of M requests per day used (80% cap)" (a quota stop)

The client never goes above 80% of each limit the plug-in declares (at least 1, so a limit of 1 is used in full). The minute, hour and day limits use rolling windows back from now, and symbols per month a rolling 31 days (`docs/data-pipeline.md`, "Quota guard"). A request waits when room comes within 2 minutes; otherwise the source stops for the run. A ticker that would pass the monthly symbol cap is refused on its own: that ticker fails and the source goes on. The run is incomplete (a daily run is retried at the next hourly check; a weekly or bootstrap run is not, so run it again by hand once the cause is fixed, but not while a red re-check is open and its deadline is ahead (`docs/running.md`, "Red re-check runs")). A day limit frees up as its 24-hour window rolls on, not at midnight. If it repeats, there are too many symbols for the plan: remove symbols or
use another source. Check that the plug-in's `limits` match your plan.

## A source is skipped

A missing key variable skips the source and marks the run incomplete. Fill the variable in
`.env`. A plug-in with no role is loaded but not used: `pnpm sources list`, then
`pnpm sources set <kind> <key> <role>`.

## The cash rate is stale

`pnpm health` shows a reason like `DTB3:stale(3)@fred`. One business day behind is normal (the
provider publishes the next day). 2 to 5 business days behind is yellow, more or none is red for
the day overall, and, from the A1 gate, the admins are alerted (before it only a failed run alerts; see "Alerts before the A1 gate"). An unknown rate is never taken as 0%: the equity of
the forward record is left unknown on days that need it. A stale rate does not change a
strategy's signal. Usually the source failed for several days: see the failed run below. The
same rules apply to index series and the base-currency exchange rate.

## A red day

- Yellow: the signal is computed with a visible warning (for example a check at the edge of its
  tolerance, or an issuer site that was down).
- Red: Saku does not present a normal signal for strategies that depend on the affected data.
  Each strategy declares a safe state (for leveraged strategies by default 1x of the underlying;
  you can choose cash). From the A1 gate, a day that is red at its first grading is only provisional at first. Each affected strategy's owner gets a message with the safe state that applies if nothing changes. The day is checked again
  every hour until the deadline (the next session's 09:30 New York open less
  `red_recheck_minutes_before_open`). One final message follows: the normal instruction at the first hourly check that finds the data not red, or, at the deadline, that the safe state stands. The forward record stores what was finally signaled (`docs/running.md`, "Red re-check runs"). Follow the final message. Do not
  override the check, and start no daily run by hand (`pnpm daily` or `pnpm daily --force`) in the hour before the deadline: it would be the last check. A red,
  ungraded or missing day of a ticker a strategy's signals read keeps that strategy red for the next 10
  sessions (requirements 04, "Red in the lookback"; 10 + delayDays for a delayed indicator, not
  built yet: 10 today). The strategy is normal again once no such day is left in that window;
  corrected data that passes the checks on that day ends it sooner. A day red only through this lookback is red at its first grading too, so it gets its own provisional message and re-check. The cause is in `pnpm health --date
  <YYYY-MM-DD>` (the reasons are in words) and in the revision log if a value changed.

## Red-day drill

`pnpm drill red` proves that a red day produces the provisional message and, at the deadline,
the final "safe state stands" (stage A2 acceptance with the red re-check of requirements 04),
without touching your data:

1. It copies the database to a temporary file (the backups' method; the live database is only
   read) and holds the jobs lock while it runs.
2. On the copy, the primary's stored close (and high) of each registered strategy's signal ticker
   on the date is multiplied by 10 (a decimal shift, a fault layers A and B must catch). Nothing
   is fetched.
3. The checks run on the copy, each registered strategy decides the day as the daily run does,
   and the day's alerts go to the real channels, each titled `[DRILL]` (`[訓練]` in Japanese) and
   saying nothing was recorded: the owner's provisional message (the data problem, the hourly
   re-check, the deadline in the install's time zone, the fallback safe state) and the admins'
   data alert.
4. The last hourly re-check is simulated at the deadline (the next session's 09:30 New York open
   less `red_recheck_minutes_before_open`): the checks run again on the copy (the fault is still
   there), each strategy decides again, and the owner's final message, the safe state stands,
   goes out the same way.
5. The copy is deleted. No forward record, timestamp, stamp, heartbeat or run is written to the
   live database, and nothing needs to be done about the alert.

The date is the latest completed session (the daily run's target), or `--date <YYYY-MM-DD>` (a completed session the daily
run fetched). The output lists the fault, the day's grade, the deadline, each strategy's action
(it must be the safe state), its re-check at the deadline (it must be `safe_state`: still red) and
the alerts sent; the command exits 0 only when the day was red, every strategy applied its safe
state, its provisional message reached at least one channel, and its final message did too. A
`red_recheck_minutes_before_open` that does not parse, or a calendar that does not cover the next
session, fails the drill (the daily run would open no re-check). It refuses without a
registered strategy (register one first), before forward records start (`forward_records_from`)
or for a date before they start, on CI or Vercel, and while another job runs (try again when it has finished). Never start it while a red re-check is open and its deadline is ahead. It holds the jobs lock, an hourly check that finds the lock held exits, and if that was the last check the day is recorded late, on the safe state (not built yet: the drill refuses then).

It follows the daily run's rules for which strategies record the day: a strategy registered at
or after that day's close (16:00 New York; 13:00 on a half-day, and 13:00 where the calendar
cannot say whether the day closed early) has no record that day, so it is not drilled; the
output lists it under "Not drilled" and the drill fails. Choose a later date.

The drill's messages are real sends but are counted only in the copy, which is deleted: the live
database's quota guard does not see them. A drill sends a few messages per channel (each
strategy's provisional and final messages and the admins' data alert); mind a channel whose provider has a small daily or
monthly cap, and do not run drills back to back on it.

## Alerts before the A1 gate

Until forward records start (`forward_records_from`), admin channels get only the operational
alerts: a failed run, a failed self-update and the disk warning. Their last line is the
data-health grade alone, such as `Data health: red.`; it says nothing about signals because no
strategy is live yet. Data-health, revision, calculation-check and strategy alerts start at the
gate. A failed run's alert lists what failed, one line each (the check's name and its reason, each line at most 200 characters in all and cut with "…" when longer; up to 5 lines, fewer when the channel has no room, the rest counted), so a failed calculation check or
testfol parity case (`pnpm checks`, the weekly run) shows up there before the gate; the full text
is in `pnpm health` and the job log. Each alert is sent once per subject and day. A disk warning
that cannot be delivered before the gate is logged only: the run still completes and pings
healthchecks.io (a rerun would replace the day's run in the A1 gate count), and the warning is
tried again at the next daily run. After the gate it leaves the run incomplete, as any
undelivered alert does.

## "Stand-in still unresolved after the full refetch"

The weekly run is incomplete because a correction waits for a stand-in the primary has not
replaced (the alert names the ticker, the date and the days it holds back). See the open ones with
`pnpm sources stand-in list --open` (age in sessions, whether a canonical bar still uses it, and
whether it can be closed yet). If the primary is only late, wait: the next runs resolve it. If it
will never deliver that day (the provider confirms, or several weekly refetches still lack it),
close it with the reason, on the server:
`pnpm sources stand-in close <TICKER> <YYYY-MM-DD> --reason "primary will not deliver" --user <admin>`.
`--user` names you, the acting admin: only admins can reach the server, so shell access is the
authentication, and the command checks that the account is an enabled admin (a web page will
check the signed-in user instead). It is refused while the date is inside the daily refetch
window (10 sessions before the latest complete daily run), while a job runs, and for a stand-in
whose canonical bar is not that stand-in. The stand-in's price stays, the corrections behind it
proceed at the next run, the recorded days that used it are annotated (not changed) and their
owners told once. Closing is never automatic and cannot be undone; if the primary delivers the
day later anyway, it is still compared and any difference annotated and told. If a later run
builds the day from another price, the close no longer holds: the day reads `stand_in_closed_changed`,
the stand-in is open again, and, from the A1 gate, the admins get a "has another price" alert. Check the new price
(the list shows it), then close it again with the same command; every close stays on record (see
`docs/data-pipeline.md`).

"Refused, no canonical bar": a later run refused that stand-in, so nothing reads its price (the
day is missing). It cannot be closed; it keeps the corrections behind it waiting until the primary
delivers the day. If the primary never will, it stays an open item: find a source for that day (a
secondary, or `pnpm csv import` given a role; if the checks accept it, it becomes a stand-in that
can be closed) and note it in the operations notes meanwhile.

## A dividend or split dated on a closed day (`closed_day_event`)

The bars primary dated a dividend or split on a day the market was closed (a weekend or a
holiday). Saku never moves the event to a session (which one would be a guess), so it is in no
price the signals read, and the fund stays red on every session from the next one on (reason
`closed_day_event@<closed date>`; strategies that read the fund apply their safe state) until one
of two things happens. List them on the server with `pnpm sources closed-event list --open`.

- The event is real but misdated (the fund did pay that dividend or split, on a nearby session):
  do not resolve it. Report it to the provider and wait for the source to correct the date. When
  a refetch stores the bar on the closed day without the event (logged in the revision log), the
  next run clears the red by itself. If the source corrects it by no longer sending the
  closed-day bar at all, the stored bar is kept as it was (raw bars are never removed) and the
  red stays: once the source dates the event on a session (its dividend or split checked there,
  `pnpm health --date <session>`), the event on the closed day no longer exists at the source;
  resolve it as below, with that as the reason.
- The event is not real (no such dividend or split exists; check the issuer's site): resolve it,
  on the server:
  `pnpm sources closed-event resolve <TICKER> <YYYY-MM-DD> --reason "<why it is not real>" --user <admin>`.
  `--user` names you, the acting admin (as for `stand-in close`); it is refused for an account
  that is not an enabled admin, without a reason, while a job runs, and for a date that is not a
  closed day or whose bar carries no event. The resolution lifts the red from the next run on; the
  event stays out of the series. It is recorded (who, when, why, the event's values) and cannot be
  undone; if the source later changes the event, it is red again until corrected or resolved anew.

## A failed run and catch-up

The run did not complete (a source down, an alert not delivered, a backup failed). No stamp is written and no heartbeat sent; a daily run is retried at the next hourly check; a weekly or bootstrap run is not, so run it again by hand once the cause is fixed, but not while a red re-check is open and its deadline is ahead (`docs/running.md`, "Red re-check runs"). Missed days inside the next daily run's 11-session window (the latest final session and the 10 before it) are caught up by that run. For a gap over 10 sessions, run `pnpm bootstrap` first, then `pnpm daily`, as after a restore (`docs/backups.md`, "Restore"). Without it, after the A1 gate the daily run records the days before its window as red safe-state days, since their bars were never fetched again. Through the 10-session lookback ("A red day" above), every caught-up day after them is red too (not built yet: a daily run records no day before its window). `pnpm weekly` refetches the full history.
Look at `journalctl -u saku-daily` and the run's error in `pnpm health` (the header names the
latest run). To run now: `pnpm daily` (the failed day has no stamp; `--force` only redoes a stamped day). A failed re-check run is different: its day is already stamped, and the next hourly check retries it. A re-check that cannot close (its last run after the deadline failed) is not retried: fix the cause, then run `pnpm daily --force` (`docs/running.md`, "Red re-check runs"). While a re-check is open, start neither command by hand in the hour before its deadline: it would be the last check. When a delivery channel is broken the run stays
incomplete: `pnpm channel test <id> --user <name>`. `pnpm channel disable <id> --user <name>` turns a channel off. Do it only when another enabled channel reaches the same person: a message that reaches no channel counts as told and nothing reports it. After the gate, keep at least one enabled admin channel.

## Disk warning ("the server disk is N% full")

The daily run tells the admins once a day while the disk holding the database is 70% full or
more (`pnpm health` prints the same numbers). Backups prune themselves (the newest 30 backups, one per date, plus the first backup of each of the 12 newest months, in the data folder's `backups/`); if they are the cause, first copy the older ones to a folder on the PC that is not the copy folder (`ops/copy-backups.sh` keeps on the PC what the retention rule keeps over the PC's and the server's dates together, so files deleted here stay in its copy folder only while the rule keeps them). Check each copy with `gunzip -t <file>`, then delete them here. Logs: the state folder's log files, and `sudo journalctl --vacuum-size=200M` . That command needs root, removes only archived journal files, and trims the whole system journal, so the logs of other programs on the machine shrink too. Then check `pnpm health` again. Other programs on the same disk count too. Never delete `saku.db` or its `-wal` file.

## "Another job is running"

Not an error: another job (or an update) holds the lock; try again when it has finished. A lock
left by a process that is gone is taken over (not built yet: after a reboot another process that
reuses its ID keeps every job out. If the process named in `locks/jobs.lock` in the state folder
is none of Saku's (`ps -p <id> -o args=`), delete the file; `docs/running.md`, "Locks, stamps and
catching up").

## No healthchecks.io ping

Pings only follow a fully successful run: the daily one (`HEALTHCHECK_URL`) and the weekly one
(`HEALTHCHECK_WEEKLY_URL`), plus the daily keep-alive, and the monthly audit's (`HEALTHCHECK_MONTHLY_URL`, optional). A monthly run that audited no month because no complete daily run has processed its last trading day sends none (`docs/running.md`, "Heartbeat"). Check the last run in `pnpm health`, the
timer (`systemctl list-timers 'saku-*'`), and that the variable is set. A day not done (its run
failed or has not run yet) logs no keep-alive line: the run's own `daily not complete` line is the
reason. `No heartbeat keep-alive` in `~/.local/state/saku/logs/daily.log` gives why a done date had
none: `session_ping_pending` (the session's own ping is not answered yet), `stuck` (a red re-check
cannot close), `recheck_failed`, `run_failed`, `run_unfinished` or `no_run` (the latest daily run
failed, never finished or is missing), `run_other_day` (that run is not for the stamped day, e.g.
after a restore), `target_old` (no session for over 7 days: check the calendar plug-in),
`not_done` (only when the `daily` stamp is not a date, or the target moved on during a re-check
run). `No session ping retry` gives the same run reasons for a session ping not tried again. On a
session's own evening and on the next calendar day when that day is also a session, no keep-alive is due (`session_due`: the session
ping covers them); like a date already sent, it is not logged.

## An update rolled back

The update script goes back to the previous version when a step fails and does not retry that
version until a newer push; the admins are alerted. The reason is in
`~/.local/state/saku/update.log`. When going back fails too (the log says "Going back failed too"),
the alert says the server is stuck and healthchecks.io gets a failure. That log line names the
version to go back to (`<before>`). Migrations the failed update applied stay (none is undone). Each is meant to leave the previous version working, but not every one has (`docs/system-design.md`, "CI/CD": 0015 did not). If a job of the previous version then fails on the database, report it and wait for a fixed push. Do not restore a backup to undo a migration. Go back by hand, then read what each command prints. First
stop the timers so no job starts while you work; after the last command, start them with the
command `ops/safe-shutdown.sh` printed:

```bash
cd ~/code/saku
sudo ops/safe-shutdown.sh --no-poweroff

git reset --hard <before> && git submodule update --init --force
# The Node that version names (the failed update may have moved the link to a newer one):
nvm install && nvm use
ln -sfn "$(dirname "$(dirname "$(nvm which "$(cat .nvmrc)")")")" ~/.local/share/saku/node
pnpm install --frozen-lockfile
# then the timer start command safe-shutdown.sh printed
```

## Jobs refuse to run

Jobs and plug-ins run only on the server and stop when `CI` or `VERCEL` is set in the
environment. Unset it.
