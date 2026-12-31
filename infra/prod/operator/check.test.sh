#!/bin/sh
# Offline: a stand-in for the compose wrapper checks the paths the readiness check will call.
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/operator"
cp "$(dirname "$0")/check.sh" "$root/operator/"
cat > "$root/dozor.sh" <<'SH'
#!/bin/sh
set -eu
case "$*" in
  'compose port admin 8080') printf '%s\n' "$BINDING" ;;
  'compose exec -T api node -e '*) test "$CASE" != 'no-cli' ;;
  'compose exec -T web node --input-type=module - web'|'compose exec -T admin node --input-type=module - admin')
    case "$CASE:$4" in
      broken:admin|public:web) exit 1 ;;
    esac
    cat >/dev/null ;;
  *) exit 2 ;;
esac
SH
chmod +x "$root/dozor.sh"
export BINDING=127.0.0.1:8082 CASE=ok
sh "$root/operator/check.sh"
reject() {
  if sh "$root/operator/check.sh" >/dev/null 2>&1; then echo 'unexpected readiness success' >&2; exit 1; fi
}
for CASE in broken public no-cli; do reject; done
CASE=ok
for BINDING in 0.0.0.0:8082 127.0.0.1:bad '' "$(printf '127.0.0.1:8082\n0.0.0.0:8082')"; do reject; done
echo 'invalid bindings, missing CLI, broken and public proxies refused'
