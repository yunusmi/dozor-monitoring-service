#!/bin/sh
# Backups of the database `dozor` (compose service `backup`, timescale image, network namespace of postgres, superuser over
# 127.0.0.1). Files: /backups/dozor-<UTC time>.dump (pg_dump custom format), linked only after pg_restore reads the data.
#   loop      every DOZOR_BACKUP_INTERVAL_HOURS (default 24) a backup, then files older than DOZOR_BACKUP_KEEP_DAYS (default 14) go;
#             the first one right at the start
#   once      one backup now
#   restore <file name in /backups> <database>
#             drops <database> (when it exists), makes it again as provisioned (postgres/database.sql) and restores the file into it with
#             the TimescaleDB procedure (timescaledb_pre_restore / pg_restore / timescaledb_post_restore). Use `dozor.sh restore`,
#             which stops the apps and the backup loop first for the database `dozor` and asks for a confirmation. Before it
#             replaces `dozor`, a safety backup of the current database is written (a usual dozor-<time>.dump).
set -eu
umask 077
export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=postgres
DIR=/backups
DB=dozor

positive() {
  case "$2" in
    '' | *[!0-9]* | 0*)
      echo "backup: $1 must be a whole number from 1" >&2
      exit 2
      ;;
  esac
}

backup_once() {
  # In the loop the caller tests this function with "if", so errexit alone is not enough.
  stamp=$(date -u +%Y%m%dT%H%M%SZ) || return 1
  name="dozor-$stamp.dump"
  partial=$(mktemp "$DIR/$name.partial.XXXXXX") || return 1
  # Link, never replace: a simultaneous run (including a safety copy) cannot overwrite an existing archive.
  if ! pg_dump --format=custom --compress=6 --dbname="$DB" --file="$partial" ||
     ! pg_restore --file=/dev/null "$partial" ||
     ! ln -T "$partial" "$DIR/$name"; then
    rm -f "$partial"
    return 1
  fi
  rm -f "$partial" || return 1
  echo "backup: $name ($(wc -c <"$DIR/$name") bytes)"
}

prune() {
  find "$DIR" -maxdepth 1 -type f -name 'dozor-*.dump' -mtime +"$1" -print -exec rm -f {} + | sed 's|^.*/|backup: removed |'
  find "$DIR" -maxdepth 1 -type f \( -name 'dozor-*.dump.partial' -o -name 'dozor-*.dump.partial.??????' \) -mmin +720 -exec rm -f {} +
}

restore() {
  file=$1
  target=$2
  case "$file$target" in
    *'
'*) echo "backup: invalid line break" >&2; exit 2 ;;
  esac
  if ! printf '%s' "$file" | grep -Eqx 'dozor-[0-9]{8}T[0-9]{6}Z\.dump'; then
    echo "backup: a file name from $DIR such as dozor-20261221T030000Z.dump" >&2
    exit 2
  fi
  if ! printf '%s' "$target" | grep -Eqx '[a-z][a-z0-9_]{0,40}'; then
    echo "backup: the database name is [a-z][a-z0-9_]{0,40}" >&2
    exit 2
  fi
  case "$target" in
    postgres | template0 | template1) echo "backup: protected database" >&2; exit 2 ;;
  esac
  if [ ! -f "$DIR/$file" ] || [ -L "$DIR/$file" ]; then
    echo "backup: $file is not in $DIR" >&2
    exit 1
  fi
  # --list reads only the table of contents. Decode every block before replacing a database.
  pg_restore --file=/dev/null "$DIR/$file"
  if [ "$target" = "$DB" ]; then
    # A connection or query failure must never be treated as an absent database.
    exists=$(psql -X -Atq -v ON_ERROR_STOP=1 -c "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = '$DB')") || exit 1
    case "$exists" in
      t)
        echo "backup: safety copy of $DB before the restore"
        backup_once || exit 1
        ;;
      f) ;;
      *) echo "backup: cannot determine whether $DB exists" >&2; exit 1 ;;
    esac
  fi
  echo "backup: restoring $file into $target"
  psql -X -q -v ON_ERROR_STOP=1 -v target="$target" <<'SQL'
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'target' AND pid <> pg_backend_pid();
SELECT format('DROP DATABASE IF EXISTS %I', :'target') \gexec
SELECT format('CREATE DATABASE %I TEMPLATE template0', :'target') \gexec
SQL
  psql -X -q -v ON_ERROR_STOP=1 -1 -d "$target" -v dbname="$target" -f /etc/dozor/postgres/database.sql
  psql -X -q -v ON_ERROR_STOP=1 -d "$target" -c 'SELECT timescaledb_pre_restore();' >/dev/null
  pg_restore --exit-on-error --dbname="$target" "$DIR/$file"
  psql -X -q -v ON_ERROR_STOP=1 -d "$target" -c 'SELECT timescaledb_post_restore();' >/dev/null
  psql -X -q -v ON_ERROR_STOP=1 -d "$target" -c 'ANALYZE;'
  echo "backup: restored $file into $target"
}

case "${1:-}" in
  loop)
    hours=${DOZOR_BACKUP_INTERVAL_HOURS:-24}
    keep=${DOZOR_BACKUP_KEEP_DAYS:-14}
    positive DOZOR_BACKUP_INTERVAL_HOURS "$hours"
    positive DOZOR_BACKUP_KEEP_DAYS "$keep"
    while true; do
      # A failed run is reported and tried again at the next interval; the loop itself never stops on it.
      if backup_once; then prune "$keep"; else echo "backup: FAILED (see the lines above)" >&2; fi
      sleep $((hours * 3600))
    done
    ;;
  once) backup_once ;;
  restore)
    if [ "$#" -ne 3 ]; then
      echo "usage: restore <file> <database>" >&2
      exit 2
    fi
    restore "$2" "$3"
    ;;
  *)
    echo "usage: loop | once | restore <file> <database>" >&2
    exit 2
    ;;
esac
