#!/bin/sh
# Dozor agent: install, update or remove with one command (Linux). This file is everything the command does.
#
#   curl -fsSL https://get.dozor.run/agent.sh | sh -s -- --url https://app.dozor.run --name office-1 --allow 10.0.0.0/8
#
# Docker by default (the public image, pinned by digest). --build builds the image from the public source on this machine.
# --no-docker installs a systemd service with the bundled Node.js. The token is asked on the terminal and never shown; without a
# terminal it comes from --token-file. It is never in a command line, `docker inspect` or shell history: it lives only in
# /etc/dozor-agent/token (mode 0600, owner 65532, the user of the image). Discovery stays off unless --discovery is given.
# A re-run updates the agent and keeps the token; --uninstall removes the agent and asks before deleting the token.
set -eu
umask 077

# The release this script installs: version, image digest, SHA-256 of the release SHA256SUMS and the source commit (for --build).
# The release workflow rewrites these four lines (.github/workflows/agent-release.yml).
version=0.1.0-rc7
digest=35661e21a86d9597c560f2c5f2a3a6a29519430a116700ce0235cca105bb9301
sums=9af5269b4614428f41eefd293c1532911d326b231e5fd91563226d35054b8745
commit=0383b4d46b241787e6cbee230805451c18d2af42

repo=yunusmi/dozor-monitoring-service
image=ghcr.io/yunusmi/dozor-agent
# Fixed paths. DOZOR_AGENT_TEST_ROOT exists for infra/install/agent/test.sh only and moves all of them into a test directory.
etc=/etc/dozor-agent opt=/opt/dozor-agent units=/etc/systemd/system sd_run=/run/systemd/system
if [ -n "${DOZOR_AGENT_TEST_ROOT:-}" ]; then
  root=$DOZOR_AGENT_TEST_ROOT
  etc=$root/etc opt=$root/opt units=$root/units sd_run=$root/run-systemd
fi

# Russian or English by the language of the system.
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in ru*) ru=1 ;; *) ru= ;; esac
say() { if [ -n "$ru" ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
ask() { if [ -n "$ru" ]; then printf '%s' "$1"; else printf '%s' "$2"; fi >/dev/tty; }
die() { say "$1" "$2" >&2; exit 1; }
# The three failures a person can fix: network, token, Docker.
die_network() { die "Нет связи с $1. Разрешите исходящий HTTPS (порт 443) с этого сервера и запустите команду снова." \
  "Cannot reach $1. Allow outgoing HTTPS (port 443) from this server and run the command again."; }
die_token() { die "Ключ не подошёл: $1. Создайте агента в панели Dozor и запустите команду снова с --new-token." \
  "The token did not work: $1. Create an agent in the Dozor panel and run the command again with --new-token."; }
die_docker() { die 'Docker не найден или не запущен. Установите Docker (https://docs.docker.com/engine/install/) или запустите с --no-docker.' \
  'Docker is missing or not running. Install Docker (https://docs.docker.com/engine/install/) or run with --no-docker.'; }

url=https://app.dozor.run name=$(uname -n) allow='' discovery='' token_file='' new_token='' mode=docker
while [ $# -gt 0 ]; do
  case $1 in
    --url | --name | --allow | --discovery | --token-file)
      [ $# -ge 2 ] || die "Нет значения у $1." "Missing value for $1."
      case $1 in
        --url) url=${2%/} ;; --name) name=$2 ;; --allow) allow=$2 ;; --discovery) discovery=$2 ;; --token-file) token_file=$2 ;;
      esac
      shift 2 ;;
    --build) mode=build; shift ;;
    --no-docker) mode=systemd; shift ;;
    --uninstall) mode=uninstall; shift ;;
    --new-token) new_token=1; shift ;;
    -h | --help)
      say 'Параметры: --allow СЕТИ (обязательно) [--url АДРЕС] [--name ИМЯ] [--discovery СЕТИ] [--token-file ФАЙЛ] [--new-token]' \
        'Options: --allow NETWORKS (required) [--url ORIGIN] [--name NAME] [--discovery NETWORKS] [--token-file FILE] [--new-token]'
      say '         [--build | --no-docker | --uninstall]' '         [--build | --no-docker | --uninstall]'
      exit 0 ;;
    *) die "Неизвестный параметр $1 (--help)." "Unknown option $1 (--help)." ;;
  esac
