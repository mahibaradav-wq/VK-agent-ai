#!/usr/bin/env bash
# Create .env.staging with random secrets if the file does not exist.
# Never prints secret values.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

ENV_FILE="${ENV_FILE:-$STAGING_ROOT/.env.staging}"
EXAMPLE="$STAGING_ROOT/.env.staging.example"

if [[ -f "$ENV_FILE" ]]; then
  staging_validate_env_file "$ENV_FILE"
  echo "Staging env already exists: $ENV_FILE"
  exit 0
fi

staging_require_cmd openssl awk
[[ -f "$EXAMPLE" ]] || {
  echo "Missing $EXAMPLE" >&2
  exit 1
}

auth_secret="$(openssl rand -hex 32)"
token_key="$(openssl rand -hex 32)"
db_password="$(openssl rand -hex 16)"

awk -v auth="$auth_secret" -v token="$token_key" -v db="$db_password" '
  BEGIN { FS=OFS="=" }
  $1=="AUTH_SECRET" { print "AUTH_SECRET=" auth; next }
  $1=="TOKEN_ENCRYPTION_KEY" { print "TOKEN_ENCRYPTION_KEY=" token; next }
  $1=="POSTGRES_PASSWORD" { print "POSTGRES_PASSWORD=" db; next }
  $1=="DATABASE_URL" { print "DATABASE_URL=postgresql://polka:" db "@postgres:5432/polka_staging"; next }
  { print }
' "$EXAMPLE" >"$ENV_FILE"
chmod 600 "$ENV_FILE"
staging_validate_env_file "$ENV_FILE"
echo "Wrote isolated staging env: $ENV_FILE"
