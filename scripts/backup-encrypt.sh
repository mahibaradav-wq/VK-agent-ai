#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.production}"
: "${BACKUP_AGE_RECIPIENT:?Set BACKUP_AGE_RECIPIENT to an age public recipient}"
: "${DB_BACKUP:?Set DB_BACKUP}"
: "${MEDIA_BACKUP:?Set MEDIA_BACKUP}"
: "${BACKUP_MANIFEST:?Set BACKUP_MANIFEST}"
command -v age >/dev/null 2>&1 || { echo "age is required." >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "tar is required." >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required." >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "git is required to record the application revision." >&2; exit 1; }

for file in "$DB_BACKUP" "$MEDIA_BACKUP" "$BACKUP_MANIFEST" "$ENV_FILE"; do
  [[ -f "$file" && ! -L "$file" && -s "$file" ]] || { echo "Required non-empty regular file missing." >&2; exit 1; }
done
stamp="$(basename "$BACKUP_MANIFEST" | sed -n 's/^polka-\([0-9]\{8\}T[0-9]\{6\}Z\)\.sha256$/\1/p')"
[[ -n "$stamp" ]] || { echo "Invalid backup manifest name." >&2; exit 1; }
[[ "$(basename "$DB_BACKUP")" == "polka-db-$stamp.dump" && "$(basename "$MEDIA_BACKUP")" == "polka-media-$stamp.tar.gz" ]] || { echo "Backup files and manifest must share the same timestamp." >&2; exit 1; }
backup_dir="$(realpath "$(dirname "$BACKUP_MANIFEST")")"
[[ "$(realpath "$(dirname "$DB_BACKUP")")" == "$backup_dir" && "$(realpath "$(dirname "$MEDIA_BACKUP")")" == "$backup_dir" ]] || { echo "Database, media and manifest must share one directory." >&2; exit 1; }
[[ "$(basename "$ENV_FILE")" == ".env.production" ]] || { echo "ENV_FILE must be named .env.production." >&2; exit 1; }
manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$BACKUP_MANIFEST" | sort)"
expected_names="$(printf '%s\n%s\n' "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" | sort)"
[[ "$manifest_names" == "$expected_names" ]] || { echo "Backup manifest does not match selected files." >&2; exit 1; }
(
  cd "$backup_dir"
  sha256sum --check "$(basename "$BACKUP_MANIFEST")"
)
tar -tzf "$MEDIA_BACKUP" >/dev/null
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
work="$(mktemp -d "${TMPDIR:-/tmp}/polka-age.XXXXXX")"
tmp=""
trap 'rm -rf "$work"; [[ -z "$tmp" ]] || rm -f "$tmp"' EXIT

(
  cd "$backup_dir"
  sha256sum --check "$(basename "$BACKUP_MANIFEST")"
)
bundle_manifest="$work/polka-$stamp.sha256"
release_file="$work/polka-release-$stamp.txt"
release_sha="$(git -C "$ROOT_DIR" rev-parse --verify HEAD 2>/dev/null)" || {
  echo "Could not determine the application Git revision; refusing an untraceable recovery bundle." >&2
  exit 1
}
[[ "$release_sha" =~ ^[0-9a-f]{40,64}$ ]] || {
  echo "Application Git revision has an invalid format." >&2
  exit 1
}
if [[ -n "$(git -C "$ROOT_DIR" status --porcelain --untracked-files=all)" ]]; then
  echo "Application worktree is not clean; refusing a recovery bundle that cannot reproduce the recorded commit." >&2
  exit 1
fi
worktree_state="clean"
printf 'commit=%s\nworktree=%s\nbackup_timestamp=%s\n' "$release_sha" "$worktree_state" "$stamp" >"$release_file"
cp "$BACKUP_MANIFEST" "$bundle_manifest"
(cd "$(dirname "$ENV_FILE")" && sha256sum "$(basename "$ENV_FILE")") >>"$bundle_manifest"
(cd "$work" && sha256sum "$(basename "$release_file")") >>"$bundle_manifest"
tar -czf "$work/polka-$stamp.bundle.tar.gz" \
  -C "$(dirname "$DB_BACKUP")" "$(basename "$DB_BACKUP")" "$(basename "$MEDIA_BACKUP")" \
  -C "$work" "$(basename "$bundle_manifest")" "$(basename "$release_file")" \
  -C "$(dirname "$ENV_FILE")" "$(basename "$ENV_FILE")"
tar -tzf "$work/polka-$stamp.bundle.tar.gz" >/dev/null

out="$BACKUP_DIR/polka-$stamp.bundle.tar.gz.age"
tmp="${out}.tmp.${BASHPID}"
age -r "$BACKUP_AGE_RECIPIENT" -o "$tmp" "$work/polka-$stamp.bundle.tar.gz"
[[ -s "$tmp" ]] || { rm -f "$tmp"; echo "Encrypted bundle is empty." >&2; exit 1; }
mv "$tmp" "$out"
chmod 600 "$out"
(
  cd "$BACKUP_DIR"
  sha256sum "$(basename "$out")" >"$BACKUP_DIR/polka-$stamp.bundle.sha256"
)
chmod 600 "$BACKUP_DIR/polka-$stamp.bundle.sha256"
echo "Encrypted backup bundle created: $out"
echo "Keep the age identity outside this VPS, separately from the encrypted bundle."
if [[ "${BACKUP_DELETE_PLAINTEXT:-NO}" == "YES" ]]; then
  rm -- "$DB_BACKUP" "$MEDIA_BACKUP" "$BACKUP_MANIFEST"
  echo "Plaintext database/media backup files removed."
else
  echo "Plaintext source files retained. Set BACKUP_DELETE_PLAINTEXT=YES only after verifying the off-host encrypted copy."
fi
