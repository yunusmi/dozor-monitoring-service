#!/bin/sh
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' 0
base=$(pwd)/infra/install
export DOZOR_INSTALL_DIR="$tmp/home"
export archive="$tmp/release.tar"
export calls="$tmp/calls"
node "$base/bundle.mjs" "$archive" >/dev/null
tar -tf "$archive" > "$tmp/files"
grep -Fxq 'infra/prod/LICENSE' "$tmp/files"
if grep -E 'shared/|README|environment|Dockerfile|/web/' "$tmp/files"; then exit 1; fi
cat > "$tmp/docker" <<'STUB'
#!/bin/sh
case " $* " in
  *" compose version "*) exit 0 ;;
  *" config --services "*) echo api; echo worker ;;
  *" pull "*) echo pull >> "$calls" ;;
  *" up "*) echo up >> "$calls" ;;
  *" exec "*) echo exec >> "$calls" ;;
esac
STUB
cat > "$tmp/curl" <<'STUB'
#!/bin/sh
last=
for arg do
  if [ "$last" = -o ]; then
    if [ "${corrupt:-}" = yes ]; then echo bad > "$arg"; else cp "$archive" "$arg"; fi
    exit 0
  fi
  last=$arg
done
exit 1
STUB
chmod +x "$tmp/docker" "$tmp/curl"
export PATH="$tmp:$PATH"
install() { sh "$base/install.sh" >"$tmp/log" 2>&1; }
file=$DOZOR_INSTALL_DIR/infra/prod/environment
if corrupt=yes install; then exit 1; fi
test ! -f "$file"
if install; then exit 1; fi
test -f "$file"
if grep -Fq 'requires GHCR read access' "$tmp/log"; then exit 1; fi
cmp "$DOZOR_INSTALL_DIR/infra/prod/LICENSE" LICENSE
case "$(uname -s)" in MINGW*|MSYS*) ;; *) test "$(stat -c %a "$file")" = 600; test "$(stat -c %a "$DOZOR_INSTALL_DIR/infra/prod/postgres/database.sql")" = 644 ;; esac
test "$(grep -cE '^DOZOR_.*_PASSWORD=[0-9a-f]{64}$' "$file")" = 9
if grep -Eq '[a-f0-9]{64}|k1:active:' "$tmp/log"; then exit 1; fi
sed -i 's|^CLOUD_PROBE_DENY_CIDRS=$|&192.0.2.3/32|;s|^PUBLIC_URL=$|&https://example.test|;s|^MAIL_FROM=$|&test@example.test|;s|^SMTP_URL=$|&smtp://mail.example.test|' "$file"
mkdir "$DOZOR_INSTALL_DIR/infra/prod/backups"
# Replace only the smoke probe in the temporary installation. The real check/pull/up dispatch runs against the stub.
cat > "$DOZOR_INSTALL_DIR/infra/prod/smoke.sh" <<'STUB'
echo smoke >> "$calls"
STUB
before=$(sha256sum "$file")
install
install
test "$before" = "$(sha256sum "$file")"
for step in pull up smoke; do test "$(grep -cx "$step" "$calls")" = 2; done
if grep -Eq '[a-f0-9]{64}|k1:active:' "$tmp/log"; then exit 1; fi
echo 'PASS: checksum, setup, repeat run, no secret output'
