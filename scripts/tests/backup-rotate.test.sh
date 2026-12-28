#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
WORK="$(mktemp -d /tmp/polka-backup-rotate.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
BACKUP="$WORK/backups"
mkdir -p "$BACKUP"
chmod 700 "$BACKUP"

make_set() {
  local stamp="$1" db="$2" media="$3"
  printf '%s\n' "$db" >"$BACKUP/polka-db-$stamp.dump"
  printf '%s\n' "$media" >"$BACKUP/polka-media-$stamp.tar.gz"
  (cd "$BACKUP" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
}

old="20260101T000000Z"
middle="20260102T000000Z"
newest="20260103T000000Z"
corrupt="20260104T000000Z"
incomplete="20260105T000000Z"
make_set "$old" old-db old-media
make_set "$middle" middle-db middle-media
make_set "$newest" newest-db newest-media
printf '%s\n' 'encrypted old bundle' >"$BACKUP/polka-$old.bundle.tar.gz.age"
(cd "$BACKUP" && sha256sum "polka-$old.bundle.tar.gz.age" >"polka-$old.bundle.sha256")
make_set "$corrupt" corrupt-db corrupt-media
printf '%s\n' "tampered" >"$BACKUP/polka-media-$corrupt.tar.gz"
printf '%s\n' "orphan" >"$BACKUP/polka-db-$incomplete.dump"

BACKUP_DIR="$BACKUP" KEEP_BACKUPS=2 bash scripts/backup-rotate.sh >/dev/null
test -f "$BACKUP/polka-db-$old.dump"
test -f "$BACKUP/polka-$old.bundle.tar.gz.age"
test -f "$BACKUP/polka-$old.bundle.sha256"
test -f "$BACKUP/polka-db-$middle.dump"
test -f "$BACKUP/polka-db-$newest.dump"
test -f "$BACKUP/polka-media-$corrupt.tar.gz"
test -f "$BACKUP/polka-db-$incomplete.dump"

BACKUP_DIR="$BACKUP" KEEP_BACKUPS=2 CONFIRM_ROTATE=YES bash scripts/backup-rotate.sh >/dev/null
test ! -e "$BACKUP/polka-db-$old.dump"
test ! -e "$BACKUP/polka-media-$old.tar.gz"
test ! -e "$BACKUP/polka-$old.sha256"
test ! -e "$BACKUP/polka-$old.bundle.tar.gz.age"
test ! -e "$BACKUP/polka-$old.bundle.sha256"
test -f "$BACKUP/polka-db-$middle.dump"
test -f "$BACKUP/polka-db-$newest.dump"
test -f "$BACKUP/polka-media-$corrupt.tar.gz"
test -f "$BACKUP/polka-db-$incomplete.dump"

# A corrupt encrypted bundle must preserve its associated verified plaintext backup set.
BAD_BUNDLE_BACKUP="$WORK/bad-bundle-backups"
mkdir -m 700 "$BAD_BUNDLE_BACKUP"
for stamp in 20251229T000000Z 20251230T000000Z; do
  printf 'db %s\n' "$stamp" >"$BAD_BUNDLE_BACKUP/polka-db-$stamp.dump"
  printf 'media %s\n' "$stamp" >"$BAD_BUNDLE_BACKUP/polka-media-$stamp.tar.gz"
  (cd "$BAD_BUNDLE_BACKUP" && sha256sum "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" >"polka-$stamp.sha256")
done
printf 'corrupt encrypted bundle\n' >"$BAD_BUNDLE_BACKUP/polka-20251229T000000Z.bundle.tar.gz.age"
printf '%064d  polka-20251229T000000Z.bundle.tar.gz.age\n' 0 >"$BAD_BUNDLE_BACKUP/polka-20251229T000000Z.bundle.sha256"
bad_bundle_rotation_output="$(BACKUP_DIR="$BAD_BUNDLE_BACKUP" KEEP_BACKUPS=1 CONFIRM_ROTATE=YES bash scripts/backup-rotate.sh 2>&1)"
[[ "$bad_bundle_rotation_output" == *"invalid encrypted bundle"* ]]
test -f "$BAD_BUNDLE_BACKUP/polka-db-20251229T000000Z.dump"
test -f "$BAD_BUNDLE_BACKUP/polka-media-20251229T000000Z.tar.gz"
test -f "$BAD_BUNDLE_BACKUP/polka-20251229T000000Z.sha256"
test -f "$BAD_BUNDLE_BACKUP/polka-20251229T000000Z.bundle.tar.gz.age"
echo "PASS corrupt encrypted bundle preserves its entire backup set"

if BACKUP_DIR="$BACKUP" KEEP_BACKUPS=0 bash scripts/backup-rotate.sh >/dev/null 2>&1; then
  echo "FAIL: KEEP_BACKUPS=0 was accepted" >&2
  exit 1
fi

make_set "20251231T000000Z" delete-failure-db delete-failure-media
mkdir "$WORK/fake-rm"
cat >"$WORK/fake-rm/rm" <<'EOF'
#!/usr/bin/env bash
for argument in "$@"; do
  if [[ "$argument" == */.rotate-20251231T000000Z-* ]]; then
    echo "simulated quarantine deletion failure" >&2
    exit 1
  fi
done
exec /bin/rm "$@"
EOF
chmod +x "$WORK/fake-rm/rm"
if PATH="$WORK/fake-rm:$PATH" BACKUP_DIR="$BACKUP" KEEP_BACKUPS=2 CONFIRM_ROTATE=YES \
  bash scripts/backup-rotate.sh >/dev/null 2>&1; then
  echo "FAIL: injected deletion failure was ignored." >&2
  exit 1
fi
test ! -e "$BACKUP/polka-20251231T000000Z.sha256"
test ! -e "$BACKUP/polka-media-20251231T000000Z.tar.gz"
quarantine="$(find "$BACKUP" -maxdepth 1 -type d -name '.rotate-20251231T000000Z-*' -print -quit)"
test -n "$quarantine"
test -f "$quarantine/polka-db-20251231T000000Z.dump"
test -f "$quarantine/polka-media-20251231T000000Z.tar.gz"
test -f "$quarantine/polka-20251231T000000Z.sha256"

echo "backup-rotate tests: PASS"
