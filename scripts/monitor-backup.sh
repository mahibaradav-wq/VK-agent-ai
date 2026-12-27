#!/usr/bin/env bash
# Backup freshness control. Does not send email.
set -Eeuo pipefail

BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"
MAX_AGE_HOURS="${BACKUP_MAX_AGE_HOURS:-26}"
INCIDENT_LOG="${INCIDENT_LOG:-$BACKUP_DIR/polka-incidents.log}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

latest="$(ls -1t "$BACKUP_DIR"/polka-???????????????Z.sha256 2>/dev/null | head -n1 || true)"
if [[ -z "$latest" ]]; then
  INCIDENT_LOG="$INCIDENT_LOG" bash "$SCRIPT_DIR/incident-notify.sh" backup-missing "no manifest"
  echo "No backup manifest found." >&2
  exit 1
fi

age_hours="$(( ( $(date +%s) - $(stat -c %Y "$latest") ) / 3600 ))"
if (( age_hours > MAX_AGE_HOURS )); then
  INCIDENT_LOG="$INCIDENT_LOG" bash "$SCRIPT_DIR/incident-notify.sh" backup-stale "age_hours=$age_hours"
  echo "Latest backup is older than ${MAX_AGE_HOURS}h." >&2
  exit 1
fi

(
  cd "$BACKUP_DIR"
  sha256sum --check "$(basename "$latest")"
)
echo "Backup control OK: $(basename "$latest") age_hours=$age_hours"
