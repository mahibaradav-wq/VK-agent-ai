#!/usr/bin/env bash
# Isolated staging verification. Never uses production env, DNS, or live social APIs.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/staging-common.sh
source "$SCRIPT_DIR/lib/staging-common.sh"

cd "$STAGING_ROOT"
staging_require_cmd docker curl python3 sha256sum tar

REPORT_DIR="${REPORT_DIR:-$STAGING_ROOT/.staging-state}"
mkdir -p "$REPORT_DIR"
RESULT_FILE="$REPORT_DIR/verify-results.txt"
: >"$RESULT_FILE"

pass() { echo "PASS $1" | tee -a "$RESULT_FILE"; }
fail() { echo "FAIL $1" | tee -a "$RESULT_FILE"; exit 1; }

echo "=== staging compose config ==="
bash "$SCRIPT_DIR/staging-init-env.sh"
staging_validate_env_file "$ENV_FILE"
staging_compose config >/dev/null
pass "staging compose config"

echo "=== clean staging deploy ==="
bash "$SCRIPT_DIR/staging-reset.sh"
bash "$SCRIPT_DIR/staging-health.sh"
pass "clean staging deploy and health"

echo "=== public pages and security headers ==="
for path in / /login /register /api/health; do
  code="$(curl -sS -o /tmp/staging-page.out -w '%{http_code}' "$STAGING_BASE_URL$path")"
  [[ "$code" == "200" ]] || fail "GET $path status $code"
done
curl -sSI "$STAGING_BASE_URL/login" | grep -qi 'x-frame-options: DENY'
pass "public pages and headers"

echo "=== migrations applied ==="
mig_count="$(staging_compose exec -T postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*) FROM \"_prisma_migrations\" WHERE finished_at IS NOT NULL;"')"
mig_count="$(echo "$mig_count" | tr -d '[:space:]')"
[[ "$mig_count" -ge 25 ]] || fail "expected at least 25 migrations, got $mig_count"
pass "migrations applied ($mig_count)"

echo "=== media marker persistence ==="
staging_compose exec -T app node -e "require('fs').writeFileSync('/app/data/media/p31-marker.txt','staging-media-ok')"
staging_compose restart app worker
staging_wait_http_health
marker="$(staging_compose exec -T app node -e "process.stdout.write(require('fs').readFileSync('/app/data/media/p31-marker.txt','utf8'))")"
[[ "$marker" == "staging-media-ok" ]] || fail "media marker lost after restart"
pass "media persistence after app/worker restart"

echo "=== backup and restore ==="
backup_start="$(date +%s)"
COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" BACKUP_DIR="$BACKUP_DIR" bash "$SCRIPT_DIR/backup-vps.sh"
backup_end="$(date +%s)"
manifest="$(ls -1 "$BACKUP_DIR"/polka-*.sha256 | tail -n 1)"
stamp="$(basename "$manifest" | sed -n 's/^polka-\([0-9]\{8\}T[0-9]\{6\}Z\)\.sha256$/\1/p')"
db_backup="$BACKUP_DIR/polka-db-$stamp.dump"
media_backup="$BACKUP_DIR/polka-media-$stamp.tar.gz"
( cd "$BACKUP_DIR" && sha256sum --check "$(basename "$manifest")" )
db_bytes="$(wc -c <"$db_backup" | tr -d ' ')"
media_bytes="$(wc -c <"$media_backup" | tr -d ' ')"
pass "backup created in $((backup_end - backup_start))s db=${db_bytes}B media=${media_bytes}B"

staging_compose exec -T app node -e "require('fs').writeFileSync('/app/data/media/p31-marker.txt','mutated')"
staging_compose exec -T postgres sh -lc 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE TABLE IF NOT EXISTS p31_restore_probe(id int);"'

restore_start="$(date +%s)"
CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" \
  DB_BACKUP="$db_backup" MEDIA_BACKUP="$media_backup" BACKUP_MANIFEST="$manifest" \
  bash "$SCRIPT_DIR/restore-vps.sh"
restore_end="$(date +%s)"
staging_wait_http_health
marker="$(staging_compose exec -T app node -e "process.stdout.write(require('fs').readFileSync('/app/data/media/p31-marker.txt','utf8'))")"
[[ "$marker" == "staging-media-ok" ]] || fail "media restore did not recover marker"
probe="$(staging_compose exec -T postgres sh -lc "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -tAc \"SELECT to_regclass('public.p31_restore_probe');\"")"
[[ -z "$(echo "$probe" | tr -d '[:space:]')" ]] || fail "database restore left probe table"
pass "restore completed in $((restore_end - restore_start))s"

