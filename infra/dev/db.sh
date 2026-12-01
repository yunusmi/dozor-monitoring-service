#!/bin/sh
# Create or drop the per-slot resources of the shared dev stand (compose project dozor-dev):
#   sh infra/dev/db.sh create <slot>   database dozor_<slot> (same roles, extensions, privileges as `dozor`)
#                                      plus RabbitMQ vhost dozor_<slot> and user dozor_<slot>
#   sh infra/dev/db.sh drop <slot>     drops all of it; asks for the slot name twice on stdin
# <slot> is [a-z0-9_]{1,40}. Create is all or nothing: a failure removes what was created.
# Talks to the containers by name; refuses a docker daemon that is not on this machine.
set -eu

cmd="${1:-}"
slot="${2:-}"
case "$cmd" in create | drop) ;; *)
  echo "usage: db.sh create|drop <slot>" >&2
  exit 2
  ;;
esac
case "$slot" in '' | *[!a-z0-9_]*)
  echo "slot must match [a-z0-9_]+" >&2
  exit 2
  ;;
esac
[ "${#slot}" -le 40 ] || { echo "slot too long" >&2; exit 2; }
name="dozor_$slot"

# Local daemon only: the docker context and DOCKER_HOST must point at a unix socket or a named pipe.
host="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}"
case "$host" in
  unix://* | npipe://*) ;;
  *) echo "refusing: docker endpoint '$host' is not local" >&2; exit 3 ;;
esac

pg=dozor-dev-postgres-1
mq=dozor-dev-rabbitmq-1
for c in "$pg" "$mq"; do
  p="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$c" 2>/dev/null || true)"
  [ "$p" = "dozor-dev" ] || { echo "container $c of project dozor-dev is not running" >&2; exit 3; }
done

# The SQL lives in dev.compose.yml (configs) and is read inside the container; sh -c keeps Git Bash from rewriting paths.
psqlx() { docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U postgres "$@"; }
rmq() { docker exec -i "$mq" rabbitmqctl --quiet "$@"; }

dropall() {
  psqlx -d postgres -c "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)"
  rmq delete_vhost "$name" >/dev/null 2>&1 || true
  rmq delete_user "$name" >/dev/null 2>&1 || true
}

if [ "$cmd" = create ]; then
  exists="$(psqlx -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$name'")"
  [ -z "$exists" ] || { echo "$name already exists" >&2; exit 1; }
  trap 'echo "create failed, removing $name" >&2; dropall' EXIT
  docker exec "$pg" sh -c 'psql -v ON_ERROR_STOP=1 -1 -U postgres -d postgres -f /dozor/sql/roles.sql' >/dev/null
  psqlx -d postgres -c "CREATE DATABASE \"$name\""
  docker exec "$pg" sh -c "psql -v ON_ERROR_STOP=1 -1 -U postgres -d \"$name\" -v dbname=\"$name\" -f /dozor/sql/database.sql" >/dev/null
  rmq add_vhost "$name" >/dev/null
  rmq add_user "$name" dev-only-rabbit >/dev/null
  rmq set_permissions -p "$name" "$name" '.*' '.*' '.*' >/dev/null
  trap - EXIT
  echo "created database $name (roles dozor_owner, dozor_app, dozor_system) and RabbitMQ vhost/user $name"
else
  printf 'Type the slot name to drop %s: ' "$name" >&2
  read -r first || first=""
  printf 'Type it again: ' >&2
  read -r second || second=""
  if [ "$first" != "$slot" ] || [ "$second" != "$slot" ]; then
    echo "slot name not confirmed twice, nothing dropped" >&2
    exit 1
  fi
  dropall
  echo "dropped $name"
fi
