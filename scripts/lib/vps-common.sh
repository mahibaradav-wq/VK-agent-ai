#!/usr/bin/env bash
# Shared helpers for VPS backup, restore, migrate, pull and rollback.
# Never print secret values. Never use production DATABASE_URL in probe mode.

umask 077

vps_root() {
  cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  pwd
}

vps_env_get() {
  local file="$1" key="$2"
  awk -F= -v key="$key" '$1==key {print substr($0, index($0,"=")+1); exit}' "$file"
}

vps_require_cmd() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || {
      echo "Required command not found: $name" >&2
      return 1
    }
  done
}

vps_require_file() {
  local path
  for path in "$@"; do
    [[ -f "$path" ]] || {
      echo "Required file not found: $path" >&2
      return 1
    }
  done
}

# Probe mode is never trusted by itself. Isolated PostgreSQL is allowed only when
# host, port, user and database all match a local test allowlist and the host
# resolves only to loopback. Fail before any client talks to PostgreSQL.
# Never print passwords or connection URLs.

vps_probe_python() {
  python3 -c 'import ipaddress, os, re, socket, sys
from urllib.parse import unquote, urlparse

ALLOWED_HOSTS = {"localhost", "postgres"}
ALLOWED_PORTS = {5432}
ALLOWED_USERS = {"polka"}
DB_RE = re.compile(r"^polka_vps_probe(_[A-Za-z0-9]+)*$")
# Maintenance DBs only: used to CREATE/DROP isolated polka_vps_probe_* databases.
HARNESS_ADMIN_DB_RE = re.compile(r"^(postgres|polka_social)$")

def fail(message):
    print(message, file=sys.stderr)
    raise SystemExit(1)

def normalize_host(host):
    host = (host or "").strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    return host

def is_ip(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False

def is_loopback_ip(host):
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False

def host_allowlisted(host):
    host = normalize_host(host)
    if not host:
        return False
    if is_ip(host):
        return is_loopback_ip(host)
    return host in ALLOWED_HOSTS

def check_host(host):
    host = normalize_host(host)
    if not host:
        fail("Probe host is missing.")
    if is_ip(host):
        if not is_loopback_ip(host):
            fail("Probe host is not a loopback address.")
        return
    if host not in ALLOWED_HOSTS:
        fail("Probe host is not on the isolated allowlist.")
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        fail("Probe host cannot be resolved; refusing.")
    if not infos:
        fail("Probe host cannot be resolved; refusing.")
    for info in infos:
        ip = info[4][0]
        if "%" in ip:
            ip = ip.split("%", 1)[0]
        if not is_loopback_ip(ip):
            fail("Probe host does not resolve only to loopback.")

def check_fields(host, port, user, database):
    check_host(host)
    try:
        port_n = int(port)
    except (TypeError, ValueError):
        fail("Probe port is not allowed.")
    if port_n not in ALLOWED_PORTS:
        fail("Probe port is not allowed.")
    if (user or "") not in ALLOWED_USERS:
        fail("Probe user is not allowed.")
    if not DB_RE.fullmatch(database or ""):
        fail("Probe database name is not an isolated test database.")

def parse_url():
    raw = os.environ.get("PROBE_DATABASE_URL") or ""
    if not raw.strip():
        fail("Probe DATABASE_URL is missing.")
    if "?" in raw or "#" in raw:
        fail("Probe DATABASE_URL must not include query parameters.")
    parsed = urlparse(raw)
    if parsed.scheme not in {"postgres", "postgresql"}:
        fail("Probe DATABASE_URL scheme is not allowed.")
    host = parsed.hostname or ""
    if parsed.port is None:
        fail("Probe port is not allowed.")
    user = unquote(parsed.username or "")
    database = unquote((parsed.path or "").lstrip("/"))
    if "/" in database or not database:
        fail("Probe database name is not an isolated test database.")
    check_fields(host, str(parsed.port), user, database)
    return host, str(parsed.port), user, database

def parse_harness_admin_url():
    # Only PROBE_HARNESS_ADMIN_URL. Never fall back to DATABASE_URL or .env.
    raw = os.environ.get("PROBE_HARNESS_ADMIN_URL") or ""
    if not raw.strip():
        fail("PROBE_HARNESS_ADMIN_URL is missing; refusing admin PostgreSQL access.")
    if "?" in raw or "#" in raw:
        fail("Harness admin URL must not include query parameters.")
    parsed = urlparse(raw)
    if parsed.scheme not in {"postgres", "postgresql"}:
        fail("Harness admin URL scheme is not allowed.")
    host = parsed.hostname or ""
    if parsed.port is None:
        fail("Harness admin port is not allowed.")
    user = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    database = unquote((parsed.path or "").lstrip("/"))
    if "/" in database or not database:
        fail("Harness admin database is not allowed.")
    check_host(host)
    try:
        port_n = int(parsed.port)
    except (TypeError, ValueError):
        fail("Harness admin port is not allowed.")
    if port_n not in ALLOWED_PORTS:
        fail("Harness admin port is not allowed.")
    if user not in ALLOWED_USERS:
        fail("Harness admin user is not allowed.")
    if not HARNESS_ADMIN_DB_RE.fullmatch(database):
        fail("Harness admin database is not a local maintenance database.")
    return host, str(parsed.port), user, password, database

def build_probe_database_url(probe_db):
    if not DB_RE.fullmatch(probe_db or ""):
        fail("Probe database name is not an isolated test database.")
    host, port, user, password, _admin_db = parse_harness_admin_url()
    # Rebuild without printing intermediate secrets to stderr.
    from urllib.parse import quote, urlunparse
    netloc = "%s:%s@%s:%s" % (quote(user, safe=""), quote(password, safe=""), host, port)
    return urlunparse(("postgresql", netloc, "/" + probe_db, "", "", ""))

mode = sys.argv[1]
if mode == "host-allowlisted":
    raise SystemExit(0 if host_allowlisted(sys.argv[2] if len(sys.argv) > 2 else "") else 1)
if mode == "check-fields":
    if len(sys.argv) < 6:
        fail("Probe connection fields are incomplete.")
    check_fields(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    raise SystemExit(0)
if mode == "parse-url":
    host, port, user, database = parse_url()
    print(host)
    print(port)
    print(user)
    print(database)
    raise SystemExit(0)
if mode == "parse-harness-admin-url":
    host, port, user, password, database = parse_harness_admin_url()
    print(host)
    print(port)
    print(user)
    print(password)
    print(database)
    raise SystemExit(0)
if mode == "build-probe-database-url":
    if len(sys.argv) < 3:
        fail("Probe database name is incomplete.")
    print(build_probe_database_url(sys.argv[2]))
    raise SystemExit(0)
if mode == "check-probe-db-name":
    if len(sys.argv) < 3 or not DB_RE.fullmatch(sys.argv[2] or ""):
        fail("Probe database name is not an isolated test database.")
    raise SystemExit(0)
fail("Unknown probe check.")
' "$@"
}

vps_probe_host_allowlisted() {
  vps_probe_python host-allowlisted "${1:-}"
}

vps_probe_assert_isolated_target() {
  if [[ "${VPS_RUNTIME:-}" != "probe" ]]; then
    echo "Isolated probe checks require VPS_RUNTIME=probe." >&2
    return 1
  fi
  if [[ -z "${PROBE_PGHOST:-}" || -z "${PROBE_PGPORT:-}" || -z "${PROBE_PGUSER:-}" || -z "${PROBE_PGDATABASE:-}" ]]; then
    echo "Probe connection fields are incomplete." >&2
    return 1
  fi
  vps_probe_python check-fields "$PROBE_PGHOST" "$PROBE_PGPORT" "$PROBE_PGUSER" "$PROBE_PGDATABASE"
}

vps_probe_assert_isolated_url() {
  if [[ "${VPS_RUNTIME:-}" != "probe" ]]; then
    echo "Isolated probe checks require VPS_RUNTIME=probe." >&2
    return 1
  fi
  local parsed host port user database
  parsed="$(vps_probe_python parse-url)" || return 1
  host="$(printf '%s\n' "$parsed" | sed -n '1p')"
  port="$(printf '%s\n' "$parsed" | sed -n '2p')"
  user="$(printf '%s\n' "$parsed" | sed -n '3p')"
  database="$(printf '%s\n' "$parsed" | sed -n '4p')"
  if [[ -n "${PROBE_PGHOST:-}" && "$PROBE_PGHOST" != "$host" ]]; then
    echo "Probe host does not match the isolated URL." >&2
    return 1
  fi
  if [[ -n "${PROBE_PGPORT:-}" && "$PROBE_PGPORT" != "$port" ]]; then
    echo "Probe port does not match the isolated URL." >&2
    return 1
  fi
  if [[ -n "${PROBE_PGUSER:-}" && "$PROBE_PGUSER" != "$user" ]]; then
    echo "Probe user does not match the isolated URL." >&2
    return 1
  fi
  if [[ -n "${PROBE_PGDATABASE:-}" && "$PROBE_PGDATABASE" != "$database" ]]; then
    echo "Probe database does not match the isolated URL." >&2
    return 1
  fi
  PROBE_PGHOST="$host"
  PROBE_PGPORT="$port"
  PROBE_PGUSER="$user"
  PROBE_PGDATABASE="$database"
}

# Refuse any inherited libpq / service-file knobs before a client binary starts.
# Defense in depth: callers still launch clients under env -i.
vps_probe_refuse_inherited_libpq() {
  local line key
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    key="${line%%=*}"
    case "$key" in
      PG*)
        echo "Probe refuses inherited libpq environment ($key)." >&2
        return 1
        ;;
    esac
  done < <(printenv)
  return 0
}

vps_probe_note_client() {
  if [[ -n "${PROBE_CLIENT_LOG:-}" ]]; then
    printf '%s\n' "$1" >>"$PROBE_CLIENT_LOG"
  fi
}

vps_probe_clean_env_prefix() {
  # Prints env -i argv prefix for a minimal process environment.
  # Never includes PGHOST/PGHOSTADDR/PGSERVICE*/PGOPTIONS/DATABASE_URL from the parent.
  printf '%s\0' env -i
  printf '%s\0' "PATH=${PATH:?PATH is required for probe clients}"
  if [[ -n "${HOME:-}" ]]; then
    printf '%s\0' "HOME=$HOME"
  else
    printf '%s\0' "HOME=/tmp"
  fi
  [[ -n "${LANG:-}" ]] && printf '%s\0' "LANG=$LANG"
  [[ -n "${LC_ALL:-}" ]] && printf '%s\0' "LC_ALL=$LC_ALL"
  [[ -n "${LC_CTYPE:-}" ]] && printf '%s\0' "LC_CTYPE=$LC_CTYPE"
  [[ -n "${TMPDIR:-}" ]] && printf '%s\0' "TMPDIR=$TMPDIR"
  [[ -n "${TERM:-}" ]] && printf '%s\0' "TERM=$TERM"
}

# Run psql / pg_dump / pg_isready / pg_restore against the allowlisted probe target only.
# Usage: vps_probe_exec <client> [client-args...]
vps_probe_exec() {
  local client="${1:-}"
  shift || true
  case "$client" in
    psql|pg_dump|pg_isready|pg_restore) ;;
    *)
      echo "Unsupported probe PostgreSQL client." >&2
      return 1
      ;;
  esac
  vps_probe_assert_isolated_target || return 1
  vps_probe_refuse_inherited_libpq || return 1
  command -v "$client" >/dev/null 2>&1 || {
    echo "Required command not found: $client" >&2
    return 1
  }

  local -a run_env=()
  local -a run_cmd=()
  local item
  while IFS= read -r -d '' item; do
    run_env+=("$item")
  done < <(vps_probe_clean_env_prefix)
  if [[ -n "${PROBE_PGPASSWORD:-}" ]]; then
    run_env+=("PGPASSWORD=$PROBE_PGPASSWORD")
  fi
  run_cmd=("${run_env[@]}" "$client"
    -h "$PROBE_PGHOST"
    -p "$PROBE_PGPORT"
    -U "$PROBE_PGUSER"
    -d "$PROBE_PGDATABASE"
    "$@")

  vps_probe_note_client "$client"
  "${run_cmd[@]}"
}

