#!/usr/bin/env bash
# Builds a release tarball from a committed git revision (not from the working tree), WITHOUT secrets.
# The tarball contains src/, package files and production node_modules. It must be built on linux-x64
# (same CPU/OS family as the Aeza host) with the same Node major as the server (24), because
# better-sqlite3 ships a native binary.
# Usage: make-release.sh [git-rev=HEAD] [out-dir=./release-out]
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"
repo="${LARP_REPO:-$(git -C "$here" rev-parse --show-toplevel)}"   # LARP_REPO: tests build from a throwaway clone
rev="${1:-HEAD}"; out="${2:-$PWD/release-out}"
[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || [ "${LARP_ALLOW_FOREIGN_BUILD:-0}" = 1 ] || { echo "build on linux-x64 (got $(uname -sm)); native module would not match the server" >&2; exit 1; }
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" = "24" ] || { echo "Node 24 is required to build (got $(node -v)); the server runs Node 24" >&2; exit 1; }
sha="$(git -C "$repo" rev-parse --short=12 "$rev")"
ts="$(date -u +%Y%m%d%H%M%S)"
id="$sha-$ts"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
git -C "$repo" archive "$rev" | tar -x -C "$work"
cd "$work"
# Release contents only: no tests, no dev tooling, no docs.
rm -rf tests scripts screenshots .github data
npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null
node -e "const D=require('better-sqlite3');const d=new D(':memory:');if(!d.prepare('select 1 as x').get().x)process.exit(1)" \
  || { echo "better-sqlite3 does not load on this machine" >&2; exit 1; }
printf '%s\n' "$id" > RELEASE
chmod 0755 .   # mktemp -d is 0700; the tarball root must be enterable by the service user
mkdir -p "$out"
name="larp-mcp-$id.tar.gz"
tar -czf "$out/$name" --owner=0 --group=0 .
( cd "$out" && sha256sum "$name" > "$name.sha256" )
echo "$out/$name"
echo "release id: $id"
