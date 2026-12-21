#!/bin/sh
# Provisioning of the production database: roles (roles.sql, passwords from the environment) and the database `dozor`
# (database.sql). Called by initdb/10-dozor.sh at the first start of an empty volume, and by `dozor.sh db-roles` (roles only) to
# apply changed passwords. Runs as the OS user postgres over the socket; any failure aborts.
set -eu
dir=/etc/dozor/postgres
for name in DOZOR_PG_OWNER_PASSWORD DOZOR_PG_APP_PASSWORD DOZOR_PG_SYSTEM_PASSWORD; do
  eval "value=\${$name:-}"
  # shellcheck disable=SC2154 # set by the eval above
  if [ -z "$value" ]; then
    echo "provision: $name is not set" >&2
    exit 1
  fi
done
# roles.sql reads the passwords with \getenv: they never appear on a command line.
psql -v ON_ERROR_STOP=1 -1 -X -q -U postgres -d postgres -f "$dir/roles.sql"
if [ "${1:-}" = "roles-only" ]; then
  exit 0
fi
psql -v ON_ERROR_STOP=1 -1 -X -q -U postgres -d "${POSTGRES_DB:-dozor}" -v dbname="${POSTGRES_DB:-dozor}" -f "$dir/database.sql"
