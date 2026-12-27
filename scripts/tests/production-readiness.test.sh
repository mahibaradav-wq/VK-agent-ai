#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if ! awk '
  /^  app:$/ { in_app=1; next }
  /^  [[:alnum:]_-]+:$/ && in_app { in_app=0 }
  in_app && /^      READY_REQUIRE_WORKER: "true"$/ { found=1 }
  END { exit !found }
' docker-compose.prod.yml; then
  echo "Production app must require a fresh worker heartbeat for readiness." >&2
  exit 1
fi

grep -Fq 'env.READY_REQUIRE_WORKER === "true"' src/server/ops/health.ts
grep -Fq 'prisma.opsHeartbeat.upsert' src/server/queue/heartbeat.ts

echo "Production worker readiness contract: PASS"
