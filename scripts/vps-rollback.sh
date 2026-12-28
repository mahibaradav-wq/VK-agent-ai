#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/vps-common.sh
source "$SCRIPT_DIR/lib/vps-common.sh"

ROOT_DIR="${VPS_APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
cd "$ROOT_DIR"

COMPOSE_FILE="${COMPOSE_FILE:-$ROOT_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.production}"
STATE_DIR="${VPS_STATE_DIR:-$ROOT_DIR/.vps-state}"
mode="plan"
scenario=""

usage() {
  cat <<'EOF'
Rollback helper. Default is --plan (prints instructions, changes nothing).

  bash scripts/vps-rollback.sh --plan A|B
  bash scripts/vps-rollback.sh --apply A
  bash scripts/vps-rollback.sh --apply B

A  Application error without a schema change: restore previous Git SHA and polka-social:prod-prev.
   Do not restore the database.

B  Failure after migrate deploy: restore the verified backup, then previous Git SHA / image.
   Git checkout alone is not enough.

--apply B still requires CONFIRM_RESTORE=YES and RESTORE_CONFIRM=RESTORE plus backup file paths.
This script does not SSH and does not run against production from CI.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan) mode="plan"; shift ;;
    --apply) mode="apply"; shift ;;
    -h|--help) usage; exit 0 ;;
    A|B) scenario="$1"; shift ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

[[ -n "$scenario" ]] || { echo "Specify scenario A or B." >&2; usage >&2; exit 1; }

previous_sha="unknown"
if [[ -f "$STATE_DIR/previous-sha" ]]; then
  previous_sha="$(cat "$STATE_DIR/previous-sha")"
fi

echo "=== Rollback scenario $scenario ($mode) ==="
echo "Recorded previous SHA: $previous_sha"
echo "TOKEN_ENCRYPTION_KEY and AUTH_SECRET must stay the current production values. Do not restore secrets from Git."

if [[ "$scenario" == "A" ]]; then
  cat <<EOF
Scenario A — app/image only:
  1. docker compose stop app worker
  2. git checkout $previous_sha
  3. docker tag polka-social:prod-prev polka-social:prod   (if the previous image exists)
  4. If prod-prev is missing, rebuild the app image from the checked-out SHA
  5. docker compose up -d app worker caddy
  6. health-check /api/health
  Do not run prisma migrate deploy and do not restore PostgreSQL.
EOF
else
  cat <<'EOF'
Scenario B — schema already changed:
  1. Restore PostgreSQL + media from the backup taken immediately before migrate
     CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
       DB_BACKUP=... MEDIA_BACKUP=... BACKUP_MANIFEST=... \
       bash scripts/restore-vps.sh
     Restore leaves app/worker stopped until the previous image is in place.
  2. git checkout the previous SHA
  3. Retag polka-social:prod-prev, or rebuild if the tag is missing
  4. Start app/worker/caddy and health-check
  Returning Git without restore leaves Prisma and the database on different versions.
EOF
fi

if [[ "$mode" != "apply" ]]; then
  echo "Plan only. Re-run with --apply after the owner confirms."
  exit 0
fi

compose_args=(-f "$COMPOSE_FILE")
if [[ -f "$ROOT_DIR/docker-compose.timeweb.yml" ]]; then
  echo "Using local overlay docker-compose.timeweb.yml (not in git)."
  compose_args+=(-f "$ROOT_DIR/docker-compose.timeweb.yml")
fi

vps_rollback_compose() {
  docker compose "${compose_args[@]}" --env-file "$ENV_FILE" "$@"
}

require_previous_sha() {
  if [[ ! "$previous_sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Recorded previous SHA is missing or malformed; refusing rollback before stopping services or restoring data." >&2
    exit 1
  fi
  if ! git -C "$ROOT_DIR" cat-file -e "${previous_sha}^{commit}" 2>/dev/null; then
    echo "Recorded previous SHA is not an available commit in this repository; refusing rollback." >&2
    exit 1
  fi
}

restore_previous_image() {
  if docker image inspect polka-social:prod-prev >/dev/null 2>&1; then
    docker tag polka-social:prod-prev polka-social:prod
    echo "Retagged polka-social:prod-prev as polka-social:prod"
    return 0
  fi
  echo "polka-social:prod-prev is missing; rebuilding the app image from $previous_sha."
  vps_rollback_compose build app
}

wait_rollback_health() {
  local health_attempts="${HEALTHCHECK_ATTEMPTS:-40}"
  local health_interval="${HEALTHCHECK_INTERVAL_SECONDS:-3}"
  local attempt
  if [[ ! "$health_attempts" =~ ^[1-9][0-9]*$ || ! "$health_interval" =~ ^[1-9][0-9]*$ ]]; then
    echo "HEALTHCHECK_ATTEMPTS and HEALTHCHECK_INTERVAL_SECONDS must be positive integers." >&2
    exit 1
  fi
  for ((attempt = 1; attempt <= health_attempts; attempt++)); do
    if COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" vps_internal_health; then
      echo "Health check passed on attempt $attempt/$health_attempts."
      return 0
    fi
    if ((attempt < health_attempts)); then
      echo "Health check failed on attempt $attempt/$health_attempts; retrying in ${health_interval}s..." >&2
      sleep "$health_interval"
    fi
  done
  echo "Rollback health check failed. Leave app/worker as they are and inspect logs." >&2
  exit 1
}

if [[ "$scenario" == "A" ]]; then
  vps_require_cmd docker git || exit 1
  require_previous_sha
  vps_rollback_compose stop app worker
  git checkout "$previous_sha"
  restore_previous_image
  vps_rollback_compose up -d app worker caddy
  wait_rollback_health
  echo "Scenario A apply finished."
  exit 0
fi

vps_require_cmd docker git || exit 1
require_previous_sha
: "${DB_BACKUP:?Set DB_BACKUP for scenario B}"
: "${MEDIA_BACKUP:?Set MEDIA_BACKUP for scenario B}"
: "${BACKUP_MANIFEST:?Set BACKUP_MANIFEST for scenario B}"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
rollback_snapshot_dir="$STATE_DIR/pre-rollback-$(date -u +%Y%m%dT%H%M%SZ)-${BASHPID}"
CONFIRM_RESTORE="${CONFIRM_RESTORE:-}" RESTORE_CONFIRM="${RESTORE_CONFIRM:-}" \
  RESTORE_KEEP_STOPPED=YES RESTORE_SNAPSHOT_DIR="$rollback_snapshot_dir" \
  COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" \
  DB_BACKUP="$DB_BACKUP" MEDIA_BACKUP="$MEDIA_BACKUP" BACKUP_MANIFEST="$BACKUP_MANIFEST" \
  bash "$SCRIPT_DIR/restore-vps.sh"
git checkout "$previous_sha"
restore_previous_image
vps_rollback_compose up -d app worker caddy
wait_rollback_health
rm -rf -- "$rollback_snapshot_dir"
echo "Scenario B apply finished. Safety snapshot removed after previous stack readiness. Verify login, media, and queue."
