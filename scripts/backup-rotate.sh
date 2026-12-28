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
  bundle_file="$BACKUP_DIR/polka-$stamp.bundle.tar.gz.age"
  bundle_manifest="$BACKUP_DIR/polka-$stamp.bundle.sha256"
  files_to_rotate=("$db_file" "$media_file" "$manifest_file")
  bundle_invalid=false
  if [[ -f "$bundle_file" && ! -L "$bundle_file" && -s "$bundle_file" &&
        -f "$bundle_manifest" && ! -L "$bundle_manifest" && -s "$bundle_manifest" ]]; then
    bundle_names="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$bundle_manifest")"
    if [[ "$bundle_names" == "$(basename "$bundle_file")" ]] &&
       (cd "$BACKUP_DIR" && sha256sum --check --status "$(basename "$bundle_manifest")"); then
      files_to_rotate+=("$bundle_file" "$bundle_manifest")
    else
      echo "WARNING: invalid encrypted bundle for $stamp; preserving the complete backup set." >&2
      bundle_invalid=true
    fi
  elif [[ -e "$bundle_file" || -e "$bundle_manifest" ]]; then
    echo "WARNING: incomplete encrypted bundle for $stamp; preserving the complete backup set." >&2
    bundle_invalid=true
  fi
  if [[ "$bundle_invalid" == true ]]; then
    continue
  fi

  quarantine_dir="$BACKUP_DIR/.rotate-$stamp-$$"
  mkdir -m 700 -- "$quarantine_dir"
  moved_files=()
  for source_file in "${files_to_rotate[@]}"; do
    source_name="$(basename "$source_file")"
    if mv -- "$source_file" "$quarantine_dir/$source_name"; then
      moved_files+=("$source_name")
    else
      echo "Could not move verified backup set $stamp into quarantine; restoring moved files." >&2
      rollback_failed=0
      for moved_name in "${moved_files[@]}"; do
        mv -- "$quarantine_dir/$moved_name" "$BACKUP_DIR/$moved_name" || rollback_failed=1
      done
      if (( rollback_failed == 0 )); then
        rmdir -- "$quarantine_dir" || true
      else
        echo "WARNING: partial rollback remains in $quarantine_dir; inspect it manually." >&2
      fi
      exit 1
    fi
  done

  if ! rm -rf -- "$quarantine_dir"; then
    echo "Could not remove quarantined backup set $stamp; complete files remain at $quarantine_dir." >&2
    exit 1
  fi
done

if [[ "${CONFIRM_ROTATE:-}" != "YES" ]]; then
  echo "Dry-run only. Re-run with CONFIRM_ROTATE=YES to delete the listed verified sets."
fi
