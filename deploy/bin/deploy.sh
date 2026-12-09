#!/usr/bin/env bash
# One entry point on YOUR machine. Copies the kit (and a release) to the server and runs one step there.
# Key-based SSH is expected; no password is read or stored here.
#
#   export LARP_SSH_TARGET=root@82.148.249.43            # optional: LARP_SSH_OPTS="-i ~/.ssh/aeza"
#   deploy/bin/deploy.sh preflight            read-only checks of the server
#   deploy/bin/deploy.sh bootstrap            user, dirs, private Node 24, env file, systemd units (starts nothing)
#   deploy/bin/deploy.sh release [git-rev]    build + upload + backup + switch + health check + auto rollback
#   deploy/bin/deploy.sh nginx http|tls|disable
#   deploy/bin/deploy.sh rollback [release-id]
#   deploy/bin/deploy.sh backup               backup now
#   deploy/bin/deploy.sh status               post-deploy smoke check (needs LARP_PUBLIC_URL, e.g. https://mcp.0xlarp.com)
#   deploy/bin/deploy.sh guard                prove the waitlist and 0xlarp.com site are unchanged since the last snapshot
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
target="${LARP_SSH_TARGET:?set LARP_SSH_TARGET, for example root@82.148.249.43}"
ssh_opts=(${LARP_SSH_OPTS:-})
cmd="${1:-}"; shift || true
R="/root/larp-deploy"

valid_release_id() { [ -z "$1" ] || [[ "$1" =~ ^[0-9a-f]{7,40}-[0-9]{14}$ ]] || { echo "bad release id: $1" >&2; exit 2; }; }
valid_rev() { [[ "$1" =~ ^[A-Za-z0-9._/@^~-]+$ ]] || { echo "bad git revision: $1" >&2; exit 2; }; }
remote() { ssh "${ssh_opts[@]}" "$target" "$@"; }
stage_kit() {
  remote "install -d -m 0700 $R && rm -rf $R/kit && install -d -m 0700 $R/kit"
  tar -C "$here/.." -czf - . | remote "tar -xzf - -C $R/kit"
  remote "chmod +x $R/kit/bin/*.sh"
}
confirm() { [ "${LARP_YES:-0}" = 1 ] && return 0; read -r -p "$1 Type 'yes' to continue: " a; [ "$a" = yes ] || { echo cancelled; exit 1; }; }

case "$cmd" in
  preflight) stage_kit; remote "bash $R/kit/bin/preflight.sh" ;;
  bootstrap)
    confirm "Prepare $target for the MCP service (new user, /opt/0xlarp-mcp, /etc/0xlarp-mcp, systemd units; starts nothing)?"
    stage_kit; remote "bash $R/kit/bin/guard.sh snapshot && bash $R/kit/bin/bootstrap.sh && bash $R/kit/bin/guard.sh verify" ;;
  release)
    rev="${1:-HEAD}"; valid_rev "$rev"
    out="$(mktemp -d)"; trap 'rm -rf "$out"' EXIT
    echo "==> building $rev"; tarball="$("$here/make-release.sh" "$rev" "$out" | head -1)"; echo "    $(basename "$tarball") ($(du -h "$tarball" | cut -f1))"
    confirm "Deploy $(basename "$tarball") to $target (database is backed up first, rolls back by itself if unhealthy)?"
    stage_kit
    remote "install -d -m 0700 $R/releases"; scp "${ssh_opts[@]}" -q "$tarball" "$tarball.sha256" "$target:$R/releases/"
    remote "bash $R/kit/bin/guard.sh snapshot && bash $R/kit/bin/install-release.sh $R/releases/$(basename "$tarball") && bash $R/kit/bin/guard.sh verify"
    if [ -n "${LARP_PUBLIC_URL:-}" ]; then node "$here/../../scripts/smoke-remote.mjs" "$LARP_PUBLIC_URL" || true; fi ;;
  nginx)
    mode="${1:?usage: deploy.sh nginx http|tls|disable}"; case "$mode" in http|tls|disable) ;; *) echo "mode must be http, tls or disable" >&2; exit 2 ;; esac
    confirm "Change the nginx site for the MCP subdomain to '$mode' (other sites untouched, config backed up, auto-restore on error)?"
    stage_kit; remote "bash $R/kit/bin/guard.sh snapshot && bash $R/kit/bin/nginx-site.sh $mode && bash $R/kit/bin/guard.sh verify" ;;
  rollback) valid_release_id "${1:-}"; confirm "Roll back the MCP service?"; stage_kit; remote "bash $R/kit/bin/rollback.sh ${1:-}" ;;
  backup) stage_kit; remote "bash $R/kit/bin/backup-db.sh manual" ;;
  guard) stage_kit; remote "bash $R/kit/bin/guard.sh verify" ;;
  status) node "$here/../../scripts/smoke-remote.mjs" "${LARP_PUBLIC_URL:?set LARP_PUBLIC_URL}" "$@" ;;
  *) sed -n '2,17p' "$0"; exit 2 ;;
esac