echo "=== incomplete backup refused ==="
bad_dir="$REPORT_DIR/bad-backup"
rm -rf "$bad_dir"
mkdir -p "$bad_dir"
cp "$db_backup" "$media_backup" "$manifest" "$bad_dir/"
echo "truncated" >"$bad_dir/$(basename "$media_backup")"
if CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  COMPOSE_FILE="$COMPOSE_FILE" ENV_FILE="$ENV_FILE" \
  DB_BACKUP="$bad_dir/$(basename "$db_backup")" \
  MEDIA_BACKUP="$bad_dir/$(basename "$media_backup")" \
  BACKUP_MANIFEST="$bad_dir/$(basename "$manifest")" \
  bash "$SCRIPT_DIR/restore-vps.sh"; then
  fail "restore accepted a checksum mismatch"
fi
staging_compose up -d app worker caddy
staging_wait_http_health
pass "incomplete backup refused"

echo "=== backup rotation dry-run ==="
KEEP_BACKUPS=14 BACKUP_DIR="$BACKUP_DIR" bash "$SCRIPT_DIR/backup-rotate.sh" >/dev/null
pass "backup rotation dry-run"

echo "=== postgres outage ==="
staging_compose stop postgres
sleep 2
code="$(curl -sS -o /tmp/staging-health-down.json -w '%{http_code}' "$STAGING_BASE_URL/api/health" || true)"
[[ "$code" == "503" ]] || fail "health during postgres outage was $code"
staging_compose start postgres
for _ in $(seq 1 30); do
  staging_compose exec -T postgres pg_isready >/dev/null 2>&1 && break
  sleep 2
done
staging_compose up -d app worker caddy
staging_wait_http_health
pass "postgres outage and recovery"

echo "=== worker restart ==="
staging_compose restart worker
sleep 8
bash "$SCRIPT_DIR/staging-health.sh" >/dev/null
pass "worker restart"

echo "=== concurrent health ==="
conc_dir="$(mktemp -d)"
for i in $(seq 1 20); do
  (curl -fsS "$STAGING_BASE_URL/api/health" >/dev/null && echo ok >"$conc_dir/$i") &
done
wait
ok="$(find "$conc_dir" -type f | wc -l | tr -d ' ')"
rm -rf "$conc_dir"
[[ "$ok" -eq 20 ]] || fail "concurrent health succeeded $ok/20"
pass "concurrent health 20/20"

echo "=== redis profile ==="
redis_password="$(openssl rand -hex 16)"
# Append redis settings without printing them.
if ! grep -q '^REDIS_PASSWORD=' "$ENV_FILE"; then
  printf '\nREDIS_PASSWORD=%s\nREDIS_URL=redis://:%s@redis:6379\nQUEUE_DRIVER=redis\n' "$redis_password" "$redis_password" >>"$ENV_FILE"
fi
STAGING_WITH_REDIS=true staging_compose --profile redis up -d redis
staging_compose --profile redis exec -T redis sh -lc 'redis-cli -a "$REDIS_PASSWORD" ping' | grep -q PONG
staging_compose --profile redis stop redis
if staging_compose --profile redis exec -T redis sh -lc 'redis-cli -a "$REDIS_PASSWORD" ping' >/dev/null 2>&1; then
  fail "redis still reachable after stop"
fi
staging_compose --profile redis start redis
for _ in $(seq 1 20); do
  staging_compose --profile redis exec -T redis sh -lc 'redis-cli -a "$REDIS_PASSWORD" ping' | grep -q PONG && break
  sleep 1
done
staging_compose --profile redis up -d worker
sleep 8
staging_compose --profile redis exec -T worker node -e "const fs=require('fs');const p=process.env.WORKER_HEARTBEAT_PATH||'/tmp/polka-worker-heartbeat';const age=Date.now()-fs.statSync(p).mtimeMs;if(!(age>=0&&age<30000)) process.exit(1)"
# Return the default contour to the PostgreSQL queue.
sed -i '/^REDIS_PASSWORD=/d;/^REDIS_URL=/d;/^QUEUE_DRIVER=/d' "$ENV_FILE"
staging_compose --profile redis stop redis >/dev/null
staging_compose up -d worker
sleep 8
pass "redis start, stop, recover"

echo "=== disk guard ==="
if MIN_FREE_BYTES=999999999999 vps_dummy=1 bash -c 'source scripts/lib/vps-common.sh; vps_check_free_bytes .'; then
  fail "disk guard accepted an impossible free-space requirement"
fi
pass "disk guard refuses insufficient space"

echo "=== log secret scan ==="
if staging_compose logs --no-color 2>/dev/null | grep -E 'AUTH_SECRET=|TOKEN_ENCRYPTION_KEY=|POSTGRES_PASSWORD='; then
  fail "staging logs contain secret assignments"
fi
pass "staging logs do not print secret assignments"

echo "=== playwright against staging ==="
if command -v npx >/dev/null 2>&1; then
  STAGING_BASE_URL="$STAGING_BASE_URL" npx playwright test -c playwright.staging.config.ts
  pass "playwright staging"
else
  fail "npx is required for staging playwright"
fi

echo "Staging verification complete."
