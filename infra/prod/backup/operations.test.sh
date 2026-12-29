#!/bin/sh
# Deterministic CLI checks with synthetic settings. No broker, Git checkout metadata or Docker daemon required.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export PATH="$sandbox:$PATH" DOZOR_ENV_FILE="$sandbox/settings" CALLS="$sandbox/calls"
unset DOZOR_VERSION
cat >"$sandbox/git" <<'SH'
#!/bin/sh
case "$3" in
  rev-parse) echo aabbccddeeff ;;
  status) ;;
  *) exit 1 ;;
esac
SH
cat >"$sandbox/docker" <<'SH'
#!/bin/sh
echo "$*" >>"$CALLS"
case "$1" in
  build) ;;
  compose) case "$*" in *'config --services') echo api ;; esac ;;
  *) exit 1 ;;
esac
SH
cat >"$sandbox/rabbitmqctl" <<'SH'
#!/bin/sh
shift 3
case "$1" in
  list_vhosts) echo dozor ;;
  eval) echo created ;;
  set_permissions) echo "$*" >>"$CALLS" ;;
  await_startup | set_user_tags) ;;
  *) exit 1 ;;
esac
SH
chmod +x "$sandbox/git" "$sandbox/docker" "$sandbox/rabbitmqctl"
settings() {
  : >"$CALLS"
  {
    for name in PG_SUPERUSER PG_OWNER PG_APP PG_SYSTEM PG_OPERATOR REDIS RABBITMQ_ADMIN RABBITMQ_API RABBITMQ_WORKER; do
      printf 'DOZOR_%s_PASSWORD=%032d\n' "$name" 0
    done
    printf '%s\n' 'WORKER_NOTIFIER=off' 'ENCRYPTION_KEY=fixture-only' 'CLOUD_PROBE_DENY_CIDRS=127.0.0.1/32'
    printf 'DOZOR_REGIONS=%s\nDOZOR_IMAGE_PREFIX=%s\nDOZOR_VERSION=%s\n' "$1" "$2" "$3"
  } >"$DOZOR_ENV_FILE"
  chmod 600 "$DOZOR_ENV_FILE"
}
run() { sh "$here/dozor.sh" "$1" >/dev/null; }
reject() {
  if run "$1" 2>"$sandbox/message"; then echo "unexpected success: $1" >&2; exit 1; fi
  grep -q DOZOR_REGIONS "$sandbox/message"
  [ ! -s "$CALLS" ]
}
build() {
  settings "$1" '' "aabbccddeeff$3"
  run build
  [ "$(grep -c -- "--build-arg DOZOR_REGIONS=$2 -t dozor/[a-z]*:aabbccddeeff$3 " "$CALLS")" = 7 ]
  if grep -Eq 'fixture-only|PASSWORD|ENCRYPTION_KEY' "$CALLS"; then exit 1; fi
  run up
}
build '' ru ''
build ru ru ''
build eu eu -eu
build ru,eu ru,eu -ru-eu
build eu,ru eu,ru -eu-ru
settings 'eu, eu' '' local
reject build
settings 'eu' '' aabbccddeeff-ru-eu
reject up
settings ru '' aabbccddeeff-eu
reject up
settings ru,eu ghcr.io/example/dozor- v1
reject pull
reject up
settings ru ghcr.io/example/dozor- v1
run pull
grep -q 'pull api' "$CALLS"

: >"$CALLS"
sh "$here/rabbitmq/provision.sh" >/dev/null
api='^(dozor\.realtime|dozor\.agent\.commands|amq\.gen-.*)$'
publish='^(dozor\.realtime|dozor\.agent\.commands|amq\.gen-.*|amq\.default)$'
worker='^(dozor\..*|amq\.gen-.*|amq\.default)$'
[ "$(wc -l <"$CALLS")" -eq 2 ]
grep -Fqx "set_permissions -p dozor dozor_api $api $publish $api" "$CALLS"
grep -Fqx "set_permissions -p dozor dozor_worker $worker $worker $worker" "$CALLS"
[ "$(grep -E '^[[:space:]]*max_message_size[[:space:]]*=' "$here/rabbitmq/rabbitmq.conf")" = 'max_message_size = 262144' ]
echo 'OK: region builds, deployment guards, RabbitMQ ACLs and message limit'
