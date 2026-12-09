#!/usr/bin/env bash
# Runs ON THE SERVER as root: go back to the previous release (or to a named one). Takes a backup first.
# The database is NOT restored (use restore-db.sh for that). Most migrations only add things, so older code
# normally runs on a newer schema. EXCEPTION: migration 3 (v1) rescales scores and thresholds from 0..1 to
# 0..100. Code from before v1 on a migrated database reads those numbers wrongly: going back across that
# boundary needs the pre-deploy backup restored too (restore-db.sh).
# Usage: rollback.sh [release-id]
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
cur="$(readlink -f "$LARP_PREFIX/current")"
if [ -n "${1:-}" ]; then [[ "$1" =~ ^[0-9a-f]{7,40}-[0-9]{14}$ ]] || die "bad release id (expected <sha>-<timestamp>, see: ls $LARP_PREFIX/releases)"; fi
if [ -n "${1:-}" ]; then target="$LARP_PREFIX/releases/$1"; else target="$(readlink -f "$LARP_PREFIX/previous" 2>/dev/null || true)"; fi
[ -n "$target" ] && [ -d "$target" ] || die "no release to roll back to (give an id from: ls $LARP_PREFIX/releases)"
[ "$target" != "$cur" ] || die "already on $(basename "$cur")"
log "rolling back $(basename "$cur") -> $(basename "$target")"
warn "if the target release is older than v1 (schema 3), restore the pre-deploy database backup as well: see DEPLOY.md, 'Rollback across v1'"
"$(dirname "$(readlink -f "$0")")/backup-db.sh" "pre-rollback"
switch_link "$cur" "$LARP_PREFIX/previous"
switch_link "$target" "$LARP_PREFIX/current"
unit_restart
wait_healthy "$(basename "$target")" 45 || die "rolled back but not healthy: journalctl -u $LARP_SERVICE -n 80"
log "rollback done: $(basename "$target") is live"
