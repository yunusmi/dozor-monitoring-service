#!/bin/sh
# Entry of the migrate image: the db:* scripts of packages/database, one command, no further arguments.
#   migrate   pending migrations (sequelize db:migrate)
#   status    applied and pending (db:migrate:status)
#   rollback  undo ONE step (db:migrate:undo); only when the release notes of the version you return to say so (README.md, "Откат")
# vitest.workspace.ts parses DATABASE_MIGRATION_URL once and refuses anything but a local database (localhost/127.0.0.1, or the
# compose name `postgres` inside a container) and any NODE_ENV but empty/development/test, so the compose service shares the
# network of the postgres container and connects to 127.0.0.1 as dozor_owner. A real production runner is a T-122 item.
set -eu
case "${1:-}" in
  migrate) command=db:migrate ;;
  status) command=db:migrate:status ;;
  rollback) command=db:migrate:undo ;;
  *)
    echo "usage: migrate | status | rollback" >&2
    exit 2
    ;;
esac
if [ "$#" -ne 1 ]; then
  echo "extra arguments are not allowed" >&2
  exit 2
fi
if [ -z "${DATABASE_MIGRATION_URL:-}" ]; then
  echo "DATABASE_MIGRATION_URL is not set" >&2
  exit 1
fi
# The scripts refuse NODE_ENV=production on purpose; this one-shot job never sets it.
unset NODE_ENV
exec node --disable-warning=ExperimentalWarning --experimental-strip-types ../../vitest.workspace.ts sequelize "$command"
