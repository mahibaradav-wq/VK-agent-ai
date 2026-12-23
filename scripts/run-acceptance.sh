#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export DATABASE_URL="${DATABASE_URL:-postgresql://polka:polka_dev_password@localhost:5432/polka_social}"
export AUTH_SECRET="${AUTH_SECRET:-acceptance-local-secret-not-for-production-32}"
export AUTH_URL="${AUTH_URL:-http://127.0.0.1:3000}"
export AUTH_DEV_MAILBOX="${AUTH_DEV_MAILBOX:-true}"
export AUTH_ALLOW_PUBLIC_REGISTRATION="${AUTH_ALLOW_PUBLIC_REGISTRATION:-true}"
export SOCIAL_PUBLISH_LIVE="false"
export AI_LIVE_ENABLED="false"
export STORAGE_DRIVER="${STORAGE_DRIVER:-local}"
export LOCAL_STORAGE_DIR="${LOCAL_STORAGE_DIR:-./data/media}"

echo "============================================================"
echo "Polka Social — acceptance suite"
echo "============================================================"

npx tsx scripts/acceptance/validate-env.ts

if [[ "${ACCEPTANCE_RESET:-}" == "1" ]]; then
  bash scripts/acceptance/reset-db.sh
else
  npx prisma migrate deploy
fi

npx tsx scripts/acceptance/seed.ts

npx vitest run \
  src/server/acceptance/env-guard.test.ts \
  src/modules/acceptance/p28-user-flow.test.ts \
  src/modules/acceptance/p28-platform-acceptance.test.ts \
  src/modules/acceptance/p28-ai-acceptance.test.ts \
  src/modules/acceptance/p28-security-acceptance.test.ts \
  src/modules/acceptance/p29-runtime-reliability.test.ts

if [[ "${ACCEPTANCE_E2E:-}" == "1" ]]; then
  npx playwright test e2e/p28-acceptance.spec.ts e2e/p29-operational-acceptance.spec.ts e2e/p29-security-acceptance.spec.ts
fi

echo "ACCEPTANCE SUITE: PASS"
