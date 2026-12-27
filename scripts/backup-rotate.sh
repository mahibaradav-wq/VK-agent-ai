#!/usr/bin/env bash
# Retain the newest verified POLKA backup sets. Dry-run unless CONFIRM_ROTATE=YES.
# Incomplete or corrupt sets are never counted as valid and are never deleted.
set -Eeuo pipefail
umask 077

BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"
KEEP_BACKUPS="${KEEP_BACKUPS:-14}"

if [[ ! "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]]; then
  echo "KEEP_BACKUPS must be a positive integer." >&2
  exit 1
fi

if [[ -z "$BACKUP_DIR" || "$BACKUP_DIR" == "/" || -L "$BACKUP_DIR" ]]; then
  echo "BACKUP_DIR is missing or unsafe." >&2
  exit 1
fi

if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "Backup directory does not exist: $BACKUP_DIR" >&2
  exit 1
fi

mapfile -t stamps < <(
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'polka-???????????????Z.sha256' -printf '%f\n' \
    | sed -n 's/^polka-\([0-9]\{8\}T[0-9]\{6\}Z\)\.sha256$/\1/p' \
    | sort
)

valid_stamps=()
for stamp in "${stamps[@]}"; do
  db_file="$BACKUP_DIR/polka-db-$stamp.dump"
  media_file="$BACKUP_DIR/polka-media-$stamp.tar.gz"
  manifest_file="$BACKUP_DIR/polka-$stamp.sha256"

  if [[ ! -f "$db_file" || -L "$db_file" || ! -s "$db_file" ||
        ! -f "$media_file" || -L "$media_file" || ! -s "$media_file" ||
        ! -f "$manifest_file" || -L "$manifest_file" || ! -s "$manifest_file" ]]; then
    echo "WARNING: incomplete backup set $stamp; preserving it without counting it." >&2
    continue
  fi

  manifest_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$manifest_file" | sort)"
  expected_names="$(printf '%s\n%s\n' "polka-db-$stamp.dump" "polka-media-$stamp.tar.gz" | sort)"
  if [[ "$manifest_names" != "$expected_names" ]] || ! (cd "$BACKUP_DIR" && sha256sum --check --status "$(basename "$manifest_file")"); then
    echo "WARNING: invalid checksum manifest for backup set $stamp; preserving it without counting it." >&2
    continue
  fi

  valid_stamps+=("$stamp")
done

total="${#valid_stamps[@]}"
if (( total <= KEEP_BACKUPS )); then
  echo "Verified backup sets: $total. Keep: $KEEP_BACKUPS. Nothing to rotate."
  exit 0
fi

drop_count=$((total - KEEP_BACKUPS))
echo "Verified backup sets: $total. Keep: $KEEP_BACKUPS. Candidates to remove: $drop_count."

for stamp in "${valid_stamps[@]:0:drop_count}"; do
  db_file="$BACKUP_DIR/polka-db-$stamp.dump"
  media_file="$BACKUP_DIR/polka-media-$stamp.tar.gz"
  manifest_file="$BACKUP_DIR/polka-$stamp.sha256"
  echo "rotate verified set $stamp"
  if [[ "${CONFIRM_ROTATE:-}" != "YES" ]]; then
    continue
  fi
  rm -- "$db_file" "$media_file"
  rm -- "$manifest_file"

  bundle_file="$BACKUP_DIR/polka-$stamp.bundle.tar.gz.age"
  bundle_manifest="$BACKUP_DIR/polka-$stamp.bundle.sha256"
  if [[ -f "$bundle_file" && ! -L "$bundle_file" && -s "$bundle_file" &&
        -f "$bundle_manifest" && ! -L "$bundle_manifest" && -s "$bundle_manifest" ]]; then
    bundle_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$bundle_manifest")"
    if [[ "$bundle_names" == "$(basename "$bundle_file")" ]] &&
       (cd "$BACKUP_DIR" && sha256sum --check --status "$(basename "$bundle_manifest")"); then
      rm -- "$bundle_file"
      rm -- "$bundle_manifest"
    else
      echo "WARNING: invalid encrypted bundle for $stamp; preserving it." >&2
    fi
  elif [[ -e "$bundle_file" || -e "$bundle_manifest" ]]; then
    echo "WARNING: incomplete encrypted bundle for $stamp; preserving it." >&2
  fi
done

if [[ "${CONFIRM_ROTATE:-}" != "YES" ]]; then
  echo "Dry-run only. Re-run with CONFIRM_ROTATE=YES to delete the listed verified sets."
fi
