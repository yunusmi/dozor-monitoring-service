#!/bin/sh
# Create or drop a per-slot database `dozor_<slot>` in the running dev stand (compose project dozor-dev).
#   sh infra/dev/db.sh create <slot>   same roles and extensions as the default database `dozor`
#   sh infra/dev/db.sh drop <slot>     disconnects everyone and drops it (the roles stay)
# <slot> is [a-z0-9_]{1,40}.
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
db="dozor_$slot"
root="$(cd "$(dirname "$0")/../.." && pwd)"
psqlx() { docker compose -p dozor-dev -f "$root/dev.compose.yml" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres "$@"; }
if [ "$cmd" = create ]; then
  exists="$(psqlx -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$db'")"
  [ -z "$exists" ] || { echo "$db already exists" >&2; exit 1; }
  psqlx -d postgres -c "CREATE DATABASE \"$db\""
  psqlx -d "$db" -v dbname="$db" -f - < "$root/infra/dev/sql/database.sql"
  echo "created $db (owner role dozor_owner, app role dozor_app, system role dozor_system)"
else
  psqlx -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
  echo "dropped $db"
fi
