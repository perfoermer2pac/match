# Shared settings and helpers for the 0xLarp MCP deploy kit. Sourced by the other scripts, not run by itself.
# Everything that touches the server is named "0xlarp-mcp" so it can never collide with the existing
# `0xlarp-waitlist` service, /var/lib/0xlarp (waitlist.db), /opt/0xlarp or the 0xlarp.com nginx site.

LARP_SERVICE="${LARP_SERVICE:-0xlarp-mcp}"
LARP_USER="${LARP_USER:-larpmcp}"
LARP_PREFIX="${LARP_PREFIX:-/opt/0xlarp-mcp}"           # releases/, current, previous, node
LARP_DATA="${LARP_DATA:-/var/lib/0xlarp-mcp}"           # SQLite lives here (StateDirectory of the unit)
LARP_DB="${LARP_DB:-$LARP_DATA/0xlarp-mcp.db}"
LARP_BACKUPS="${LARP_BACKUPS:-/var/backups/0xlarp-mcp}"
LARP_ENV_FILE="${LARP_ENV_FILE:-/etc/0xlarp-mcp/env}"
LARP_PORT="${LARP_PORT:-8787}"
LARP_KEEP_RELEASES="${LARP_KEEP_RELEASES:-5}"
LARP_KEEP_BACKUPS="${LARP_KEEP_BACKUPS:-30}"
LARP_DOMAIN="${LARP_DOMAIN:-mcp.0xlarp.com}"
# How to run a command as the service user. Tests override it with `env`.
LARP_RUN_AS="${LARP_RUN_AS:-runuser -u $LARP_USER --}"
NODE_BIN="${NODE_BIN:-$LARP_PREFIX/node/bin/node}"

log()  { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

require_root() { [ "$(id -u)" -eq 0 ] || [ "${LARP_ALLOW_NON_ROOT:-0}" = 1 ] || die "run as root (sudo)"; }

# Waits until http://127.0.0.1:PORT/health says ok AND reports the expected release id.
wait_healthy() {
  local expect_release="${1:-}" timeout="${2:-40}" i body
  for ((i = 0; i < timeout; i++)); do
    body="$(curl -fsS --max-time 3 --noproxy '*' "http://127.0.0.1:$LARP_PORT/health" 2>/dev/null || true)"
    if printf '%s' "$body" | grep -q '"ok":true' && printf '%s' "$body" | grep -q '"db":true'; then
      if [ -z "$expect_release" ] || printf '%s' "$body" | grep -q "\"release\":\"$expect_release\""; then
        printf '%s\n' "$body"
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

unit_restart() { systemctl restart "$LARP_SERVICE"; }
unit_stop()    { systemctl stop "$LARP_SERVICE"; }
unit_start()   { systemctl start "$LARP_SERVICE"; }

# Atomic symlink switch: create a temp link, then rename over the old one.
switch_link() { local target="$1" link="$2"; ln -sfn "$target" "$link.new.$$" && mv -Tf "$link.new.$$" "$link"; }

# install -d with owner when root; plain mkdir + chmod otherwise (sandbox tests run unprivileged).
# usage: ensure_dir MODE OWNER GROUP PATH
ensure_dir() {
  if [ "$(id -u)" -eq 0 ]; then install -d -m "$1" -o "$2" -g "$3" "$4"; else mkdir -p "$4" && chmod "$1" "$4"; fi
}
own_root() { [ "$(id -u)" -eq 0 ] && chown -R root:root "$1" || true; }
