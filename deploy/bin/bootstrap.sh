#!/usr/bin/env bash
# Runs ON THE SERVER as root, once (safe to repeat). Prepares everything the MCP service needs and
# changes nothing that belongs to the website or the waitlist:
#   user larpmcp, /opt/0xlarp-mcp (own Node 24, releases), /etc/0xlarp-mcp/env (secrets file),
#   systemd units 0xlarp-mcp(.service) and 0xlarp-mcp-backup(.service/.timer), /var/backups/0xlarp-mcp.
# It does NOT start the service, does NOT touch nginx and installs no system packages.
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
. "$here/lib.sh"
require_root
kit="$here/.."

NODE_VERSION="${NODE_VERSION:-v24.24.0}"
if [ "$NODE_VERSION" = "v24.24.0" ]; then
  NODE_SHA256="${NODE_SHA256:-dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937}"   # node-v24.24.0-linux-x64.tar.gz, from nodejs.org SHASUMS256.txt
else
  NODE_SHA256="${NODE_SHA256:?another NODE_VERSION needs NODE_SHA256 from https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt}"
fi

step "1/6 conflict checks"
if ss -tln | awk '{print $4}' | grep -Eq "[:.]$LARP_PORT\$" && ! systemctl is-active --quiet "$LARP_SERVICE"; then die "port $LARP_PORT is in use by another program. Choose another with LARP_PORT=... and adjust the env file and nginx."; fi
for p in "$LARP_DATA" "$LARP_PREFIX" "$LARP_ENV_FILE"; do
  case "$p" in /var/lib/0xlarp|/var/lib/0xlarp/*|/opt/0xlarp|/opt/0xlarp/*|/etc/0xlarp-waitlist*|/var/lib/private/0xlarp*) die "path $p belongs to the waitlist" ;; esac
done
log "no conflicts with 0xlarp-waitlist (port $LARP_PORT free, paths distinct)"

step "2/6 service user"
if id "$LARP_USER" >/dev/null 2>&1; then log "user $LARP_USER exists"
else useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$LARP_USER"; log "created system user $LARP_USER"; fi

step "3/6 directories"
install -d -m 0755 "$LARP_PREFIX" "$LARP_PREFIX/releases"
ensure_dir 0700 "$LARP_USER" root "$LARP_BACKUPS"
ensure_dir 0750 root "$LARP_USER" "$(dirname "$LARP_ENV_FILE")"
log "$LARP_PREFIX, $LARP_BACKUPS, $(dirname "$LARP_ENV_FILE") ready (database dir $LARP_DATA is created by systemd on first start)"

step "4/6 Node $NODE_VERSION (private copy in $LARP_PREFIX/node, not installed system-wide)"
if [ -x "$LARP_PREFIX/node/bin/node" ] && [ "$("$LARP_PREFIX/node/bin/node" -v)" = "$NODE_VERSION" ]; then log "already installed"
else
  tgz="${NODE_TARBALL:-}"; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  if [ -z "$tgz" ]; then tgz="$tmp/node.tar.gz"; curl -fsSL --max-time 300 -o "$tgz" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.gz"; fi
  echo "$NODE_SHA256  $tgz" | sha256sum -c - >/dev/null || die "Node tarball sha256 does not match the pinned value; refusing to install it"
  tar --no-same-owner -xzf "$tgz" -C "$LARP_PREFIX"; own_root "$LARP_PREFIX/node-$NODE_VERSION-linux-x64"
  switch_link "$LARP_PREFIX/node-$NODE_VERSION-linux-x64" "$LARP_PREFIX/node"
  log "installed $("$LARP_PREFIX/node/bin/node" -v)"
fi

step "5/6 settings file $LARP_ENV_FILE"
if [ -f "$LARP_ENV_FILE" ]; then log "exists, left untouched"
else
  umask 027
  pw="$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | cut -c1-24)"
  sed -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$pw|" -e "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=https://$LARP_DOMAIN|" -e "s|^PORT=.*|PORT=$LARP_PORT|" -e "s|^DATABASE_PATH=.*|DATABASE_PATH=$LARP_DB|" "$kit/env.example" > "$LARP_ENV_FILE"
  chmod 0640 "$LARP_ENV_FILE"; [ "$(id -u)" -eq 0 ] && chown "root:$LARP_USER" "$LARP_ENV_FILE" || true
  log "created from template. A random ADMIN_PASSWORD was written there (not printed). Fill OPENROUTER_API_KEY, RESEND_API_KEY and OAuth values with: nano $LARP_ENV_FILE"
fi

step "6/6 systemd units"
for u in 0xlarp-mcp.service 0xlarp-mcp-backup.service 0xlarp-mcp-backup.timer; do
  install -m 0644 "$kit/systemd/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable "$LARP_SERVICE.service" >/dev/null 2>&1
systemctl enable --now "$LARP_SERVICE-backup.timer" >/dev/null 2>&1
log "units installed; $LARP_SERVICE enabled but NOT started (no release yet); daily backup timer on"
log "next: deploy a release, then the nginx site (see DEPLOY.md)"
