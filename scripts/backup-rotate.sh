#!/usr/bin/env bash
# Retain the newest POLKA backup sets. Dry-run unless CONFIRM_ROTATE=YES.
# Never prints secret values. Does not touch .env files or Docker volumes.
set -Eeuo pipefail
umask 077

BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"
KEEP_BACKUPS="${KEEP_BACKUPS:-14}"

if [[ ! "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]]; then
  echo "KEEP_BACKUPS must be a positive integer." >&2
  exit 1
fi

if [[ -z "$BACKUP_DIR" || "$BACKUP_DIR" == "/" ]]; then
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

total="${#stamps[@]}"
if (( total <= KEEP_BACKUPS )); then
  echo "Backup sets: $total. Keep: $KEEP_BACKUPS. Nothing to rotate."
  exit 0
fi

drop_count=$((total - KEEP_BACKUPS))
echo "Backup sets: $total. Keep: $KEEP_BACKUPS. Candidates to remove: $drop_count."

for stamp in "${stamps[@]:0:drop_count}"; do
  db_file="$BACKUP_DIR/polka-db-$stamp.dump"
  media_file="$BACKUP_DIR/polka-media-$stamp.tar.gz"
  manifest_file="$BACKUP_DIR/polka-$stamp.sha256"
  echo "rotate $stamp"
  if [[ "${CONFIRM_ROTATE:-}" != "YES" ]]; then
    continue
  fi
  rm -f "$db_file" "$media_file" "$manifest_file"
done

if [[ "${CONFIRM_ROTATE:-}" != "YES" ]]; then
  echo "Dry-run only. Re-run with CONFIRM_ROTATE=YES to delete the listed sets."
fi
