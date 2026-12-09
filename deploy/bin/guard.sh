#!/usr/bin/env bash
# Proves the existing 0xLarp website and waitlist were not touched by a deploy. Read-only.
#   guard.sh snapshot   remember the state of the waitlist service, its files and the 0xlarp.com site config
#   guard.sh verify     compare with the snapshot, exit 1 on any difference
# The waitlist DATABASE content is not compared on purpose (it changes with every signup).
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
  local f
  for f in /etc/systemd/system/0xlarp-waitlist.service /opt/0xlarp/waitlist.py /etc/nginx/sites-available/0xlarp \
           /etc/nginx/conf.d/0xlarp-zone.conf /etc/nginx/snippets/0xlarp-api.conf /etc/nginx/snippets/0xlarp-headers.conf; do
    if [ -e "$f" ]; then echo "sha256 $(sha256sum "$f" | cut -d' ' -f1) $f"; else echo "missing $f"; fi
  done
  echo "site.http=$(curl -sk --noproxy '*' --max-time 8 -o /dev/null -w '%{http_code}' --resolve 0xlarp.com:443:127.0.0.1 https://0xlarp.com/ 2>/dev/null || true)"
}

case "${1:-}" in
  snapshot) install -d -m 0700 "$(dirname "$snap")"; state > "$snap"; log "guard snapshot saved ($(wc -l < "$snap") lines)" ;;
  verify)
    [ -f "$snap" ] || die "no snapshot: run guard.sh snapshot before the change"
    if diff <(cat "$snap") <(state); then log "guard OK: waitlist service, its files and the 0xlarp.com site config are unchanged"
    else die "guard FAILED: something about the waitlist or the 0xlarp.com site changed (see diff above)"; fi ;;
  *) die "usage: guard.sh snapshot|verify" ;;
esac
