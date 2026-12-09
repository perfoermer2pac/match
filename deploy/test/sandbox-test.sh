#!/usr/bin/env bash
# Exercises the real deploy scripts (make-release, install-release, rollback, backup, restore, nginx-site)
# in a throwaway sandbox on THIS machine: no root, no systemd, no nginx, no server. A fake systemctl runs the
# app as a background process. Scenarios: first install, update with backup, broken release with automatic
# rollback, manual rollback, restore, failed backup aborts the deploy.
# Needs: linux-x64, Node 24, git, network for `npm ci`. Run: deploy/test/sandbox-test.sh
set -euo pipefail
here="$(dirname "$(readlink -f "$0")")"; kit="$here/.."
repo="$(git -C "$here" rev-parse --show-toplevel)"
sb="$(mktemp -d)"; export LARP_SANDBOX="$sb"
cleanup() { [ -f "$sb/app.pid" ] && kill "$(cat "$sb/app.pid")" 2>/dev/null || true; rm -rf "$sb"; }
trap cleanup EXIT

export LARP_ALLOW_NON_ROOT=1 LARP_RUN_AS=env LARP_USER="$(id -un)" LARP_PORT=18787
export LARP_PREFIX="$sb/opt" LARP_DATA="$sb/data" LARP_DB="$sb/data/0xlarp-mcp.db" LARP_BACKUPS="$sb/backups" LARP_ENV_FILE="$sb/etc/env" LARP_KEEP_RELEASES=3
export NODE_BIN="$(command -v node)" LARP_REPO="$sb/repo"
mkdir -p "$sb/bin" "$sb/etc" "$sb/data" "$LARP_PREFIX/releases"
cp "$here/fake-systemctl.sh" "$sb/bin/systemctl"; export PATH="$sb/bin:$PATH"
cat > "$LARP_ENV_FILE" <<ENV
HOST=127.0.0.1
PORT=$LARP_PORT
DATABASE_PATH=$LARP_DB
NODE_ENV=production
LLM_PROVIDER=mock
OPENROUTER_API_KEY=
ADMIN_PASSWORD=sandbox-test-only-password
ENV

