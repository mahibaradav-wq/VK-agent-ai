#!/usr/bin/env bash
# Scheduled backup wrapper. Does not install cron and does not touch a production VPS by itself.
# Verifies checksums, rotates retention, records incidents locally, optional isolated restore test.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"
KEEP_BACKUPS="${KEEP_BACKUPS:-14}"
STATUS_FILE="${BACKUP_STATUS_FILE:-$BACKUP_DIR/last-backup.status}"
INCIDENT_LOG="${INCIDENT_LOG:-$BACKUP_DIR/polka-incidents.log}"
restore_snapshot_dir=""
restore_snapshot_root=""
restore_snapshot_preserve="NO"
cleanup_restore_test_snapshot() {
  if [[ "$restore_snapshot_preserve" == "YES" ]]; then
    echo "WARNING: preserving restore safety snapshot for recovery: $restore_snapshot_dir" >&2
    return 0
  fi
  if [[ -n "${restore_snapshot_dir:-}" && -d "$restore_snapshot_dir" && ! -L "$restore_snapshot_dir" ]]; then
    rm -rf -- "$restore_snapshot_dir"
  fi
  if [[ -n "${restore_snapshot_root:-}" && -d "$restore_snapshot_root" && ! -L "$restore_snapshot_root" ]]; then
    rmdir -- "$restore_snapshot_root" 2>/dev/null || true
  fi
}
trap cleanup_restore_test_snapshot EXIT

if [[ "${INSTALL_PRODUCTION_CRON:-}" == "YES" ]]; then
  echo "Refusing to install production cron from this repository script." >&2
  exit 1
fi

command -v flock >/dev/null 2>&1 || { echo "flock is required to serialize scheduled backup runs." >&2; exit 1; }
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
exec 8>"$BACKUP_DIR/.backup-scheduled.lock"
if ! flock -n 8; then
  echo "Another scheduled backup run is already active for $BACKUP_DIR." >&2
  exit 75
fi

notify() {
  INCIDENT_LOG="$INCIDENT_LOG" bash "$SCRIPT_DIR/incident-notify.sh" "$1" "$2" || true
}

write_status() {
  mkdir -p "$BACKUP_DIR"
  printf '%s\n' "$1" >"$STATUS_FILE"
  chmod 600 "$STATUS_FILE"
}

on_error() {
  write_status "FAIL $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  notify backup-failed "scheduled backup failed"
}
trap on_error ERR

BACKUP_DIR="$BACKUP_DIR" bash "$SCRIPT_DIR/backup-vps.sh"

mapfile -t manifests < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'polka-???????????????Z.sha256' -printf '%f\n' | sort -r)
if (( ${#manifests[@]} == 0 )); then
  echo "Backup finished without a checksum manifest." >&2
  false
fi
manifest="$BACKUP_DIR/${manifests[0]}"
stamp="${manifests[0]#polka-}"
stamp="${stamp%.sha256}"
(
  cd "$BACKUP_DIR"
  sha256sum --check "$(basename "$manifest")"
)

if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  DB_BACKUP="$BACKUP_DIR/polka-db-$stamp.dump" MEDIA_BACKUP="$BACKUP_DIR/polka-media-$stamp.tar.gz" \
    BACKUP_MANIFEST="$manifest" BACKUP_DIR="$BACKUP_DIR" BACKUP_DELETE_PLAINTEXT=NO bash "$SCRIPT_DIR/backup-encrypt.sh"
fi

(
  cd "$BACKUP_DIR"
  sha256sum --check "$(basename "$manifest")"
)

CONFIRM_ROTATE=YES BACKUP_DIR="$BACKUP_DIR" KEEP_BACKUPS="$KEEP_BACKUPS" bash "$SCRIPT_DIR/backup-rotate.sh"

if [[ "${BACKUP_RESTORE_TEST:-}" == "YES" ]]; then
  if [[ "${VPS_RUNTIME:-compose}" != "probe" ]]; then
    echo "Isolated restore test requires VPS_RUNTIME=probe." >&2
    exit 1
  fi
  stamp="$(basename "$manifest" | sed -n 's/^polka-\([0-9]\{8\}T[0-9]\{6\}Z\)\.sha256$/\1/p')"
  restore_snapshot_root="$BACKUP_DIR/.restore-test-snapshots"
  mkdir -p "$restore_snapshot_root"
  chmod 700 "$restore_snapshot_root"
  restore_snapshot_dir="$restore_snapshot_root/snapshot-$stamp-${BASHPID}"
  # A failed restore may also fail to reapply its pre-restore snapshot. Keep that
  # snapshot on every non-zero exit; only the successful path may clean it up.
  restore_snapshot_preserve="YES"
  CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE RESTORE_KEEP_STOPPED=YES \
    RESTORE_SNAPSHOT_DIR="$restore_snapshot_dir" \
    DB_BACKUP="$BACKUP_DIR/polka-db-$stamp.dump" \
    MEDIA_BACKUP="$BACKUP_DIR/polka-media-$stamp.tar.gz" \
    BACKUP_MANIFEST="$manifest" \
    bash "$SCRIPT_DIR/restore-vps.sh"
fi

write_status "OK $(date -u +%Y-%m-%dT%H:%M:%SZ) manifest=$(basename "$manifest")"
# Only allow EXIT cleanup after every final success action has completed.
restore_snapshot_preserve="NO"
trap - ERR
echo "Scheduled backup verified: $manifest"
