#!/usr/bin/env bash
# Rebuild and restart staging from the current working tree. Takes a backup first.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker git
staging_validate_env_file "$ENV_FILE"
mkdir -p "$STAGING_STATE_DIR"
git rev-parse HEAD >"$STAGING_STATE_DIR/previous-sha"
chmod 600 "$STAGING_STATE_DIR/previous-sha"

COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" BACKUP_DIR="$BACKUP_DIR" \
  bash "$SCRIPT_DIR/backup-vps.sh"

if docker image inspect polka-social:staging >/dev/null 2>&1; then
  docker tag polka-social:staging polka-social:staging-prev
fi

staging_compose build app
COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" BACKUP_VERIFIED=YES \
  bash "$SCRIPT_DIR/vps-migrate.sh"
staging_compose up -d app worker caddy
staging_wait_http_health
echo "Staging update finished at $STAGING_BASE_URL"
