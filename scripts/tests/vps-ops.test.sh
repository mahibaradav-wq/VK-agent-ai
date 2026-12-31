#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

PASS=0
FAIL=0
PROBE_DB=""
WORK=""

log_pass() {
  PASS=$((PASS + 1))
  echo "PASS $1"
}

log_fail() {
  FAIL=$((FAIL + 1))
  echo "FAIL $1" >&2
}

assert_ok() {
  local name="$1"
  shift
  if "$@" >/tmp/vps-ops-cmd.out 2>/tmp/vps-ops-cmd.err; then
    log_pass "$name"
  else
    log_fail "$name"
    cat /tmp/vps-ops-cmd.err >&2 || true
  fi
}

assert_fail() {
  local name="$1"
  shift
  if "$@" >/tmp/vps-ops-cmd.out 2>/tmp/vps-ops-cmd.err; then
    log_fail "$name (expected failure)"
  else
    log_pass "$name"
  fi
}

assert_file_missing() {
  local name="$1" path="$2"
  if [[ -e "$path" ]]; then
    log_fail "$name"
  else
    log_pass "$name"
  fi
}

assert_fail_no_secret() {
  local name="$1" needle="$2"
  shift 2
  if "$@" >/tmp/vps-ops-cmd.out 2>/tmp/vps-ops-cmd.err; then
    log_fail "$name (expected failure)"
    return
  fi
  if grep -F "$needle" /tmp/vps-ops-cmd.out /tmp/vps-ops-cmd.err >/dev/null 2>&1; then
    log_fail "$name leaked secret material"
    return
  fi
  if grep -E 'postgresql://[^[:space:]]+' /tmp/vps-ops-cmd.out /tmp/vps-ops-cmd.err >/dev/null 2>&1; then
    log_fail "$name leaked a database URL"
    return
  fi
  log_pass "$name"
}

assert_block_no_client() {
  local name="$1"
  shift
  local log
  log="$(mktemp /tmp/vps-probe-client.XXXXXX)"
  rm -f "$log"
  if PROBE_CLIENT_LOG="$log" "$@" >/tmp/vps-ops-cmd.out 2>/tmp/vps-ops-cmd.err; then
    log_fail "$name (expected failure)"
    rm -f "$log"
    return
  fi
  if [[ -s "$log" ]]; then
    log_fail "$name launched a PostgreSQL client before refusal"
    cat "$log" >&2 || true
    rm -f "$log"
    return
  fi
  rm -f "$log"
  log_pass "$name"
}

# Successful probe paths must not inherit developer/CI libpq knobs or leftover PROBE_*.
# Keep PROBE_HARNESS_ADMIN_URL — it is the only allowed admin source.
while IFS= read -r __pg_line; do
  __pg_key="${__pg_line%%=*}"
  case "$__pg_key" in
    PG*|PROBE_PG*|PROBE_DATABASE_URL|PROBE_CLIENT_LOG)
      unset "$__pg_key"
      ;;
  esac
done < <(printenv)
unset __pg_line __pg_key VPS_RUNTIME

# shellcheck source=../lib/vps-common.sh
source scripts/lib/vps-common.sh

assert_ok "media storage key accepts generated workspace/project/UUID key" \
  vps_validate_media_storage_key "cworkspace123/cproject456/550e8400-e29b-41d4-a716-446655440000"
assert_fail "media storage key rejects traversal segments" \
  vps_validate_media_storage_key "cworkspace123/cproject456/../../outside"
MEDIA_KEY_PWNED="/tmp/polka-restore-pwned-$$"
assert_fail "media storage key rejects shell metacharacters" \
  vps_validate_media_storage_key "cworkspace123/cproject456/\$(touch $MEDIA_KEY_PWNED)"
assert_file_missing "media key validation did not execute shell payload" "$MEDIA_KEY_PWNED"

MALICIOUS_MEDIA_ARCHIVE="$(mktemp /tmp/polka-malicious-media.XXXXXX)"
python3 - "$MALICIOUS_MEDIA_ARCHIVE" <<'PY'
import io
import sys
import tarfile
with tarfile.open(sys.argv[1], "w:gz") as archive:
    link = tarfile.TarInfo("./escape")
    link.type = tarfile.SYMTYPE
    link.linkname = "/etc/passwd"
    archive.addfile(link)
    payload = b"fixture"
    item = tarfile.TarInfo("./photo.jpg")
    item.size = len(payload)
    archive.addfile(item, io.BytesIO(payload))
PY
assert_fail "media archive rejects symlink members" vps_validate_media_archive "$MALICIOUS_MEDIA_ARCHIVE"
rm -f "$MALICIOUS_MEDIA_ARCHIVE"

cleanup() {
  if [[ -n "$PROBE_DB" ]]; then
    vps_harness_drop_probe_database "$PROBE_DB" >/dev/null 2>&1 || true
  fi
  [[ -n "$WORK" && -d "$WORK" ]] && rm -rf "$WORK"
}
trap cleanup EXIT

bash -n scripts/lib/vps-common.sh
bash -n scripts/backup-vps.sh
bash -n scripts/restore-vps.sh
bash -n scripts/vps-up.sh
bash -n scripts/vps-pull.sh
bash -n scripts/vps-migrate.sh
bash -n scripts/vps-rollback.sh
bash -n scripts/backup-scheduled.sh
bash -n scripts/incident-notify.sh
bash -n scripts/monitor-availability.sh
bash -n scripts/monitor-backup.sh
bash -n scripts/monitor-ops.sh
log_pass "bash -n all VPS scripts"

if grep -nE 'Path\("\.env"\)|os\.environ\.get\("DATABASE_URL"\)|subprocess\.run\(\["psql"' scripts/tests/vps-ops.test.sh \
  | grep -vE 'log_fail|log_pass|assert_|ignores production' >/dev/null; then
  log_fail "harness still has .env/DATABASE_URL fallback or direct subprocess psql"
else
  log_pass "harness has no .env/DATABASE_URL fallback or direct subprocess psql"
fi

assert_ok "localhost with isolated test database" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_ci vps_probe_assert_isolated_target'
assert_ok "127.0.0.1 with isolated test database" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=127.0.0.1 PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe vps_probe_assert_isolated_target'
assert_ok "::1 with isolated test database" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=::1 PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_v6 vps_probe_assert_isolated_target'
assert_ok "CI container hostname is allowlisted" \
  bash -c 'source scripts/lib/vps-common.sh && vps_probe_host_allowlisted postgres'

