#!/bin/sh
# Create or drop the per-slot resources of the shared dev stand (compose project dozor-dev):
#   sh infra/dev/db.sh create <slot>   PostgreSQL database  dozor_<slot>  (extensions and privileges as in `dozor`)
#                                      RabbitMQ vhost and user  slot_<slot>  (own password dev-only-rabbit-<slot>)
#   sh infra/dev/db.sh drop <slot>     removes exactly these; asks for the slot name twice on stdin
#   sh infra/dev/db.sh roles           makes or repairs the two operator roles of Q-98 (dozor_operator, dozor_stats; operator-roles.sql),
#                                      cluster-wide and idempotent; once per stand, before the first migration that needs them (0004-24)
# <slot> of create is [a-z][a-z0-9_]{0,39} and not a reserved word (the names the stand itself uses); drop also accepts the
# legacy [a-z0-9_]{1,40} so that slots made by older versions can still be removed (only the old reserved words are refused). The RabbitMQ names have
# their own prefix, so no slot can ever hit the administrator (dozor_admin) or the default vhost (dozor).
# create is all or nothing: on failure it removes only what THIS run created (a slot that already existed, or that a
# concurrent run is creating, is never touched). RabbitMQ add_vhost succeeds on an existing vhost, so existence is
# checked first and a slot with a leftover vhost or user is refused. It does not touch the cluster roles; the three of the first start
# come from the volume (roles.sql in dev.compose.yml), the two operator roles from `db.sh roles`. create refuses a stand without all five.
# Talks to the containers by name; refuses a docker daemon that is not on this machine.
set -eu

cmd="${1:-}"
slot="${2:-}"
case "$cmd" in create | drop | roles) ;; *)
  echo "usage: db.sh create|drop <slot> | db.sh roles" >&2
  exit 2
  ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
if [ "$cmd" = roles ]; then
  [ -z "$slot" ] || { echo "usage: db.sh roles (no slot)" >&2; exit 2; }
  host="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}"
  case "$host" in
    unix://* | npipe://*) ;;
    *) echo "refusing: docker endpoint '$host' is not local" >&2; exit 3 ;;
  esac
  pg=dozor-dev-postgres-1
  p="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$pg" 2>/dev/null || true)"
  [ "$p" = "dozor-dev" ] || { echo "container $pg of project dozor-dev is not running" >&2; exit 3; }
  # The file is read on this side and given to psql on stdin: the container does not need a new version of dev.compose.yml.
  docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -1 -X -q -U postgres -d postgres < "$here/operator-roles.sql" >/dev/null
  echo "operator roles dozor_operator and dozor_stats are provisioned (password of dozor_operator: dev-only-operator)"
  exit 0
fi
# Legacy rule, for create and drop: the old script accepted [a-z0-9_]{1,40}, so drop must still reach those slots.
# Explicit character set (no a-z ranges: they depend on the locale).
case "$slot" in '' | *[!abcdefghijklmnopqrstuvwxyz0123456789_]*)
  echo "slot must match [a-z0-9_]{1,40}" >&2
  exit 2
  ;;
esac
[ "${#slot}" -le 40 ] || { echo "slot too long (max 40)" >&2; exit 2; }
# Names the old script already reserved: refused by create and drop.
case "$slot" in
  admin | app | owner | system | default | guest | postgres | template0 | template1 | test)
    echo "slot name '$slot' is reserved" >&2
    exit 2
    ;;
esac
# Strict rule for NEW slots only (create): first character a letter, and no further names the stand uses itself.
if [ "$cmd" = create ]; then
  case "$slot" in [!abcdefghijklmnopqrstuvwxyz]*)
    echo "slot must match [a-z][a-z0-9_]{0,39} (first character a letter)" >&2
    exit 2
    ;;
  esac
  case "$slot" in
    dozor | rabbit | rabbitmq | redis | mailpit | root | public)
      echo "slot name '$slot' is reserved" >&2
      exit 2
      ;;
  esac
fi
db="dozor_$slot"
mqname="slot_$slot"
mqpass="dev-only-rabbit-$slot"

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

