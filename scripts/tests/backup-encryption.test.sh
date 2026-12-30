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
test -s "$work/unpacked/polka-release-$stamp.txt"
grep -Eq '^commit=[0-9a-f]{40,64}$' "$work/unpacked/polka-release-$stamp.txt"
grep -q "  polka-release-$stamp.txt$" "$work/unpacked/polka-$stamp.sha256"
test ! -e "$work/unpacked/identity.txt"
grep -q '  .env.production$' "$work/unpacked/polka-$stamp.sha256"

# A checksum mismatch in a plaintext source must block bundle creation.
mkdir -p "$work/corrupt-source" "$work/corrupt-output"
cp "$work/backups/polka-db-$stamp.dump" "$work/corrupt-source/"
cp "$work/backups/polka-media-$stamp.tar.gz" "$work/corrupt-source/"
cp "$work/backups/polka-$stamp.sha256" "$work/corrupt-source/"
printf 'tampered database\\n' >>"$work/corrupt-source/polka-db-$stamp.dump"
if corrupt_source_output="$(BACKUP_DIR="$work/corrupt-output" BACKUP_AGE_RECIPIENT="$recipient" DB_BACKUP="$work/corrupt-source/polka-db-$stamp.dump" MEDIA_BACKUP="$work/corrupt-source/polka-media-$stamp.tar.gz" BACKUP_MANIFEST="$work/corrupt-source/polka-$stamp.sha256" ENV_FILE="$work/.env.production" bash scripts/backup-encrypt.sh 2>&1)"; then
  echo "FAIL: backup encryption accepted a checksum-mismatched source." >&2
  exit 1
fi
[[ "$corrupt_source_output" == *"FAILED"* ]] || { echo "FAIL: unexpected checksum rejection diagnostic: $corrupt_source_output" >&2; exit 1; }
[[ ! -e "$work/corrupt-output/polka-$stamp.bundle.tar.gz.age" ]]
echo "PASS backup encryption rejects corrupted plaintext sources"

# Exercise the full encrypted-restore handoff without connecting to a database.
mkdir -p "$work/fake-root/scripts"
cp scripts/restore-encrypted-backup.sh "$work/fake-root/scripts/restore-encrypted-backup.sh"
cat >"$work/fake-root/scripts/restore-vps.sh" <<'FIXTURE'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ -f "$DB_BACKUP" && -f "$MEDIA_BACKUP" && -f "$BACKUP_MANIFEST" ]]
[[ "$(wc -l <"$BACKUP_MANIFEST" | tr -d ' ')" == "2" ]]
grep -q "$(basename "$DB_BACKUP")" "$BACKUP_MANIFEST"
grep -q "$(basename "$MEDIA_BACKUP")" "$BACKUP_MANIFEST"
cd "$(dirname "$BACKUP_MANIFEST")"
sha256sum --check "$(basename "$BACKUP_MANIFEST")"
echo "restore handoff accepted"
FIXTURE
chmod +x "$work/fake-root/scripts/restore-vps.sh"
mkdir -m 700 "$work/recovered"
mkdir -m 700 "$work/config-only"
BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/config-only/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" >"$work/config-only.log" 2>"$work/config-only.err" || {
    cat "$work/config-only.log" >&2
    cat "$work/config-only.err" >&2
    exit 1
  }
echo "PASS configuration-only recovery command completed"
if ! cmp -s "$work/.env.production" "$work/config-only/.env.production"; then
  echo "FAIL: configuration-only output differs from source env." >&2
  diff -u "$work/.env.production" "$work/config-only/.env.production" >&2 || true
  exit 1
fi
config_only_mode="$(stat -c '%a' "$work/config-only/.env.production")"
[[ "$config_only_mode" == "600" ]] || { echo "FAIL: config-only mode is $config_only_mode" >&2; exit 1; }
grep -q "Configuration-only recovery completed" "$work/config-only.log" || {
  echo "FAIL: config-only completion message missing" >&2
  cat "$work/config-only.log" >&2
  exit 1
}
if grep -q "restore handoff accepted" "$work/config-only.log"; then
  echo "FAIL: configuration-only recovery reached database restore." >&2
  exit 1
fi

