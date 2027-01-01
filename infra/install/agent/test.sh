#!/bin/sh
# Dry paths of agent.sh against stub docker, systemctl, journalctl, curl, id and chown and a fake local release: nothing is
# downloaded, installed or started. DOZOR_AGENT_TEST_ROOT moves /etc, /opt, the unit directory and /run/systemd into $tmp.
#   sh infra/install/agent/test.sh   (from the repository root)
# The stub bodies are single-quoted on purpose: they expand when the stub runs.
# shellcheck disable=SC2016
set -eu
tmp=$(mktemp -d)
trap '[ -z "${KEEP:-}" ] || cat "$tmp/out"; rm -rf "$tmp"' 0
script=$(pwd)/infra/install/agent/agent.sh
root=$tmp/root
mkdir -p "$tmp/bin" "$tmp/rel" "$root"
export calls="$tmp/calls" rel="$tmp/rel" DOZOR_AGENT_TEST_ROOT="$root"
export LANG=C LC_ALL='' LC_MESSAGES=''
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$tmp/bin/$1"; chmod +x "$tmp/bin/$1"; }
stub id 'echo 0'
stub sleep 'exit 0'
stub chown 'echo "chown $*" >> "$calls"'
# curl: the network check answers, downloads come from $rel by the name of the -o target.
stub curl 'echo "curl $*" >> "$calls"; [ "${net:-ok}" = ok ] || exit 7
out=; last=; for arg do if [ "$last" = -o ]; then out=$arg; fi; last=$arg; done
case $out in "" | /dev/null) exit 0 ;; esac
cp "$rel/$(basename "$out")" "$out"'
stub docker 'echo "docker $*" >> "$calls"
case $1 in info) [ "${docker_state:-ok}" = ok ] ;; logs) printf "%s\n" "${agent_log:-}" ;; images) echo img-1 ;; esac'
stub systemctl 'echo "systemctl $*" >> "$calls"; if [ "$1" = --version ]; then echo "systemd ${sd_version:-255} (255.4)"; fi'
stub journalctl 'printf "%s\n" "${agent_log:-}"'
export PATH="$tmp/bin:$PATH"
token=dz_agent_$(printf '%049d' 0 | tr 0 a)
printf '%s\n' "$token" > "$tmp/token"
printf 'not-a-token\n' > "$tmp/bad"
open='{"ts":"2027-01-02T00:00:00.000Z","level":"info","event":"connection.open","host":"app.dozor.run"}'

# A fake release of the pinned version: the Linux archive with a stub node, SHA256SUMS, the source tarball for --build. The
# systemd runs use a copy of agent.sh that pins the hash of this SHA256SUMS, as the release workflow does for a real one.
version=$(sed -n 's/^version=//p' "$script")
commit=$(sed -n 's/^commit=//p' "$script")
case $(uname -m) in aarch64 | arm64) arch=arm64 ;; *) arch=x64 ;; esac
pkg=dozor-agent-$version-linux-$arch
mkdir -p "$tmp/pkg/$pkg/node/bin" "$tmp/src/s/infra/agent"
printf '#!/bin/sh\necho v26.15.1\n' > "$tmp/pkg/$pkg/node/bin/node"
chmod +x "$tmp/pkg/$pkg/node/bin/node"
echo '// agent' > "$tmp/pkg/$pkg/dozor-agent.cjs"
tar -czf "$rel/$pkg.tar.gz" -C "$tmp/pkg" "$pkg"
(cd "$rel" && sha256sum "$pkg.tar.gz" > SHA256SUMS)
sed "s/^sums=.*/sums=$(sha256sum "$rel/SHA256SUMS" | cut -d ' ' -f 1)/" "$script" > "$tmp/agent-release.sh"
echo 'FROM scratch' > "$tmp/src/s/infra/agent/source.Dockerfile"
tar -czf "$rel/source.tar.gz" -C "$tmp/src" s

target=$script
run() { : > "$calls"; sh "$target" "$@" > "$tmp/out" 2>&1; }
expect_fail() { if run "$@"; then echo "expected a failure: $*" >&2; cat "$tmp/out" >&2; exit 1; fi; }
has() { grep -Fq -- "$1" "$tmp/out" || { echo "missing '$1' in:" >&2; cat "$tmp/out" >&2; exit 1; }; }
called() { grep -Fq -- "$1" "$calls" || { echo "not called: $1" >&2; cat "$calls" >&2; exit 1; }; }
not_called() { if grep -Fq -- "$1" "$calls"; then echo "unexpected: $1" >&2; exit 1; fi; }
mode_of() { case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) echo 600 ;; *) stat -c %a "$1" ;; esac; }

expect_fail --token-file "$tmp/token"
has '--allow is required'
docker_state=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Docker is missing or not running'
net=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Cannot reach https://app.dozor.run'
agent_log=$open expect_fail --allow 10.0.0.0/8 --token-file "$tmp/bad"
has 'The token did not work'
test ! -e "$root/etc/token"
LANG=ru_RU.UTF-8 net=down expect_fail --allow 10.0.0.0/8 --token-file "$tmp/token"
has 'Нет связи с https://app.dozor.run'

