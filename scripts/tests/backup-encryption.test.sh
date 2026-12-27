#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
command -v age >/dev/null 2>&1 || { echo "age is required for this test." >&2; exit 1; }
work="$(mktemp -d /tmp/polka-age-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/backups"
chmod 700 "$work/backups"
age-keygen -o "$work/identity.txt" >"$work/keygen.log" 2>&1
recipient="$(grep -Eo 'age1[0-9a-z]+' "$work/keygen.log" | head -n1)"
[[ -n "$recipient" ]]
stamp="20261227T010203Z"
printf 'database fixture\n' >"$work/backups/polka-db-$stamp.dump"
printf 'media fixture\n' >"$work/media.txt"
tar -czf "$work/backups/polka-media-$stamp.tar.gz" -C "$work" media.txt
(cd "$work/backups" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
printf 'AUTH_SECRET=test-only\n' >"$work/.env.production"
BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" DB_BACKUP="$work/backups/polka-db-$stamp.dump" \
  MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" \
  ENV_FILE="$work/.env.production" bash scripts/backup-encrypt.sh
bundle="$work/backups/polka-$stamp.bundle.tar.gz.age"
test -s "$bundle"
(cd "$work/backups" && sha256sum --check "polka-$stamp.bundle.sha256")
mkdir "$work/unpacked"
age -d -i "$work/identity.txt" "$bundle" | tar -xz -C "$work/unpacked"
cmp "$work/backups/polka-db-$stamp.dump" "$work/unpacked/polka-db-$stamp.dump"
cmp "$work/.env.production" "$work/unpacked/.env.production"
test ! -e "$work/unpacked/identity.txt"
BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh

cp "$bundle" "$work/original.age"
printf 'tamper' >>"$bundle"
if tamper_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh 2>&1)"; then
  echo "FAIL: tampered encrypted bundle was accepted." >&2
  exit 1
fi
[[ "$tamper_output" == *"FAILED"* ]] || {
  echo "FAIL: tamper was rejected for an unexpected reason." >&2
  printf '%s\n' "$tamper_output" >&2
  exit 1
}
mv "$work/original.age" "$bundle"
echo "backup-encryption tests: PASS"
