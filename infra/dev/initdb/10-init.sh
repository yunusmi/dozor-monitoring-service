#!/bin/sh
# Runs once, on first start of an empty data volume (official image entrypoint).
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -f /dozor/sql/roles.sql
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v dbname="$POSTGRES_DB" -f /dozor/sql/database.sql
