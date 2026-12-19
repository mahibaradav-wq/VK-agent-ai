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
grep -F -q 'test -x node_modules/.bin/tsx' Dockerfile
grep -F -q 'node_modules/.bin/tsx' docker-compose.prod.yml
grep -F -q 'node_modules/.bin/tsx' docker-compose.staging.yml
if grep -F -q 'npx", "tsx"' docker-compose.prod.yml docker-compose.staging.yml; then
  echo "Worker must start the local tsx binary, not npx." >&2
  exit 1
fi

if grep -E -q '"5432:5432"|"6379:6379"' docker-compose.prod.yml; then
  echo "Production compose must not publish PostgreSQL or Redis." >&2
  exit 1
fi
grep -F -q 'POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required' docker-compose.prod.yml
grep -F -q 'WORKER_HEARTBEAT_PATH' docker-compose.prod.yml
grep -F -q 'max-size:' docker-compose.prod.yml
grep -F -q 'no-new-privileges:true' docker-compose.prod.yml
grep -F -q 'profiles:' docker-compose.prod.yml
grep -F -q 'REDIS_PASSWORD is required for the redis profile' docker-compose.prod.yml
grep -F -q 'REDIS_PASSWORD is required for the redis profile' docker-compose.staging.yml
grep -F -q '127.0.0.1:5432:5432' docker-compose.yml
grep -F -q '127.0.0.1:6379:6379' docker-compose.yml
grep -F -q 'max_size 40MB' deploy/Caddyfile
grep -F -q 'reverse_proxy app:3000' deploy/Caddyfile

test -f docker-compose.staging.yml
test -f deploy/Caddyfile.staging
test -f .env.staging.example
grep -F -q 'name: polka-staging' docker-compose.staging.yml
grep -F -q '127.0.0.1:8080:80' docker-compose.staging.yml
grep -F -q 'POSTGRES_DB:-polka_staging' docker-compose.staging.yml
grep -F -q 'POLKA_STAGING: "true"' docker-compose.staging.yml
grep -F -q 'SOCIAL_PUBLISH_LIVE: "false"' docker-compose.staging.yml
grep -F -q 'AI_LIVE_ENABLED: "false"' docker-compose.staging.yml
if grep -E -q '"5432:5432"|"6379:6379"|"80:80"|"443:443"' docker-compose.staging.yml; then
  echo "Staging compose must not publish database, Redis, or public HTTP/HTTPS ports." >&2
  exit 1
fi
if grep -F -q 'POLKA_STAGING' docker-compose.prod.yml; then
  echo "Production compose must not enable POLKA_STAGING." >&2
  exit 1
fi
grep -F -q 'reverse_proxy app:3000' deploy/Caddyfile.staging
grep -F -q 'max_size 40MB' deploy/Caddyfile.staging
if grep -F -q '{$SITE_DOMAIN}' deploy/Caddyfile.staging; then
  echo "Staging Caddyfile must not request production certificates." >&2
  exit 1
fi

echo "Docker image composition checks: OK"
