#!/usr/bin/env bash
# READ-ONLY checks, safe to run on the server at any time (installs nothing, writes nothing):
# conflicts with existing services, ports, paths, DNS and tools. Exit code 1 if something blocks the deploy.
set -uo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
bad=0; ok() { printf '  ok   %s\n' "$*"; }; no() { printf '  FAIL %s\n' "$*"; bad=1; }; info() { printf '  info %s\n' "$*"; }

step "system"
. /etc/os-release; info "$PRETTY_NAME, kernel $(uname -r), $(nproc) CPU, $(free -m | awk '/Mem:/{print $2}') MB RAM, $(df -h --output=avail / | tail -1 | tr -d ' ') free on /"
[ "$(uname -m)" = x86_64 ] && ok "x86_64 (matches the release build)" || no "not x86_64: the native module in the tarball will not load"

step "name and port conflicts"
systemctl list-unit-files "$LARP_SERVICE.service" 2>/dev/null | grep -q "$LARP_SERVICE" && info "unit $LARP_SERVICE already exists (update, not first install)" || ok "unit name $LARP_SERVICE is free"
if ss -tln 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$LARP_PORT\$"; then
  systemctl is-active --quiet "$LARP_SERVICE" && info "port $LARP_PORT is used by our own service" || no "port $LARP_PORT is already in use by something else"
else ok "port $LARP_PORT is free"; fi
for p in /var/lib/0xlarp /var/lib/private/0xlarp /opt/0xlarp /etc/0xlarp-waitlist.env; do [ -e "$p" ] && info "existing waitlist path stays untouched: $p"; done
overlap=0; for p in "$LARP_DATA" "$LARP_PREFIX" "$LARP_ENV_FILE"; do case "$p" in /var/lib/0xlarp|/var/lib/0xlarp/*|/opt/0xlarp|/opt/0xlarp/*|/etc/0xlarp-waitlist*|/var/lib/private/0xlarp*) overlap=1 ;; esac; done
[ "$overlap" = 0 ] && ok "our paths do not overlap with the waitlist: $LARP_DATA, $LARP_PREFIX, $LARP_ENV_FILE" || no "our paths overlap with the waitlist ones"
id "$LARP_USER" >/dev/null 2>&1 && info "user $LARP_USER exists" || ok "user $LARP_USER will be created"

step "tools"
for t in nginx certbot curl tar gzip sha256sum flock runuser ss; do command -v "$t" >/dev/null 2>&1 && ok "$t" || { [ "$t" = certbot ] && no "$t missing (needed for the certificate)" || no "$t missing"; }; done
[ -x "$NODE_BIN" ] && info "node: $("$NODE_BIN" -v)" || info "own Node 24 not installed yet (bootstrap.sh installs it into $LARP_PREFIX/node, nothing global)"
command -v node >/dev/null 2>&1 && info "system node: $(node -v) (not used)" || info "no system node (not needed)"

step "nginx"
nginx -t 2>&1 | sed 's/^/  /'; nginx -t >/dev/null 2>&1 && ok "nginx -t passes now" || no "nginx config is broken before our change"
nv="$(nginx -v 2>&1 | sed -n 's|.*nginx/\([0-9.]*\).*|\1|p')"
if [ -n "$nv" ] && [ "$(printf '%s\n1.25.1\n' "$nv" | sort -V | head -1)" = "1.25.1" ]; then ok "nginx $nv understands 'http2 on'"; else no "nginx ${nv:-?} is older than 1.25.1: the TLS template uses 'http2 on'. Replace it with 'listen 443 ssl http2;' in deploy/nginx/0xlarp-mcp.tls.conf first"; fi
[ -e "/etc/nginx/sites-enabled/$LARP_SERVICE" ] && info "site $LARP_SERVICE already enabled" || ok "no nginx site for us yet"

step "DNS for $LARP_DOMAIN"
me="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
a="$(dig +short +time=3 +tries=1 "$LARP_DOMAIN" A @1.1.1.1 2>/dev/null | tr '\n' ' ')"
info "this server's public IP: ${me:-unknown}; $LARP_DOMAIN A record: ${a:-none}"
[ -n "$a" ] && [ -n "$me" ] && printf '%s' "$a" | grep -qw "$me" && ok "DNS points here" || info "DNS does not point here yet: add A $LARP_DOMAIN -> ${me:-82.148.249.43} before the certificate step"

step "existing site and waitlist (must not change)"
systemctl is-active --quiet 0xlarp-waitlist && ok "0xlarp-waitlist is active" || info "0xlarp-waitlist not active"
exit "$bad"
