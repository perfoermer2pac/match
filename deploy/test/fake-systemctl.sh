#!/usr/bin/env bash
# Test double for systemctl: runs the app as a plain background process described by the sandbox env.
# Understands only what the deploy scripts call. Used by sandbox-test.sh, never on a real server.
set -uo pipefail
sb="${LARP_SANDBOX:?}"
pidf="$sb/app.pid"
stop_app() { if [ -f "$pidf" ]; then kill "$(cat "$pidf")" 2>/dev/null || true; for _ in $(seq 1 50); do kill -0 "$(cat "$pidf")" 2>/dev/null || break; sleep 0.1; done; rm -f "$pidf"; fi; }
start_app() {
  stop_app
  ( cd "$LARP_PREFIX/current" && set -a && . "$LARP_ENV_FILE" && set +a && exec "$NODE_BIN" --import tsx src/main.ts ) >> "$sb/app.log" 2>&1 &
  echo $! > "$pidf"
}
case "${1:-}" in
  restart|start) start_app ;;
  stop) stop_app ;;
  is-active) [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null && { echo active; exit 0; } || { echo inactive; exit 3; } ;;
  daemon-reload|enable|reload) exit 0 ;;
  show) exit 0 ;;
  *) echo "fake systemctl: unsupported: $*" >&2; exit 1 ;;
esac