done

[ "$(id -u)" = 0 ] || command -v sudo >/dev/null 2>&1 || die 'Запустите от root или установите sudo.' 'Run as root or install sudo.'
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
matches() { printf '%s' "$2" | grep -Eqx "$1"; }
tty_ok() { (: </dev/tty) 2>/dev/null; }
tmp=
echo_off=
# shellcheck disable=SC2317 # run by the trap below
cleanup() {
  if [ -n "$echo_off" ]; then stty echo </dev/tty; fi
  if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

# One agent per server: a re-run in the other mode removes the other install first.
remove_container() {
  if command -v docker >/dev/null 2>&1; then as_root docker rm -f dozor-agent >/dev/null 2>&1 || true; fi
}
remove_service() {
  if [ -f "$units/dozor-agent.service" ]; then
    as_root systemctl disable --now dozor-agent >/dev/null 2>&1 || true
    as_root rm -f "$units/dozor-agent.service"
    as_root systemctl daemon-reload
  fi
  as_root rm -rf "$opt"
}

if [ "$mode" = uninstall ]; then
  remove_container
  remove_service
  # The pulled image and images built with --build.
  if command -v docker >/dev/null 2>&1; then
    { as_root docker images -q "$image"; as_root docker images -q dozor-agent; } 2>/dev/null | sort -u | while read -r id; do
      as_root docker image rm -f "$id" >/dev/null 2>&1 || true
    done
  fi
  if as_root test -e "$etc/token"; then
    answer=
    if tty_ok; then
      ask "Удалить файл с ключом $etc/token? [y/N] " "Delete the token file $etc/token? [y/N] "
      read -r answer </dev/tty || answer=
    fi
    case $answer in
      y | Y | yes | д | Д | да) as_root rm -rf "$etc"; say 'Файл с ключом удалён.' 'Token file deleted.' ;;
      *) say "Файл с ключом оставлен: $etc/token" "Token file kept: $etc/token" ;;
    esac
  fi
  say 'Агент удалён.' 'Agent removed.'
  exit 0
fi

# Settings go into a container environment or a systemd unit, so only plain characters pass.
matches 'https://[A-Za-z0-9.-]+(:[0-9]{1,5})?' "$url" || die '--url: только https://хост[:порт].' '--url: https://host[:port] only.'
matches '[A-Za-z0-9._-]{1,63}' "$name" || die '--name: латинские буквы, цифры, точка, дефис, до 63 знаков.' '--name: letters, digits, dot, dash; at most 63.'
matches '[0-9A-Fa-f.:/,]+' "$allow" || die '--allow обязателен: сети, которые агенту можно проверять, например 10.0.0.0/8,192.168.1.0/24.' \
  '--allow is required: the networks the checks may reach, for example 10.0.0.0/8,192.168.1.0/24.'
[ -z "$discovery" ] || matches '[0-9.:/,]+' "$discovery" || die '--discovery: сети через запятую.' '--discovery: comma separated networks.'
command -v curl >/dev/null 2>&1 || die 'Нужен curl.' 'curl is required.'
if [ "$mode" = systemd ]; then
  if ! command -v systemctl >/dev/null 2>&1 || [ ! -d "$sd_run" ]; then
    die 'На этом сервере нет systemd. Поставьте агента через Docker: та же команда без --no-docker.' \
      'This server has no systemd. Install the agent with Docker: the same command without --no-docker.'
  fi
  # LoadCredential, which hands the token to the service, needs systemd 247 or newer.
  sd=$(systemctl --version 2>/dev/null | sed -n '1s/^systemd \([0-9][0-9]*\).*/\1/p')
  if [ -z "$sd" ] || [ "$sd" -lt 247 ]; then
    die "systemd ${sd:-?} слишком старый (нужен 247 или новее). Поставьте агента через Docker: та же команда без --no-docker." \
      "systemd ${sd:-?} is too old (247 or newer is needed). Install the agent with Docker: the same command without --no-docker."
  fi
elif ! command -v docker >/dev/null 2>&1 || ! as_root docker info >/dev/null 2>&1; then
  die_docker
fi
# Any HTTP answer means the network is open; the token is checked by the agent itself below.
curl -sS -o /dev/null --max-time 15 "$url/" 2>/dev/null || die_network "$url"

