#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
: "${ENCRYPTED_BACKUP:?Set ENCRYPTED_BACKUP to the .age bundle}"
: "${AGE_IDENTITY:?Set AGE_IDENTITY to the separately stored private identity file}"
: "${BUNDLE_MANIFEST:?Set BUNDLE_MANIFEST to the matching .bundle.sha256 file}"
: "${CONFIRM_RESTORE:?Set CONFIRM_RESTORE=YES}"
[[ "$CONFIRM_RESTORE" == "YES" ]] || { echo "Set CONFIRM_RESTORE=YES." >&2; exit 1; }
command -v age >/dev/null 2>&1 || { echo "age is required." >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required." >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "tar is required." >&2; exit 1; }
[[ -f "$ENCRYPTED_BACKUP" && ! -L "$ENCRYPTED_BACKUP" ]] || { echo "Encrypted backup not found or not a regular file." >&2; exit 1; }
[[ -f "$AGE_IDENTITY" && ! -L "$AGE_IDENTITY" ]] || { echo "Age identity not found or not a regular file." >&2; exit 1; }
[[ -f "$BUNDLE_MANIFEST" && ! -L "$BUNDLE_MANIFEST" ]] || { echo "Bundle checksum manifest not found." >&2; exit 1; }
[[ "$(dirname "$(realpath "$ENCRYPTED_BACKUP")")" == "$(dirname "$(realpath "$BUNDLE_MANIFEST")")" ]] || { echo "Bundle and checksum manifest must share a directory." >&2; exit 1; }
expected_bundle="$(basename "$ENCRYPTED_BACKUP")"
manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$BUNDLE_MANIFEST")"
[[ "$manifest_names" == "$expected_bundle" ]] || { echo "Bundle checksum manifest does not match selected file." >&2; exit 1; }
(cd "$(dirname "$BUNDLE_MANIFEST")" && sha256sum --check "$(basename "$BUNDLE_MANIFEST")")
chmod 600 "$AGE_IDENTITY"
work="$(mktemp -d "${TMPDIR:-/tmp}/polka-restore-age.XXXXXX")"
chmod 700 "$work"
trap 'rm -rf "$work"' EXIT

age -d -i "$AGE_IDENTITY" -o "$work/bundle.tar.gz" "$ENCRYPTED_BACKUP"
mapfile -t entries < <(tar -tzf "$work/bundle.tar.gz")
[[ ${#entries[@]} -eq 4 ]] || { echo "Encrypted bundle must contain exactly four files." >&2; exit 1; }
for entry in "${entries[@]}"; do
  [[ "$entry" != */* && "$entry" != "." && "$entry" != ".." ]] || { echo "Unsafe path in encrypted bundle." >&2; exit 1; }
done
tar -xzf "$work/bundle.tar.gz" -C "$work"
mapfile -t dumps < <(find "$work" -maxdepth 1 -type f -name 'polka-db-*.dump' -printf '%f\n')
mapfile -t media < <(find "$work" -maxdepth 1 -type f -name 'polka-media-*.tar.gz' -printf '%f\n')
mapfile -t manifests < <(find "$work" -maxdepth 1 -type f -name 'polka-???????????????Z.sha256' -printf '%f\n')
mapfile -t configs < <(find "$work" -maxdepth 1 -type f -name '.env.production' -printf '%f\n')
[[ ${#dumps[@]} -eq 1 && ${#media[@]} -eq 1 && ${#manifests[@]} -eq 1 && ${#configs[@]} -eq 1 ]] || {
  echo "Encrypted bundle must contain exactly one database dump, media archive, manifest and production env file." >&2
  exit 1
}
manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$work/${manifests[0]}" | sort)"
expected_names="$(printf '%s\n' "${dumps[0]}" "${media[0]}" "${configs[0]}" | sort)"
[[ "$manifest_names" == "$expected_names" ]] || {
  echo "Internal checksum manifest must cover exactly the database, media and production config files." >&2
  exit 1
}
(
  cd "$work"
  sha256sum --check "${manifests[0]}"
)
chmod 600 "$work/${configs[0]}"
if [[ "${RESTORE_VERIFY_ONLY:-NO}" == "YES" ]]; then
  echo "Encrypted bundle, internal checksum manifest, database dump, media archive and config verified."
  exit 0
fi
echo "Decrypted production configuration is available only in the private temporary directory."
echo "Inspect and transfer it to the recovery host through a secure channel; it is not installed automatically."
stamp="$(basename "${dumps[0]}" | sed -n 's/^polka-db-\([0-9]\{8\}T[0-9]\{6\}Z\)\.dump$/\1/p')"
  echo "Encrypted bundle contains an invalid backup timestamp." >&2
  exit 1
}
[[ -n "$stamp" ]] || { echo "Encrypted bundle contains an invalid backup timestamp." >&2; exit 1; }
restore_manifest="$work/polka-$stamp.restore.sha256"
awk -v db="${dumps[0]}" -v media="${media[0]}" '
  {
    separator = index($0, "  ")
    if (separator > 0) {
      name = substr($0, separator + 2)
      if (name == db || name == media) print
    }
  }
' "$work/${manifests[0]}" >"$restore_manifest"
[[ "$(wc -l <"$restore_manifest" | tr -d ' ')" == "2" ]] || {
  echo "Could not create a database/media-only restore manifest." >&2
  exit 1
}
CONFIRM_RESTORE=YES DB_BACKUP="$work/${dumps[0]}" MEDIA_BACKUP="$work/${media[0]}" \
  BACKUP_MANIFEST="$restore_manifest" RESTORE_CONFIRM="${RESTORE_CONFIRM:-}" \
  ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.production}" bash "$SCRIPT_DIR/restore-vps.sh"