pass=0; fail=0
ok()   { pass=$((pass+1)); echo "  ok   $*"; }
bad()  { fail=$((fail+1)); echo "  FAIL $*"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
cur() { basename "$(readlink -f "$LARP_PREFIX/current")"; }
health() { curl -fsS --noproxy '*' "http://127.0.0.1:$LARP_PORT/health"; }

echo "== build three releases from a throwaway clone (good1, good2, broken)"
git clone -q "$repo" "$sb/repo"
git -C "$sb/repo" config user.name sandbox; git -C "$sb/repo" config user.email sandbox@invalid
# the clone starts at the committed HEAD; make the deploy kit under test (working tree) irrelevant to the app content
sleep 1; R1="$("$kit/bin/make-release.sh" HEAD "$sb/out" | head -1)"
echo "// release 2" >> "$sb/repo/src/version.ts"; git -C "$sb/repo" commit -qam "r2"; sleep 1; R2="$("$kit/bin/make-release.sh" HEAD "$sb/out" | head -1)"
sed -i '1i throw new Error("sandbox: broken release");' "$sb/repo/src/main.ts"; git -C "$sb/repo" commit -qam "broken"; sleep 1; R3="$("$kit/bin/make-release.sh" HEAD "$sb/out" | head -1)"
id1="$(basename "$R1" .tar.gz)"; id1="${id1#larp-mcp-}"; id2="$(basename "$R2" .tar.gz)"; id2="${id2#larp-mcp-}"; id3="$(basename "$R3" .tar.gz)"; id3="${id3#larp-mcp-}"
tar -tzf "$R1" > "$sb/list.txt"   # to a file: grep -q on a pipe would SIGPIPE tar under pipefail
assert "tarball has a sha256 file; no top-level tests, data, .env or database" "[ -f $R1.sha256 ] && ! grep -qE '^\\./(tests|data|\\.env|[^/]*\\.db)(/|\$)' $sb/list.txt"
assert "release contains the deploy kit and the app" "grep -q 'deploy/bin/install-release.sh' $sb/list.txt && grep -q 'src/main.ts' $sb/list.txt"

echo "== 1. first install"
"$kit/bin/install-release.sh" "$R1" > "$sb/i1.log" 2>&1 && ok "install-release exit 0" || { bad "install-release failed"; cat "$sb/i1.log"; }
assert "current is release 1" "[ \"\$(cur)\" = '$id1' ]"
assert "health reports release 1" "health | grep -q '\"release\":\"$id1\"'"
assert "no backup on first install (no database yet)" "grep -q 'first deploy' $sb/i1.log"

echo "== 2. update with mandatory backup"
node -e "const D=require('$LARP_PREFIX/releases/$id1/node_modules/better-sqlite3');const d=new D('$LARP_DB');d.prepare(\"INSERT INTO users (id,email,created_at) VALUES ('usr_sandbox','sandbox@example.com',1)\").run();d.close()"
"$kit/bin/install-release.sh" "$R2" > "$sb/i2.log" 2>&1 && ok "install-release exit 0" || { bad "update failed"; cat "$sb/i2.log"; }
assert "current is release 2, previous is release 1" "[ \"\$(cur)\" = '$id2' ] && [ \"\$(basename \"\$(readlink -f $LARP_PREFIX/previous)\")\" = '$id1' ]"
assert "a verified gzip backup was written before the switch" "ls $LARP_BACKUPS/*pre-deploy*.db.gz >/dev/null 2>&1"
assert "the backup contains the user written by release 1" "gzip -dc $LARP_BACKUPS/*pre-deploy*.db.gz > $sb/chk.db && node -e \"const D=require('$LARP_PREFIX/releases/$id2/node_modules/better-sqlite3');console.log(new D('$sb/chk.db',{readonly:true}).prepare('select count(*) c from users').get().c)\" | grep -qx 1"
assert "health reports release 2 and the data survived" "health | grep -q '\"release\":\"$id2\"'"

echo "== 3. broken release: automatic rollback"
if "$kit/bin/install-release.sh" "$R3" > "$sb/i3.log" 2>&1; then bad "broken release was reported as success"; else ok "install-release exits non-zero"; fi
assert "log says ROLLED BACK and the old release is healthy" "grep -q 'ROLLED BACK to $id2' $sb/i3.log && health | grep -q '\"release\":\"$id2\"'"
assert "current is release 2 again" "[ \"\$(cur)\" = '$id2' ]"
assert "the same broken release cannot be installed twice by accident" "[ -d $LARP_PREFIX/releases/$id3 ] && ! $kit/bin/install-release.sh $R3 >/dev/null 2>&1"

echo "== 4. failed backup aborts BEFORE any change"
rm -rf "$LARP_PREFIX/releases/$id3"
touch "$sb/notadir"   # backups dir under a regular file: cannot be created
if LARP_BACKUPS="$sb/notadir/backups" "$kit/bin/install-release.sh" "$R3" > "$sb/i4.log" 2>&1; then bad "deploy went on without a backup"; else ok "deploy aborted"; fi
assert "message says backup failed, nothing switched, release dir removed" "grep -q 'backup failed' $sb/i4.log && [ \"\$(cur)\" = '$id2' ] && [ ! -d $LARP_PREFIX/releases/$id3 ]"

echo "== 5. manual rollback and database restore"
"$kit/bin/rollback.sh" > "$sb/rb.log" 2>&1 && ok "rollback.sh exit 0" || { bad "rollback failed"; cat "$sb/rb.log"; }
assert "release 1 is live again and a pre-rollback backup exists" "[ \"\$(cur)\" = '$id1' ] && ls $LARP_BACKUPS/*pre-rollback*.db.gz >/dev/null 2>&1 && health | grep -q '\"release\":\"$id1\"'"
node -e "const D=require('$LARP_PREFIX/releases/$id1/node_modules/better-sqlite3');const d=new D('$LARP_DB');d.prepare(\"INSERT INTO users (id,email,created_at) VALUES ('usr_extra','extra@example.com',2)\").run();d.close()"
bk="$(ls "$LARP_BACKUPS"/*pre-deploy*.db.gz | head -1)"
"$kit/bin/restore-db.sh" "$bk" --yes > "$sb/rs.log" 2>&1 && ok "restore-db.sh exit 0" || { bad "restore failed"; cat "$sb/rs.log"; }
assert "restore brought back the backed-up state and saved the replaced database" "ls $LARP_BACKUPS/larp-before-restore-*.db >/dev/null 2>&1 && node -e \"const D=require('$LARP_PREFIX/releases/$id1/node_modules/better-sqlite3');process.exit(new D('$LARP_DB',{readonly:true}).prepare(\\\"select count(*) c from users where id='usr_extra'\\\").get().c)\""
assert "restore refuses a damaged file" "echo garbage > $sb/bad.db && ! $kit/bin/restore-db.sh $sb/bad.db --yes >/dev/null 2>&1"

echo "== 6. old releases are pruned (keep $LARP_KEEP_RELEASES) and current/previous are kept"
assert "release directories <= $((LARP_KEEP_RELEASES + 1))" "[ \$(ls -1 $LARP_PREFIX/releases | wc -l) -le $((LARP_KEEP_RELEASES + 1)) ]"

echo "== 7. nginx-site renders into a sandbox root and keeps other sites"
export LARP_NGINX_ROOT="$sb/nginx" LARP_SKIP_NGINX=1 LARP_ACME_ROOT="$sb/acme" LARP_BACKUP_ROOT="$sb/root-backups"
mkdir -p "$LARP_NGINX_ROOT/sites-available" "$LARP_NGINX_ROOT/sites-enabled" "$LARP_NGINX_ROOT/conf.d"
echo "server { server_name 0xlarp.com; }" > "$LARP_NGINX_ROOT/sites-available/0xlarp"; ln -s "$LARP_NGINX_ROOT/sites-available/0xlarp" "$LARP_NGINX_ROOT/sites-enabled/0xlarp"
before="$(sha256sum "$LARP_NGINX_ROOT/sites-available/0xlarp" | cut -d' ' -f1)"
"$kit/bin/nginx-site.sh" http >/dev/null 2>&1 && ok "nginx-site http" || bad "nginx-site http"
assert "http site is rendered for mcp.0xlarp.com on port $LARP_PORT-independent port 80 only" "grep -q 'server_name mcp.0xlarp.com' $LARP_NGINX_ROOT/sites-available/0xlarp-mcp && ! grep -q '443' $LARP_NGINX_ROOT/sites-available/0xlarp-mcp && [ -L $LARP_NGINX_ROOT/sites-enabled/0xlarp-mcp ]"
"$kit/bin/nginx-site.sh" tls >/dev/null 2>&1 && ok "nginx-site tls" || bad "nginx-site tls"
assert "tls site proxies to port $LARP_PORT and uses its own rate-limit zones" "grep -q 'proxy_pass http://127.0.0.1:$LARP_PORT' $LARP_NGINX_ROOT/sites-available/0xlarp-mcp && grep -q 'zone=larp_mcp' $LARP_NGINX_ROOT/sites-available/0xlarp-mcp && grep -q 'zone=larp_mcp' $LARP_NGINX_ROOT/conf.d/0xlarp-mcp-zone.conf"
assert "no placeholder is left unrendered" "! grep -rq '@[A-Z]*@' $LARP_NGINX_ROOT/sites-available/0xlarp-mcp $LARP_NGINX_ROOT/conf.d"
assert "the existing 0xlarp site file is byte-identical" "[ \"\$(sha256sum $LARP_NGINX_ROOT/sites-available/0xlarp | cut -d' ' -f1)\" = '$before' ]"
"$kit/bin/nginx-site.sh" disable >/dev/null 2>&1 && ok "nginx-site disable" || bad "nginx-site disable"
assert "disable removes only our link" "[ ! -e $LARP_NGINX_ROOT/sites-enabled/0xlarp-mcp ] && [ -L $LARP_NGINX_ROOT/sites-enabled/0xlarp ]"

echo "== 8. isolation guard: the kit refuses to point at the waitlist, nginx or system paths"
guard_fails() { ( env "$@" bash -c ". $kit/bin/lib.sh" ) >/dev/null 2>&1 && return 1 || return 0; }
assert "service name must start with 0xlarp-mcp (0xlarp-waitlist is refused)" "guard_fails LARP_SERVICE=0xlarp-waitlist"
assert "a service name with odd characters is refused" "guard_fails 'LARP_SERVICE=0xlarp-mcp;rm'"
assert "LARP_DATA=/var/lib/0xlarp (waitlist.db) is refused" "guard_fails LARP_DATA=/var/lib/0xlarp"
assert "LARP_DATA=/var/lib/0xlarp-mcp/../0xlarp is refused after canonicalisation" "guard_fails LARP_DATA=/var/lib/0xlarp-mcp/../0xlarp"
assert "LARP_PREFIX=/opt/0xlarp is refused" "guard_fails LARP_PREFIX=/opt/0xlarp"
assert "LARP_BACKUPS inside /etc/nginx is refused" "guard_fails LARP_BACKUPS=/etc/nginx/backups"
assert "the default Aeza paths are accepted" "! guard_fails LARP_SERVICE=0xlarp-mcp LARP_DATA=/var/lib/0xlarp-mcp LARP_PREFIX=/opt/0xlarp-mcp LARP_ENV_FILE=/etc/0xlarp-mcp/env LARP_DB=/var/lib/0xlarp-mcp/0xlarp-mcp.db LARP_BACKUPS=/var/backups/0xlarp-mcp"
assert "rollback.sh rejects a path-like release id" "! $kit/bin/rollback.sh ../../etc >/dev/null 2>&1"

echo "== 9. nginx failure restores only our files; other sites keep concurrent edits"
mkdir -p "$sb/fakebin" "$sb/ngxstate"; echo 0 > "$sb/ngxstate/n"
cat > "$sb/fakebin/nginx" <<'FAKE'
#!/usr/bin/env bash
# nginx -t double: the 2nd call (right after our files were written) simulates a failed test AND a concurrent edit of another site.
[ "${1:-}" = "-t" ] || exit 0
n=$(cat "$LARP_SANDBOX/ngxstate/n"); echo $((n+1)) > "$LARP_SANDBOX/ngxstate/n"
if [ "$n" = 1 ]; then echo "# edited by someone else while we deployed" >> "$LARP_NGINX_ROOT/sites-available/auurom.com"; echo "nginx: [emerg] simulated" >&2; exit 1; fi
exit 0
FAKE
chmod +x "$sb/fakebin/nginx"
echo "server { server_name auurom.com; }" > "$LARP_NGINX_ROOT/sites-available/auurom.com"
rm -f "$LARP_NGINX_ROOT/sites-available/0xlarp-mcp" "$LARP_NGINX_ROOT/sites-enabled/0xlarp-mcp" "$LARP_NGINX_ROOT/conf.d/0xlarp-mcp-zone.conf"
if PATH="$sb/fakebin:$PATH" LARP_SKIP_NGINX=0 "$kit/bin/nginx-site.sh" tls > "$sb/ngxfail.log" 2>&1; then bad "failed nginx test was reported as success"; else ok "nginx-site exits non-zero when nginx -t fails"; fi
assert "our three files are gone again" "[ ! -e $LARP_NGINX_ROOT/sites-available/0xlarp-mcp ] && [ ! -e $LARP_NGINX_ROOT/sites-enabled/0xlarp-mcp ] && [ ! -e $LARP_NGINX_ROOT/conf.d/0xlarp-mcp-zone.conf ]"
assert "the concurrent edit of the other site was NOT rolled back" "grep -q 'edited by someone else' $LARP_NGINX_ROOT/sites-available/auurom.com"
assert "0xlarp.com site is still byte-identical" "[ \"\$(sha256sum $LARP_NGINX_ROOT/sites-available/0xlarp | cut -d' ' -f1)\" = '$before' ]"

echo "== 10. nginx template hygiene"
tls="$kit/nginx/0xlarp-mcp.tls.conf"
assert "confirmation links are not logged and are rate limited" "awk '/location \\/confirm\\//,/}/' $tls | grep -q 'access_log off' && awk '/location \\/confirm\\//,/}/' $tls | grep -q 'limit_req'"
assert "the access log format has no query string" "grep -q 'log_format larp_mcp_safe' $kit/nginx/0xlarp-mcp-zone.conf && grep -q 'larp_mcp_safe;' $tls && ! grep -n 'larp_mcp_safe' $kit/nginx/0xlarp-mcp-zone.conf | grep -q 'request_uri\\|\$request '"
assert "templates never set default_server (other sites keep their default)" "! cat $kit/nginx/*.conf | grep -v '^[[:space:]]*#' | grep -q default_server"

echo "== 11. guard.sh: other nginx sites are watched, our own files are not"
export LARP_GUARD_FILE="$sb/guard.snap"
"$kit/bin/guard.sh" snapshot >/dev/null 2>&1 && ok "guard snapshot" || bad "guard snapshot"
assert "snapshot covers other sites (auurom.com) and not our own files" "grep -q 'auurom.com' $sb/guard.snap && ! grep -q '0xlarp-mcp' $sb/guard.snap"
echo "# ours" >> "$LARP_NGINX_ROOT/conf.d/0xlarp-mcp-zone.conf" 2>/dev/null || true
assert "guard verify passes when only our own files changed" "$kit/bin/guard.sh verify >/dev/null 2>&1"
echo "# touched" >> "$LARP_NGINX_ROOT/sites-available/auurom.com"
assert "guard verify FAILS when another site's config changed" "! $kit/bin/guard.sh verify >/dev/null 2>&1"
unset LARP_GUARD_FILE

echo
echo "sandbox: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