# Failed config copies must not leave partial secret files behind.
mkdir "$work/failing-copy-bin" "$work/failing-copy-output"
chmod 700 "$work/failing-copy-output"
cat >"$work/failing-copy-bin/cp" <<'EOF'
#!/usr/bin/env bash
for target in "$@"; do :; done
printf 'partial-secret' >"$target"
exit 42
EOF
chmod +x "$work/failing-copy-bin/cp"
if copy_failure_output="$(PATH="$work/failing-copy-bin:$PATH" BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" \
  ENCRYPTED_BACKUP="$bundle" AGE_IDENTITY="$work/identity.txt" \
  RESTORE_CONFIG_OUTPUT="$work/failing-copy-output/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: injected partial config copy unexpectedly succeeded." >&2
  exit 1
fi
[[ ! -e "$work/failing-copy-output/.env.production" ]]
[[ -z "$(find "$work/failing-copy-output" -maxdepth 1 -name '.polka-env.*' -print -quit)" ]]
echo "PASS failed config copy removes partial secret file"

# An unexpected link failure must be distinguished from a destination conflict.
mkdir "$work/failing-link-bin" "$work/failing-link-output"
chmod 700 "$work/failing-link-output"
cat >"$work/failing-link-bin/ln" <<'EOF'
#!/usr/bin/env bash
exit 37
EOF
chmod +x "$work/failing-link-bin/ln"
if link_failure_output="$(PATH="$work/failing-link-bin:$PATH" BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" \
  ENCRYPTED_BACKUP="$bundle" AGE_IDENTITY="$work/identity.txt" \
  RESTORE_CONFIG_OUTPUT="$work/failing-link-output/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: injected config publication failure unexpectedly succeeded." >&2
  exit 1
fi
[[ "$link_failure_output" == *"link operation exit: 37"* ]] || { echo "FAIL: unexpected link publication diagnostic:" >&2; printf '%s\n' "$link_failure_output" >&2; exit 1; }
[[ "$link_failure_output" != *"destination appeared"* ]] || { echo "FAIL: link error misclassified as destination conflict." >&2; exit 1; }
[[ ! -e "$work/failing-link-output/.env.production" ]]
[[ -z "$(find "$work/failing-link-output" -maxdepth 1 -name '.polka-env.*' -print -quit)" ]]
echo "PASS config publication failure is classified and cleaned"

BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/recovered/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" >"$work/restore-handoff.log"
test -s "$work/recovered/.env.production"
cmp "$work/.env.production" "$work/recovered/.env.production"
[[ "$(stat -c '%a' "$work/recovered/.env.production")" == "600" ]]
grep -q "Production configuration exported securely" "$work/restore-handoff.log"

if missing_config_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: encrypted restore proceeded without an explicit config export path." >&2
  exit 1
fi
[[ "$missing_config_output" == *"RESTORE_CONFIG_OUTPUT"* ]]
mkdir -m 755 "$work/public-config"
if public_config_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/public-config/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: encrypted restore exported config into a non-private directory." >&2
  exit 1
fi
[[ "$public_config_output" == *"must not grant group or other access"* ]]
test ! -e "$work/public-config/.env.production"
grep -q "restore handoff accepted" "$work/restore-handoff.log"

mkdir "$work/missing-env"
cp "$work/unpacked/polka-db-$stamp.dump" "$work/missing-env/"
cp "$work/unpacked/polka-media-$stamp.tar.gz" "$work/missing-env/"
cp "$work/unpacked/.env.production" "$work/missing-env/"
cp "$work/unpacked/polka-release-$stamp.txt" "$work/missing-env/"
grep -E "polka-(db-|media-|release-)" "$work/unpacked/polka-$stamp.sha256" >"$work/missing-env/polka-$stamp.sha256"
tar -czf "$work/missing-env.tar.gz" -C "$work/missing-env" "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" ".env.production" "polka-release-$stamp.txt" "polka-$stamp.sha256"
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
echo "simulated age encryption failure" >&2
printf 'partial encrypted output' >"$4"
exit 1
EOF
chmod +x "$fakebin/age"
if age_failure_output="$(PATH="$fakebin:$PATH" BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" \
  DB_BACKUP="$work/backups/polka-db-$stamp.dump" MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" \
  BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" ENV_FILE="$work/.env.production" \
  bash scripts/backup-encrypt.sh 2>&1)"; then
  echo "FAIL: injected age failure was accepted." >&2
  exit 1
fi
[[ "$age_failure_output" == *"simulated age encryption failure"* ]] || {
  echo "FAIL: backup encryption failed before the injected age command." >&2
  printf '%s\n' "$age_failure_output" >&2
  exit 1
}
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

