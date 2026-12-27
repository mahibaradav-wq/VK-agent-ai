#!/usr/bin/env bash
# Local incident hook. Never sends email, never opens a live pager, never prints secrets.
set -Eeuo pipefail
umask 077

INCIDENT_LOG="${INCIDENT_LOG:-${BACKUP_DIR:-/tmp}/polka-incidents.log}"
kind="${1:-unknown}"
detail="${2:-}"

if [[ "${INCIDENT_NOTIFY_EMAIL:-}" == "true" || -n "${SMTP_URL:-}" || -n "${PAGERDUTY_KEY:-}" ]]; then
  echo "Live email and pager delivery are disabled in this hook." >&2
  exit 1
fi

mkdir -p "$(dirname "$INCIDENT_LOG")"
printf '%s kind=%s detail=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$kind" "$detail" >>"$INCIDENT_LOG"
chmod 600 "$INCIDENT_LOG"
echo "Incident recorded in $INCIDENT_LOG"