# Runs one RabbitMQ delete and says what really happened. "does not exist" is reported as absent, anything else fails.
failed=0
mq_delete() {
  what="$1"
  shift
  if out="$(rmq "$@" 2>&1)"; then
    echo "  $what: deleted"
  elif printf '%s' "$out" | grep -qi 'does not exist\|not_found\|no_such'; then
    echo "  $what: was not there"
  else
    echo "  $what: FAILED: $out" >&2
    failed=1
  fi
}

created_db=0
created_vhost=0
created_user=0
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "create failed (exit $status), undoing what this run created" >&2
    [ "$created_user" -eq 0 ] || rmq delete_user "$mqname" >/dev/null 2>&1 || echo "  could not delete user $mqname" >&2
    [ "$created_vhost" -eq 0 ] || rmq delete_vhost "$mqname" >/dev/null 2>&1 || echo "  could not delete vhost $mqname" >&2
    [ "$created_db" -eq 0 ] || psqlx -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1 || echo "  could not drop $db" >&2
  fi
}

if [ "$cmd" = create ]; then
  trap cleanup EXIT
  trap 'exit 130' INT TERM
  roles="$(psqlx -d postgres -Atc "SELECT count(*) FROM pg_roles WHERE rolname IN ('dozor_owner','dozor_app','dozor_system')")"
  [ "$roles" = 3 ] || { echo "the roles dozor_owner/dozor_app/dozor_system are missing: the stand is not provisioned" >&2; exit 1; }
  operators="$(psqlx -d postgres -Atc "SELECT count(*) FROM pg_roles WHERE rolname IN ('dozor_operator','dozor_stats')")"
  [ "$operators" = 2 ] || { echo "the operator roles dozor_operator/dozor_stats are missing: run sh infra/dev/db.sh roles first" >&2; exit 1; }
  # add_vhost does not fail on an existing vhost: look first, so a flag below always means "created by this run".
  # Captured first, so a failing rabbitmqctl stops the script (set -e) instead of looking like "not there".
  vhosts="$(rmq list_vhosts --no-table-headers name </dev/null)"
  users="$(rmq list_users --no-table-headers </dev/null)"
  if printf '%s\n' "$vhosts" | grep -qx "$mqname"; then
    echo "RabbitMQ vhost $mqname already exists, refusing (drop the slot first)" >&2
    exit 1
  fi
  if printf '%s\n' "$users" | grep -q "^$mqname\([[:space:]]\|\$\)"; then
    echo "RabbitMQ user $mqname already exists, refusing (drop the slot first)" >&2
    exit 1
  fi
  # CREATE DATABASE is the real mutex between concurrent creates of one slot: only one run gets past it, the other
  # fails with nothing flagged. (The vhost/user look-up above is only a guard against leftovers.)
  # CREATE DATABASE fails when it exists, then nothing is flagged and nothing of the other run is removed.
  # template0, not template1: no surprises (extensions, ACLs) inherited from the image's own init scripts.
  psqlx -d postgres -c "CREATE DATABASE \"$db\" TEMPLATE template0 ENCODING 'UTF8'" >/dev/null
  created_db=1
  docker exec "$pg" sh -c "psql -v ON_ERROR_STOP=1 -1 -U postgres -d \"$db\" -v dbname=\"$db\" -f /dozor/sql/database.sql" >/dev/null
  rmq add_vhost "$mqname" >/dev/null
  created_vhost=1
  rmq add_user "$mqname" "$mqpass" >/dev/null
  created_user=1
  rmq set_permissions -p "$mqname" "$mqname" '.*' '.*' '.*' >/dev/null
  echo "created database $db and RabbitMQ vhost/user $mqname (password $mqpass)"
else
  printf 'Type the slot name to drop %s: ' "$slot" >&2
  read -r first || first=""
  printf 'Type it again: ' >&2
  read -r second || second=""
  if [ "$first" != "$slot" ] || [ "$second" != "$slot" ]; then
    echo "slot name not confirmed twice, nothing dropped" >&2
    exit 1
  fi
  echo "dropping slot $slot:"
  if psqlx -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" 2>&1; then
    echo "  database $db: done (see the line above, a NOTICE means it was not there)"
  else
    echo "  database $db: FAILED" >&2
    failed=1
  fi
  mq_delete "RabbitMQ vhost $mqname" delete_vhost "$mqname"
  mq_delete "RabbitMQ user $mqname" delete_user "$mqname"
  [ "$failed" -eq 0 ] || exit 1
fi
