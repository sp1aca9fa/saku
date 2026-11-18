#!/usr/bin/env bash
# Copies the daily database backups of a Saku server (the machine running the app and the daily
# run) to this machine, so a dead server disk does not take them along, and refreshes this
# machine's analysis copy (the newest dated backup, unpacked) for read-only tools. Copies only the
# server's non-empty backups, without mirroring deletions, then prunes here by the server's
# retention rule (packages/db/src/backup.ts `toKeep`: the newest 30 backups, one per date, plus the
# first backup of each of the 12 newest months that hold a backup) applied to the dates held here
# and on the server together; a file the server still holds is never deleted. So a wiped server
# disk or a new backups folder does not take this machine's history along. Fails (exit 1) when the
# server's listing or the copying fails, when the server holds no backup, or when its newest backup
# is more than 5 days old. Backups dated after tomorrow (this machine's date) are left out of
# retention, the age check and the analysis copy, never deleted, and named in the log, and the run
# fails. The analysis copy uses only dated names.
#
#   ops/copy-backups.sh <ssh host> [folder]            copy now
#   ops/copy-backups.sh install <ssh host> [folder]    Windows (from WSL): a task `saku-backup-copy`
#                                                 copying 10 minutes after logon and every 6 hours
#                                                 while you are signed in to Windows, in a hidden console
#                                                 (conhost --headless), so no window opens
#
# Folder for the copies: the argument, else SAKU_COPY_DIR, else ~/backups/saku (never this
# machine's own backups folder, so local development backups do not mix with the server's).
# Remote folder: SAKU_REMOTE_BACKUP_DIR, else .local/share/saku/backups (relative to the ssh home).
# Analysis copy: SAKU_ANALYSIS_DB, else <data folder>/analysis/saku.db (SAKU_DATA_DIR replaces the
# saku folder, as in the app). Log: <state folder>/copy-backups.log (SAKU_STATE_DIR likewise).
#
# The ssh host must log in without a password (a key).
set -euo pipefail

if [ -n "${CI:-}" ] || [ -n "${VERCEL:-}" ]; then
  echo "copy-backups.sh refuses to run when CI or VERCEL is set (jobs run only on the server or the owner's PC)" >&2
  exit 1
fi

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/copy-backups.sh"
DATA="${SAKU_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/saku}"
ANALYSIS="${SAKU_ANALYSIS_DB:-$DATA/analysis/saku.db}"
REMOTE_DIR="${SAKU_REMOTE_BACKUP_DIR:-.local/share/saku/backups}"
STATE_DIR="${SAKU_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/saku}"
LOG="$STATE_DIR/copy-backups.log"

if [ "${1:-}" = "install" ]; then
  HOST="${2:?usage: copy-backups.sh install <ssh host> [folder]}"
  FOLDER="${3:+ $(realpath -m "$3")}"
  DISTRO="${WSL_DISTRO_NAME:?run this from inside WSL}"
  # These are baked into a command line inside quotes: refuse anything that could break out.
  for v in "$SELF" "$HOST" "${FOLDER# }" "$DISTRO"; do
    case "$v" in
      *[[:space:]]* | *\'* | *\"*)
        echo "install refuses whitespace, ' or \" in the script path, host, folder or distro name: $v" >&2
        exit 1
        ;;
    esac
  done
  powershell.exe -NoProfile -Command "
\$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument '--headless wsl.exe -d $DISTRO -- bash -lc \"$SELF $HOST$FOLDER\"'
\$logon = New-ScheduledTaskTrigger -AtLogOn -User \$env:USERNAME
\$logon.Delay = 'PT10M'
\$every = New-ScheduledTaskTrigger -Once -At 00:30 -RepetitionInterval (New-TimeSpan -Hours 6)
\$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
\$principal = New-ScheduledTaskPrincipal -UserId \$env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'saku-backup-copy' -Description 'Saku: copies the server backups to this PC (WSL)' -Action \$action -Trigger \$logon,\$every -Settings \$settings -Principal \$principal -Force | Out-Null
Get-ScheduledTask -TaskName 'saku-backup-copy' | Select-Object TaskName,State | Format-Table -HideTableHeaders
"
  exit 0
fi

HOST="${1:?usage: copy-backups.sh <ssh host> [folder]}"
case "$REMOTE_DIR" in
  '' | *[!A-Za-z0-9._/~-]*)
    echo "SAKU_REMOTE_BACKUP_DIR may only contain letters, digits and . _ / ~ -" >&2
    exit 1
    ;;
