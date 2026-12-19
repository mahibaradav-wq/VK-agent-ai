#!/usr/bin/env bash
# Roll staging back to the previous image tag. Database restore is a separate confirmed step.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker
staging_validate_env_file "$ENV_FILE"

if ! docker image inspect polka-social:staging-prev >/dev/null 2>&1; then
  echo "No polka-social:staging-prev image. Take an update first or restore a backup." >&2
  exit 1
fi

staging_compose stop app worker
docker tag polka-social:staging-prev polka-social:staging
staging_compose up -d app worker caddy
staging_wait_http_health
echo "Staging rolled back to polka-social:staging-prev."
echo "If the failed update already migrated schema, restore the pre-update backup."
