#!/usr/bin/env bash
# Runs ON THE SERVER as root. Manages ONLY the mcp.0xlarp.com nginx site, never the other sites.
# Every step: back up /etc/nginx, apply, `nginx -t`, reload; on any failure restore and reload again.
#
#   nginx-site.sh http      rate-limit zones + port-80 site (ACME challenge + redirect). Needs no certificate.
#   nginx-site.sh tls       full HTTPS site. Needs the certificate (see DEPLOY.md, certbot step).
#   nginx-site.sh disable   remove only this site (certificate and logs stay)
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
require_root
here="$(dirname "$(readlink -f "$0")")"; src="$here/../nginx"
mode="${1:-}"
NGX="${LARP_NGINX_ROOT:-/etc/nginx}"
avail="$NGX/sites-available/$LARP_SERVICE"; enabled="$NGX/sites-enabled/$LARP_SERVICE"; zone="$NGX/conf.d/$LARP_SERVICE-zone.conf"
ngx_test()   { [ "${LARP_SKIP_NGINX:-0}" = 1 ] || nginx -t; }
ngx_reload() { [ "${LARP_SKIP_NGINX:-0}" = 1 ] || systemctl reload nginx; }

backup="${LARP_BACKUP_ROOT:-/root/backups}/nginx-before-$LARP_SERVICE-$mode-$(date -u +%Y%m%d-%H%M%S).tgz"
install -d -m 0700 "$(dirname "$backup")"
tar -czf "$backup" -C "$NGX" . 2>/dev/null && log "nginx config backed up to $backup"
# Restores ONLY our own three files from the backup (never the whole tree), so a failed change cannot roll back
# edits that someone else made to other sites in the meantime (0xlarp.com, auurom.com, certbot).
restore() {
  warn "restoring our nginx files only"
  rm -f "$avail" "$enabled" "$zone"
  local f
  for f in "./sites-available/$LARP_SERVICE" "./sites-enabled/$LARP_SERVICE" "./conf.d/$LARP_SERVICE-zone.conf"; do
    tar -tzf "$backup" "$f" >/dev/null 2>&1 && tar -xzf "$backup" -C "$NGX" "$f" 2>/dev/null || true
  done
  ngx_test && ngx_reload || true
}
render() { sed -e "s/@DOMAIN@/$LARP_DOMAIN/g" -e "s/@PORT@/$LARP_PORT/g" -e "s/@SERVICE@/$LARP_SERVICE/g" -e "s#/var/www/mcp-acme#${LARP_ACME_ROOT:-/var/www/mcp-acme}#g" "$1"; }

case "$mode" in
  http|tls)
    ngx_test || die "nginx config is already broken before any change; not touching it"
    install -d "${LARP_ACME_ROOT:-/var/www/mcp-acme}"
    render "$src/0xlarp-mcp-zone.conf" > "$zone"
    render "$src/0xlarp-mcp.$mode.conf" > "$avail"
    ln -sfn "$avail" "$enabled"
    if ! ngx_test; then restore; die "nginx -t failed with the new site; restored"; fi
    if ! ngx_reload; then restore; die "nginx reload failed; restored"; fi
    log "nginx site $LARP_DOMAIN is now: $mode" ;;
  disable)
    rm -f "$enabled"; ngx_test || { restore; die "nginx -t failed; restored"; }; ngx_reload; log "site $LARP_DOMAIN disabled (files kept in $avail)" ;;
  *) die "usage: nginx-site.sh http|tls|disable" ;;
esac
