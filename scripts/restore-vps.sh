#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/vps-common.sh
source "$SCRIPT_DIR/lib/vps-common.sh"

ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-$ROOT_DIR/docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.production}"
VPS_RUNTIME="${VPS_RUNTIME:-compose}"
BACKUP_DIR="${BACKUP_DIR:-/opt/polka-social-backups}"

if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
  echo "Restore is destructive. Set CONFIRM_RESTORE=YES after verifying the backup." >&2
  exit 1
fi

: "${DB_BACKUP:?Set DB_BACKUP to the PostgreSQL dump file}"
: "${MEDIA_BACKUP:?Set MEDIA_BACKUP to the media archive}"
: "${BACKUP_MANIFEST:?Set BACKUP_MANIFEST to the matching .sha256 file}"

vps_require_cmd tar sha256sum realpath python3 || exit 1
if [[ "$VPS_RUNTIME" == "probe" ]]; then
  vps_require_cmd pg_restore pg_isready psql || exit 1
  : "${PROBE_PGHOST:?Set PROBE_PGHOST for isolated restore tests}"
  : "${PROBE_PGPORT:?Set PROBE_PGPORT}"
  : "${PROBE_PGUSER:?Set PROBE_PGUSER}"
  : "${PROBE_PGDATABASE:?Set PROBE_PGDATABASE}"
  : "${PROBE_MEDIA_DIR:?Set PROBE_MEDIA_DIR}"
  : "${PROBE_STATE_DIR:?Set PROBE_STATE_DIR}"
  PROBE_PGPASSWORD="${PROBE_PGPASSWORD:-}"
  vps_probe_assert_isolated_target || exit 1
else
  vps_require_cmd docker || exit 1
  vps_require_file "$COMPOSE_FILE" "$ENV_FILE" || exit 1
fi

for file in "$DB_BACKUP" "$MEDIA_BACKUP" "$BACKUP_MANIFEST"; do
  [[ -f "$file" ]] || {
    echo "Backup file not found: $file" >&2
    exit 1
  }
done

DB_BACKUP="$(realpath "$DB_BACKUP")"
MEDIA_BACKUP="$(realpath "$MEDIA_BACKUP")"
BACKUP_MANIFEST="$(realpath "$BACKUP_MANIFEST")"
backup_dir="$(dirname "$BACKUP_MANIFEST")"
if [[ "$(dirname "$DB_BACKUP")" != "$backup_dir" || "$(dirname "$MEDIA_BACKUP")" != "$backup_dir" ]]; then
  echo "DB_BACKUP, MEDIA_BACKUP, and BACKUP_MANIFEST must be in the same directory." >&2
  exit 1
fi
if ! vps_same_backup_set "$DB_BACKUP" "$MEDIA_BACKUP" "$BACKUP_MANIFEST"; then
  echo "Backup filenames must share one timestamp (YYYYMMDDTHHMMSSZ)." >&2
  exit 1
fi

manifest_files="$(awk '{ separator = index($0, "  "); if (separator > 0) print substr($0, separator + 2) }' "$BACKUP_MANIFEST" | sort)"
expected_files="$(printf '%s\n%s\n' "$(basename "$DB_BACKUP")" "$(basename "$MEDIA_BACKUP")" | sort)"
if [[ "$manifest_files" != "$expected_files" ]]; then
  echo "Checksum manifest must contain exactly the selected database and media files." >&2
  exit 1
fi
(
  cd "$backup_dir"
  sha256sum --check "$(basename "$BACKUP_MANIFEST")"
)
tar -tzf "$MEDIA_BACKUP" >/dev/null
vps_validate_media_archive "$MEDIA_BACKUP"
vps_list_dump "$DB_BACKUP"

echo "This will replace the current PostgreSQL database and media files."
echo "Backup manifest verified: $BACKUP_MANIFEST"
if [[ "${RESTORE_CONFIRM:-}" == "RESTORE" ]]; then
  echo "RESTORE_CONFIRM=RESTORE accepted for isolated validation."
else
  if [[ ! -t 0 && -z "${RESTORE_CONFIRM:-}" ]]; then
    echo "No TTY. Re-run with RESTORE_CONFIRM=RESTORE after CONFIRM_RESTORE=YES, or type RESTORE on a terminal." >&2
    exit 1
  fi
  read -r -p "Type RESTORE to continue: " answer
  if [[ "$answer" != "RESTORE" ]]; then
    echo "Restore cancelled."
    exit 1
  fi
fi