# A checksum-valid encrypted archive with a symlink member must be rejected before extraction.
python3 - "$work/malicious.tar.gz" <<'PY'
import io
import sys
import tarfile
with tarfile.open(sys.argv[1], "w:gz") as archive:
    link = tarfile.TarInfo(".env.production")
    link.type = tarfile.SYMTYPE
    link.linkname = "../../outside-env"
    archive.addfile(link)
    for name, payload in [
        ("polka-db-20261227T010203Z.dump", b"db"),
        ("polka-media-20261227T010203Z.tar.gz", b"media"),
        ("polka-20261227T010203Z.sha256", b"manifest"),
        ("polka-release-20261227T010203Z.txt", b"commit=" + b"a" * 40 + b"\nworktree=clean\nbackup_timestamp=20261227T010203Z\n"),
    ]:
        info = tarfile.TarInfo(name)
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
PY
mkdir "$work/malicious-bin"
cat >"$work/malicious-bin/age" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
output=""
while (($#)); do
  if [[ "$1" == "-o" ]]; then
    shift
    output="$1"
  fi
  shift
done
[[ -n "$output" ]]
cp "$MALICIOUS_TAR" "$output"
EOF
chmod +x "$work/malicious-bin/age"
printf 'fixture identity\n' >"$work/malicious-identity.txt"
printf 'encrypted placeholder\n' >"$work/malicious.age"
(cd "$work" && sha256sum malicious.age >malicious.sha256)
if malicious_output="$(PATH="$work/malicious-bin:$PATH" MALICIOUS_TAR="$work/malicious.tar.gz" \
  BUNDLE_MANIFEST="$work/malicious.sha256" ENCRYPTED_BACKUP="$work/malicious.age" \
  AGE_IDENTITY="$work/malicious-identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh 2>&1)"; then
  echo "FAIL: encrypted restore accepted a symlink member." >&2
  exit 1
fi
[[ "$malicious_output" == *"regular files only"* ]] || {
  echo "FAIL: malicious bundle rejected for an unexpected reason." >&2
  printf '%s\n' "$malicious_output" >&2
  exit 1
}
test ! -e "$work/outside-env"
echo "PASS encrypted restore rejects symlink members before extraction"
echo "backup-encryption tests: PASS"
 "$work/unpacked/polka-$stamp.sha256"

# A validly named plaintext backup with a stale checksum must not be encrypted.
mkdir -p "$work/corrupt-source" "$work/corrupt-output"
cp "$work/backups/polka-db-$stamp.dump" "$work/corrupt-source/"
cp "$work/backups/polka-media-$stamp.tar.gz" "$work/corrupt-source/"
cp "$work/backups/polka-$stamp.sha256" "$work/corrupt-source/"
printf 'tampered database\\n' >>"$work/corrupt-source/polka-db-$stamp.dump"
if corrupt_source_output="$(BACKUP_DIR="$work/corrupt-output" BACKUP_AGE_RECIPIENT="$recipient" \\
  DB_BACKUP="$work/corrupt-source/polka-db-$stamp.dump" \\
  MEDIA_BACKUP="$work/corrupt-source/polka-media-$stamp.tar.gz" \\
  BACKUP_MANIFEST="$work/corrupt-source/polka-$stamp.sha256" \\
  ENV_FILE="$work/.env.production" bash scripts/backup-encrypt.sh 2>&1)"; then
  echo "FAIL: backup encryption accepted a plaintext file with a checksum mismatch." >&2
  exit 1
fi
[[ "$corrupt_source_output" == *"FAILED"* ]] || {
  echo "FAIL: corrupted plaintext source rejected for an unexpected reason." >&2
  printf '%s\\n' "$corrupt_source_output" >&2
  exit 1
}
[[ ! -e "$work/corrupt-output/polka-$stamp.bundle.tar.gz.age" ]]
echo "PASS backup encryption rejects corrupted plaintext source files"


BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh

# Exercise the full encrypted-restore handoff without connecting to a database.
mkdir -p "$work/fake-root/scripts"
cp scripts/restore-encrypted-backup.sh "$work/fake-root/scripts/restore-encrypted-backup.sh"
cat >"$work/fake-root/scripts/restore-vps.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ -f "$DB_BACKUP" && -f "$MEDIA_BACKUP" && -f "$BACKUP_MANIFEST" ]]
[[ "$(wc -l <"$BACKUP_MANIFEST" | tr -d ' ')" == "2" ]]
expected="$(printf '%s\n%s\n' "$(basename "$DB_BACKUP")" "$(basename "$MEDIA_BACKUP")" | sort)"
actual="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$BACKUP_MANIFEST" | sort)"
[[ "$actual" == "$expected" ]]
(cd "$(dirname "$BACKUP_MANIFEST")" && sha256sum --check "$(basename "$BACKUP_MANIFEST")")
echo "restore handoff accepted"
EOF
chmod +x "$work/fake-root/scripts/restore-vps.sh"
mkdir -m 700 "$work/recovered"
mkdir -m 700 "$work/config-only"
BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/config-only/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" >"$work/config-only.log" 2>"$work/config-only.err" || {
    cat "$work/config-only.log" >&2
    cat "$work/config-only.err" >&2
    exit 1
  }