# The token: kept on a re-run, otherwise from --token-file or the terminal. It only ever travels through a pipe.
as_root mkdir -p "$etc"
as_root chmod 700 "$etc"
if [ -n "$token_file" ] || [ -n "$new_token" ] || ! as_root test -s "$etc/token"; then
  if [ -n "$token_file" ]; then
    as_root test -r "$token_file" || die_token "$(say "нет файла $token_file" "no file $token_file")"
    as_root cat "$token_file" | tr -d '\r\n' | as_root tee "$etc/token.new" >/dev/null
  else
    tty_ok || die 'Нет терминала, чтобы спросить ключ. Сохраните ключ в файл и передайте --token-file ФАЙЛ.' \
      'No terminal to ask for the token. Save the token in a file and pass --token-file FILE.'
    ask 'Ключ агента dz_agent_... (не отображается): ' 'Agent token dz_agent_... (hidden): '
    stty -echo </dev/tty
    echo_off=1
    IFS= read -r token </dev/tty || token=
    stty echo </dev/tty
    echo_off=
    printf '\n' >/dev/tty
    printf '%s' "$token" | tr -d '\r\n' | as_root tee "$etc/token.new" >/dev/null
    token=
  fi
  if ! as_root cat "$etc/token.new" | grep -Eqx 'dz_agent_[0-9A-Za-z]{49}'; then
    as_root rm -f "$etc/token.new"
    die_token "$(say 'нужен dz_agent_ и 49 букв или цифр' 'expected dz_agent_ and 49 letters or digits')"
  fi
  as_root mv -f "$etc/token.new" "$etc/token"
fi
# Also for a kept token: readable only by uid 65532, the user of the image.
as_root chown 65532:65532 "$etc/token"
as_root chmod 600 "$etc/token"