# Prisma migrate under env -i with only the validated PROBE_DATABASE_URL.
vps_probe_migrate_deploy() {
  local root="${1:?probe migrate root required}"
  vps_probe_assert_isolated_url || return 1
  vps_probe_refuse_inherited_libpq || return 1
  [[ -d "$root" ]] || {
    echo "Probe migrate root is missing." >&2
    return 1
  }
  command -v npx >/dev/null 2>&1 || {
    echo "Required command not found: npx" >&2
    return 1
  }

  local -a run_env=()
  local item
  while IFS= read -r -d '' item; do
    run_env+=("$item")
  done < <(vps_probe_clean_env_prefix)
  run_env+=("DATABASE_URL=$PROBE_DATABASE_URL")
  # Node/npm need a writable cache when HOME is minimal.
  if [[ -n "${npm_config_cache:-}" ]]; then
    run_env+=("npm_config_cache=$npm_config_cache")
  fi
  if [[ -n "${NPM_CONFIG_CACHE:-}" ]]; then
    run_env+=("NPM_CONFIG_CACHE=$NPM_CONFIG_CACHE")
  fi

  vps_probe_note_client "prisma-migrate-deploy"
  (
    cd "$root"
    "${run_env[@]}" npx prisma migrate deploy
  )
}

# --- Harness admin CREATE/DROP (test suite only) ---
# Uses PROBE_HARNESS_ADMIN_URL exclusively. Never reads .env or DATABASE_URL.

