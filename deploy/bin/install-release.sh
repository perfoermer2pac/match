#!/usr/bin/env bash
# Runs ON THE SERVER as root. Installs one release tarball with a mandatory database backup,
# an atomic switch, a health check and an automatic rollback.
#
#   install-release.sh /root/larp-deploy/larp-mcp-<id>.tar.gz
#
# Order (nothing is changed before step 4, and the existing 0xlarp-waitlist service and
# its database are never touched):
#   1 checks   2 unpack + load test   3 BACKUP (abort if it fails)   4 switch + restart
#   5 health check (expects the new release id)  6 on failure: switch back, restart, re-check
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
tarball="${1:-}"; [ -f "$tarball" ] || die "usage: install-release.sh <larp-mcp-ID.tar.gz>"

step "1/6 checks"
id="$(basename "$tarball" .tar.gz)"; id="${id#larp-mcp-}"
[[ "$id" =~ ^[0-9a-f]{7,40}-[0-9]{14}$ ]] || die "unexpected tarball name: $tarball"
[ -f "$tarball.sha256" ] && { ( cd "$(dirname "$tarball")" && sha256sum -c "$(basename "$tarball").sha256" >/dev/null ) || die "sha256 mismatch"; log "sha256 ok"; } || warn "no .sha256 next to the tarball"
id "$LARP_USER" >/dev/null 2>&1 || die "user $LARP_USER missing: run bootstrap.sh first"
[ -x "$NODE_BIN" ] || die "node not found at $NODE_BIN: run bootstrap.sh first"
[ -f "$LARP_ENV_FILE" ] || die "env file $LARP_ENV_FILE missing: run bootstrap.sh first"
free_mb="$(df -Pm "$LARP_PREFIX" | awk 'NR==2{print $4}')"; [ "$free_mb" -ge 500 ] || die "less than 500 MB free in $LARP_PREFIX"
rel="$LARP_PREFIX/releases/$id"
[ ! -e "$rel" ] || die "release $id is already installed (use rollback.sh to go back to it)"
install -d "$LARP_PREFIX/releases"
# readlink -f prints a path even for a missing or dangling link: only take targets that are real release dirs
linked_release() { local t; t="$(readlink -f "$1" 2>/dev/null || true)"; [ -n "$t" ] && [ -d "$t" ] && [ "$(dirname "$t")" = "$LARP_PREFIX/releases" ] && printf '%s' "$t" || true; }
prev="$(linked_release "$LARP_PREFIX/current")"
oldprev="$(linked_release "$LARP_PREFIX/previous")"
[ -n "$prev" ] && log "current release: $(basename "$prev")" || log "first install, no current release"

step "2/6 unpack and load test"
tmp="$rel.tmp"; rm -rf "$tmp"; mkdir -p "$tmp"
tar --no-same-owner --no-same-permissions -xzf "$tarball" -C "$tmp"
[ "$(cat "$tmp/RELEASE")" = "$id" ] || die "RELEASE file does not match the tarball name"
[ -f "$tmp/src/main.ts" ] && [ -d "$tmp/node_modules/better-sqlite3" ] || die "incomplete release"
( cd "$tmp" && "$NODE_BIN" -e "const D=require('better-sqlite3');new D(':memory:').prepare('select 1').get();require.resolve('tsx')" ) \
  || die "native module or tsx does not load with $NODE_BIN (wrong platform or Node version?). Nothing was changed."
own_root "$tmp"; chmod -R u+rwX,go+rX,go-w "$tmp"   # the service user must be able to enter and read it
mv "$tmp" "$rel"
log "unpacked to $rel"

step "3/6 database backup (mandatory)"
if [ -f "$LARP_DB" ]; then
  # use the running release's code if there is one, else the new one
  if [ -n "$prev" ]; then "$(dirname "$(readlink -f "$0")")/backup-db.sh" "pre-deploy-${id%%-*}"
  else
    ensure_dir 0700 "$LARP_USER" root "$LARP_BACKUPS"
    ( cd "$rel" && $LARP_RUN_AS env DATABASE_PATH="$LARP_DB" "$NODE_BIN" --import tsx src/cli/backup.ts --out "$LARP_BACKUPS" --keep "$LARP_KEEP_BACKUPS" --label "pre-deploy-${id%%-*}" )
  fi || { rm -rf "$rel"; die "backup failed, deploy aborted before any change"; }
else
  log "no database yet ($LARP_DB): first deploy, nothing to back up"
fi

step "4/6 switch and restart"
[ -n "$prev" ] && switch_link "$prev" "$LARP_PREFIX/previous"
switch_link "$rel" "$LARP_PREFIX/current"
unit_restart

step "5/6 health check"
if body="$(wait_healthy "$id" 45)"; then
  log "healthy: $body"
else
  warn "new release did not become healthy within 45 s, rolling back"
  step "6/6 rollback"
  journalctl -u "$LARP_SERVICE" -n 25 --no-pager 2>/dev/null | sed -E 's/(token|key|secret|password)=[^ ]+/\1=<hidden>/Ig' || true
  if [ -n "$prev" ]; then
    switch_link "$prev" "$LARP_PREFIX/current"
    # a failed release must not become the rollback target
    if [ -n "$oldprev" ]; then switch_link "$oldprev" "$LARP_PREFIX/previous"; else rm -f "$LARP_PREFIX/previous"; fi
    unit_restart
    if wait_healthy "$(basename "$prev")" 45 >/dev/null; then die "ROLLED BACK to $(basename "$prev"); it is healthy. The failed release stays in $rel for inspection. Schema changes made by the new release (if any) stay in the database: backup is in $LARP_BACKUPS"; fi
    die "ROLLBACK ALSO UNHEALTHY. Restore the database with restore-db.sh from $LARP_BACKUPS if needed. journalctl -u $LARP_SERVICE"
  fi
  unit_stop || true
  die "first install failed to start; service stopped. journalctl -u $LARP_SERVICE"
fi

step "6/6 cleanup"
mapfile -t old < <(ls -1dt "$LARP_PREFIX"/releases/*/ 2>/dev/null | tail -n +"$((LARP_KEEP_RELEASES + 1))")
for d in "${old[@]:-}"; do
  [ -n "$d" ] || continue
  d="${d%/}"
  [ "$(readlink -f "$LARP_PREFIX/current")" = "$d" ] || [ "$(readlink -f "$LARP_PREFIX/previous" 2>/dev/null)" = "$d" ] || { rm -rf "$d"; log "removed old release $(basename "$d")"; }
done
log "DONE: $id is live. Previous release: ${prev:+$(basename "$prev")}${prev:-none}"
