#!/usr/bin/env bash
# Static Dockerfile/compose checks (no docker daemon required). Mirrors VPS readiness workflow.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

test ! -f docker-compose.timeweb.yml
grep -F -q 'CMD ["npm", "start", "--", "--hostname", "0.0.0.0", "--port", "3000"]' Dockerfile
if grep -F -q 'prisma migrate deploy && npm start' Dockerfile; then
  echo "App CMD must not run migrate on start." >&2
  exit 1
fi
grep -F -q 'scripts/vps-migrate.sh' scripts/vps-up.sh

echo "Docker image composition checks: OK"