assert_block_no_client "localhost + PGHOSTADDR public IPv4 is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGHOSTADDR=8.8.8.8 && vps_probe_exec pg_isready'
assert_block_no_client "localhost + PGHOSTADDR public IPv6 is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGHOSTADDR=2001:4860:4860::8888 && vps_probe_exec pg_isready'
assert_block_no_client "localhost + PGHOSTADDR production-like IP is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGHOSTADDR=203.0.113.10 && vps_probe_exec pg_isready'
assert_block_no_client "PGHOSTADDR without PROBE host is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGHOSTADDR=8.8.8.8 && unset PROBE_PGHOST && vps_probe_exec pg_isready'
assert_block_no_client "PGSERVICE with foreign service is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGSERVICE=remote_prod && vps_probe_exec psql -c "SELECT 1"'
assert_block_no_client "PGSERVICEFILE override is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGSERVICEFILE=/tmp/fake-pg-service.conf && vps_probe_exec psql -c "SELECT 1"'
assert_block_no_client "PGOPTIONS override is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGOPTIONS="-c search_path=evil" && vps_probe_exec psql -c "SELECT 1"'
assert_block_no_client "conflicting PGHOST is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGHOST=db.example.test && vps_probe_exec pg_isready'
assert_block_no_client "conflicting PGPORT is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGPORT=6543 && vps_probe_exec pg_isready'
assert_block_no_client "conflicting PGUSER is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGUSER=postgres && vps_probe_exec pg_isready'
assert_block_no_client "conflicting PGDATABASE is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGDATABASE=polka_social && vps_probe_exec pg_isready'
assert_block_no_client "extra PG* channel binding override is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 PGCHANNELBINDING=require && vps_probe_exec pg_isready'
assert_block_no_client "DROP SCHEMA refuses when PGHOSTADDR is set" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_x PROBE_PGPASSWORD=should-not-appear PGHOSTADDR=8.8.8.8 && vps_reset_public_schema'
assert_block_no_client "probe migrate refuses production URL before prisma" \
  env VPS_RUNTIME=probe FIRST_INSTALL=YES \
  PROBE_DATABASE_URL='postgresql://polka:not-a-real-secret@24dom-po-polochkam.ru:5432/polka_social' \
  bash scripts/vps-migrate.sh
assert_block_no_client "probe migrate refuses when PGSERVICE is set" \
  env VPS_RUNTIME=probe FIRST_INSTALL=YES PGSERVICE=remote_prod \
  PROBE_DATABASE_URL='postgresql://polka:not-a-real-secret@127.0.0.1:5432/polka_vps_probe_migrate' \
  bash scripts/vps-migrate.sh
assert_fail "public IPv4 is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=8.8.8.8 PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "public IPv6 is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=2001:4860:4860::8888 PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "unknown DNS hostname is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=db.example.test PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "production hostname is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=24dom-po-polochkam.ru PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "production-like database name is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_social vps_probe_assert_isolated_target'
assert_fail "empty probe host is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST= PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "incorrect probe port is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=1 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "missing probe user is blocked" \
  bash -c 'source scripts/lib/vps-common.sh && VPS_RUNTIME=probe PROBE_PGHOST=localhost PROBE_PGPORT=5432 PROBE_PGUSER= PROBE_PGDATABASE=polka_vps_probe_1 vps_probe_assert_isolated_target'
assert_fail "VPS_RUNTIME=probe is not enough without fields" \
  bash -c 'source scripts/lib/vps-common.sh && unset PROBE_PGHOST PROBE_PGPORT PROBE_PGUSER PROBE_PGDATABASE PROBE_PGPASSWORD PROBE_DATABASE_URL && VPS_RUNTIME=probe vps_probe_assert_isolated_target'
assert_fail "schema drop refuses before isolated target checks" \
  bash -c 'source scripts/lib/vps-common.sh && export VPS_RUNTIME=probe PROBE_PGHOST=8.8.8.8 PROBE_PGPORT=5432 PROBE_PGUSER=polka PROBE_PGDATABASE=polka_vps_probe_x PROBE_PGPASSWORD=should-not-appear && vps_reset_public_schema'
assert_fail_no_secret "probe migrate rejects production URL without leaking secrets" "not-a-real-secret" \
  env VPS_RUNTIME=probe FIRST_INSTALL=YES \
  PROBE_DATABASE_URL='postgresql://polka:not-a-real-secret@24dom-po-polochkam.ru:5432/polka_social' \
  bash scripts/vps-migrate.sh
assert_fail_no_secret "probe migrate rejects production-like database on localhost" "not-a-real-secret" \
  env VPS_RUNTIME=probe FIRST_INSTALL=YES \
  PROBE_DATABASE_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' \
  bash scripts/vps-migrate.sh

if grep -E '24dom-po-polochkam|timeweb' scripts/lib/vps-common.sh >/dev/null; then
  log_fail "probe allowlist must not depend on production hostname substrings"
else
  log_pass "probe allowlist does not use production hostname substrings"
fi
if grep -E 'uses:[[:space:]]*[[:alnum:]_.-]+/ssh-action|appleboy/ssh-action' .github/workflows/deploy-vps.yml >/dev/null; then
  log_fail "GitHub Deploy VPS still has an SSH action"
else
  log_pass "GitHub Deploy VPS cannot SSH"
fi
if grep -E 'up -d --build|docker compose' .github/workflows/deploy-vps.yml >/dev/null; then
  log_fail "GitHub Deploy VPS still rebuilds production services"
else
  log_pass "GitHub Deploy VPS does not rebuild production services"
fi

assert_fail "password with @ is rejected" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_password_charset "ab@cd"'
assert_ok "hex password is accepted" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_password_charset "abcDEF0123._~-"'

assert_fail "restore without confirmation" \
  env -u CONFIRM_RESTORE DB_BACKUP=/tmp/x MEDIA_BACKUP=/tmp/y BACKUP_MANIFEST=/tmp/z \
  bash scripts/restore-vps.sh

assert_fail "migrate without backup proof" bash scripts/vps-migrate.sh

# --- Harness admin URL isolation (before any CREATE/DROP) ---
assert_ok "harness admin URL localhost allowlist" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_assert_admin_url'
assert_ok "harness admin URL 127.0.0.1 allowlist" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@127.0.0.1:5432/postgres' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_assert_admin_url'
assert_ok "harness admin URL ::1 allowlist" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@[::1]:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_assert_admin_url'

assert_block_no_client "harness admin public IPv4 is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@8.8.8.8:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin public IPv6 is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@[2001:4860:4860::8888]:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin production hostname is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@24dom-po-polochkam.ru:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin unknown DNS is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@db.example.test:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_fail_no_secret "harness admin production URL does not leak secrets" "not-a-real-secret" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@24dom-po-polochkam.ru:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin URL with query params is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social?host=/var/run/postgresql' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with PGHOSTADDR is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGHOSTADDR=8.8.8.8 \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with PGSERVICE is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGSERVICE=remote_prod \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with PGSERVICEFILE is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGSERVICEFILE=/tmp/fake.conf \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with conflicting PGHOST is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGHOST=db.example.test \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with conflicting PGPORT is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGPORT=6543 \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with conflicting PGUSER is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGUSER=postgres \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin with conflicting PGDATABASE is blocked" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' PGDATABASE=production \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin missing URL is blocked" \
  env -u PROBE_HARNESS_ADMIN_URL \
  bash -c 'source scripts/lib/vps-common.sh && unset PROBE_HARNESS_ADMIN_URL && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin refuses DATABASE_URL-only fallback" \
  env -u PROBE_HARNESS_ADMIN_URL DATABASE_URL='postgresql://polka:not-a-real-secret@localhost:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && unset PROBE_HARNESS_ADMIN_URL && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness admin refuses production-like maintenance db name" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@localhost:5432/production' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_prepare_probe_database polka_vps_probe_block'