vps_harness_assert_admin_url() {
  vps_probe_python parse-harness-admin-url >/dev/null
}

vps_harness_admin_exec() {
  local client="${1:-}"
  shift || true
  case "$client" in
    psql) ;;
    *)
      echo "Unsupported harness admin PostgreSQL client." >&2
      return 1
      ;;
  esac
  vps_probe_refuse_inherited_libpq || return 1
  command -v "$client" >/dev/null 2>&1 || {
    echo "Required command not found: $client" >&2
    return 1
  }

  local parsed host port user password database
  parsed="$(vps_probe_python parse-harness-admin-url)" || return 1
  host="$(printf '%s\n' "$parsed" | sed -n '1p')"
  port="$(printf '%s\n' "$parsed" | sed -n '2p')"
  user="$(printf '%s\n' "$parsed" | sed -n '3p')"
  password="$(printf '%s\n' "$parsed" | sed -n '4p')"
  database="$(printf '%s\n' "$parsed" | sed -n '5p')"

  local -a run_env=()
  local item
  while IFS= read -r -d '' item; do
    run_env+=("$item")
  done < <(vps_probe_clean_env_prefix)
  if [[ -n "$password" ]]; then
    run_env+=("PGPASSWORD=$password")
  fi

  vps_probe_note_client "harness-$client"
  "${run_env[@]}" "$client" \
    -h "$host" \
    -p "$port" \
    -U "$user" \
    -d "$database" \
    "$@"
}

vps_harness_prepare_probe_database() {
  local name="${1:?probe database name required}"
  vps_probe_python check-probe-db-name "$name" || return 1
  vps_probe_refuse_inherited_libpq || return 1
  vps_harness_admin_exec psql -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$name' AND pid <> pg_backend_pid();" >/dev/null || true
  vps_harness_admin_exec psql -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$name\";" >/dev/null || return 1
  vps_harness_admin_exec psql -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$name\";" >/dev/null || return 1

  local parsed host port user password
  parsed="$(vps_probe_python parse-harness-admin-url)" || return 1
  host="$(printf '%s\n' "$parsed" | sed -n '1p')"
  port="$(printf '%s\n' "$parsed" | sed -n '2p')"
  user="$(printf '%s\n' "$parsed" | sed -n '3p')"
  password="$(printf '%s\n' "$parsed" | sed -n '4p')"
  PROBE_PGHOST="$host"
  PROBE_PGPORT="$port"
  PROBE_PGUSER="$user"
  PROBE_PGPASSWORD="$password"
  PROBE_PGDATABASE="$name"
  PROBE_DATABASE_URL="$(vps_probe_python build-probe-database-url "$name")" || return 1
}

