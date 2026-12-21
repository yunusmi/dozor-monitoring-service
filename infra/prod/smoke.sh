#!/bin/sh
# Smoke check of a running installation, from the server itself (curl). Exit 0 only when every check passes.
#   sh smoke.sh [web-origin] [status-origin] [status-slug]
# Default web origin: http://${DOZOR_BIND:-127.0.0.1}:${DOZOR_WEB_PORT:-8080} (`./dozor.sh smoke` takes both from the environment file). The status app has no port on the host: pass its public origin
# (https://status.example.ru, through the proxy) to check it here; without one it is skipped here and `./dozor.sh smoke` checks it
# inside the network. With a slug of a published status page, that page is checked too.
#   1. API liveness through the panel's proxy: GET /api/v1/openapi.json is 200 JSON (the API has no readiness route yet: it does not
#      prove the database; the container healthchecks and ./dozor.sh ps do)
#   2. the panel: GET / and GET /login are 200 HTML with the CSP header
#   3. an API call that needs the database: GET /public/v1/<unknown slug> answers 404 (a database error would be 5xx)
#   4. the status app: GET / answers its own 404 page (not 5xx); with a slug, GET /<slug> is 200 HTML
set -eu
web=${1:-http://${DOZOR_BIND:-127.0.0.1}:${DOZOR_WEB_PORT:-8080}}
status=${2:-}
slug=${3:-}
failed=0
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

# check <name> <url> <expected status> [header that must be present] [body pattern]
check() {
  headers=$(curl -sS -o "$tmp" -D - --max-time 15 "$2" 2>/dev/null) || headers=''
  code=$(printf '%s\n' "$headers" | sed -n '1s/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p')
  ok=1
  [ "$code" = "$3" ] || ok=0
  if [ -n "${4:-}" ] && ! printf '%s\n' "$headers" | grep -qi "^$4:"; then ok=0; fi
  if [ -n "${5:-}" ] && ! grep -q "$5" "$tmp"; then ok=0; fi
  if [ "$ok" = 1 ]; then
    echo "ok    $1 ($code)"
  else
    echo "FAIL  $1 (got ${code:-no answer}, expected $3${4:+ with $4}${5:+ and body $5})"
    failed=1
  fi
}

check 'API liveness /api/v1/openapi.json' "$web/api/v1/openapi.json" 200 '' '"openapi"'
check 'panel /' "$web/" 200 'content-security-policy' '<div id="root">'
check 'panel sign-in page /login' "$web/login" 200 'content-security-policy' '<div id="root">'
check 'API with database /public/v1/<unknown>' "$web/public/v1/smoke-check-no-such-page" 404
if [ -n "$status" ]; then
  check 'status app /' "$status/" 404
  if [ -n "$slug" ]; then
    check "status page /$slug" "$status/$slug" 200 '' '<html'
  fi
else
  echo "skip  status app (no status origin given)"
fi
if [ "$failed" = 0 ]; then echo "smoke: all checks passed"; else echo "smoke: FAILED"; fi
exit "$failed"