tmp=$(mktemp -d)
since=$(date +%s)
if [ "$mode" = systemd ]; then
  # The Linux archive with Node.js inside, checked against SHA256SUMS of the release (pinned above, and by cosign if present).
  case $(uname -m) in x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) die "Процессор $(uname -m) не поддерживается." "CPU $(uname -m) is not supported." ;; esac
  base=https://github.com/$repo/releases/download/agent-v$version
  archive=dozor-agent-$version-linux-$arch.tar.gz
  get() { curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$base/$1" -o "$tmp/$1" || die_network github.com; }
  get SHA256SUMS
  [ "$(sha256sum "$tmp/SHA256SUMS" | cut -d ' ' -f 1)" = "$sums" ] || die 'Контрольные суммы релиза не совпали: установка остановлена.' 'Release checksums do not match: installation stopped.'
  if command -v cosign >/dev/null 2>&1; then
    get manifest.sigstore.json
    cosign verify-blob --bundle "$tmp/manifest.sigstore.json" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity "https://github.com/$repo/.github/workflows/agent-release.yml@refs/tags/agent-v$version" \
      "$tmp/SHA256SUMS" >/dev/null 2>&1 || die 'Подпись релиза не прошла проверку cosign.' 'The release signature failed the cosign check.'
  fi
  grep -E "^[0-9a-f]{64} [ *]$archive\$" "$tmp/SHA256SUMS" >"$tmp/sum" || die "В релизе $version нет архива для Linux $arch. Используйте Docker." "Release $version has no Linux $arch archive. Use Docker."
  get "$archive"
  (cd "$tmp" && sha256sum -c --quiet sum) || die 'Архив повреждён: установка остановлена.' 'The archive is damaged: installation stopped.'
  tar -xzf "$tmp/$archive" -C "$tmp"
  # The official Node.js build needs libatomic, which minimal images lack: install it from the system packages if possible.
  node="$tmp/dozor-agent-$version-linux-$arch/node/bin/node"
  if ! "$node" --version >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      as_root apt-get update -qq >/dev/null 2>&1 || true
      as_root apt-get install -y -qq libatomic1 >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then as_root dnf install -y -q libatomic >/dev/null 2>&1 || true; fi
    "$node" --version >/dev/null 2>&1 || die 'Node.js из архива не запускается: установите пакет libatomic1 (Debian, Ubuntu) или libatomic (RHEL, Fedora).' \
      'The bundled Node.js does not start: install the package libatomic1 (Debian, Ubuntu) or libatomic (RHEL, Fedora).'
  fi
  remove_container
  as_root rm -rf "$opt.new"
  as_root cp -R "$tmp/dozor-agent-$version-linux-$arch" "$opt.new"
  as_root chown -R 0:0 "$opt.new"
  as_root chmod -R go-w,a+rX "$opt.new"
  as_root rm -rf "$opt"
  as_root mv "$opt.new" "$opt"
  # A user without login made for the service, no new privileges, a read-only system; the token comes as a credential.
  discovery_env=
  [ -z "$discovery" ] || discovery_env="Environment=DOZOR_DISCOVERY=consent DOZOR_DISCOVERY_CIDRS=$discovery"
  as_root tee "$units/dozor-agent.service" >/dev/null <<UNIT
[Unit]
Description=Dozor agent $version
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$opt/node/bin/node $opt/dozor-agent.cjs
Environment=NODE_ENV=production DOZOR_URL=$url DOZOR_ALLOW_CIDRS=$allow AGENT_NAME=$name
Environment=DOZOR_TOKEN_FILE=/run/credentials/dozor-agent.service/token
$discovery_env
LoadCredential=token:$etc/token
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
CapabilityBoundingSet=
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  as_root chmod 644 "$units/dozor-agent.service"
  as_root systemctl daemon-reload
  as_root systemctl enable dozor-agent >/dev/null 2>&1
  as_root systemctl restart dozor-agent
else
  if [ "$mode" = build ]; then
    # The public source of this release, pinned by commit (a tag can move), built here by infra/agent/source.Dockerfile; the
    # version is marked +source.
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "https://github.com/$repo/archive/$commit.tar.gz" \
      -o "$tmp/source.tar.gz" || die_network github.com
    mkdir "$tmp/source"
    tar -xzf "$tmp/source.tar.gz" -C "$tmp/source" --strip-components=1
    ref=dozor-agent:$version-source
    as_root env DOCKER_BUILDKIT=1 docker build -q --build-arg "VERSION=$version" -t "$ref" \
      -f "$tmp/source/infra/agent/source.Dockerfile" "$tmp/source" >/dev/null ||
      die 'Сборка образа не удалась (вывод выше).' 'The image build failed (output above).'
  else
    ref=$image:$version@sha256:$digest
    as_root docker pull -q "$ref" >/dev/null || die_network ghcr.io
  fi
  # Same restrictions as infra/agent/README.md: read-only, no capabilities, no new privileges; the token is a read-only file.
  set -- -e "DOZOR_URL=$url" -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token -e "DOZOR_ALLOW_CIDRS=$allow" -e "AGENT_NAME=$name"
  [ -z "$discovery" ] || set -- "$@" -e DOZOR_DISCOVERY=consent -e "DOZOR_DISCOVERY_CIDRS=$discovery"
  remove_service
  remove_container
  as_root docker run -d --name dozor-agent --restart=always --read-only --cap-drop=ALL --security-opt no-new-privileges \
    -v "$etc/token:/run/secrets/dozor_token:ro" "$@" "$ref" >/dev/null
fi

# Wait for the first answer of Dozor in the agent log (30 s).
logs() {
  if [ "$mode" = systemd ]; then as_root journalctl -u dozor-agent --since "@$since" -o cat 2>/dev/null
  else as_root docker logs --since "$since" dozor-agent 2>&1; fi
}
i=0 out=
while [ "$i" -lt 30 ]; do
  out=$(logs || true)
  case $out in
    *'"event":"connection.open"'*) say "Агент на связи: $name, $url." "Agent is connected: $name, $url."; exit 0 ;;
    *'"event":"connection.token_refused"'*) die_token "$(say "$url его отклонил" "$url refused it")" ;;
    *'dozor-agent: '*) printf '%s\n' "$out" | grep -F 'dozor-agent: ' | head -n 1 >&2
      die 'Агент не принял настройки (строка выше).' 'The agent refused its settings (line above).' ;;
  esac
  sleep 1
  i=$((i + 1))
done
# The agent keeps retrying; a connection error that lasted the whole wait is the network.
case $out in *'"event":"connection.error"'*) die_network "$url" ;; esac
if [ "$mode" = systemd ]; then hint='journalctl -u dozor-agent'; else hint='docker logs dozor-agent'; fi
die "Агент запущен, но Dozor пока не ответил. Журнал: $hint" "The agent is running but Dozor has not answered yet. Log: $hint"
