#!/usr/bin/env bash
# Proves the existing 0xLarp website and waitlist were not touched by a deploy. Read-only.
#   guard.sh snapshot   remember the state of the waitlist service, its files and the 0xlarp.com site config
#   guard.sh verify     compare with the snapshot, exit 1 on any difference
# The waitlist DATABASE content is not compared on purpose (it changes with every signup).
# Also compared: every other file under /etc/nginx (other sites such as auurom.com) and the HTTP status of each site.
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
snap="${LARP_GUARD_FILE:-/root/larp-deploy/guard.snapshot}"
WL_UNIT="${LARP_WAITLIST_UNIT:-0xlarp-waitlist}"

state() {
  echo "waitlist.active=$(systemctl is-active "$WL_UNIT" 2>&1 || true)"
  echo "waitlist.mainpid=$(systemctl show "$WL_UNIT" -p MainPID --value 2>/dev/null || true)"
  echo "waitlist.since=$(systemctl show "$WL_UNIT" -p ActiveEnterTimestampMonotonic --value 2>/dev/null || true)"
  echo "waitlist.listen=$(ss -tln 2>/dev/null | grep -c '127.0.0.1:8721' || true)"
  echo "waitlist.db.exists=$([ -e /var/lib/0xlarp/waitlist.db ] && echo yes || echo no)"
  local f ngx="${LARP_NGINX_ROOT:-/etc/nginx}"
  for f in /etc/systemd/system/0xlarp-waitlist.service /opt/0xlarp/waitlist.py "$ngx/sites-available/0xlarp" \
           "$ngx/conf.d/0xlarp-zone.conf" "$ngx/snippets/0xlarp-api.conf" "$ngx/snippets/0xlarp-headers.conf"; do
    if [ -e "$f" ]; then echo "sha256 $(sha256sum "$f" | cut -d' ' -f1) $f"; else echo "missing $f"; fi
  done
  # Every nginx file that is not ours: other sites (auurom.com and anything else on this server), snippets, certbot options.
  # Our own files (0xlarp-mcp*) are the only ones a deploy may change.
  local paths=() p
  for p in "$ngx/sites-available" "$ngx/sites-enabled" "$ngx/conf.d" "$ngx/snippets" "$ngx/nginx.conf"; do [ -e "$p" ] && paths+=("$p"); done
  if [ "${#paths[@]}" -gt 0 ]; then
    { find "${paths[@]}" -maxdepth 1 \( -type f -o -type l \) ! -name '0xlarp-mcp*' 2>/dev/null || true; } | LC_ALL=C sort | while read -r f; do
      if [ -L "$f" ]; then echo "link $f -> $(readlink "$f")"; else echo "sha256 $(sha256sum "$f" | cut -d' ' -f1) $f"; fi
    done || true
  fi
  local d
  for d in ${LARP_GUARD_SITES:-0xlarp.com auurom.com}; do
    echo "site.$d=$(curl -sk --noproxy '*' --max-time 8 -o /dev/null -w '%{http_code}' --resolve "$d:443:127.0.0.1" "https://$d/" 2>/dev/null || true)"
  done
}

case "${1:-}" in
  snapshot) install -d -m 0700 "$(dirname "$snap")"; state > "$snap"; log "guard snapshot saved ($(wc -l < "$snap") lines)" ;;
  verify)
    [ -f "$snap" ] || die "no snapshot: run guard.sh snapshot before the change"
    if diff <(cat "$snap") <(state); then log "guard OK: waitlist service, its files and the 0xlarp.com site config are unchanged"
    else die "guard FAILED: something about the waitlist or the 0xlarp.com site changed (see diff above)"; fi ;;
  *) die "usage: guard.sh snapshot|verify" ;;
esac