snapshot_dir=""
writers_stopped=false
requested_snapshot_dir=""

if [[ -n "${RESTORE_SNAPSHOT_DIR:-}" ]]; then
  requested_snapshot_dir="$RESTORE_SNAPSHOT_DIR"
  snapshot_parent="$(dirname "$requested_snapshot_dir")"
  [[ ! -e "$requested_snapshot_dir" && ! -L "$requested_snapshot_dir" ]] || {
    echo "Requested safety snapshot path already exists." >&2
    exit 1
  }
  [[ -d "$snapshot_parent" && ! -L "$snapshot_parent" && -w "$snapshot_parent" ]] || {
    echo "Requested safety snapshot parent must be an existing writable non-symlink directory." >&2
    exit 1
  }
  requested_snapshot_dir="$(realpath "$snapshot_parent")/$(basename "$requested_snapshot_dir")"
fi

fail_restore() {
  local reason="$1"
  echo "$reason" >&2
  if [[ "$writers_stopped" == true ]]; then
    vps_stop_writers || {
      echo "Could not confirm app and worker are stopped; refusing to restore the safety snapshot while writers may be active." >&2
      exit 1
    }
  fi
  if [[ -n "$snapshot_dir" && -f "$snapshot_dir/pre-restore.dump" ]]; then
    echo "Restoring the pre-restore snapshot and keeping writers stopped." >&2
    vps_restore_live_snapshot "$snapshot_dir" || echo "Pre-restore snapshot could not be fully reapplied." >&2
  fi
  echo "Restore failed. Application and worker stay stopped. Do not start them until the backup is re-checked." >&2
  exit 1
}

vps_stop_writers
writers_stopped=true

if [[ "${RESTORE_INTERRUPT_STAGE:-}" == "before-snapshot" ]]; then
  fail_restore "Restore interrupted before snapshot."
fi

if [[ -n "$requested_snapshot_dir" ]]; then
  if ! mkdir -m 700 -- "$requested_snapshot_dir"; then
    fail_restore "Could not create the requested pre-restore safety snapshot directory."
  fi
  snapshot_dir="$(realpath "$requested_snapshot_dir")"
else
  snapshot_dir="$(mktemp -d "${TMPDIR:-/tmp}/polka-pre-restore.XXXXXX")"
fi
if ! vps_snapshot_live_state "$snapshot_dir"; then
  rm -rf "$snapshot_dir"
  snapshot_dir=""
  fail_restore "Could not snapshot the current database and media before restore."
fi

if [[ "${RESTORE_INTERRUPT_STAGE:-}" == "after-snapshot" ]]; then
  fail_restore "Restore interrupted after snapshot."
fi

if ! vps_restore_database "$DB_BACKUP"; then
  fail_restore "PostgreSQL restore failed."
fi

if [[ "${RESTORE_INTERRUPT_STAGE:-}" == "after-db" ]]; then
  fail_restore "Restore interrupted after database restore."
fi

if ! vps_verify_database; then
  fail_restore "Restored database failed verification."
fi

if [[ "${RESTORE_INTERRUPT_STAGE:-}" == "after-verify" ]]; then
  fail_restore "Restore interrupted after database verification."
fi

if ! vps_extract_media "$MEDIA_BACKUP"; then
  fail_restore "Media restore failed."
fi

if [[ "${RESTORE_INTERRUPT_STAGE:-}" == "after-media" ]]; then
  fail_restore "Restore interrupted after media extract."
fi

if ! vps_verify_media_identifiers; then
  fail_restore "Restored database and media identifiers are inconsistent."
fi

if [[ "${RESTORE_KEEP_STOPPED:-}" == "YES" ]]; then
  echo "Restore completed. Application and worker stay stopped until the matching image is started."
  echo "Pre-restore safety snapshot retained at: $snapshot_dir"
  exit 0
fi

if [[ "${VPS_RUNTIME:-compose}" == "probe" ]]; then
  vps_mark_service app running
  vps_mark_service worker running
else
  vps_compose up -d app worker || fail_restore "Could not start app and worker after restore."
fi

if ! vps_wait_for_internal_health; then
  fail_restore "Restored application and worker did not become ready."
fi

if [[ -z "$requested_snapshot_dir" ]]; then
  rm -rf -- "$snapshot_dir"
  snapshot_dir=""
else
  echo "Requested pre-restore safety snapshot retained at: $snapshot_dir"
fi
echo "Restore completed and application/worker readiness verified. Verify login, media files, and queue state."
