#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d /tmp/polka-backup-scheduled.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/scripts" "$WORK/backups"
cp "$ROOT/scripts/backup-scheduled.sh" "$WORK/scripts/backup-scheduled.sh"
cat >"$WORK/scripts/backup-vps.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
# Default fixture: successful command that forgot to create a manifest.
if [[ "${SCHEDULED_RESTORE_FIXTURE:-}" != "YES" ]]; then
  exit 0
fi
if [[ "${SCHEDULED_LOCK_HOLD:-}" == "YES" ]]; then
  : >"${SCHEDULED_LOCK_MARKER:?}"
  sleep 1
fi
stamp="20261227T010203Z"
printf 'database fixture\n' >"$BACKUP_DIR/polka-db-$stamp.dump"
printf 'media fixture\n' >"$BACKUP_DIR/polka-media-$stamp.tar.gz"
(cd "$BACKUP_DIR" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
EOF
cat >"$WORK/scripts/backup-rotate.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$WORK/scripts/restore-vps.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${VPS_RUNTIME:-}" == "probe" && "${RESTORE_KEEP_STOPPED:-}" == "YES" ]]
mkdir -m 700 "$RESTORE_SNAPSHOT_DIR"
[[ -d "$RESTORE_SNAPSHOT_DIR" && ! -L "$RESTORE_SNAPSHOT_DIR" ]]
snapshot_name="$(basename "$RESTORE_SNAPSHOT_DIR")"
[[ "$snapshot_name" == snapshot-* ]]
snapshot_pid="${snapshot_name##*-}"
[[ "$snapshot_pid" =~ ^[0-9]+$ ]] || { echo "Snapshot directory is not PID-unique: $snapshot_name" >&2; exit 1; }
[[ "$(stat -c '%a' "$RESTORE_SNAPSHOT_DIR")" == "700" ]]
echo "Scheduled restore fixture accepted snapshot $snapshot_name"
printf 'snapshot\n' >"$RESTORE_SNAPSHOT_DIR/pre-restore.dump"
printf 'media\n' >"$RESTORE_SNAPSHOT_DIR/pre-restore-media.tar.gz"
printf 'checksums\n' >"$RESTORE_SNAPSHOT_DIR/pre-restore.sha256"
if [[ "${SCHEDULED_RESTORE_FAIL:-NO}" == "YES" ]]; then
  echo "simulated isolated restore failure" >&2
  exit 42
fi
EOF
cat >"$WORK/scripts/incident-notify.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s %s\n' "$1" "$2" >>"$INCIDENT_LOG"
EOF
chmod +x "$WORK/scripts/"*.sh

if BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status" INCIDENT_LOG="$WORK/incidents.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/stdout" 2>"$WORK/stderr"; then
  echo "FAIL: scheduled backup accepted a missing manifest." >&2
  exit 1
fi
grep -q '^FAIL ' "$WORK/status" || {
  echo "FAIL: missing manifest did not write a FAIL status." >&2
  cat "$WORK/status" 2>/dev/null || true
  exit 1
}
grep -q '^backup-failed scheduled backup failed$' "$WORK/incidents.log" || {
  echo "FAIL: missing manifest did not trigger backup-failed notification." >&2
  cat "$WORK/incidents.log" 2>/dev/null || true
  exit 1
}
if SCHEDULED_RESTORE_FIXTURE=YES VPS_RUNTIME=probe BACKUP_RESTORE_TEST=YES \
  BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status-restore" INCIDENT_LOG="$WORK/incidents-restore.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/restore-stdout" 2>"$WORK/restore-stderr"; then
  grep -q '^OK ' "$WORK/status-restore"
  [[ ! -e "$WORK/backups/.restore-test-snapshots" ]]
  echo "PASS scheduled restore removes its temporary safety snapshot after success"
else
  echo "FAIL: scheduled restore test did not complete." >&2
  cat "$WORK/restore-stdout" >&2 || true
  cat "$WORK/restore-stderr" >&2 || true
  exit 1
fi
if SCHEDULED_RESTORE_FIXTURE=YES SCHEDULED_RESTORE_FAIL=YES VPS_RUNTIME=probe BACKUP_RESTORE_TEST=YES \
  BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status-failed-restore" INCIDENT_LOG="$WORK/incidents-failed-restore.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/failed-restore-stdout" 2>"$WORK/failed-restore-stderr"; then
  echo "FAIL: scheduled restore failure fixture unexpectedly succeeded." >&2
  exit 1
