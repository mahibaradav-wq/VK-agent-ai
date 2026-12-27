#!/usr/bin/env bash
# Worker heartbeat and queue control. Does not send email or publish live.
set -Eeuo pipefail

BASE_URL="${MONITOR_BASE_URL:-http://127.0.0.1:3000}"
INCIDENT_LOG="${INCIDENT_LOG:-/tmp/polka-incidents.log}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ready_json="$(curl -sS "$BASE_URL/api/ready" || true)"
if [[ -z "$ready_json" ]]; then
  INCIDENT_LOG="$INCIDENT_LOG" bash "$SCRIPT_DIR/incident-notify.sh" ops "ready unreachable"
  echo "Readiness endpoint is unreachable." >&2
  exit 1
fi

python3 - "$ready_json" <<'PY'
import json, sys
payload = json.loads(sys.argv[1])
worker = payload.get("worker")
queue = payload.get("queue") or {}
print(f"worker={worker} queue={queue}")
if payload.get("ok") is not True:
    raise SystemExit(1)
if worker == "down":
    raise SystemExit(1)
PY

echo "Worker and queue control OK"
