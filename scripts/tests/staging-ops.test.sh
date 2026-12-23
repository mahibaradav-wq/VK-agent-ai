#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

PASS=0
FAIL=0
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

log_pass() { PASS=$((PASS + 1)); echo "PASS $1"; }
log_fail() { FAIL=$((FAIL + 1)); echo "FAIL $1" >&2; }

assert_ok() {
  local name="$1"; shift
  if "$@" >/tmp/staging-ops.out 2>/tmp/staging-ops.err; then
    log_pass "$name"
  else
    log_fail "$name"
    cat /tmp/staging-ops.err >&2 || true
  fi
}

assert_fail() {
  local name="$1"; shift
  if "$@" >/tmp/staging-ops.out 2>/tmp/staging-ops.err; then
    log_fail "$name (expected failure)"
  else
    log_pass "$name"
  fi
}

# shellcheck source=../lib/staging-common.sh
source "$ROOT/scripts/lib/staging-common.sh"

write_env() {
  local dest="$1"
  cat >"$dest" <<'EOF'
POLKA_STAGING=true
SITE_DOMAIN=staging.localhost
NEXT_PUBLIC_SITE_URL=http://127.0.0.1:8080
AUTH_URL=http://127.0.0.1:8080
AUTH_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
TOKEN_ENCRYPTION_KEY=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
POSTGRES_USER=polka
POSTGRES_PASSWORD=staging_db_password
POSTGRES_DB=polka_staging
DATABASE_URL=postgresql://polka:staging_db_password@postgres:5432/polka_staging
AUTH_DEV_MAILBOX=true
SOCIAL_PUBLISH_LIVE=false
AI_LIVE_ENABLED=false
EOF
}

good="$WORK/good.env"
write_env "$good"
assert_ok "valid staging env" staging_validate_env_file "$good"

prod="$WORK/.env.production"
write_env "$prod"
assert_fail "refuses production env filename" staging_validate_env_file "$prod"

live="$WORK/live.env"
write_env "$live"
sed -i 's/SOCIAL_PUBLISH_LIVE=false/SOCIAL_PUBLISH_LIVE=true/' "$live"
assert_fail "refuses live publishing" staging_validate_env_file "$live"

ai="$WORK/ai.env"
write_env "$ai"
sed -i 's/AI_LIVE_ENABLED=false/AI_LIVE_ENABLED=true/' "$ai"
assert_fail "refuses paid AI" staging_validate_env_file "$ai"

old="$WORK/old-domain.env"
write_env "$old"
sed -i 's/staging.localhost/24dom-po-polockam.ru/' "$old"
assert_fail "refuses misspelled POLKA domain" staging_validate_env_file "$old"

prod_domain="$WORK/prod-domain.env"
write_env "$prod_domain"
sed -i 's/staging.localhost/24dom-po-polochkam.ru/' "$prod_domain"
assert_fail "refuses POLKA production domain" staging_validate_env_file "$prod_domain"

db="$WORK/db.env"
write_env "$db"
sed -i 's/polka_staging/polka_social/g' "$db"
assert_fail "refuses non-staging database" staging_validate_env_file "$db"

placeholder="$WORK/placeholder.env"
cp "$ROOT/.env.staging.example" "$placeholder"
assert_fail "refuses placeholder secrets" staging_validate_env_file "$placeholder"

assert_ok "staging scripts parse" bash -n \
  scripts/lib/staging-common.sh \
  scripts/staging-init-env.sh \
  scripts/staging-up.sh \
  scripts/staging-down.sh \
  scripts/staging-reset.sh \
  scripts/staging-health.sh \
  scripts/staging-update.sh \
  scripts/staging-rollback.sh \
  scripts/staging-verify.sh \
  scripts/tests/staging-ops.test.sh

echo "staging-ops tests: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
