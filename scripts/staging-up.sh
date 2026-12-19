#!/usr/bin/env bash
# Start the isolated staging stack. Does not touch production compose or .env.production.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker curl
bash "$SCRIPT_DIR/staging-init-env.sh"
staging_validate_env_file "$ENV_FILE"

profile_args=()
if [[ "${STAGING_WITH_REDIS:-}" == "true" ]]; then
  profile_args+=(--profile redis)
fi

staging_compose "${profile_args[@]}" up -d postgres
echo "Waiting for staging PostgreSQL..."
ready=false
for _ in $(seq 1 40); do
  # Official postgres image accepts connections, then restarts after init.
  # Require a real query, not only pg_isready, and use the configured role.
  if staging_compose exec -T postgres sh -lc 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" && psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT 1"' | grep -q 1; then
    ready=true
    break
  fi
  sleep 2
done
[[ "$ready" == true ]] || {
  echo "Staging PostgreSQL did not become ready." >&2
  exit 1
}

if [[ "${STAGING_WITH_REDIS:-}" == "true" ]]; then
  staging_compose --profile redis up -d redis
fi

staging_compose "${profile_args[@]}" build app
COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" FIRST_INSTALL="${FIRST_INSTALL:-YES}" \
  bash "$SCRIPT_DIR/vps-migrate.sh"

staging_compose "${profile_args[@]}" up -d app worker caddy
staging_wait_http_health
echo "Staging is up at $STAGING_BASE_URL"
echo "Health: $STAGING_BASE_URL/api/health"
