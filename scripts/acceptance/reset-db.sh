#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

npx tsx scripts/acceptance/validate-env.ts
npx tsx -e '
  import { assertSafeForDestructiveReset } from "./src/server/acceptance/env-guard.ts";
  assertSafeForDestructiveReset(process.env);
'

pg_info="$(node -e '
  const u = new URL(process.env.DATABASE_URL);
  console.log([u.hostname, u.port || "5432", decodeURIComponent(u.username), decodeURIComponent(u.password), u.pathname.replace(/^\//, "")].join("\t"));
')"
IFS=$'\t' read -r pg_host pg_port pg_user pg_pass pg_db <<<"$pg_info"

echo "Resetting isolated acceptance database ${pg_db} on ${pg_host}:${pg_port}"
PGPASSWORD="$pg_pass" psql -h "$pg_host" -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$pg_db' AND pid <> pg_backend_pid();" >/dev/null
PGPASSWORD="$pg_pass" psql -h "$pg_host" -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -c \
  "DROP DATABASE IF EXISTS \"$pg_db\";"
PGPASSWORD="$pg_pass" psql -h "$pg_host" -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -c \
  "CREATE DATABASE \"$pg_db\";"
npx prisma migrate deploy
echo "ACCEPTANCE RESET: PASS"
