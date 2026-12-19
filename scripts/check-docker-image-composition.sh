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
grep -F -q 'USER polka' Dockerfile

if grep -E -q '"5432:5432"|"6379:6379"' docker-compose.prod.yml; then
  echo "Production compose must not publish PostgreSQL or Redis." >&2
  exit 1
fi
grep -F -q 'POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required' docker-compose.prod.yml
grep -F -q 'WORKER_HEARTBEAT_PATH' docker-compose.prod.yml
grep -F -q 'max-size:' docker-compose.prod.yml
grep -F -q 'no-new-privileges:true' docker-compose.prod.yml
grep -F -q 'profiles:' docker-compose.prod.yml
grep -F -q '127.0.0.1:5432:5432' docker-compose.yml
grep -F -q '127.0.0.1:6379:6379' docker-compose.yml
grep -F -q 'max_size 40MB' deploy/Caddyfile
grep -F -q 'reverse_proxy app:3000' deploy/Caddyfile

echo "Docker image composition checks: OK"