vps_harness_drop_probe_database() {
  local name="${1:?probe database name required}"
  vps_probe_python check-probe-db-name "$name" || return 1
  vps_probe_refuse_inherited_libpq || return 1
  vps_harness_admin_exec psql -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$name' AND pid <> pg_backend_pid();" >/dev/null || true
  vps_harness_admin_exec psql -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$name\";" >/dev/null || return 1
}

vps_check_free_bytes() {
  local path="$1"
  local needed="${MIN_FREE_BYTES:-268435456}"
  if [[ ! "$needed" =~ ^[0-9]+$ ]]; then
    echo "MIN_FREE_BYTES must be a non-negative integer." >&2
    return 1
  fi
  local probe="$path"
  while [[ ! -e "$probe" && "$probe" != "/" && "$probe" != "." ]]; do
    probe="$(dirname "$probe")"
  done
  [[ -e "$probe" ]] || probe="."
  local available
  available="$(df -Pk "$probe" | awk 'NR==2 {print $4 * 1024}')"
  if (( available < needed )); then
    echo "Not enough free space at $path (need ${needed} bytes)." >&2
    return 1
  fi
}

vps_require_free_bytes() {
  local path="$1"
  vps_check_free_bytes "$path" || return 1
  mkdir -p "$path"
}

vps_validate_password_charset() {
  local password="$1"
  [[ "$password" =~ ^[A-Za-z0-9._~-]+$ ]] || {
    echo "POSTGRES_PASSWORD must use URL-safe characters (A-Z a-z 0-9 . _ ~ -) so DATABASE_URL interpolation stays valid." >&2
    return 1
  }
}

