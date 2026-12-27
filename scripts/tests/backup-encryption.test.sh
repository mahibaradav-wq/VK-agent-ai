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
grep -q '  .env.production$' "$work/unpacked/polka-$stamp.sha256"

BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh

mkdir "$work/missing-env"
cp "$work/unpacked/polka-db-$stamp.dump" "$work/missing-env/"
cp "$work/unpacked/polka-media-$stamp.tar.gz" "$work/missing-env/"
cp "$work/unpacked/.env.production" "$work/missing-env/"
head -n 2 "$work/unpacked/polka-$stamp.sha256" >"$work/missing-env/polka-$stamp.sha256"
tar -czf "$work/missing-env.tar.gz" -C "$work/missing-env" "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" ".env.production" "polka-$stamp.sha256"
age -r "$recipient" -o "$work/missing-env.age" "$work/missing-env.tar.gz"
(cd "$work" && sha256sum missing-env.age >missing-env.sha256)
if missing_env_output="$(BUNDLE_MANIFEST="$work/missing-env.sha256" ENCRYPTED_BACKUP="$work/missing-env.age" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh 2>&1)"; then
  echo "FAIL: restore accepted a bundle manifest that omitted .env.production." >&2
  exit 1
fi
[[ "$missing_env_output" == *"must cover exactly"* ]]

mkdir "$work/other"
cp "$work/backups/polka-db-$stamp.dump" "$work/other/polka-db-$stamp.dump"
if path_output="$(BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" DB_BACKUP="$work/other/polka-db-$stamp.dump" \
  MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" \
  ENV_FILE="$work/.env.production" bash scripts/backup-encrypt.sh 2>&1)"; then
  echo "FAIL: backup encryption accepted a database file outside the manifest directory." >&2
  exit 1
fi
[[ "$path_output" == *"must share one directory"* ]]

fakebin="$work/fakebin"
mkdir "$fakebin"
cat >"$fakebin/age" <<'EOF'
#!/usr/bin/env bash
printf 'partial encrypted output' >"$4"
exit 1
EOF
chmod +x "$fakebin/age"
if PATH="$fakebin:$PATH" BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" \
  DB_BACKUP="$work/backups/polka-db-$stamp.dump" MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" \
  BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" ENV_FILE="$work/.env.production" \
  bash scripts/backup-encrypt.sh >/dev/null 2>&1; then
  echo "FAIL: injected age failure was accepted." >&2
  exit 1
fi
if compgen -G "$work/backups/*.tmp.*" >/dev/null; then
  echo "FAIL: partial encrypted temporary file was not cleaned." >&2
  exit 1
fi

cp "$bundle" "$work/original.age"
printf 'tamper' >>"$bundle"
if tamper_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh 2>&1)"; then
  echo "FAIL: tampered encrypted bundle was accepted." >&2
  exit 1
fi
[[ "$tamper_output" == *"polka-$stamp.bundle.tar.gz.age: FAILED"* ]] || {
  echo "FAIL: tamper was rejected for an unexpected reason." >&2
  printf '%s\n' "$tamper_output" >&2
  exit 1
}
mv "$work/original.age" "$bundle"
echo "backup-encryption tests: PASS"
