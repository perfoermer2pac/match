#!/usr/bin/env bash
# Runs ON THE SERVER as root: go back to the previous release (or to a named one). Takes a backup first.
# The database is NOT restored (use restore-db.sh for that): migrations only add things, so the older code
# normally runs fine on the newer schema. If it does not, restore the pre-deploy backup.
# Usage: rollback.sh [release-id]
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
cur="$(readlink -f "$LARP_PREFIX/current")"
if [ -n "${1:-}" ]; then target="$LARP_PREFIX/releases/$1"; else target="$(readlink -f "$LARP_PREFIX/previous" 2>/dev/null || true)"; fi
[ -n "$target" ] && [ -d "$target" ] || die "no release to roll back to (give an id from: ls $LARP_PREFIX/releases)"
[ "$target" != "$cur" ] || die "already on $(basename "$cur")"
log "rolling back $(basename "$cur") -> $(basename "$target")"
"$(dirname "$(readlink -f "$0")")/backup-db.sh" "pre-rollback"
switch_link "$cur" "$LARP_PREFIX/previous"
switch_link "$target" "$LARP_PREFIX/current"
unit_restart
wait_healthy "$(basename "$target")" 45 || die "rolled back but not healthy: journalctl -u $LARP_SERVICE -n 80"
log "rollback done: $(basename "$target") is live"
