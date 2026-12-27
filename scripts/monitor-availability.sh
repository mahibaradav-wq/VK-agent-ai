#!/usr/bin/env bash
# External-style availability check. Uses local HTTP only. Does not send email.
set -Eeuo pipefail

BASE_URL="${MONITOR_BASE_URL:-http://127.0.0.1:3000}"
INCIDENT_LOG="${INCIDENT_LOG:-/tmp/polka-incidents.log}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

check() {
  local path="$1"
  local expect="$2"
  local code
  code="$(curl -sS -o /tmp/polka-monitor-body.json -w '%{http_code}' "$BASE_URL$path" || true)"
  if [[ "$code" != "$expect" ]]; then
    INCIDENT_LOG="$INCIDENT_LOG" bash "$SCRIPT_DIR/incident-notify.sh" availability "$path status=$code"
    echo "Availability check failed: $path -> $code" >&2
    return 1
  fi
}

check /api/live 200
check /api/ready 200
# Integrations are informational and must not fail basic availability.
curl -sS "$BASE_URL/api/integrations" >/tmp/polka-monitor-integrations.json
echo "Availability OK: live and ready"