assert_block_no_client "harness DROP refuses invalid admin URL" \
  env PROBE_HARNESS_ADMIN_URL='postgresql://polka:not-a-real-secret@8.8.8.8:5432/polka_social' \
  bash -c 'source scripts/lib/vps-common.sh && vps_harness_drop_probe_database polka_vps_probe_block'
# Create a fake production .env that must never be read by harness admin helpers.
HARNESS_FAKE_ROOT="$(mktemp -d /tmp/polka-harness-fake.XXXXXX)"
cat >"$HARNESS_FAKE_ROOT/.env" <<'EOF'
DATABASE_URL=postgresql://polka:should-not-be-read@24dom-po-polochkam.ru:5432/polka_social
EOF
assert_block_no_client "harness admin ignores production .env fallback" \
  env -u PROBE_HARNESS_ADMIN_URL -u DATABASE_URL \
  bash -c 'cd "'"$HARNESS_FAKE_ROOT"'" && source "'"$ROOT"'/scripts/lib/vps-common.sh" && unset PROBE_HARNESS_ADMIN_URL DATABASE_URL && vps_harness_prepare_probe_database polka_vps_probe_block'
rm -rf "$HARNESS_FAKE_ROOT"

if [[ -z "${PROBE_HARNESS_ADMIN_URL:-}" ]]; then
  echo "PROBE_HARNESS_ADMIN_URL is required for live harness CREATE/DROP (set in CI)." >&2
  exit 1
fi
assert_ok "live harness admin URL is allowlisted" vps_harness_assert_admin_url

PROBE_DB="polka_vps_probe_$$"
WORK="$(mktemp -d /tmp/polka-vps-ops.XXXXXX)"
MEDIA="$WORK/media"
BACKUP="$WORK/backups"
STATE="$WORK/state"
mkdir -p "$MEDIA" "$BACKUP" "$STATE"
echo "cabinet-photo" >"$MEDIA/photo.txt"
: >"$STATE/app.running"
: >"$STATE/worker.running"

assert_ok "harness prepares isolated probe database" vps_harness_prepare_probe_database "$PROBE_DB"

export VPS_RUNTIME=probe
export PROBE_PGHOST PROBE_PGPORT PROBE_PGUSER PROBE_PGPASSWORD PROBE_PGDATABASE
export PROBE_MEDIA_DIR="$MEDIA"
export PROBE_STATE_DIR="$STATE"
export BACKUP_DIR="$BACKUP"
export PROBE_DATABASE_URL

assert_fail "probe backup missing host never reaches PostgreSQL" \
  env -u PROBE_PGHOST VPS_RUNTIME=probe PROBE_PGPORT="$PROBE_PGPORT" PROBE_PGUSER="$PROBE_PGUSER" \
  PROBE_PGDATABASE="$PROBE_PGDATABASE" PROBE_PGPASSWORD="$PROBE_PGPASSWORD" \
  PROBE_MEDIA_DIR="$MEDIA" PROBE_STATE_DIR="$STATE" BACKUP_DIR="$BACKUP" \
  bash scripts/backup-vps.sh

assert_ok "isolated migrate on empty probe db" \
  env FIRST_INSTALL=YES bash scripts/vps-migrate.sh

assert_ok "probe db has Plan table leftover from historical migrations" \
  vps_probe_exec psql -v ON_ERROR_STOP=1 -c 'SELECT 1 FROM "Plan" LIMIT 1;'

common_probe=(
  env
  VPS_RUNTIME=probe
  PROBE_PGHOST="$PROBE_PGHOST"
  PROBE_PGPORT="$PROBE_PGPORT"
  PROBE_PGUSER="$PROBE_PGUSER"
  PROBE_PGPASSWORD="$PROBE_PGPASSWORD"
  PROBE_PGDATABASE="$PROBE_PGDATABASE"
  PROBE_MEDIA_DIR="$MEDIA"
  PROBE_STATE_DIR="$STATE"
  BACKUP_DIR="$BACKUP"
)

flock -n "$BACKUP/.backup-vps.lock" -c "sleep 1" &
backup_lock_pid=$!
sleep 0.2
assert_fail "overlapping backup is rejected by the lock" "${common_probe[@]}" bash scripts/backup-vps.sh
wait "$backup_lock_pid" >/dev/null 2>&1 || true
assert_ok "overlapping backup leaves app running" test -f "$STATE/app.running"
assert_ok "overlapping backup leaves worker running" test -f "$STATE/worker.running"

