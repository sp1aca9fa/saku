# Troubleshooting

First look: `pnpm health` (the data-health report; its last line is the verdict, `Verdict: all
green.` or what is not; exit code 1 only for an error, not for a grade) and
`journalctl -u saku-daily -n 100`. Job logs are in `~/.local/state/saku/logs/`. See
`docs/running.md`.

## "Database is missing migration(s)"

A command stopped with `Run pnpm db:migrate first`. The code is newer than the database. Run
`pnpm db:migrate`. After a restore from a backup, run it too.

## A provider answers 403 (or 429, or a challenge page)

The error text carries the provider's reason (a short excerpt, with keys masked). Saku stops that
source for the run and never works around a block. The run is incomplete: no stamp, no healthcheck
ping, retried at the next hourly check. Common reasons: a wrong or expired key (check the variable
in `.env`), a plan that does not include the data requested, a request from a place the provider
blocks, or too many requests. Fix the cause; do not shorten the pause between requests.

## "N of M requests per day used (80% cap)" (a quota stop)

The client keeps under 80% of each limit the plug-in declares and stops when waiting would be too
long (a per-day cap, or symbols per month). The run is incomplete and retried. A daily limit
clears the next day. If it repeats, there are too many symbols for the plan: remove symbols or
use another source. Check that the plug-in's `limits` match your plan.

## A source is skipped

A missing key variable skips the source and marks the run incomplete. Fill the variable in
`.env`. A plug-in with no role is loaded but not used: `pnpm sources list`, then
`pnpm sources set <kind> <key> <role>`.

## The cash rate is stale

`pnpm health` shows a reason like `DTB3:stale(3)@fred`. One business day behind is normal (the
provider publishes the next day). 2 to 5 business days behind is yellow, more or none is red for
the day overall, and the admins are alerted. An unknown rate is never taken as 0%: the equity of
the forward record is left unknown on days that need it. A stale rate does not change a
strategy's signal. Usually the source failed for several days: see the failed run below. The
same rules apply to index series and the base-currency exchange rate.

## A red day

- Yellow: the signal is computed with a visible warning (for example a check at the edge of its
  tolerance, or an issuer site that was down).
- Red: Saku does not present a normal signal for strategies that depend on the affected data.
  Each strategy declares a safe state (for leveraged strategies by default 1x of the underlying;
  you can choose cash). The alert says what to do exactly, and the forward record stores that the
  safe state was signaled. Follow it that day. Do not override the check. When the data is
  corrected and the checks pass, the next day is normal. The cause is in `pnpm health --date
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

The date is the latest completed session, or `--date <YYYY-MM-DD>` (a completed session the daily
run fetched). The output lists the fault, the day's grade, the deadline, each strategy's action
(it must be the safe state), its re-check at the deadline (it must be `safe_state`: still red) and
the alerts sent; the command exits 0 only when the day was red, every strategy applied its safe
state, its provisional message reached at least one channel, and its final message did too. A
`red_recheck_minutes_before_open` that does not parse, or a calendar that does not cover the next
session, fails the drill (the daily run would open no re-check). It refuses without a
registered strategy (register one first), before forward records start (`forward_records_from`)
or for a date before they start, on CI or Vercel, and while another job runs (try again when it
has finished).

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
gate. A failed run's alert lists what failed, one line each (the check's name and the first 200
characters of its reason, up to 5 lines, the rest counted), so a failed calculation check or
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
the stand-in is open again, and the admins get a "has another price" alert. Check the new price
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

The run did not complete (a source down, an alert not delivered, a backup failed). No stamp is
written and no heartbeat sent, so the next hourly check runs again. Several missed days are
covered by the next daily run's 11-session window (the latest final session and the 10 before it); `pnpm weekly` refetches the full history.
Look at `journalctl -u saku-daily` and the run's error in `pnpm health` (the header names the
latest run). To run now: `pnpm daily --force`. When a delivery channel is broken the run stays
incomplete: `pnpm channel test <id> --user <name>`, or `pnpm channel disable`.

## Disk warning ("the server disk is N% full")

The daily run tells the admins once a day while the disk holding the database is 70% full or
more (`pnpm health` prints the same numbers). Backups prune themselves (the newest 30 days plus
the first backup of each of the 12 newest months, in the data folder's `backups/`); if they are the cause,
copy older ones to the main PC and delete them here and the logs
(`journalctl --vacuum-size=200M`, and the state folder's log files), then check `pnpm health`
again. Other programs on the same disk count too. Never delete `saku.db` or its `-wal` file.

"Another job is running" is not an error: the lock is held by another job (or by an update).
A lock left by a dead process is taken over on the next start.

## No healthchecks.io ping

Pings only follow a fully successful run: the daily one (`HEALTHCHECK_URL`) and the weekly one
(`HEALTHCHECK_WEEKLY_URL`), plus the daily keep-alive. Check the last run in `pnpm health`, the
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
version to go back to (`<before>`); go back by hand, then read what each command prints:

```bash
cd ~/code/saku
git reset --hard <before> && git submodule update --init --force
# The Node that version names (the failed update may have moved the link to a newer one):
nvm install && nvm use
ln -sfn "$(dirname "$(dirname "$(nvm which "$(cat .nvmrc)")")")" ~/.local/share/saku/node
pnpm install --frozen-lockfile
```

## Jobs refuse to run

Jobs and plug-ins run only on the server and stop when `CI` or `VERCEL` is set in the
environment. Unset it.
