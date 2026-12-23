#!/usr/bin/env bash
# Isolated staging helpers. Never print secret values. Never use production env files.

umask 077

staging_root() {
  cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  pwd
}

STAGING_ROOT="${STAGING_ROOT:-$(staging_root)}"
COMPOSE_FILE="${COMPOSE_FILE:-$STAGING_ROOT/docker-compose.staging.yml}"
ENV_FILE="${ENV_FILE:-$STAGING_ROOT/.env.staging}"
STAGING_BASE_URL="${STAGING_BASE_URL:-http://127.0.0.1:8080}"
STAGING_STATE_DIR="${STAGING_STATE_DIR:-$STAGING_ROOT/.staging-state}"
BACKUP_DIR="${BACKUP_DIR:-$STAGING_ROOT/.staging-backups}"

staging_env_get() {
  local file="$1" key="$2"
  awk -F= -v key="$key" '$1==key {print substr($0, index($0,"=")+1); exit}' "$file"
}

staging_require_cmd() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || {
      echo "Required command not found: $name" >&2
      return 1
    }
  done
}

staging_compose() {
  # Host AUTH_URL must not override the staging env file during Compose interpolation.
  local auth_url site_url
  auth_url="$(staging_env_get "$ENV_FILE" AUTH_URL)"
  site_url="$(staging_env_get "$ENV_FILE" NEXT_PUBLIC_SITE_URL)"
  AUTH_URL="$auth_url" NEXT_PUBLIC_SITE_URL="$site_url" \
    docker compose --progress quiet -p polka-staging -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

staging_validate_env_file() {
  local file="$1"
  [[ -f "$file" ]] || {
    echo "Staging env file not found: $file" >&2
    return 1
  }
  case "$file" in
    *.env.production|*/.env.production)
      echo "Staging refuses .env.production." >&2
      return 1
      ;;
  esac

  local staging domain site_url auth_url secret token password db_name db_url mailbox live_social live_ai
  staging="$(staging_env_get "$file" POLKA_STAGING)"
  domain="$(staging_env_get "$file" SITE_DOMAIN)"
  site_url="$(staging_env_get "$file" NEXT_PUBLIC_SITE_URL)"
  auth_url="$(staging_env_get "$file" AUTH_URL)"
  secret="$(staging_env_get "$file" AUTH_SECRET)"
  token="$(staging_env_get "$file" TOKEN_ENCRYPTION_KEY)"
  password="$(staging_env_get "$file" POSTGRES_PASSWORD)"
  db_name="$(staging_env_get "$file" POSTGRES_DB)"
  db_url="$(staging_env_get "$file" DATABASE_URL)"
  mailbox="$(staging_env_get "$file" AUTH_DEV_MAILBOX)"
  live_social="$(staging_env_get "$file" SOCIAL_PUBLISH_LIVE)"
  live_ai="$(staging_env_get "$file" AI_LIVE_ENABLED)"

  if [[ "$staging" != "true" ]]; then
    echo "POLKA_STAGING=true is required in the staging env file." >&2
    return 1
  fi
  if [[ "$domain" == *24dom-po-polochkam.ru* || "$site_url" == *24dom-po-polochkam.ru* || "$auth_url" == *24dom-po-polochkam.ru* || "$domain" == *24dom-po-polockam.ru* || "$site_url" == *24dom-po-polockam.ru* || "$auth_url" == *24dom-po-polockam.ru* ]]; then
    echo "Staging refuses the POLKA production domain." >&2
    return 1
  fi
  if [[ "$site_url" != "http://127.0.0.1:8080" && "$site_url" != "http://localhost:8080" ]]; then
    echo "Staging NEXT_PUBLIC_SITE_URL must be http://127.0.0.1:8080." >&2
    return 1
  fi
  if [[ -n "$auth_url" && "$auth_url" != "$site_url" ]]; then
    echo "AUTH_URL must match NEXT_PUBLIC_SITE_URL." >&2
    return 1
  fi
  if [[ ${#secret} -lt 32 || "$secret" == *replace-with* ]]; then
    echo "AUTH_SECRET must be a random string at least 32 characters." >&2
    return 1
  fi
  if [[ ${#token} -lt 32 || "$token" == *replace-with* ]]; then
    echo "TOKEN_ENCRYPTION_KEY must be a random string at least 32 characters." >&2
    return 1
  fi
  if [[ "$token" == "$secret" ]]; then
    echo "TOKEN_ENCRYPTION_KEY must be different from AUTH_SECRET." >&2
    return 1
  fi
  if [[ -z "$password" || "$password" == *replace-with* ]]; then
    echo "Set POSTGRES_PASSWORD in the staging env file." >&2
    return 1
  fi
  if [[ ! "$password" =~ ^[A-Za-z0-9._~-]+$ ]]; then
    echo "POSTGRES_PASSWORD must use URL-safe characters." >&2
    return 1
  fi
  if [[ "$db_name" != "polka_staging" ]]; then
    echo "Staging POSTGRES_DB must be polka_staging." >&2
    return 1
  fi
  if [[ "$db_url" != *"@postgres:5432/polka_staging" ]]; then
    echo "Staging DATABASE_URL must target compose host postgres and database polka_staging." >&2
    return 1
  fi
  if [[ "$live_social" == "true" ]]; then
    echo "SOCIAL_PUBLISH_LIVE cannot be enabled on staging." >&2
    return 1
  fi
  if [[ "$live_ai" == "true" ]]; then
    echo "AI_LIVE_ENABLED cannot be enabled on staging." >&2
    return 1
  fi
  if [[ "$mailbox" != "true" ]]; then
    echo "Isolated staging expects AUTH_DEV_MAILBOX=true for registration checks." >&2
    return 1
  fi
}

staging_wait_http_health() {
  local url="${1:-$STAGING_BASE_URL/api/health}"
  local attempts="${2:-40}"
  local i
  for i in $(seq 1 "$attempts"); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 3
  done
  echo "Staging health check failed: $url" >&2
  return 1
}