echo "PASS configuration-only recovery command completed"
if ! cmp -s "$work/.env.production" "$work/config-only/.env.production"; then
  echo "FAIL: configuration-only output differs from source env." >&2
  diff -u "$work/.env.production" "$work/config-only/.env.production" >&2 || true
  exit 1
fi
config_only_mode="$(stat -c '%a' "$work/config-only/.env.production")"
[[ "$config_only_mode" == "600" ]] || { echo "FAIL: config-only mode is $config_only_mode" >&2; exit 1; }
grep -q "Configuration-only recovery completed" "$work/config-only.log" || {
  echo "FAIL: config-only completion message missing" >&2
  cat "$work/config-only.log" >&2
  exit 1
}
if grep -q "restore handoff accepted" "$work/config-only.log"; then
  echo "FAIL: configuration-only recovery reached database restore." >&2
  exit 1
fi

# Failed config copies must not leave partial secret files behind.
mkdir "$work/failing-copy-bin" "$work/failing-copy-output"
chmod 700 "$work/failing-copy-output"
cat >"$work/failing-copy-bin/cp" <<'EOF'
#!/usr/bin/env bash
for target in "$@"; do :; done
printf 'partial-secret' >"$target"
exit 42
EOF
chmod +x "$work/failing-copy-bin/cp"
if copy_failure_output="$(PATH="$work/failing-copy-bin:$PATH" BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" \
  ENCRYPTED_BACKUP="$bundle" AGE_IDENTITY="$work/identity.txt" \
  RESTORE_CONFIG_OUTPUT="$work/failing-copy-output/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: injected partial config copy unexpectedly succeeded." >&2
  exit 1
fi
[[ ! -e "$work/failing-copy-output/.env.production" ]]
[[ -z "$(find "$work/failing-copy-output" -maxdepth 1 -name '.polka-env.*' -print -quit)" ]]
echo "PASS failed config copy removes partial secret file"

# An unexpected link failure must be distinguished from a destination conflict.
mkdir "$work/failing-link-bin" "$work/failing-link-output"
chmod 700 "$work/failing-link-output"
cat >"$work/failing-link-bin/ln" <<'EOF'
#!/usr/bin/env bash
exit 37
EOF
chmod +x "$work/failing-link-bin/ln"
if link_failure_output="$(PATH="$work/failing-link-bin:$PATH" BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" \
  ENCRYPTED_BACKUP="$bundle" AGE_IDENTITY="$work/identity.txt" \
  RESTORE_CONFIG_OUTPUT="$work/failing-link-output/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIG_ONLY=YES \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: injected config publication failure unexpectedly succeeded." >&2
  exit 1
fi
[[ "$link_failure_output" == *"link operation exit: 37"* ]] || { echo "FAIL: unexpected link publication diagnostic:" >&2; printf '%s\n' "$link_failure_output" >&2; exit 1; }
[[ "$link_failure_output" != *"destination appeared"* ]] || { echo "FAIL: link error misclassified as destination conflict." >&2; exit 1; }
[[ ! -e "$work/failing-link-output/.env.production" ]]
[[ -z "$(find "$work/failing-link-output" -maxdepth 1 -name '.polka-env.*' -print -quit)" ]]
echo "PASS config publication failure is classified and cleaned"

BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/recovered/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" >"$work/restore-handoff.log"
test -s "$work/recovered/.env.production"
cmp "$work/.env.production" "$work/recovered/.env.production"
[[ "$(stat -c '%a' "$work/recovered/.env.production")" == "600" ]]
grep -q "Production configuration exported securely" "$work/restore-handoff.log"

if missing_config_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
  bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: encrypted restore proceeded without an explicit config export path." >&2
  exit 1
fi
[[ "$missing_config_output" == *"RESTORE_CONFIG_OUTPUT"* ]]
mkdir -m 755 "$work/public-config"
if public_config_output="$(BUNDLE_MANIFEST="$work/backups/polka-$stamp.bundle.sha256" ENCRYPTED_BACKUP="$bundle" \
  AGE_IDENTITY="$work/identity.txt" RESTORE_CONFIG_OUTPUT="$work/public-config/.env.production" \
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE bash "$work/fake-root/scripts/restore-encrypted-backup.sh" 2>&1)"; then
  echo "FAIL: encrypted restore exported config into a non-private directory." >&2
  exit 1
