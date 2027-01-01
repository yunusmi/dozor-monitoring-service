#!/bin/sh
# Dry paths of agent.sh against stub docker, curl, id and chown: nothing is downloaded, installed or started.
#   sh infra/install/agent/test.sh   (from the repository root)
# The stub bodies are single-quoted on purpose: they expand when the stub runs.
# shellcheck disable=SC2016
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' 0
script=$(pwd)/infra/install/agent/agent.sh
mkdir "$tmp/bin"
export calls="$tmp/calls" DOZOR_AGENT_ETC="$tmp/etc" DOZOR_AGENT_OPT="$tmp/opt" DOZOR_AGENT_UNITS="$tmp/units"
export LANG=C LC_ALL='' LC_MESSAGES=''
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$tmp/bin/$1"; chmod +x "$tmp/bin/$1"; }
stub id 'echo 0'
stub sleep 'exit 0'
stub chown 'echo "chown $*" >> "$calls"'
stub curl 'echo "curl $*" >> "$calls"; [ "${net:-ok}" = ok ]'
stub docker 'echo "docker $*" >> "$calls"
case $1 in info) [ "${docker_state:-ok}" = ok ] ;; logs) printf "%s\n" "${agent_log:-}" ;; esac'
export PATH="$tmp/bin:$PATH"
token=dz_agent_$(printf '%049d' 0 | tr 0 a)
printf '%s\n' "$token" > "$tmp/token"
printf 'not-a-token\n' > "$tmp/bad"
open='{"ts":"2027-01-02T00:00:00.000Z","level":"info","event":"connection.open","host":"app.dozor.run"}'
run() { : > "$calls"; sh "$script" "$@" > "$tmp/out" 2>&1; }
expect_fail() { if run "$@"; then echo "expected a failure: $*" >&2; cat "$tmp/out" >&2; exit 1; fi; }
has() { grep -Fq -- "$1" "$tmp/out" || { echo "missing '$1' in:" >&2; cat "$tmp/out" >&2; exit 1; }; }

expect_fail --token-file "$tmp/token"
has '--allow is required'
docker_state=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Docker is missing or not running'
net=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Cannot reach https://app.dozor.run'
agent_log=$open expect_fail --allow 10.0.0.0/8 --token-file "$tmp/bad"
has 'The token did not work'
test ! -e "$tmp/etc/token"
LANG=ru_RU.UTF-8 net=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Нет связи с https://app.dozor.run'

# First install: pinned image, hardened container, the token only as a read-only file, discovery off.
agent_log=$open run --url https://dozor.example.com/ --name office-1 --allow 10.0.0.0/8,192.168.1.0/24 --token-file "$tmp/token"
has 'Agent is connected: office-1, https://dozor.example.com.'
grep -Eq '^docker pull -q ghcr\.io/yunusmi/dozor-agent:[0-9][^@ ]*@sha256:[0-9a-f]{64}$' "$calls"
grep -Fq -- '--read-only --cap-drop=ALL --security-opt no-new-privileges' "$calls"
grep -Fq -- "-v $tmp/etc/token:/run/secrets/dozor_token:ro" "$calls"
grep -Fq 'DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24' "$calls"
if grep -Fq DOZOR_DISCOVERY "$calls"; then echo 'discovery must stay off' >&2; exit 1; fi
grep -Fq "chown 65532:65532 $tmp/etc/token.new" "$calls"
test "$(cat "$tmp/etc/token")" = "$token"
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) ;; *) test "$(stat -c %a "$tmp/etc/token")" = 600 ;; esac
if grep -Fq "$token" "$calls" "$tmp/out"; then echo 'the token leaked into a command line or the output' >&2; exit 1; fi

# A re-run updates without asking again and keeps the token; discovery only with the flag.
agent_log=$open run --allow 10.0.0.0/8 --discovery 10.0.4.0/24 --name office-1
has 'Agent is connected'
grep -Fq 'DOZOR_DISCOVERY=consent' "$calls"
grep -Fq 'DOZOR_DISCOVERY_CIDRS=10.0.4.0/24' "$calls"
grep -Fq 'docker rm -f dozor-agent' "$calls"
test "$(cat "$tmp/etc/token")" = "$token"

# Dozor refuses the token, or the connection never comes up.
agent_log='{"level":"error","event":"connection.token_refused","status":401}' expect_fail --allow 10.0.0.0/8 --name office-1
has 'The token did not work'
agent_log='{"level":"warn","event":"connection.error","code":"ECONNREFUSED"}' expect_fail --allow 10.0.0.0/8 --name office-1
has 'Cannot reach https://app.dozor.run'

# No terminal and no token yet: ask for --token-file instead of waiting (skipped where this shell has a terminal).
if ! (: </dev/tty) 2>/dev/null; then
  rm -rf "${tmp:?}/etc"
  expect_fail --allow 10.0.0.0/8 --name office-1
  has '--token-file'
  printf '%s\n' "$token" | sh -c 'mkdir -p "$1" && cat > "$1/token"' sh "$tmp/etc"
fi

# Without systemd the service install says so (skipped on machines that have systemd).
if [ ! -d /run/systemd/system ]; then
  expect_fail --no-docker --allow 10.0.0.0/8 --token-file "$tmp/token"
  has 'This server has no systemd'
fi

# Uninstall without a terminal removes the container and keeps the token (where this shell has a terminal, the question would
# wait for an answer, so only the removal is checked there).
if (: </dev/tty) 2>/dev/null; then rm -f "$tmp/etc/token"; fi
run --uninstall
has 'Agent removed.'
grep -Fq 'docker rm -f dozor-agent' "$calls"
if ! (: </dev/tty) 2>/dev/null; then test -f "$tmp/etc/token"; has 'Token file kept'; fi
echo 'PASS: agent.sh messages, pinned image, hardened run, token file only, re-run, discovery opt-in, uninstall'
