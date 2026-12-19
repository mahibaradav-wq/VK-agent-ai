#!/usr/bin/env bash
# Stop the isolated staging stack. Volumes stay unless --volumes is passed.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker
[[ -f "$ENV_FILE" ]] || {
  echo "Staging env file not found: $ENV_FILE" >&2
  exit 1
}

if [[ "${1:-}" == "--volumes" ]]; then
  staging_compose --profile redis down --volumes --remove-orphans
  echo "Staging stopped and volumes removed."
else
  staging_compose --profile redis down --remove-orphans
  echo "Staging stopped. Volumes kept."
fi