fi
[[ "$public_config_output" == *"must not grant group or other access"* ]]
test ! -e "$work/public-config/.env.production"
grep -q "restore handoff accepted" "$work/restore-handoff.log"

mkdir "$work/missing-env"
cp "$work/unpacked/polka-db-$stamp.dump" "$work/missing-env/"
cp "$work/unpacked/polka-media-$stamp.tar.gz" "$work/missing-env/"
cp "$work/unpacked/.env.production" "$work/missing-env/"
cp "$work/unpacked/polka-release-$stamp.txt" "$work/missing-env/"
grep -E "polka-(db-|media-|release-)" "$work/unpacked/polka-$stamp.sha256" >"$work/missing-env/polka-$stamp.sha256"
tar -czf "$work/missing-env.tar.gz" -C "$work/missing-env" "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" ".env.production" "polka-release-$stamp.txt" "polka-$stamp.sha256"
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
echo "simulated age encryption failure" >&2
printf 'partial encrypted output' >"$4"
exit 1
EOF
chmod +x "$fakebin/age"
if age_failure_output="$(PATH="$fakebin:$PATH" BACKUP_DIR="$work/backups" BACKUP_AGE_RECIPIENT="$recipient" \
  DB_BACKUP="$work/backups/polka-db-$stamp.dump" MEDIA_BACKUP="$work/backups/polka-media-$stamp.tar.gz" \
  BACKUP_MANIFEST="$work/backups/polka-$stamp.sha256" ENV_FILE="$work/.env.production" \
  bash scripts/backup-encrypt.sh 2>&1)"; then
  echo "FAIL: injected age failure was accepted." >&2
  exit 1
fi
[[ "$age_failure_output" == *"simulated age encryption failure"* ]] || {
  echo "FAIL: backup encryption failed before the injected age command." >&2
  printf '%s\n' "$age_failure_output" >&2
  exit 1
}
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

# A checksum-valid encrypted archive with a symlink member must be rejected before extraction.
python3 - "$work/malicious.tar.gz" <<'PY'
import io
import sys
import tarfile
with tarfile.open(sys.argv[1], "w:gz") as archive:
    link = tarfile.TarInfo(".env.production")
    link.type = tarfile.SYMTYPE
    link.linkname = "../../outside-env"
    archive.addfile(link)
    for name, payload in [
        ("polka-db-20261227T010203Z.dump", b"db"),
        ("polka-media-20261227T010203Z.tar.gz", b"media"),
        ("polka-20261227T010203Z.sha256", b"manifest"),
        ("polka-release-20261227T010203Z.txt", b"commit=" + b"a" * 40 + b"\nworktree=clean\nbackup_timestamp=20261227T010203Z\n"),
    ]:
        info = tarfile.TarInfo(name)
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
PY
mkdir "$work/malicious-bin"
cat >"$work/malicious-bin/age" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
output=""
while (($#)); do
  if [[ "$1" == "-o" ]]; then
    shift
    output="$1"
  fi
  shift
done
[[ -n "$output" ]]
cp "$MALICIOUS_TAR" "$output"
EOF
chmod +x "$work/malicious-bin/age"
printf 'fixture identity\n' >"$work/malicious-identity.txt"
printf 'encrypted placeholder\n' >"$work/malicious.age"
(cd "$work" && sha256sum malicious.age >malicious.sha256)
if malicious_output="$(PATH="$work/malicious-bin:$PATH" MALICIOUS_TAR="$work/malicious.tar.gz" \
  BUNDLE_MANIFEST="$work/malicious.sha256" ENCRYPTED_BACKUP="$work/malicious.age" \
  AGE_IDENTITY="$work/malicious-identity.txt" CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES \
  bash scripts/restore-encrypted-backup.sh 2>&1)"; then
  echo "FAIL: encrypted restore accepted a symlink member." >&2
  exit 1
fi
[[ "$malicious_output" == *"regular files only"* ]] || {
  echo "FAIL: malicious bundle rejected for an unexpected reason." >&2
  printf '%s\n' "$malicious_output" >&2
  exit 1
}
test ! -e "$work/outside-env"
echo "PASS encrypted restore rejects symlink members before extraction"
echo "backup-encryption tests: PASS"
