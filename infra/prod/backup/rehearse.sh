#!/bin/sh
# Only run by rehearse.mjs inside a new container. No host paths are writable.
set -eu
[ "$(id -u)" = 70 ]
[ "$PGDATA" = /tmp/rehearsal ]
[ ! -e "$PGDATA" ]
export PGUSER=postgres PGHOST=127.0.0.1 PGDATABASE=postgres
initdb -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null
pg_ctl -D "$PGDATA" -l /tmp/postgres.log -o "-c shared_preload_libraries=timescaledb -c timescaledb.telemetry_level=off -k /tmp" -w start >/dev/null
trap 'pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null' EXIT
sql() { psql -X -v ON_ERROR_STOP=1 -Atq "$@"; }
backup() { sh /etc/dozor/backup/backup.sh "$@"; }

sql <<'SQL'
CREATE ROLE dozor_owner;
CREATE ROLE dozor_app;
CREATE ROLE dozor_system;
CREATE ROLE dozor_operator;
CREATE ROLE dozor_stats;
CREATE DATABASE dozor TEMPLATE template0;
SQL
sql -1 -d dozor -v dbname=dozor -f /etc/dozor/postgres/database.sql
sql -d dozor >/dev/null <<'SQL'
SET ROLE dozor_owner;
CREATE TABLE probes (ts timestamptz NOT NULL, seq integer, result text);
SELECT create_hypertable('probes','ts');
INSERT INTO probes SELECT '2026-01-01 UTC'::timestamptz + n * interval '1 minute', n, md5(n::text) FROM generate_series(1, 2000) n;
GRANT SELECT ON probes TO dozor_app;
SQL

# Deterministic file names, including a safety copy in the same second as its input.
mkdir /tmp/tools
export PATH="/tmp/tools:$PATH"
printf '%s\n' '#!/bin/sh' 'echo "$STAMP"' >/tmp/tools/date
chmod +x /tmp/tools/date
export STAMP=20260101T010000Z
file=dozor-$STAMP.dump
backup once
[ "$(stat -c %a /backups/$file)" = 600 ]
sql -d dozor -c 'DELETE FROM probes WHERE seq = 1'
reject() {
  if backup restore "$@" >/dev/null 2>&1; then echo 'expected restore failure' >&2; exit 1; fi
}
reject "$file" dozor
[ "$(sql -d dozor -c 'SELECT count(*) FROM probes')" = 1999 ]
STAMP=20260101T020000Z

# Neither a failed query nor a missing or unexpected answer authorises DROP.
(
  mkdir /tmp/probe
  cat >/tmp/probe/psql <<'SH'
#!/bin/sh
case "$*" in
  *ON_ERROR_STOP=1*"SELECT EXISTS"*) echo call >>/tmp/probe/calls; echo "$ANSWER"; exit "$STATUS" ;;
  *) echo unexpected >>/tmp/probe/calls; exit 1 ;;
esac
SH
  chmod +x /tmp/probe/psql
  export PATH="/tmp/probe:$PATH"
  for mode in failed empty unexpected; do
    case "$mode" in
      failed) export ANSWER=f STATUS=1 ;;
      empty) export ANSWER='' STATUS=0 ;;
      unexpected) export ANSWER=unknown STATUS=0 ;;
    esac
    : >/tmp/probe/calls
    reject "$file" dozor
    [ "$(cat /tmp/probe/calls)" = call ]
    [ ! -e "/backups/dozor-$STAMP.dump" ]
  done
)
[ "$(sql -d dozor -c 'SELECT count(*) FROM probes')" = 1999 ]
bad=dozor-20260101T030000Z.dump
head -c 40000 "/backups/$file" >"/backups/$bad"
pg_restore --list "/backups/$bad" >/dev/null
reject "$bad" dozor
[ "$(sql -d dozor -c 'SELECT count(*) FROM probes')" = 1999 ]
reject "$file" template1
reject "$file" 'dozor
invalid'
reject "$file
invalid" dozor
verify() {
  [ "$(sql -d "$1" -c "SELECT count(*) FROM probes WHERE result=md5(seq::text)")" = "$2" ]
  [ "$(sql -d "$1" -c "SELECT count(*) FROM timescaledb_information.hypertables WHERE hypertable_name='probes'")" = 1 ]
  [ "$(sql -d "$1" -c "SELECT has_table_privilege('dozor_app','probes','SELECT') AND NOT has_table_privilege('dozor_app','probes','INSERT')")" = t ]
}
backup restore "$file" dozor_check
verify dozor_check 2000
verify dozor 1999
backup restore "$file" dozor
verify dozor 2000
backup restore "dozor-$STAMP.dump" dozor_safety
verify dozor_safety 1999

# A failed scheduled dump must never be published or cause retention cleanup.
STAMP=20260101T040000Z
printf '%s\n' '#!/bin/sh' 'exit 1' >/tmp/tools/pg_dump
printf '%s\n' '#!/bin/sh' 'exit 2' >/tmp/tools/sleep
chmod +x /tmp/tools/pg_dump /tmp/tools/sleep
touch -t 202001010100 "/backups/$file"
if backup loop >/tmp/loop.log 2>&1; then exit 1; fi
grep -q 'backup: FAILED' /tmp/loop.log
[ -f "/backups/$file" ] && [ ! -f "/backups/dozor-$STAMP.dump" ] || exit 1
[ -z "$(find /backups -name '*.partial*')" ]
echo 'OK: restore, ACL, hypertable, safety copy, collision, corrupt file and failed schedule'
