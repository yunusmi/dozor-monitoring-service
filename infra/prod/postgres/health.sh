#!/bin/sh
# Healthcheck of the postgres container: TCP on 127.0.0.1 (the init phase listens on the socket only, so a half-initialised volume
# never looks healthy), as the superuser, all four checks of health.sql must print `ok`.
set -eu
PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -Atq -v min_conns=100 -f /etc/dozor/postgres/health.sql | {
  [ "$(grep -cx ok)" = 4 ]
}