assert_ok "successful backup" "${common_probe[@]}" bash scripts/backup-vps.sh
mapfile -t first_set < <(ls -1 "$BACKUP"/polka-db-*.dump "$BACKUP"/polka-media-*.tar.gz "$BACKUP"/polka-*.sha256 | sort)
if ((${#first_set[@]} == 3)); then
  log_pass "backup wrote dump, archive, and manifest"
else
  log_fail "backup file set (${#first_set[@]})"
fi
chmod_stat="$(stat -c %a "$BACKUP"/polka-*.sha256 | head -n1)"
if [[ "$chmod_stat" == "600" ]]; then
  log_pass "backup files are mode 600"
else
  log_fail "backup mode $chmod_stat"
fi
if grep -E 'AUTH_SECRET|TOKEN_ENCRYPTION_KEY|POSTGRES_PASSWORD|sk-|Bearer ' "$BACKUP"/* >/dev/null 2>&1; then
  log_fail "backup files mention secret names"
else
  log_pass "backup files do not mention secret names"
fi

assert_ok "second backup keeps the first set" "${common_probe[@]}" bash scripts/backup-vps.sh
if [[ -f "${first_set[0]}" && -f "${first_set[1]}" && -f "${first_set[2]}" ]]; then
  log_pass "previous successful backup retained"
else
  log_fail "previous backup was removed"
fi

dump="$(ls -1t "$BACKUP"/polka-db-*.dump | head -n1)"
media="$(ls -1t "$BACKUP"/polka-media-*.tar.gz | head -n1)"
manifest="$(ls -1t "$BACKUP"/polka-*.sha256 | head -n1)"

echo "changed-after-backup" >"$MEDIA/photo.txt"
vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS vps_probe_marker(id int);' >/dev/null

assert_ok "successful restore retains explicitly requested safety snapshot" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE RESTORE_SNAPSHOT_DIR="$WORK/success-snapshot" \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_ok "explicit pre-restore snapshot dump retained" test -s "$WORK/success-snapshot/pre-restore.dump"
assert_ok "explicit pre-restore media snapshot retained" test -s "$WORK/success-snapshot/pre-restore-media.tar.gz"
assert_ok "explicit pre-restore checksum manifest retained" test -s "$WORK/success-snapshot/pre-restore.sha256"

if grep -q "cabinet-photo" "$MEDIA/photo.txt"; then
  log_pass "restore replaced media content"
else
  log_fail "media restore content"
fi
if vps_probe_exec psql -tAc "SELECT to_regclass('public.vps_probe_marker');" | grep -q vps_probe_marker; then
  log_fail "marker table should not survive restore"
else
  log_pass "database restore dropped post-backup objects"
fi
if [[ -f "$STATE/app.running" && -f "$STATE/worker.running" ]]; then
  log_pass "probe services marked running after successful restore"
else
  log_fail "services not restarted after restore"
fi

assert_fail "existing requested snapshot path rejected before stopping writers" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE RESTORE_SNAPSHOT_DIR="$WORK/success-snapshot" \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" bash scripts/restore-vps.sh
assert_ok "app remains running after invalid snapshot path" test -f "$STATE/app.running"
assert_ok "worker remains running after invalid snapshot path" test -f "$STATE/worker.running"

# Full encrypted recovery drill: age bundle -> verified extraction -> real probe restore -> app/worker readiness.
if command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1; then
  encrypted_backup_dir="$WORK/encrypted-backups"
  recovered_config_dir="$WORK/recovered-config"
  mkdir -m 700 "$encrypted_backup_dir" "$recovered_config_dir"
  age-keygen -o "$WORK/recovery-identity.txt" >"$WORK/recovery-keygen.log" 2>&1
  recovery_recipient="$(grep -Eo 'age1[0-9a-z]+' "$WORK/recovery-keygen.log" | head -n1)"
  if [[ -z "$recovery_recipient" ]]; then
    log_fail "age recovery identity did not produce a recipient"
  else
    printf 'AUTH_SECRET=probe-recovery-only\nTOKEN_ENCRYPTION_KEY=probe-recovery-key\n' >"$WORK/.env.production"
    assert_ok "create encrypted recovery bundle" \
      env BACKUP_DIR="$encrypted_backup_dir" BACKUP_AGE_RECIPIENT="$recovery_recipient" \
      DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
      ENV_FILE="$WORK/.env.production" bash scripts/backup-encrypt.sh
    encrypted_bundle="$encrypted_backup_dir/$(basename "$manifest" .sha256).bundle.tar.gz.age"
    encrypted_bundle_manifest="$encrypted_backup_dir/$(basename "$manifest" .sha256).bundle.sha256"
    vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS encrypted_restore_guard(id int);' >/dev/null
    printf 'tampered-after-encryption\n' >"$MEDIA/photo.txt"
    assert_ok "full encrypted recovery restores database media and configuration" \
      "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
      ENCRYPTED_BACKUP="$encrypted_bundle" BUNDLE_MANIFEST="$encrypted_bundle_manifest" \
      AGE_IDENTITY="$WORK/recovery-identity.txt" RESTORE_CONFIG_OUTPUT="$recovered_config_dir/.env.production" \
      ENV_FILE="$WORK/.env.production" bash scripts/restore-encrypted-backup.sh
    if vps_probe_exec psql -tAc "SELECT to_regclass('public.encrypted_restore_guard');" | grep -q encrypted_restore_guard; then
      log_fail "encrypted recovery did not restore the pre-backup database"
    else
      log_pass "encrypted recovery restored the database dump"
    fi
    if grep -q "cabinet-photo" "$MEDIA/photo.txt"; then
      log_pass "encrypted recovery restored media content"
    else
      log_fail "encrypted recovery media content"
    fi
    if [[ -f "$recovered_config_dir/.env.production" && "$(stat -c '%a' "$recovered_config_dir/.env.production")" == "600" ]] \
      && cmp -s "$WORK/.env.production" "$recovered_config_dir/.env.production"; then
      log_pass "encrypted recovery exported the matching private configuration"
    else
      log_fail "encrypted recovery configuration export"
    fi
    if [[ -f "$STATE/app.running" && -f "$STATE/worker.running" ]]; then
      log_pass "encrypted recovery passed app and worker readiness"
    else
      log_fail "encrypted recovery did not restore app and worker readiness"
    fi
  fi
else
  log_fail "age and age-keygen are required for the full encrypted recovery drill"
fi

# A safety snapshot must be checksum-verified before it can overwrite live state.
vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS vps_snapshot_guard(id int);' >/dev/null
snapshot_check="$WORK/snapshot-check"
assert_ok "create pre-restore safety snapshot" vps_snapshot_live_state "$snapshot_check"

invalid_snapshot="$WORK/invalid-pre-restore-snapshot"
assert_fail "safety snapshot rejects an unreadable PostgreSQL dump" \
  env VPS_RUNTIME=probe PROBE_PGHOST="$PROBE_PGHOST" PROBE_PGPORT="$PROBE_PGPORT" \
  PROBE_PGUSER="$PROBE_PGUSER" PROBE_PGDATABASE="$PROBE_PGDATABASE" \
  PROBE_PGPASSWORD="$PROBE_PGPASSWORD" PROBE_MEDIA_DIR="$MEDIA" PROBE_STATE_DIR="$STATE" \
  PROBE_FAIL_DUMP_VALIDATE=true bash -c 'source scripts/lib/vps-common.sh; vps_snapshot_live_state "$1"' _ "$invalid_snapshot"
assert_file_missing "invalid safety snapshot has no checksum manifest" "$invalid_snapshot/pre-restore.sha256"
rm -rf -- "$invalid_snapshot"
printf '\n-- tampered snapshot\n' >>"$snapshot_check/pre-restore.dump"
if vps_restore_live_snapshot "$snapshot_check" >/tmp/vps-ops-cmd.out 2>/tmp/vps-ops-cmd.err; then
  log_fail "tampered safety snapshot was accepted"
else
  log_pass "tampered safety snapshot rejected"
fi
if vps_probe_exec psql -tAc "SELECT to_regclass('public.vps_snapshot_guard');" | grep -q vps_snapshot_guard; then
  log_pass "snapshot checksum failure did not modify live database"
else
  log_fail "snapshot checksum failure modified live database"
fi

printf 'deadbeef  %s\ndeadbeef  %s\n' "$(basename "$dump")" "$(basename "$media")" >"$WORK/bogus.sha256"
assert_fail "manifest not next to backup files" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$WORK/bogus.sha256" \
  bash scripts/restore-vps.sh

echo "deadbeef  $(basename "$dump")" >"$WORK/bad.sha256"
echo "deadbeef  $(basename "$media")" >>"$WORK/bad.sha256"
cp "$dump" "$WORK/$(basename "$dump")"
cp "$media" "$WORK/$(basename "$media")"
assert_fail "checksum mismatch" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$WORK/$(basename "$dump")" MEDIA_BACKUP="$WORK/$(basename "$media")" BACKUP_MANIFEST="$WORK/bad.sha256" \
  bash scripts/restore-vps.sh

printf 'not-a-tar' >"$WORK/polka-media-20990101T000000Z.tar.gz"
printf 'not-a-dump' >"$WORK/polka-db-20990101T000000Z.dump"
printf 'deadbeef  polka-db-20990101T000000Z.dump\ndeadbeef  polka-media-20990101T000000Z.tar.gz\n' >"$WORK/polka-20990101T000000Z.sha256"
# Rebuild a valid-checksum invalid dump/archive pair
(
  cd "$WORK"
  sha256sum polka-db-20990101T000000Z.dump polka-media-20990101T000000Z.tar.gz >polka-20990101T000000Z.sha256
)
assert_fail "unreadable dump" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$WORK/polka-db-20990101T000000Z.dump" \
  MEDIA_BACKUP="$WORK/polka-media-20990101T000000Z.tar.gz" \
  BACKUP_MANIFEST="$WORK/polka-20990101T000000Z.sha256" \
  bash scripts/restore-vps.sh

cp "$dump" "$WORK/polka-db-19990101T000000Z.dump"
cp "$media" "$WORK/polka-media-20990101T000000Z.tar.gz"
(
  cd "$WORK"
  sha256sum polka-db-19990101T000000Z.dump polka-media-20990101T000000Z.tar.gz >polka-19990101T000000Z.sha256
)
assert_fail "mismatched backup timestamps" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$WORK/polka-db-19990101T000000Z.dump" \
  MEDIA_BACKUP="$WORK/polka-media-20990101T000000Z.tar.gz" \
  BACKUP_MANIFEST="$WORK/polka-19990101T000000Z.sha256" \
  bash scripts/restore-vps.sh

assert_fail "user cancelled restore" \
  "${common_probe[@]}" CONFIRM_RESTORE=YES RESTORE_CONFIRM=NOPE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh

rm -f "$STATE/app.running" "$STATE/worker.running"
assert_fail "restore postgres error leaves services stopped" \
  "${common_probe[@]}" PROBE_FAIL_RESTORE_DB=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app not started after failed db restore" "$STATE/app.running"

# A restore is not complete until the restarted app and worker pass readiness.
echo "changed-after-backup" >"$MEDIA/photo.txt"
vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS vps_restore_health_guard(id int);' >/dev/null
: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_fail "readiness failure rolls database and media back to safety snapshot" \
  "${common_probe[@]}" PROBE_FAIL_INTERNAL_HEALTH=true HEALTHCHECK_ATTEMPTS=1 HEALTHCHECK_INTERVAL_SECONDS=1 CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app remains stopped after restore readiness failure" "$STATE/app.running"
if vps_probe_exec psql -tAc "SELECT to_regclass('public.vps_restore_health_guard');" | grep -q vps_restore_health_guard; then
  log_pass "readiness failure restored pre-restore database"
else
  log_fail "readiness failure left target database active"
fi
if grep -q "changed-after-backup" "$MEDIA/photo.txt"; then
  log_pass "readiness failure restored pre-restore media"
else
  log_fail "readiness failure left target media active"
fi

echo "changed-after-backup" >"$MEDIA/photo.txt"
vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS vps_probe_marker(id int);' >/dev/null
: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_fail "media extract failure keeps writers stopped" \
  "${common_probe[@]}" PROBE_FAIL_RESTORE_MEDIA=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app not started after failed media restore" "$STATE/app.running"
if grep -q "changed-after-backup" "$MEDIA/photo.txt"; then
  log_pass "failed media restore rolled back to pre-restore files"
else
  log_fail "failed media restore left mixed media state"
fi
if vps_probe_exec psql -tAc "SELECT to_regclass('public.vps_probe_marker');" | grep -q vps_probe_marker; then
  log_pass "failed media restore rolled database back to pre-restore snapshot"
else
  log_fail "failed media restore left restored schema without media"
fi

# A failure after extraction into staging must not delete or partially replace live media.
echo "changed-after-backup" >"$MEDIA/photo.txt"
rm -f "$STATE/.restore-media-failure-injected"
: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_fail "staged media restore failure triggers safety recovery" \
  "${common_probe[@]}" PROBE_FAIL_RESTORE_MEDIA_AFTER_STAGE=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app remains stopped after staged media restore failure" "$STATE/app.running"
if grep -q "changed-after-backup" "$MEDIA/photo.txt"; then
  log_pass "staged media failure preserves pre-restore media"
else
  log_fail "staged media failure changed live media before commit"
fi

# A commit failure after old files move to backup must restore every original file.
echo "changed-after-backup" >"$MEDIA/photo.txt"
rm -f "$STATE/.restore-media-commit-failure-injected"
: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_fail "media commit failure restores original media from backup" \
  "${common_probe[@]}" PROBE_FAIL_RESTORE_MEDIA_DURING_COMMIT=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app remains stopped after media commit failure" "$STATE/app.running"
if grep -q "changed-after-backup" "$MEDIA/photo.txt"; then
  log_pass "media commit failure restored the original media directory contents"
else
  log_fail "media commit failure lost the original media directory contents"
fi
echo "changed-after-backup" >"$MEDIA/photo.txt"
assert_fail "consistency failure keeps writers stopped" \
  "${common_probe[@]}" PROBE_FAIL_RESTORE_CONSISTENCY=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app not started after consistency failure" "$STATE/app.running"

assert_fail "media key query failure aborts restore consistency verification" \
  "${common_probe[@]}" PROBE_FAIL_MEDIA_KEYS_QUERY=true CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app not started after media key query failure" "$STATE/app.running"

assert_fail "interrupt after db restore keeps writers stopped" \
  "${common_probe[@]}" RESTORE_INTERRUPT_STAGE=after-db CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash scripts/restore-vps.sh
assert_file_missing "app not started after interrupted restore" "$STATE/app.running"

vps_probe_exec psql -c 'CREATE TABLE IF NOT EXISTS vps_stop_guard(id int);' >/dev/null
rm -f "$STATE/.stop-writers-called"
assert_fail "failed writer-stop confirmation aborts safety rollback" \
  "${common_probe[@]}" PROBE_FAIL_STOP_WRITERS_AFTER_FIRST=true RESTORE_INTERRUPT_STAGE=after-db \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE DB_BACKUP="$dump" MEDIA_BACKUP="$media" \
  BACKUP_MANIFEST="$manifest" bash scripts/restore-vps.sh
if vps_probe_exec psql -tAc "SELECT to_regclass('public.vps_stop_guard');" | grep -q vps_stop_guard; then
  log_fail "safety rollback ran while writer stop could not be confirmed"
else
  log_pass "safety rollback did not run after writer-stop confirmation failed"
fi

assert_fail "scheduled backup refuses production cron install" \
  env INSTALL_PRODUCTION_CRON=YES bash scripts/backup-scheduled.sh
assert_fail "incident hook refuses live email" \
  env INCIDENT_NOTIFY_EMAIL=true bash scripts/incident-notify.sh backup-failed test
assert_ok "incident hook writes a local log" \
  env INCIDENT_LOG="$WORK/incidents.log" bash scripts/incident-notify.sh backup-failed test
assert_ok "incident log exists" test -f "$WORK/incidents.log"

: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_fail "postgres unavailable" \
  "${common_probe[@]}" PROBE_PGPORT=1 bash scripts/backup-vps.sh

assert_fail "missing media directory" \
  "${common_probe[@]}" PROBE_MEDIA_DIR="$WORK/missing-media" bash scripts/backup-vps.sh

assert_fail "insufficient space" \
  "${common_probe[@]}" MIN_FREE_BYTES=99999999999999 bash scripts/backup-vps.sh

before_count="$(find "$BACKUP" -name 'polka-db-*.dump' | wc -l)"
assert_fail "dump error" "${common_probe[@]}" PROBE_FAIL_DUMP=true bash scripts/backup-vps.sh
after_count="$(find "$BACKUP" -name 'polka-db-*.dump' | wc -l)"
if [[ "$before_count" == "$after_count" ]]; then
  log_pass "failed dump did not add a successful copy"
else
  log_fail "failed dump created an extra dump"
fi
assert_fail "archive error" "${common_probe[@]}" PROBE_FAIL_TAR=true bash scripts/backup-vps.sh

: >"$STATE/app.running"
assert_fail "restart failure after backup still keeps the copy" \
  "${common_probe[@]}" PROBE_FAIL_RESTART=true bash scripts/backup-vps.sh
if ls "$BACKUP"/polka-*.sha256 >/dev/null 2>&1; then
  log_pass "backup files remain when restart fails"
else
  log_fail "backup files lost on restart failure"
fi

: >"$STATE/app.running"
PAUSE_DIR="$BACKUP"
"${common_probe[@]}" BACKUP_PAUSE_SECONDS=8 bash scripts/backup-vps.sh >/tmp/vps-ops-pause.out 2>/tmp/vps-ops-pause.err &
pause_pid=$!
sleep 1
kill -TERM "$pause_pid" >/dev/null 2>&1 || true
wait "$pause_pid" >/dev/null 2>&1 || true
if find "$BACKUP" -name '.polka-*.tmp.*' | grep -q .; then
  log_fail "temp backup files remain after interrupt"
else
  log_pass "interrupt cleaned temp backup files"
fi
if [[ -f "$STATE/app.running" ]]; then
  log_pass "app restored after interrupted backup"
else
  log_fail "app not restored after interrupt"
fi
assert_ok "backup lock released after interrupted backup child exits" flock -n "$BACKUP/.backup-vps.lock" -c true

ENV_PROBE="$WORK/prod.env"
cat >"$ENV_PROBE" <<'EOF'
SITE_DOMAIN=probe.example.test
ACME_EMAIL=ops@probe.example.test
NEXT_PUBLIC_SITE_URL=https://probe.example.test
AUTH_URL=https://probe.example.test
AUTH_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
TOKEN_ENCRYPTION_KEY=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
POSTGRES_USER=polka
POSTGRES_PASSWORD=probe_password_ok
POSTGRES_DB=polka_social
EOF
cp docker-compose.prod.yml "$WORK/docker-compose.prod.yml"
mkdir -p "$WORK/bin"
cat >"$WORK/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == "info" ]]; then
  exit 0
fi
exit 0
EOF
chmod +x "$WORK/bin/docker"

plan_state_dir="$WORK/vps-state"
plan_missing_backup="$WORK/plan-backup-does-not-exist"
head_before="$(git rev-parse HEAD)"
status_before="$(git status --porcelain)"
env_hash_before="$(sha256sum "$ENV_PROBE" | awk '{print $1}')"
compose_hash_before="$(sha256sum "$WORK/docker-compose.prod.yml" | awk '{print $1}')"
repo_state_before=""
if [[ -e "$ROOT/.vps-state" ]]; then
  repo_state_before="$(find "$ROOT/.vps-state" -type f -print | sort | xargs -r sha256sum)"
fi
assert_file_missing "plan state dir absent before --plan" "$plan_state_dir"
assert_file_missing "plan backup dir absent before --plan" "$plan_missing_backup"

assert_ok "vps-pull --plan is read-only preflight" \
  env PATH="$WORK/bin:$PATH" VPS_APP_DIR="$ROOT" COMPOSE_FILE="$WORK/docker-compose.prod.yml" \
  ENV_FILE="$ENV_PROBE" BACKUP_DIR="$plan_missing_backup" VPS_STATE_DIR="$plan_state_dir" \
  VPS_SKIP_GIT_CLEAN=true bash scripts/vps-pull.sh --plan

assert_file_missing "--plan did not create state dir" "$plan_state_dir"
assert_file_missing "--plan did not create backup dir" "$plan_missing_backup"
head_after="$(git rev-parse HEAD)"
status_after="$(git status --porcelain)"
env_hash_after="$(sha256sum "$ENV_PROBE" | awk '{print $1}')"
compose_hash_after="$(sha256sum "$WORK/docker-compose.prod.yml" | awk '{print $1}')"
repo_state_after=""
if [[ -e "$ROOT/.vps-state" ]]; then
  repo_state_after="$(find "$ROOT/.vps-state" -type f -print | sort | xargs -r sha256sum)"
fi
if [[ "$head_before" == "$head_after" ]]; then
  log_pass "--plan did not change Git HEAD"
else
  log_fail "--plan changed Git HEAD"
fi
if [[ "$status_before" == "$status_after" ]]; then
  log_pass "--plan did not change git status"
else
  log_fail "--plan changed git status"
fi
if [[ "$env_hash_before" == "$env_hash_after" && "$compose_hash_before" == "$compose_hash_after" ]]; then
  log_pass "--plan did not change env or compose files"
else
  log_fail "--plan changed env or compose files"
fi
if [[ "$repo_state_before" == "$repo_state_after" ]]; then
  log_pass "--plan did not write repo .vps-state"
else
  log_fail "--plan wrote repo .vps-state"
fi
if [[ -e "$ROOT/.vps-state/previous-sha" ]]; then
  # Allow a pre-existing file, but --plan must not have created it in this run
  :
fi

assert_fail "--plan does not git fetch a missing ref" \
  env PATH="$WORK/bin:$PATH" VPS_APP_DIR="$ROOT" COMPOSE_FILE="$WORK/docker-compose.prod.yml" \
  ENV_FILE="$ENV_PROBE" BACKUP_DIR="$plan_missing_backup" VPS_STATE_DIR="$plan_state_dir" \
  VPS_SKIP_GIT_CLEAN=true bash scripts/vps-pull.sh --plan definitely-not-a-git-ref-xyz
assert_file_missing "--plan missing-ref did not create state dir" "$plan_state_dir"

assert_ok "vps-rollback --plan A" bash scripts/vps-rollback.sh --plan A
assert_ok "vps-rollback --plan B" bash scripts/vps-rollback.sh --plan B
# Runtime uniqueness is verified below by holding the timestamp constant across two rollback processes.

# Isolated rollback apply: stub docker, temp git repo, no production volumes.
ROLLBACK_ROOT="$WORK/rollback-app"
mkdir -p "$ROLLBACK_ROOT/scripts/lib" "$ROLLBACK_ROOT/.vps-state" "$WORK/rollback-bin"
cp scripts/vps-rollback.sh scripts/restore-vps.sh "$ROLLBACK_ROOT/scripts/"
cp scripts/lib/vps-common.sh "$ROLLBACK_ROOT/scripts/lib/"
cp docker-compose.prod.yml "$ROLLBACK_ROOT/docker-compose.prod.yml"
cp "$ENV_PROBE" "$ROLLBACK_ROOT/.env.production"
mv "$ROLLBACK_ROOT/scripts/restore-vps.sh" "$ROLLBACK_ROOT/scripts/restore-vps.real.sh"
cat >"$ROLLBACK_ROOT/scripts/restore-vps.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$RESTORE_SNAPSHOT_DIR" >>"$ROLLBACK_SNAPSHOT_LOG"
exec bash "$(dirname "${BASH_SOURCE[0]}")/restore-vps.real.sh"
EOF
chmod +x "$ROLLBACK_ROOT/scripts/restore-vps.sh"
cat >"$WORK/rollback-bin/date" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == "-u +%Y%m%dT%H%M%SZ" ]]; then
  printf '20261228T010203Z\n'
else
  exec /bin/date "$@"
fi
EOF
chmod +x "$WORK/rollback-bin/date"
ROLLBACK_SNAPSHOT_LOG="$WORK/rollback-snapshot-paths.log"
: >"$ROLLBACK_SNAPSHOT_LOG"

git -C "$ROLLBACK_ROOT" init -q
git -C "$ROLLBACK_ROOT" config user.email "probe@example.test"
git -C "$ROLLBACK_ROOT" config user.name "probe"
echo old >"$ROLLBACK_ROOT/VERSION"
git -C "$ROLLBACK_ROOT" add VERSION
git -C "$ROLLBACK_ROOT" commit -q -m "old"
old_sha="$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)"
echo new >"$ROLLBACK_ROOT/VERSION"
git -C "$ROLLBACK_ROOT" add VERSION
git -C "$ROLLBACK_ROOT" commit -q -m "new"
new_sha="$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)"
printf '%s\n' "$old_sha" >"$ROLLBACK_ROOT/.vps-state/previous-sha"
DOCKER_LOG="$WORK/rollback-docker.log"
: >"$DOCKER_LOG"
cat >"$WORK/rollback-bin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$DOCKER_LOG"
if [[ "\$1" == "info" ]]; then
  exit 0
fi
if [[ "\$1" == "image" && "\$2" == "inspect" ]]; then
  if [[ "\${ROLLBACK_PREV_IMAGE:-present}" == "missing" ]]; then
    exit 1
  fi
  exit 0
fi
exit 0
EOF
chmod +x "$WORK/rollback-bin/docker"

# A malformed previous SHA must be rejected before any writer is stopped or data is restored.
printf '%s\n' 'not-a-git-commit' >"$ROLLBACK_ROOT/.vps-state/previous-sha"
rollback_head_before="$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)"
: >"$DOCKER_LOG"
assert_fail "rollback A rejects malformed previous SHA before stopping services" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply A
assert_ok "invalid rollback A SHA leaves Git HEAD unchanged" test "$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)" = "$rollback_head_before"
assert_ok "invalid rollback A SHA does not stop app or worker" test ! -s "$DOCKER_LOG"

: >"$DOCKER_LOG"
: >"$ROLLBACK_SNAPSHOT_LOG"
assert_fail "rollback B rejects malformed previous SHA before restore" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  DB_BACKUP="$dump" MEDIA_BACKUP="$media" BACKUP_MANIFEST="$manifest" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply B
assert_ok "invalid rollback B SHA does not invoke restore" test ! -s "$ROLLBACK_SNAPSHOT_LOG"
assert_ok "invalid rollback B SHA does not stop app or worker" test ! -s "$DOCKER_LOG"
printf '%s\n' "$old_sha" >"$ROLLBACK_ROOT/.vps-state/previous-sha"

# Probe restore files for scenario B, still isolated.
rb_dump="$BACKUP/polka-db-20261224T000000Z.dump"
rb_media="$BACKUP/polka-media-20261224T000000Z.tar.gz"
rb_manifest="$BACKUP/polka-20261224T000000Z.sha256"
# Reuse the latest successful probe backup set if present; otherwise skip is a fail.
if [[ ! -f "$dump" || ! -f "$media" || ! -f "$manifest" ]]; then
  log_fail "rollback apply tests need the earlier probe backup set"
else
  rb_dump="$dump"
  rb_media="$media"
  rb_manifest="$manifest"
fi

assert_ok "rollback --apply A retags previous image and checks health" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" HEALTHCHECK_ATTEMPTS=1 HEALTHCHECK_INTERVAL_SECONDS=1 \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply A
if [[ "$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)" == "$old_sha" ]]; then
  log_pass "rollback A checked out previous SHA"
else
  log_fail "rollback A did not check out previous SHA"
fi
if grep -q 'tag polka-social:prod-prev polka-social:prod' "$DOCKER_LOG"; then
  log_pass "rollback A retagged prod-prev"
else
  log_fail "rollback A did not retag prod-prev"
fi
if grep -q 'up -d app worker caddy' "$DOCKER_LOG"; then
  log_pass "rollback A started app worker caddy"
else
  log_fail "rollback A did not start services"
fi

git -C "$ROLLBACK_ROOT" checkout -q "$new_sha"
: >"$DOCKER_LOG"
: >"$STATE/app.running"
: >"$STATE/worker.running"
assert_ok "rollback --apply B restores, keeps writers stopped, then starts previous image" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_SNAPSHOT_RUNTIME=probe VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" HEALTHCHECK_ATTEMPTS=1 HEALTHCHECK_INTERVAL_SECONDS=1 \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE ROLLBACK_SNAPSHOT_LOG="$ROLLBACK_SNAPSHOT_LOG" \
  DB_BACKUP="$rb_dump" MEDIA_BACKUP="$rb_media" BACKUP_MANIFEST="$rb_manifest" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply B
if grep -q 'up -d app worker caddy' "$DOCKER_LOG"; then
  log_pass "rollback B started previous stack after restore"
else
  log_fail "rollback B did not start previous stack"
fi
if grep -E 'up -d app worker$' "$DOCKER_LOG" >/dev/null; then
  log_fail "rollback B restore started current writers before previous image"
else
  log_pass "rollback B restore kept writers stopped until previous image"
fi
if [[ "$(git -C "$ROLLBACK_ROOT" rev-parse HEAD)" == "$old_sha" ]]; then
  log_pass "rollback B checked out previous SHA"
else
  log_fail "rollback B did not check out previous SHA"
fi

if find "$ROLLBACK_ROOT/.vps-state" -maxdepth 1 -type d -name 'pre-rollback-*' | grep -q .; then
  log_fail "rollback B left the safety snapshot after previous stack became ready"
else
  log_pass "rollback B removed safety snapshot only after previous stack readiness"
fi

# Repeat rollback B with the same timestamp; BASHPID must keep snapshot paths distinct.
git -C "$ROLLBACK_ROOT" checkout -q "$new_sha"
assert_ok "second rollback --apply B completes with fixed timestamp" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_SNAPSHOT_RUNTIME=probe VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" HEALTHCHECK_ATTEMPTS=1 HEALTHCHECK_INTERVAL_SECONDS=1 \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE ROLLBACK_SNAPSHOT_LOG="$ROLLBACK_SNAPSHOT_LOG" \
  DB_BACKUP="$rb_dump" MEDIA_BACKUP="$rb_media" BACKUP_MANIFEST="$rb_manifest" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply B
snapshot_path_count="$(wc -l <"$ROLLBACK_SNAPSHOT_LOG" | tr -d ' ')"
unique_snapshot_path_count="$(sort -u "$ROLLBACK_SNAPSHOT_LOG" | wc -l | tr -d ' ')"
if [[ "$snapshot_path_count" == "2" && "$unique_snapshot_path_count" == "2" ]]; then
  log_pass "rollback snapshot paths are unique across same-second processes"
else
  log_fail "rollback snapshot paths collide across same-second processes"
  cat "$ROLLBACK_SNAPSHOT_LOG" >&2
fi

# Corrupt state must be rejected before stopping the currently running writers.
invalid_state_dir="$WORK/invalid-rollback-state"
mkdir -m 700 "$invalid_state_dir"
printf '%s\\n' '--help' >"$invalid_state_dir/previous-sha"
: >"$DOCKER_LOG"
assert_fail "rollback rejects malformed previous SHA" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$invalid_state_dir" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply A
if [[ ! -s "$DOCKER_LOG" ]]; then
  log_pass "invalid rollback SHA rejected before Docker changes"
else
  log_fail "invalid rollback SHA reached Docker before validation"
  cat "$DOCKER_LOG" >&2
fi

assert_fail "rollback --apply A without previous SHA" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$WORK/missing-rollback-state" \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply A

: >"$DOCKER_LOG"
printf '%s\n' "$old_sha" >"$ROLLBACK_ROOT/.vps-state/previous-sha"
assert_ok "rollback --apply A rebuilds when prod-prev is missing" \
  env PATH="$WORK/rollback-bin:$PATH" VPS_RUNTIME=compose ROLLBACK_PREV_IMAGE=missing VPS_APP_DIR="$ROLLBACK_ROOT" \
  COMPOSE_FILE="$ROLLBACK_ROOT/docker-compose.prod.yml" ENV_FILE="$ROLLBACK_ROOT/.env.production" \
  VPS_STATE_DIR="$ROLLBACK_ROOT/.vps-state" HEALTHCHECK_ATTEMPTS=1 HEALTHCHECK_INTERVAL_SECONDS=1 \
  bash "$ROLLBACK_ROOT/scripts/vps-rollback.sh" --apply A
if grep -q 'build app' "$DOCKER_LOG"; then
  log_pass "rollback A rebuilt image without prod-prev"
else
  log_fail "rollback A did not rebuild missing prod-prev"
fi

assert_fail "vps-up rejects mailbox" \
  bash -c 'source scripts/lib/vps-common.sh && echo AUTH_DEV_MAILBOX=true >>'"$ENV_PROBE"' && vps_validate_production_env_file "'"$ENV_PROBE"'"'

echo "AUTH_DEV_MAILBOX=" >"$WORK/mailbox.env"
grep -v '^AUTH_DEV_MAILBOX=' "$ENV_PROBE" >"$WORK/ok.env"
echo "TOKEN_ENCRYPTION_KEY=$(grep AUTH_SECRET "$WORK/ok.env" | cut -d= -f2-)" >>"$WORK/dup.env"
# rebuild dup env properly
python3 - "$WORK/ok.env" "$WORK/dup.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
lines = []
secret = ""
for line in src.read_text().splitlines():
    if line.startswith("AUTH_SECRET="):
        secret = line.split("=", 1)[1]
    if line.startswith("TOKEN_ENCRYPTION_KEY="):
        lines.append(f"TOKEN_ENCRYPTION_KEY={secret}")
    else:
        lines.append(line)
dest.write_text("\n".join(lines) + "\n")
PY
assert_fail "env rejects identical token key" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/dup.env"'"'

python3 - "$WORK/ok.env" "$WORK/no-acme.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
lines = [line for line in src.read_text().splitlines() if not line.startswith("ACME_EMAIL=")]
dest.write_text("\n".join(lines) + "\n")
PY
assert_fail "env rejects missing ACME_EMAIL" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/no-acme.env"'"'

python3 - "$WORK/ok.env" "$WORK/placeholder-acme.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
lines = []
for line in src.read_text().splitlines():
    if line.startswith("ACME_EMAIL="):
        lines.append("ACME_EMAIL=admin@example.com")
    else:
        lines.append(line)
dest.write_text("\n".join(lines) + "\n")
PY
assert_fail "env rejects placeholder ACME_EMAIL" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/placeholder-acme.env"'"'

python3 - "$WORK/ok.env" "$WORK/no-auth-url.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
lines = [line for line in src.read_text().splitlines() if not line.startswith("AUTH_URL=")]
dest.write_text("\n".join(lines) + "\n")
PY
assert_fail "env rejects missing AUTH_URL" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/no-auth-url.env"'"'

python3 - "$WORK/ok.env" "$WORK/app-auth-url.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
lines = []
for line in src.read_text().splitlines():
    if line.startswith("AUTH_URL="):
        lines.append("AUTH_URL=https://probe.example.test/app")
    else:
        lines.append(line)
dest.write_text("\n".join(lines) + "\n")
PY
assert_fail "env rejects AUTH_URL with /app" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/app-auth-url.env"'"'

python3 - "$WORK/ok.env" "$WORK/typo-domain.env" <<'PY'
from pathlib import Path
import sys
src, dest = Path(sys.argv[1]), Path(sys.argv[2])
text = src.read_text().replace("probe.example.test", "24dom-po-polockam.ru")
dest.write_text(text)
PY
assert_fail "env rejects misspelled POLKA domain" \
  bash -c 'source scripts/lib/vps-common.sh && vps_validate_production_env_file "'"$WORK/typo-domain.env"'"'

rotate_dir="$WORK/rotate-backups"
mkdir -p "$rotate_dir"
chmod 700 "$rotate_dir"
for stamp in 20260101T000000Z 20260102T000000Z 20260103T000000Z; do
  echo "dump-$stamp" >"$rotate_dir/polka-db-$stamp.dump"
  echo "media-$stamp" >"$rotate_dir/polka-media-$stamp.tar.gz"
  (cd "$rotate_dir" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
done
assert_ok "backup rotate dry-run keeps files" \
  env BACKUP_DIR="$rotate_dir" KEEP_BACKUPS=2 bash scripts/backup-rotate.sh
assert_ok "dry-run left oldest dump" test -f "$rotate_dir/polka-db-20260101T000000Z.dump"
assert_ok "backup rotate deletes oldest set" \
  env BACKUP_DIR="$rotate_dir" KEEP_BACKUPS=2 CONFIRM_ROTATE=YES bash scripts/backup-rotate.sh
assert_file_missing "rotated oldest dump" "$rotate_dir/polka-db-20260101T000000Z.dump"
assert_ok "rotate kept newest dump" test -f "$rotate_dir/polka-db-20260103T000000Z.dump"
assert_fail "backup rotate refuses KEEP_BACKUPS=0" \
  env BACKUP_DIR="$rotate_dir" KEEP_BACKUPS=0 bash scripts/backup-rotate.sh

assert_ok "scheduled backup verifies checksums and retention on probe" \
  "${common_probe[@]}" BACKUP_RESTORE_TEST=YES KEEP_BACKUPS=14 \
  bash scripts/backup-scheduled.sh
assert_ok "scheduled backup wrote status" test -f "$BACKUP/last-backup.status"

if [[ "$FAIL" -ne 0 ]]; then
  echo "vps-ops tests: $PASS passed, $FAIL failed" >&2
  exit 1
fi
echo "vps-ops tests: $PASS passed"
