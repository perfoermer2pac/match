#!/usr/bin/env bash
# Restores the MCP database from a backup made by backup-db.sh. DESTRUCTIVE for the live database,
# so it first saves the current one next to the backups, and asks for confirmation.
# Usage: restore-db.sh /var/backups/0xlarp-mcp/larp-YYYYmmdd-HHMMSS-label.db.gz [--yes]
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
src="${1:-}"; [ -f "$src" ] || die "usage: restore-db.sh <backup file> [--yes]"
[ "${2:-}" = "--yes" ] || { read -r -p "Replace the LIVE database $LARP_DB with $src? Type 'restore' to continue: " a; [ "$a" = restore ] || die "cancelled"; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
case "$src" in *.gz) gzip -dc "$src" > "$tmp/restore.db" ;; *) cp "$src" "$tmp/restore.db" ;; esac
check="$(cd "$LARP_PREFIX/current" && "$NODE_BIN" -e "
const D=require('better-sqlite3');const d=new D(process.argv[1],{readonly:true,fileMustExist:true});
console.log(d.pragma('integrity_check',{simple:true})+' v'+d.pragma('user_version',{simple:true}));" "$tmp/restore.db")"
case "$check" in ok\ v*) log "backup integrity: $check" ;; *) die "backup is damaged: $check" ;; esac
log "stopping $LARP_SERVICE"; unit_stop
ensure_dir 0700 "$LARP_USER" root "$LARP_BACKUPS"
if [ -f "$LARP_DB" ]; then
  keep="$LARP_BACKUPS/larp-before-restore-$(date -u +%Y%m%d-%H%M%S).db"
  cp -p "$LARP_DB" "$keep"; [ -f "$LARP_DB-wal" ] && cp -p "$LARP_DB-wal" "$keep-wal" || true
  log "current database saved to $keep"
fi
rm -f "$LARP_DB-wal" "$LARP_DB-shm"
cp "$tmp/restore.db" "$LARP_DB"; chmod 0640 "$LARP_DB"; [ "$(id -u)" -eq 0 ] && chown "$LARP_USER:$LARP_USER" "$LARP_DB" || true
log "starting $LARP_SERVICE"; unit_start
wait_healthy "" 40 >/dev/null || die "service did not become healthy after restore, look at: journalctl -u $LARP_SERVICE -n 80"
log "restore done"