fi
grep -q '^FAIL ' "$WORK/status-failed-restore"
failed_snapshot="$(find "$WORK/backups/.restore-test-snapshots" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' -print -quit)"
[[ -n "$failed_snapshot" && -d "$failed_snapshot" && ! -L "$failed_snapshot" ]]
[[ -s "$failed_snapshot/pre-restore.dump" ]]
[[ -s "$failed_snapshot/pre-restore-media.tar.gz" ]]
[[ -s "$failed_snapshot/pre-restore.sha256" ]]
echo "PASS scheduled restore preserves its safety snapshot after failure"

# A successful restore followed by a failed final status write is still a failed
# scheduled run: keep this run's snapshot available for recovery.
rm -rf -- "$WORK/backups/.restore-test-snapshots"
mkdir -p "$WORK/status-write-failure"
if SCHEDULED_RESTORE_FIXTURE=YES VPS_RUNTIME=probe BACKUP_RESTORE_TEST=YES \
  BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status-write-failure" INCIDENT_LOG="$WORK/incidents-status-failure.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/status-failure-stdout" 2>"$WORK/status-failure-stderr"; then
  echo "FAIL: scheduled backup succeeded despite a failed final status write." >&2
  exit 1
fi
grep -q "Scheduled restore fixture accepted snapshot" "$WORK/status-failure-stdout" || {
  echo "FAIL: restore did not complete before the injected status-write failure." >&2
  cat "$WORK/status-failure-stdout" >&2 || true
  cat "$WORK/status-failure-stderr" >&2 || true
  exit 1
}
grep -Fq "$WORK/status-write-failure" "$WORK/status-failure-stderr" && grep -Fq "Is a directory" "$WORK/status-failure-stderr" || {
  echo "FAIL: scheduled run did not fail on the injected status-file write." >&2
  cat "$WORK/status-failure-stderr" >&2 || true
  exit 1
}
status_failure_snapshot="$(find "$WORK/backups/.restore-test-snapshots" -mindepth 1 -maxdepth 1 -type d -name 'snapshot-*' -print -quit)"
[[ -n "$status_failure_snapshot" && -d "$status_failure_snapshot" && ! -L "$status_failure_snapshot" ]]
[[ -s "$status_failure_snapshot/pre-restore.dump" ]]
[[ -s "$status_failure_snapshot/pre-restore-media.tar.gz" ]]
[[ -s "$status_failure_snapshot/pre-restore.sha256" ]]
echo "PASS scheduled restore preserves its safety snapshot after final status-write failure"

# A second scheduled cycle must not overlap encryption/rotation from the first cycle.
lock_marker="$WORK/scheduled-lock-started"
SCHEDULED_RESTORE_FIXTURE=YES SCHEDULED_LOCK_HOLD=YES SCHEDULED_LOCK_MARKER="$lock_marker" \
  BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status-lock-first" INCIDENT_LOG="$WORK/incidents-lock-first.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/lock-first.out" 2>"$WORK/lock-first.err" &
first_scheduled_pid=$!
for attempt in {1..40}; do
  [[ -f "$lock_marker" ]] && break
  sleep 0.05
done
[[ -f "$lock_marker" ]] || { echo "FAIL: first scheduled run did not acquire its lock." >&2; exit 1; }
if BACKUP_DIR="$WORK/backups" BACKUP_STATUS_FILE="$WORK/status-lock-second" INCIDENT_LOG="$WORK/incidents-lock-second.log" \
  bash "$WORK/scripts/backup-scheduled.sh" >"$WORK/lock-second.out" 2>"$WORK/lock-second.err"; then
  echo "FAIL: overlapping scheduled backup unexpectedly succeeded." >&2
  exit 1
fi
grep -q "Another scheduled backup run is already active" "$WORK/lock-second.err" || {
  echo "FAIL: overlapping scheduled backup failed for an unexpected reason." >&2
  cat "$WORK/lock-second.err" >&2
  exit 1
}
wait "$first_scheduled_pid"
echo "PASS scheduled backup lock prevents overlapping encryption/rotation cycles"

echo "backup-scheduled tests: PASS"