esac
LOCAL_DIR="${2:-${SAKU_COPY_DIR:-$HOME/backups/saku}}"
mkdir -p "$LOCAL_DIR" "$STATE_DIR"
exec >>"$LOG" 2>&1
echo "=== $(date -Iseconds) from $HOST"

SSH_OPTS="-o BatchMode=yes -o ConnectTimeout=15"
export LC_ALL=C # byte order for sort, as the string sort of toKeep
DATED='^saku-([0-9]{4}-[0-9]{2}-[0-9]{2})\.db\.gz$' # backup.ts NAME
END_MARK='end of listing'

# "Today" is this machine's local date. A backup dated after tomorrow (one day of slack: the
# server's and this machine's time zones can differ by one date) comes from a wrong server clock:
# it is "future", left out of retention, the age check and the analysis copy, and never deleted.
today="$(date +%F)"
tomorrow="$(date -u -d "$today 1 day" +%F)"
cutoff="$(date -u -d "$today 5 days ago" +%F)"

# The retention rule of packages/db/src/backup.ts `toKeep`, on a set of YYYY-MM-DD dates (stdin,
# one per line, unique): the newest 30, plus the first date of each of the 12 newest months that
# have a date. Prints the kept dates. awk, not head, so no SIGPIPE under pipefail.
keep_days() {
  local all
  all="$(sort -u)"
  [ -n "$all" ] || return 0
  {
    printf '%s\n' "$all" | sort -r | awk 'NR <= 30'
    printf '%s\n' "$all" | sort | awk '!seen[substr($0, 1, 7)]++' | sort -r | awk 'NR <= 12'
  } | sort -u
}

