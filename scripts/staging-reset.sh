#!/usr/bin/env bash
# Recreate staging from a clean state: drop volumes, rebuild, migrate, start.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
if [[ -f "$ENV_FILE" ]]; then
  bash "$SCRIPT_DIR/staging-down.sh" --volumes
fi
FIRST_INSTALL=YES bash "$SCRIPT_DIR/staging-up.sh"