vps_validate_production_env_file() {
  local file="$1"
  vps_require_file "$file" || return 1
  local domain secret password token site_url auth_url mailbox live_ai hard_limit acme_email
  domain="$(vps_env_get "$file" SITE_DOMAIN)"
  secret="$(vps_env_get "$file" AUTH_SECRET)"
  password="$(vps_env_get "$file" POSTGRES_PASSWORD)"
  token="$(vps_env_get "$file" TOKEN_ENCRYPTION_KEY)"
  site_url="$(vps_env_get "$file" NEXT_PUBLIC_SITE_URL)"
  auth_url="$(vps_env_get "$file" AUTH_URL)"
  mailbox="$(vps_env_get "$file" AUTH_DEV_MAILBOX)"
  live_ai="$(vps_env_get "$file" AI_LIVE_ENABLED)"
  hard_limit="$(vps_env_get "$file" AI_MONTHLY_HARD_LIMIT)"
  acme_email="$(vps_env_get "$file" ACME_EMAIL)"

  if [[ -z "$domain" || "$domain" == "example.com" || "$domain" == *your-domain* ]]; then
    echo "Set a real SITE_DOMAIN in the production env file (domain only, no https://)." >&2
    return 1
  fi
  if [[ "$domain" == *24dom-po-polockam.ru* ]]; then
    echo "SITE_DOMAIN uses a misspelled POLKA host." >&2
    return 1
  fi
  if [[ -z "$acme_email" || "$acme_email" != *@* || "$acme_email" == *@example.com || "$acme_email" == *replace-with* ]]; then
    echo "Set a real ACME_EMAIL in the production env file for Let's Encrypt." >&2
    return 1
  fi
  if [[ ${#secret} -lt 32 || "$secret" == *replace-with* ]]; then
    echo "AUTH_SECRET must be a random string at least 32 characters." >&2
    return 1
  fi
  if [[ -z "$password" || "$password" == *replace-with* ]]; then
    echo "Set POSTGRES_PASSWORD in the production env file." >&2
    return 1
  fi
  vps_validate_password_charset "$password" || return 1
  if [[ ${#token} -lt 32 || "$token" == *replace-with* ]]; then
    echo "TOKEN_ENCRYPTION_KEY is required in production and must be at least 32 characters." >&2
    return 1
  fi
  if [[ "$token" == "$secret" ]]; then
    echo "TOKEN_ENCRYPTION_KEY must be different from AUTH_SECRET." >&2
    return 1
  fi
  if [[ "$site_url" != "https://$domain" ]]; then
    echo "NEXT_PUBLIC_SITE_URL must be https://\$SITE_DOMAIN with no trailing slash." >&2
    return 1
  fi
  if [[ -z "$auth_url" || "$auth_url" != "$site_url" ]]; then
    echo "AUTH_URL must match NEXT_PUBLIC_SITE_URL and must not include /app." >&2
    return 1
  fi
  if [[ "$mailbox" == "true" ]]; then
    echo "AUTH_DEV_MAILBOX cannot be enabled on public hosting." >&2
    return 1
  fi
  if [[ "$live_ai" == "true" ]]; then
    if [[ ! "$hard_limit" =~ ^[1-9][0-9]*$ ]]; then
      echo "AI_LIVE_ENABLED=true requires AI_MONTHLY_HARD_LIMIT as a positive integer. Leave both unset until the owner approves paid calls." >&2
      return 1
    fi
  fi
}

vps_compose() {
  # Progress lines must not land on stdout: backup/restore pipe tar and pg_dump through compose.
  # Host AUTH_URL must not override the env file during Compose interpolation.
  local auth_url site_url
  auth_url="$(vps_env_get "$ENV_FILE" AUTH_URL)"
  site_url="$(vps_env_get "$ENV_FILE" NEXT_PUBLIC_SITE_URL)"
  if [[ -n "$auth_url" ]]; then
    AUTH_URL="$auth_url" NEXT_PUBLIC_SITE_URL="${site_url:-$NEXT_PUBLIC_SITE_URL}" \
      docker compose --progress quiet -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
  else
    docker compose --progress quiet -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
  fi
}

vps_postgres_running() {
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    vps_probe_exec pg_isready >/dev/null 2>&1
    return
  fi
  [[ -n "$(vps_compose ps -q postgres 2>/dev/null)" ]]
}

vps_service_running() {
  local name="$1"
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    [[ -f "$PROBE_STATE_DIR/${name}.running" ]]
    return
  fi
  [[ -n "$(vps_compose ps -q "$name" 2>/dev/null)" ]]
}

vps_mark_service() {
  local name="$1" state="$2"
  mkdir -p "$PROBE_STATE_DIR"
  if [[ "$state" == "running" ]]; then
    : >"$PROBE_STATE_DIR/${name}.running"
  else
    rm -f "$PROBE_STATE_DIR/${name}.running"
  fi
}

vps_stop_writers() {
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    if [[ "${PROBE_FAIL_STOP_WRITERS_AFTER_FIRST:-false}" == "true" && -f "$PROBE_STATE_DIR/.stop-writers-called" ]]; then
      echo "Simulated inability to confirm app and worker are stopped." >&2
      return 1
    fi
    if [[ "${PROBE_FAIL_STOP_WRITERS_AFTER_FIRST:-false}" == "true" ]]; then
      mkdir -p "$PROBE_STATE_DIR"
      : >"$PROBE_STATE_DIR/.stop-writers-called"
    fi
    vps_mark_service app stopped
    vps_mark_service worker stopped
    return 0
  fi
  vps_compose stop app worker >/dev/null
}

vps_restart_writers() {
  local failed=0
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    if [[ "${PROBE_FAIL_RESTART:-}" == "true" ]]; then
      echo "WARNING: could not restart all services; inspect probe state." >&2
      return 1
    fi
    [[ "${APP_WAS_RUNNING:-false}" == true ]] && vps_mark_service app running
    [[ "${WORKER_WAS_RUNNING:-false}" == true ]] && vps_mark_service worker running
    return 0
  fi
  if [[ "${APP_WAS_RUNNING:-false}" == true ]]; then
    vps_compose up -d app >/dev/null || failed=1
  fi
  if [[ "${WORKER_WAS_RUNNING:-false}" == true ]]; then
    vps_compose up -d worker >/dev/null || failed=1
  fi
  if (( failed != 0 )); then
    echo "WARNING: could not restart all services; inspect docker compose status." >&2
    return 1
  fi
}

vps_dump_database() {
  local dest="$1"
  if [[ "${PROBE_FAIL_DUMP:-}" == "true" ]]; then
    echo "Simulated dump failure." >&2
    return 1
  fi
  if [[ "${BACKUP_PAUSE_SECONDS:-0}" =~ ^[1-9][0-9]*$ ]]; then
    sleep "$BACKUP_PAUSE_SECONDS"
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    # Plain SQL so a newer client can restore into PostgreSQL 16 (custom dumps
    # from PG17+ emit SET transaction_timeout, which 16 rejects).
    vps_probe_exec pg_dump --format=plain --no-owner --no-acl \
      | grep -v transaction_timeout >"$dest"
    return
  fi
  vps_compose exec -T postgres sh -lc 'pg_dump -Fc --no-owner --no-acl -U "$POSTGRES_USER" "$POSTGRES_DB"' >"$dest"
}

vps_list_dump() {
  local dump="$1"
  if [[ "${PROBE_FAIL_DUMP_VALIDATE:-false}" == "true" ]]; then
    echo "Simulated PostgreSQL dump validation failure." >&2
    return 1
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    if grep -q '^-- PostgreSQL database dump' "$dump"; then
      return 0
    fi
    echo "Probe dump is not a readable PostgreSQL SQL dump." >&2
    return 1
  fi
  vps_compose exec -T postgres pg_restore --list <"$dump" >/dev/null
}

vps_reset_public_schema() {
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    vps_probe_exec psql -v ON_ERROR_STOP=1 \
      -c 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO CURRENT_USER; GRANT ALL ON SCHEMA public TO public;' >/dev/null
    return
  fi
  vps_compose exec -T postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO CURRENT_USER; GRANT ALL ON SCHEMA public TO public;"' >/dev/null
}

vps_restore_database() {
  local dump="$1"
  if [[ "${PROBE_FAIL_RESTORE_DB:-}" == "true" ]]; then
    echo "Simulated PostgreSQL restore failure." >&2
    return 1
  fi
  vps_reset_public_schema || return 1
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    vps_probe_exec psql -v ON_ERROR_STOP=1 -f "$dump" >/dev/null
    return
  fi
  vps_compose exec -T postgres sh -lc 'pg_restore --no-owner --no-privileges --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <"$dump"
}

vps_verify_database() {
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    vps_probe_exec psql -v ON_ERROR_STOP=1 -c 'SELECT 1 FROM "_prisma_migrations" LIMIT 1;' >/dev/null
    return
  fi
  vps_compose exec -T postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "SELECT 1 FROM \"_prisma_migrations\" LIMIT 1;"' >/dev/null
}

vps_validate_media_archive() {
  local archive="${1:?media archive path required}"
  python3 - "$archive" <<'PY'
import posixpath
import sys
import tarfile

archive_path = sys.argv[1]
seen = set()
try:
    with tarfile.open(archive_path, "r:gz") as bundle:
        for member in bundle.getmembers():
            name = member.name
            if not name or name.startswith("/") or "\\" in name:
                raise ValueError("Media archive contains an absolute or invalid path.")
            parts = name.split("/")
            if any(part == ".." for part in parts):
                raise ValueError("Media archive contains a parent-directory traversal path.")
            normalized = posixpath.normpath(name)
            if normalized == ".." or normalized.startswith("../"):
                raise ValueError("Media archive path escapes its root.")
            if normalized in seen:
                raise ValueError("Media archive contains duplicate paths.")
            seen.add(normalized)
            if not (member.isfile() or member.isdir()):
                raise ValueError("Media archive may contain regular files and directories only.")
except (OSError, tarfile.TarError, ValueError) as error:
    print(str(error), file=sys.stderr)
    raise SystemExit(1)
PY
}

vps_archive_media() {
  local dest="$1"
  local source
  if [[ "${PROBE_FAIL_TAR:-}" == "true" ]]; then
    echo "Simulated media archive failure." >&2
    return 1
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    source="${PROBE_MEDIA_DIR:?PROBE_MEDIA_DIR is required in probe mode}"
    if [[ ! -d "$source" ]]; then
      echo "Media directory is missing: $source" >&2
      return 1
    fi
    tar -czf "$dest" -C "$source" .
    vps_validate_media_archive "$dest"
    return
  fi
  vps_compose run --rm --no-deps -T --entrypoint sh app -lc 'test -d /app/data/media && tar -czf - -C /app/data/media .' >"$dest"
  vps_validate_media_archive "$dest"
}

vps_extract_media() {
  local archive="$1" source staging backup staging_name backup_name marker
  if [[ "${PROBE_FAIL_RESTORE_MEDIA:-}" == "true" ]]; then
    echo "Simulated media extract failure." >&2
    return 1
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    source="${PROBE_MEDIA_DIR:?PROBE_MEDIA_DIR is required in probe mode}"
    mkdir -p "$source"
    [[ -d "$source" && ! -L "$source" ]] || { echo "Media restore target must be a real directory." >&2; return 1; }
    staging="$(mktemp -d "$source/.restore-staging.XXXXXX")" || return 1
    backup="$(mktemp -d "$source/.restore-previous.XXXXXX")" || { rm -rf -- "$staging"; return 1; }
    if ! tar -xzf "$archive" -C "$staging"; then
      rm -rf -- "$staging" "$backup"
      echo "Media archive extraction failed; existing media was not changed." >&2
      return 1
    fi
    marker="${PROBE_STATE_DIR:?PROBE_STATE_DIR is required in probe mode}/.restore-media-failure-injected"
    if [[ "${PROBE_FAIL_RESTORE_MEDIA_AFTER_STAGE:-false}" == "true" && ! -e "$marker" ]]; then
      : >"$marker"
      rm -rf -- "$staging" "$backup"
      echo "Simulated failure after media staging; existing media was not changed." >&2
      return 1
    fi
    staging_name="$(basename "$staging")"
    backup_name="$(basename "$backup")"
    if find "$source" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -print -quit | grep -q .; then
      if ! find "$source" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -exec mv -t "$backup" -- {} +; then
        if find "$backup" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
          find "$backup" -mindepth 1 -maxdepth 1 -exec mv -t "$source" -- {} + || echo "WARNING: original media remains in $backup; manual recovery is required." >&2
        fi
        rm -rf -- "$staging"
        rmdir "$backup" 2>/dev/null || true
        return 1
      fi
    fi
    marker="${PROBE_STATE_DIR:?PROBE_STATE_DIR is required in probe mode}/.restore-media-commit-failure-injected"
    if [[ "${PROBE_FAIL_RESTORE_MEDIA_DURING_COMMIT:-false}" == "true" && ! -e "$marker" ]]; then
      : >"$marker"
      if find "$backup" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
        find "$backup" -mindepth 1 -maxdepth 1 -exec mv -t "$source" -- {} + || echo "WARNING: original media remains in $backup; manual recovery is required." >&2
      fi
      rm -rf -- "$staging"
      rmdir "$backup" 2>/dev/null || true
      echo "Simulated media commit failure; original media was restored from backup." >&2
      return 1
    fi
    if find "$staging" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
      if ! find "$staging" -mindepth 1 -maxdepth 1 -exec mv -t "$source" -- {} +; then
        find "$source" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -exec rm -rf -- {} + || true
        if find "$backup" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
          find "$backup" -mindepth 1 -maxdepth 1 -exec mv -t "$source" -- {} + || echo "WARNING: original media remains in $backup; manual recovery is required." >&2
        fi
        rm -rf -- "$staging"
        rmdir "$backup" 2>/dev/null || true
        return 1
      fi
    fi
    rmdir "$staging"
    rm -rf -- "$backup" || echo "WARNING: previous media backup remains at $backup." >&2
    return 0
  fi
  vps_compose run --rm --no-deps -T --entrypoint sh app -lc '
    set -eu
    root=/app/data/media
    test -d "$root" && test ! -L "$root"
    staging=$(mktemp -d "$root/.restore-staging.XXXXXX")
    backup=$(mktemp -d "$root/.restore-previous.XXXXXX")
    if ! tar -xzf - -C "$staging"; then
      rm -rf -- "$staging" "$backup"
      echo "Media archive extraction failed; existing media was not changed." >&2
      exit 1
    fi
    staging_name=$(basename "$staging")
    backup_name=$(basename "$backup")
    if find "$root" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -print -quit | grep -q .; then
      if ! find "$root" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -exec mv -t "$backup" -- {} +; then
        if find "$backup" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
          find "$backup" -mindepth 1 -maxdepth 1 -exec mv -t "$root" -- {} + || echo "WARNING: original media remains in $backup; manual recovery is required." >&2
        fi
        rm -rf -- "$staging"
        rmdir "$backup" 2>/dev/null || true
        exit 1
      fi
    fi
    if find "$staging" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
      if ! find "$staging" -mindepth 1 -maxdepth 1 -exec mv -t "$root" -- {} +; then
        find "$root" -mindepth 1 -maxdepth 1 ! -name "$staging_name" ! -name "$backup_name" -exec rm -rf -- {} + || true
        if find "$backup" -mindepth 1 -maxdepth 1 -print -quit | grep -q .; then
          find "$backup" -mindepth 1 -maxdepth 1 -exec mv -t "$root" -- {} + || echo "WARNING: original media remains in $backup; manual recovery is required." >&2
        fi
        rm -rf -- "$staging"
        rmdir "$backup" 2>/dev/null || true
        exit 1
      fi
    fi
    rmdir "$staging"
    rm -rf -- "$backup" || echo "WARNING: previous media backup remains at $backup." >&2
  ' <"$archive"
}
vps_backup_timestamp_from_name() {
  local name="$1"
  if [[ "$name" =~ ([0-9]{8}T[0-9]{6}Z) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

vps_same_backup_set() {
  local db_name media_name manifest_name
  db_name="$(basename "$1")"
  media_name="$(basename "$2")"
  manifest_name="$(basename "$3")"
  local db_ts media_ts manifest_ts
  db_ts="$(vps_backup_timestamp_from_name "$db_name")" || return 1
  media_ts="$(vps_backup_timestamp_from_name "$media_name")" || return 1
  manifest_ts="$(vps_backup_timestamp_from_name "$manifest_name")" || return 1
  [[ "$db_ts" == "$media_ts" && "$media_ts" == "$manifest_ts" ]]
}

vps_git_clean() {
  local dirty
  dirty="$(git status --porcelain)"
  if [[ -n "$dirty" ]]; then
    echo "Working tree is not clean. Commit or stash local changes before an update." >&2
    return 1
  fi
}

vps_record_sha() {
  local dest="$1"
  git rev-parse HEAD >"$dest"
  chmod 600 "$dest"
}

vps_internal_health() {
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    [[ "${PROBE_FAIL_INTERNAL_HEALTH:-false}" != "true" &&
       -f "$PROBE_STATE_DIR/app.running" &&
       -f "$PROBE_STATE_DIR/worker.running" ]]
    return
  fi
  vps_compose exec -T app node -e "fetch('http://127.0.0.1:3000/api/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
}

vps_wait_for_internal_health() {
  local health_attempts="${HEALTHCHECK_ATTEMPTS:-40}"
  local health_interval="${HEALTHCHECK_INTERVAL_SECONDS:-3}"
  local attempt

  if [[ ! "$health_attempts" =~ ^[1-9][0-9]*$ || ! "$health_interval" =~ ^[1-9][0-9]*$ ]]; then
    echo "HEALTHCHECK_ATTEMPTS and HEALTHCHECK_INTERVAL_SECONDS must be positive integers." >&2
    return 2
  fi

  echo "Waiting for application and worker readiness..."
  for ((attempt = 1; attempt <= health_attempts; attempt++)); do
    if COMPOSE_FILE="${COMPOSE_FILE:-}" ENV_FILE="${ENV_FILE:-}" vps_internal_health; then
      echo "Application and worker readiness passed on attempt $attempt/$health_attempts."
      return 0
    fi
    if ((attempt < health_attempts)); then
      echo "Readiness failed on attempt $attempt/$health_attempts; retrying in ${health_interval}s..." >&2
      sleep "$health_interval"
    fi
  done

  echo "Application and worker did not become ready." >&2
  echo "Inspect docker compose ps and logs before retrying." >&2
  return 1
}

vps_query() {
  local sql="$1"
  if [[ "${PROBE_FAIL_MEDIA_KEYS_QUERY:-}" == "true" && "$sql" == *'FROM "MediaAsset"'* ]]; then
    echo "Simulated media key query failure." >&2
    return 1
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    vps_probe_exec psql -v ON_ERROR_STOP=1 -tAc "$sql"
    return
  fi
  vps_compose exec -T postgres sh -lc "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -v ON_ERROR_STOP=1 -tAc $(printf '%q' "$sql")"
}

vps_snapshot_live_state() {
  local dest_dir="$1"
  local snapshot_runtime="${VPS_SNAPSHOT_RUNTIME:-${VPS_RUNTIME:-compose}}"
  mkdir -p "$dest_dir"
  chmod 700 "$dest_dir"
  (VPS_RUNTIME="$snapshot_runtime" vps_dump_database "$dest_dir/pre-restore.dump") || return 1
  [[ -s "$dest_dir/pre-restore.dump" ]] || {
    echo "Pre-restore database snapshot is empty." >&2
    return 1
  }
  (VPS_RUNTIME="$snapshot_runtime" vps_list_dump "$dest_dir/pre-restore.dump") || {
    echo "Pre-restore database snapshot failed pg_restore validation." >&2
    return 1
  }
  (VPS_RUNTIME="$snapshot_runtime" vps_archive_media "$dest_dir/pre-restore-media.tar.gz") || return 1
  [[ -s "$dest_dir/pre-restore-media.tar.gz" ]] || {
    echo "Pre-restore media snapshot is empty." >&2
    return 1
  }
  vps_validate_media_archive "$dest_dir/pre-restore-media.tar.gz" || return 1
  (
    cd "$dest_dir"
    sha256sum pre-restore.dump pre-restore-media.tar.gz >pre-restore.sha256
  )
  chmod 600 "$dest_dir/pre-restore.dump" "$dest_dir/pre-restore-media.tar.gz" "$dest_dir/pre-restore.sha256"
}

vps_restore_live_snapshot() {
  local dest_dir="$1"
  local manifest_names expected_names file

  for file in pre-restore.dump pre-restore-media.tar.gz pre-restore.sha256; do
    [[ -f "$dest_dir/$file" && ! -L "$dest_dir/$file" && -s "$dest_dir/$file" ]] || {
      echo "Pre-restore safety snapshot is incomplete: $file" >&2
      return 1
    }
  done

  manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$dest_dir/pre-restore.sha256" | sort)"
  expected_names="$(printf '%s\n' pre-restore.dump pre-restore-media.tar.gz | sort)"
  [[ "$manifest_names" == "$expected_names" ]] || {
    echo "Pre-restore safety snapshot manifest does not match its files." >&2
    return 1
  }

  (
    cd "$dest_dir"
    sha256sum --check pre-restore.sha256
  ) || {
    echo "Pre-restore safety snapshot checksum verification failed." >&2
    return 1
  }

  vps_restore_database "$dest_dir/pre-restore.dump" || return 1
  vps_extract_media "$dest_dir/pre-restore-media.tar.gz" || return 1
}

vps_validate_media_storage_key() {
  local key="${1:-}"
  if [[ ! "$key" =~ ^[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    echo "Restored media contains an unsafe or unsupported storage key." >&2
    return 1
  fi
}

vps_verify_media_identifiers() {
  if [[ "${PROBE_FAIL_RESTORE_CONSISTENCY:-}" == "true" ]]; then
    echo "Simulated media identifier mismatch." >&2
    return 1
  fi
  local keys key media_root missing=0
  if ! keys="$(vps_query 'SELECT "storageKey" FROM "MediaAsset";')"; then
    echo "Could not read media storage keys from the restored database." >&2
    return 1
  fi
  if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
    media_root="${PROBE_MEDIA_DIR:?PROBE_MEDIA_DIR is required in probe mode}"
    while IFS= read -r key; do
      key="$(echo "$key" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      [[ -z "$key" ]] && continue
      if ! vps_validate_media_storage_key "$key"; then
        missing=1
        continue
      fi
      local media_root_real media_target_real
      media_root_real="$(realpath "$media_root")" || return 1
      media_target_real="$(realpath -e "$media_root_real/$key" 2>/dev/null)" || {
        echo "Restored media is missing storage key: $key" >&2
        missing=1
        continue
      }
      case "$media_target_real" in
        "$media_root_real"/*)
          [[ -f "$media_target_real" ]] || {
            echo "Restored media is not a regular file for storage key: $key" >&2
            missing=1
          }
          ;;
        *)
          echo "Restored media storage key escapes the media directory: $key" >&2
          missing=1
          ;;
      esac
    done <<<"$keys"
    [[ "$missing" -eq 0 ]]
    return
  fi
  vps_compose run --rm --no-deps -T --entrypoint sh app -lc '
    set -eu
    missing=0
    if command -v psql >/dev/null 2>&1; then
      :
    fi
    test -d /app/data/media
  ' || return 1
  if ! keys="$(vps_query 'SELECT "storageKey" FROM "MediaAsset";')"; then
    echo "Could not read media storage keys from the restored database." >&2
    return 1
  fi
  while IFS= read -r key; do
    key="$(echo "$key" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -z "$key" ]] && continue
    if ! vps_validate_media_storage_key "$key"; then
      missing=1
      continue
    fi
    if ! vps_compose run --rm --no-deps -T --entrypoint sh app -lc '
      set -eu
      root="$(realpath /app/data/media)"
      target="$(realpath -e "$root/$1")"
      case "$target" in
        "$root"/*) test -f "$target" ;;
        *) echo "Media storage key escapes the media directory." >&2; exit 1 ;;
      esac
    ' sh "$key"; then
      echo "Restored media is missing or outside the media directory for storage key: $key" >&2
      missing=1
    fi
  done <<<"$keys"
  [[ "$missing" -eq 0 ]]
}
