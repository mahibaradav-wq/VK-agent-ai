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
config_tmp=""
cleanup_restore_workspace() {
  if [[ -n "${config_tmp:-}" ]]; then
    rm -f -- "$config_tmp"
  fi
  rm -rf -- "$work"
}
trap cleanup_restore_workspace EXIT

age -d -i "$AGE_IDENTITY" -o "$work/bundle.tar.gz" "$ENCRYPTED_BACKUP"
python3 - "$work/bundle.tar.gz" <<'PY'
import sys
import tarfile

archive = sys.argv[1]
try:
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        names = [member.name for member in members]
        if len(members) != 5:
            raise ValueError("Encrypted bundle must contain exactly five files, including release metadata.")
        if len(set(names)) != len(names):
            raise ValueError("Encrypted bundle contains duplicate file names.")
        for member in members:
            if member.name in {"", ".", ".."} or "/" in member.name or "\\" in member.name:
                raise ValueError("Unsafe path in encrypted bundle.")
            if not member.isfile():
                raise ValueError("Encrypted bundle may contain regular files only; links and special entries are forbidden.")
except (OSError, tarfile.TarError, ValueError) as error:
    print(str(error), file=sys.stderr)
    raise SystemExit(1)
PY
tar -xzf "$work/bundle.tar.gz" --no-same-owner --no-same-permissions -C "$work"
mapfile -t dumps < <(find "$work" -maxdepth 1 -type f -name 'polka-db-*.dump' -printf '%f\n')
mapfile -t media < <(find "$work" -maxdepth 1 -type f -name 'polka-media-*.tar.gz' -printf '%f\n')
mapfile -t manifests < <(find "$work" -maxdepth 1 -type f -name 'polka-???????????????Z.sha256' -printf '%f\n')
mapfile -t configs < <(find "$work" -maxdepth 1 -type f -name '.env.production' -printf '%f\n')
mapfile -t releases < <(find "$work" -maxdepth 1 -type f -name 'polka-release-???????????????Z.txt' -printf '%f\n')
[[ ${#dumps[@]} -eq 1 && ${#media[@]} -eq 1 && ${#manifests[@]} -eq 1 && ${#configs[@]} -eq 1 && ${#releases[@]} -eq 1 ]] || {
  echo "Encrypted bundle must contain exactly one database dump, media archive, manifest, production env file and release metadata." >&2
  exit 1
}
if [[ "${dumps[0]}" =~ ^polka-db-([0-9]{8}T[0-9]{6}Z)\.dump$ ]]; then
  stamp="${BASH_REMATCH[1]}"
else
  echo "Encrypted bundle contains an invalid backup timestamp." >&2
  exit 1
fi
[[ "${media[0]}" == "polka-media-$stamp.tar.gz" && "${manifests[0]}" == "polka-$stamp.sha256" && "${releases[0]}" == "polka-release-$stamp.txt" ]] || {
  echo "Encrypted bundle entries do not share one backup timestamp." >&2
  exit 1
}
release_sha="$(sed -n 's/^commit=//p' "$work/${releases[0]}")"
release_worktree="$(sed -n 's/^worktree=//p' "$work/${releases[0]}")"
release_timestamp="$(sed -n 's/^backup_timestamp=//p' "$work/${releases[0]}")"
[[ "$release_sha" =~ ^[0-9a-f]{40,64}$ && "$release_worktree" =~ ^(clean|dirty)$ && "$release_timestamp" == "$stamp" ]] || {
  echo "Encrypted bundle release metadata is invalid or does not match its backup timestamp." >&2
  exit 1
}
manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$work/${manifests[0]}" | sort)"
expected_names="$(printf '%s\n' "${dumps[0]}" "${media[0]}" "${configs[0]}" "${releases[0]}" | sort)"
[[ "$manifest_names" == "$expected_names" ]] || {
  echo "Internal checksum manifest must cover exactly the database, media, production config and release metadata files." >&2
  exit 1
}
(
  cd "$work"
  sha256sum --check "${manifests[0]}"
)
chmod 600 "$work/${configs[0]}"
if [[ "${RESTORE_VERIFY_ONLY:-NO}" == "YES" ]]; then
  echo "Encrypted bundle, internal checksum manifest, database dump, media archive, config and release metadata verified."
  echo "Application commit: $release_sha (worktree: $release_worktree)."
  exit 0
fi
: "${RESTORE_CONFIG_OUTPUT:?Set RESTORE_CONFIG_OUTPUT to a new path in a private directory (mode 700)}"
[[ "$RESTORE_CONFIG_OUTPUT" == /* ]] || { echo "RESTORE_CONFIG_OUTPUT must be an absolute path." >&2; exit 1; }
config_dir="$(dirname "$RESTORE_CONFIG_OUTPUT")"
[[ -d "$config_dir" && ! -L "$config_dir" ]] || { echo "RESTORE_CONFIG_OUTPUT parent must be an existing, non-symlink private directory." >&2; exit 1; }
config_dir="$(realpath "$config_dir")"
config_mode="$(stat -c '%a' "$config_dir")"
(( (8#$config_mode & 077) == 0 )) || { echo "RESTORE_CONFIG_OUTPUT parent directory must not grant group or other access (use chmod 700)." >&2; exit 1; }
[[ ! -e "$RESTORE_CONFIG_OUTPUT" && ! -L "$RESTORE_CONFIG_OUTPUT" ]] || { echo "RESTORE_CONFIG_OUTPUT already exists; refusing to overwrite it." >&2; exit 1; }
config_tmp="$(mktemp "$config_dir/.polka-env.XXXXXX")"
cp -- "$work/${configs[0]}" "$config_tmp"
chmod 600 "$config_tmp"
if ln -- "$config_tmp" "$RESTORE_CONFIG_OUTPUT"; then
  : 
else
  publish_status=$?
  if [[ -e "$RESTORE_CONFIG_OUTPUT" || -L "$RESTORE_CONFIG_OUTPUT" ]]; then
    echo "Recovered configuration destination appeared before publication; refusing to overwrite it." >&2
  else
    echo "Failed to publish recovered configuration (link operation exit: $publish_status)." >&2
  fi
  exit "$publish_status"
fi
rm -f -- "$config_tmp"
config_tmp=""
echo "Production configuration exported securely to: $RESTORE_CONFIG_OUTPUT"
echo "Recorded application commit: $release_sha (worktree: $release_worktree)."
echo "Recover this exact commit before starting app/worker; do not run an unverified newer image."
echo "Review the exported config; current AUTH_SECRET and TOKEN_ENCRYPTION_KEY must not be replaced blindly."
if [[ "${RESTORE_CONFIG_ONLY:-NO}" == "YES" ]]; then
  echo "Configuration-only recovery completed; database and media were not modified."
  exit 0
fi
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
