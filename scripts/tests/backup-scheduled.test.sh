#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "\${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d /tmp/polka-backup-scheduled.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/scripts" "$WORK/backups"
cp "$ROOT/scripts/backup-scheduled.sh" "$WORK/scripts/backup-scheduled.sh"
cat >"$WORK/scripts/backup-vps.sh" <<'EOF'
#!/usr/bin/env bash
# Simulate a backup command that exits zero but fails to produce a manifest.
exit 0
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
echo "backup-scheduled tests: PASS"