# First install: pinned image, hardened container, the token only as a read-only file, discovery off.
agent_log=$open run --url https://dozor.example.com/ --name office-1 --allow 10.0.0.0/8,192.168.1.0/24 --token-file "$tmp/token"
has 'Agent is connected: office-1, https://dozor.example.com.'
grep -Eq '^docker pull -q ghcr\.io/yunusmi/dozor-agent:[0-9][^@ ]*@sha256:[0-9a-f]{64}$' "$calls"
called '--read-only --cap-drop=ALL --security-opt no-new-privileges'
called "-v $root/etc/token:/run/secrets/dozor_token:ro"
called 'DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24'
not_called DOZOR_DISCOVERY
called "chown 65532:65532 $root/etc/token"
test "$(cat "$root/etc/token")" = "$token"
test "$(mode_of "$root/etc/token")" = 600
if grep -Fq "$token" "$calls" "$tmp/out"; then echo 'the token leaked into a command line or the output' >&2; exit 1; fi

# A re-run updates without asking again, keeps the token and applies 0600 and 65532 again; discovery only with the flag.
chmod 644 "$root/etc/token"
agent_log=$open run --allow 10.0.0.0/8 --discovery 10.0.4.0/24 --name office-1
has 'Agent is connected'
called 'DOZOR_DISCOVERY=consent'
called 'DOZOR_DISCOVERY_CIDRS=10.0.4.0/24'
called 'docker rm -f dozor-agent'
called "chown 65532:65532 $root/etc/token"
test "$(mode_of "$root/etc/token")" = 600
test "$(cat "$root/etc/token")" = "$token"

# Dozor refuses the token, or the connection never comes up.
agent_log='{"level":"error","event":"connection.token_refused","status":401}' expect_fail --allow 10.0.0.0/8 --name office-1
has 'The token did not work'
agent_log='{"level":"warn","event":"connection.error","code":"ECONNREFUSED"}' expect_fail --allow 10.0.0.0/8 --name office-1
has 'Cannot reach https://app.dozor.run'

# --build takes the source by the pinned commit, never by the movable tag.
agent_log=$open run --build --allow 10.0.0.0/8 --name office-1
has 'Agent is connected'
called "https://github.com/yunusmi/dozor-monitoring-service/archive/$commit.tar.gz"
not_called 'archive/refs/tags'
called "docker build -q --build-arg VERSION=$version -t dozor-agent:$version-source"

# systemd: refused without systemd or below 247; otherwise Docker to systemd removes the container first.
target=$tmp/agent-release.sh
expect_fail --no-docker --allow 10.0.0.0/8 --name office-1
has 'This server has no systemd'
mkdir -p "$root/run-systemd" "$root/units"
sd_version=246 expect_fail --no-docker --allow 10.0.0.0/8 --name office-1
has 'systemd 246 is too old'
agent_log=$open run --no-docker --allow 10.0.0.0/8 --name office-1
has 'Agent is connected'
called 'docker rm -f dozor-agent'
called 'systemctl enable dozor-agent'
called 'systemctl restart dozor-agent'
grep -Fxq "LoadCredential=token:$root/etc/token" "$root/units/dozor-agent.service"
grep -Fxq 'Environment=DOZOR_TOKEN_FILE=/run/credentials/dozor-agent.service/token' "$root/units/dozor-agent.service"
if grep -Fq DOZOR_DISCOVERY "$root/units/dozor-agent.service"; then echo 'discovery must stay off' >&2; exit 1; fi
test -x "$root/opt/node/bin/node"
if grep -Fq "$token" "$root/units/dozor-agent.service"; then echo 'the token is in the unit' >&2; exit 1; fi

# systemd to Docker stops and removes the service first.
agent_log=$open run --allow 10.0.0.0/8 --name office-1
has 'Agent is connected'
called 'systemctl disable --now dozor-agent'
test ! -e "$root/units/dozor-agent.service"
test ! -e "$root/opt"

# No terminal and no token yet: ask for --token-file instead of waiting (skipped where this shell has a terminal).
target=$script
if ! (: </dev/tty) 2>/dev/null; then
  rm -rf "${root:?}/etc"
  expect_fail --allow 10.0.0.0/8 --name office-1
  has '--token-file'
  printf '%s\n' "$token" | sh -c 'mkdir -p "$1" && cat > "$1/token"' sh "$root/etc"
fi

# Uninstall without a terminal removes the container and the image and keeps the token (where this shell has a terminal, the
# question would wait for an answer, so only the removal is checked there).
if (: </dev/tty) 2>/dev/null; then rm -f "$root/etc/token"; fi
run --uninstall
has 'Agent removed.'
called 'docker rm -f dozor-agent'
called 'docker image rm -f img-1'
if ! (: </dev/tty) 2>/dev/null; then test -f "$root/etc/token"; has 'Token file kept'; fi

# The path overrides work only through the one test variable.
if grep -Eq 'DOZOR_AGENT_(ETC|OPT|UNITS)' "$script"; then echo 'only DOZOR_AGENT_TEST_ROOT may move the paths' >&2; exit 1; fi
echo 'PASS: agent.sh messages, pinned image, hardened run, token file only, re-run, discovery opt-in, build by commit, Docker and systemd switch, uninstall'