# Logs each future backup once, saying where it is (server names: the arguments; here: the copy
# folder). Returns 1 when there is none.
name_future() {
  local -A where=()
  local n f
  for n in "$@"; do where[$n]='on the server'; done
  for f in "$LOCAL_DIR"/saku-*.db.gz; do
    [ -e "$f" ] || continue
    n="$(basename "$f")"
    if [[ $n =~ $DATED ]] && [[ ${BASH_REMATCH[1]} > $tomorrow ]]; then
      if [ -n "${where[$n]:-}" ]; then where[$n]='on both'; else where[$n]='here'; fi
    fi
  done
  [ ${#where[@]} -gt 0 ] || return 1
  while IFS= read -r n; do
    echo "$n (${where[$n]}) is dated after tomorrow ($tomorrow): not used, not deleted; delete it on the server and here once the server's clock is right"
  done < <(printf '%s\n' "${!where[@]}" | sort)
}

# One listing of the server's non-empty backups, ended by a marker so a cut-off listing is caught.
# A failed or malformed listing aborts: nothing is copied or deleted on a guess. The trailing slash
# makes find follow a symlinked folder, as the rsync source does.
listing="$(ssh $SSH_OPTS "$HOST" "find $REMOTE_DIR/ -maxdepth 1 -name 'saku-*.db.gz' -size +0c -printf '%f\\n' && echo '$END_MARK'")" || {
  echo "could not list the server's backups (ssh or find failed): nothing copied or deleted"
  exit 1
}
server_names=() # every name listed (a file the server holds is never deleted here)
server_days=()  # dates of the dated names, future ones left out
server_future=()
ended=0
line=''
if [ -n "$listing" ]; then
  while IFS= read -r line; do
    if [ "$ended" = 1 ]; then ended=bad; break; fi
    if [ "$line" = "$END_MARK" ]; then ended=1; continue; fi
    case "$line" in
      */*) ended=bad; break ;;
      saku-*.db.gz) server_names+=("$line") ;;
      *) ended=bad; break ;;
    esac
    if [[ $line =~ $DATED ]]; then
      if [[ ${BASH_REMATCH[1]} > $tomorrow ]]; then
        server_future+=("$line")
      else
        server_days+=("${BASH_REMATCH[1]}")
      fi
    fi
  done <<<"$listing"
fi
if [ "$ended" = 0 ]; then
  echo "the server's backup listing is cut off (no end marker): nothing copied or deleted"
  exit 1
fi
if [ "$ended" != 1 ]; then
  echo "the server's backup listing is malformed ('${line:-}'): nothing copied or deleted"
  exit 1
fi
if [ ${#server_days[@]} -eq 0 ]; then
  if [ ${#server_future[@]} -eq 0 ]; then
    echo "the server holds no backup: nothing copied or deleted, analysis copy left as it was"
  else
    echo "the server holds no backup dated on or before $tomorrow: nothing copied or deleted, analysis copy left as it was"
    name_future "${server_future[@]}" || true
  fi
  exit 1
fi
server_newest="$(printf '%s\n' "${server_days[@]}" | sort | tail -n 1)"

# --min-size=1 matches the listing (-size +0c): an empty server file never replaces a PC copy.
rsync -a --min-size=1 --include='saku-*.db.gz' --exclude='*' -e "ssh $SSH_OPTS" \
  "$HOST:$REMOTE_DIR/" "$LOCAL_DIR/" || {
  echo "copying failed (rsync): nothing deleted, analysis copy left as it was"
  exit 1
}

# Prune here: delete a file only when the rule over the union of both sides' dates does not keep
# its date and the server does not hold it. Files whose names are not dated, and future ones, are
# left out of the union and left alone.
declare -A on_server=()
for n in "${server_names[@]}"; do on_server[$n]=1; done
local_days=()
for f in "$LOCAL_DIR"/saku-*.db.gz; do
  [ -e "$f" ] || continue
  n="$(basename "$f")"
  if [[ $n =~ $DATED ]] && ! [[ ${BASH_REMATCH[1]} > $tomorrow ]]; then
    local_days+=("${BASH_REMATCH[1]}")
  fi
done
declare -A kept=()
while IFS= read -r d; do
  [ -n "$d" ] && kept[$d]=1
done < <(printf '%s\n' ${local_days[@]+"${local_days[@]}"} "${server_days[@]}" | keep_days)
for d in ${local_days[@]+"${local_days[@]}"}; do
  n="saku-$d.db.gz"
  if [ -z "${kept[$d]:-}" ] && [ -z "${on_server[$n]:-}" ]; then
    rm -- "$LOCAL_DIR/$n"
    echo "deleted $n (not kept by the retention rule, not on the server)"
  fi
done

# The newest dated backup here on or before tomorrow (never an undated name such as
# saku-latest.db.gz, which sorts after every dated one).
newest=''
for f in "$LOCAL_DIR"/saku-*.db.gz; do
  [ -e "$f" ] || continue
  n="$(basename "$f")"
  if [[ $n =~ $DATED ]] && ! [[ ${BASH_REMATCH[1]} > $tomorrow ]]; then
    if [ -z "$newest" ] || [[ $n > $(basename "$newest") ]]; then newest="$f"; fi
  fi
done
echo "$(ls "$LOCAL_DIR"/saku-*.db.gz 2>/dev/null | wc -l) backup(s) here, newest $(basename "${newest:-none}")"

# The server's backups must keep arriving: its newest backup on or before tomorrow is at most 5
# days before today (5 days covers a server behind this machine's time zone after a Monday holiday).
stale=''
if [[ $server_newest < $cutoff ]]; then
  stale=1
  echo "the server's newest backup is $server_newest, more than 5 days old"
fi

# The analysis copy follows the newest dated backup.
if [ -n "$newest" ] && [ "$newest" -nt "$ANALYSIS" ]; then
  mkdir -p "$(dirname "$ANALYSIS")"
  part="$ANALYSIS.part"
  if ! gunzip -c "$newest" >"$part"; then
    rm -f "$part"
    echo "could not unpack $(basename "$newest"): analysis copy left as it was"
    exit 1
  fi
  if command -v sqlite3 >/dev/null 2>&1; then
    if [ "$(sqlite3 "$part" 'PRAGMA integrity_check' 2>&1)" != "ok" ]; then
      rm -f "$part"
      echo "integrity check failed for $(basename "$newest"): analysis copy left as it was"
      exit 1
    fi
  else
    echo "sqlite3 not found: integrity check skipped"
  fi
  # A leftover write-ahead log of the old copy must not be applied to the new file.
  rm -f "$ANALYSIS-wal" "$ANALYSIS-shm"
  mv "$part" "$ANALYSIS"
  # Carry the backup's (server) mtime: a rewritten backup refreshes, clock skew does not matter.
  touch -r "$newest" "$ANALYSIS"
  echo "analysis copy refreshed"
fi

if name_future ${server_future[@]+"${server_future[@]}"}; then stale=1; fi
if [ -n "$stale" ]; then exit 1; fi
