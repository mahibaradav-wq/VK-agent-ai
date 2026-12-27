#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
command -v age >/dev/null 2>&1 || { echo "age is required for this test." >&2; exit 1; }
work="$(mktemp -d /tmp/polka-age-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/backups"
chmod 700 "$work/backups"
age-keygen -o "$work/identity.txt" 2>"$work/keygen.log"
recipient="$(awk '/^# public key: / {print $4}' "$work/keygen.log")"
[[ -n "$recipient" ]]
stamp="20261227T010203Z"
printf 'database fixture\n' >"$work/backups/polka-db-$stamp.dump"
tar -czf "$work/backups/polka-media-$stamp.tar.gz" -C "$work" identity.txt
(cd "$work/backups" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
printf 'AUTH_SECRET=test-only\n' >"$work/.env.production"
BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" DB_BACKUP="$work/backups/polka-db-$stamp.dump" \
  MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" \
  ENV_FILE="$work/.env.production" bash scripts/backup-encrypt.sh
bundle="$work/backups/polka-$stamp.bundle.tar.gz.age"
test -s "$bundle"
sha256sum --check "$work/backups/polka-$stamp.bundle.sha256"
mkdir "$work/unpacked"
age -d -i "$work/identity.txt" "$bundle" | tar -xz -C "$work/unpacked"
cmp "$work/backups/polka-db-$stamp.dump" "$work/unpacked/polka-db-$stamp.dump"
cmp "$work/.env.production" "$work/unpacked/.env.production"
if age -d -i "$work/identity.txt" "$bundle" | grep -F 'AUTH_SECRET=test-only' >/dev/null; then
  echo "FAIL: encrypted bundle unexpectedly decoded without explicit age decryption pipeline." >&2
  exit 1
fi
echo "backup-encryption tests: PASS"
