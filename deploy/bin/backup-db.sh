#!/usr/bin/env bash
# Online backup of the MCP database (SQLite backup API: safe while the service runs).
# Runs as the service user so the database files never get a wrong owner.
# Usage: backup-db.sh [label]      Used by the systemd timer (label "daily") and by install-release.sh.
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
label="${1:-manual}"
app="$LARP_PREFIX/current"
[ -f "$LARP_DB" ] || { log "no database yet at $LARP_DB, nothing to back up"; exit 0; }
[ -d "$app" ] || die "database exists but there is no current release at $app to run the backup with"
ensure_dir 0700 "$LARP_USER" root "$LARP_BACKUPS"
cd "$app"
$LARP_RUN_AS env DATABASE_PATH="$LARP_DB" "$NODE_BIN" --import tsx src/cli/backup.ts --out "$LARP_BACKUPS" --keep "$LARP_KEEP_BACKUPS" --label "$label"
