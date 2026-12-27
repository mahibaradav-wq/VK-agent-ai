#!/usr/bin/env bash
# Check staging HTTP health, compose health, worker heartbeat, and disk space.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"
# shellcheck source=lib/vps-common.sh
source "$SCRIPT_DIR/lib/vps-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker curl
staging_validate_env_file "$ENV_FILE"

echo "Compose status:"
staging_compose --profile redis ps

live_json="$(curl -fsS "$STAGING_BASE_URL/api/live")"
echo "HTTP live: $live_json"
printf '%s\n' "$live_json" | grep -q '"live":true'

ready_json="$(curl -fsS "$STAGING_BASE_URL/api/ready")"
echo "HTTP ready: $ready_json"
printf '%s\n' "$ready_json" | grep -q '"ok":true'
printf '%s\n' "$ready_json" | grep -q '"db":"up"'
printf '%s\n' "$ready_json" | grep -q '"storage":"up"'

health_json="$(curl -fsS "$STAGING_BASE_URL/api/health")"
echo "HTTP health: $health_json"
printf '%s\n' "$health_json" | grep -q '"ok":true'
printf '%s\n' "$health_json" | grep -q '"db":"up"'
printf '%s\n' "$health_json" | grep -q '"storage":"up"'

staging_compose exec -T postgres pg_isready >/dev/null
echo "PostgreSQL: ready"

if staging_compose --profile redis ps -q redis >/dev/null 2>&1 && [[ -n "$(staging_compose --profile redis ps -q redis 2>/dev/null)" ]]; then
  staging_compose --profile redis exec -T redis sh -lc 'redis-cli -a "$REDIS_PASSWORD" ping' | grep -q PONG
  echo "Redis: PONG"
else
  echo "Redis: not running (PostgreSQL queue is the default)"
fi

heartbeat_ok=false
for _ in $(seq 1 20); do
  if staging_compose exec -T worker node -e "const fs=require('fs');const p=process.env.WORKER_HEARTBEAT_PATH||'/tmp/polka-worker-heartbeat';const age=Date.now()-fs.statSync(p).mtimeMs;if(!(age>=0&&age<30000)) process.exit(1)" >/dev/null 2>&1; then
    heartbeat_ok=true
    break
  fi
  sleep 2
done
[[ "$heartbeat_ok" == true ]] || {
  echo "Worker heartbeat is missing or stale." >&2
  exit 1
}
echo "Worker heartbeat: fresh"

staging_compose exec -T app node -e "const fs=require('fs');fs.accessSync('/app/data/media', fs.constants.R_OK|fs.constants.W_OK)"
echo "Media storage: readable and writable"

vps_check_free_bytes "$STAGING_ROOT"
echo "Disk: free space above MIN_FREE_BYTES"
echo "Staging health: PASS"
