#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNBOOK="$ROOT/docs/runbooks/disaster-recovery.md"

[[ -f "$RUNBOOK" ]] || { echo "Missing clean-VPS recovery runbook." >&2; exit 1; }

build_line="$(grep -nF 'docker compose -f docker-compose.prod.yml --env-file .env.production build app' "$RUNBOOK" | head -n1 | cut -d: -f1 || true)"
postgres_line="$(grep -nF 'up -d postgres' "$RUNBOOK" | head -n1 | cut -d: -f1 || true)"
restore_line="$(grep -nF 'bash scripts/restore-encrypted-backup.sh' "$RUNBOOK" | tail -n1 | cut -d: -f1 || true)"

[[ -n "$build_line" ]] || { echo "Runbook must build the matching app image before restore snapshot creation." >&2; exit 1; }
[[ -n "$postgres_line" && -n "$restore_line" ]] || { echo "Runbook is missing PostgreSQL or restore command." >&2; exit 1; }
(( build_line < postgres_line && postgres_line < restore_line )) || {
  echo "Runbook order must be: build app image, start PostgreSQL, restore encrypted backup." >&2
  exit 1
}

echo "disaster recovery runbook bootstrap order: PASS"
