#!/bin/sh
# Tests of db.sh with a fake docker (no container is touched): sh infra/dev/db.test.sh
# The fake `docker` is first on PATH, appends every call to $LOG and fails where FAKE_FAIL says so.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/bin/sh
echo "$*" >> "$LOG"
case "$*" in
  "context inspect"*) echo "npipe:////./pipe/fake" ;;
  inspect*) echo "dozor-dev" ;;
  *"FROM pg_roles"*) echo 3 ;;
  *"list_vhosts"*) echo "${FAKE_VHOSTS:-dozor}" | tr ',' '\n' ;;
  *"list_users"*) printf 'dozor_admin\t[administrator]\n'; echo "${FAKE_USERS:-}" | tr ',' '\n' ;;
  *"CREATE DATABASE"*) [ "${FAKE_FAIL:-}" != create_db ] ;;
  *"database.sql"*) [ "${FAKE_FAIL:-}" != database_sql ] ;;
  *"add_vhost"*) [ "${FAKE_FAIL:-}" != add_vhost ] ;;
  *"add_user"*) [ "${FAKE_FAIL:-}" != add_user ] ;;
  *"set_permissions"*) [ "${FAKE_FAIL:-}" != set_permissions ] ;;
  *) exit 0 ;;
esac
STUB
chmod +x "$work/bin/docker"

LOG="$work/log"
export LOG
PATH="$work/bin:$PATH"
export PATH
unset DOCKER_HOST FAKE_FAIL FAKE_VHOSTS FAKE_USERS || true

fails=0
# run <name> <stdin> <env assignments...> -- <db.sh args...>: leaves the exit code in $rc and the calls in $LOG
run() {
  : > "$LOG"
  stdin="$1"
  shift
  envs=""
  while [ "$1" != "--" ]; do envs="$envs $1"; shift; done
  shift
  rc=0
  printf '%s' "$stdin" | env $envs sh "$here/db.sh" "$@" > "$work/out" 2>&1 || rc=$?
}
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; sed 's/^/     | /' "$work/out"; sed 's/^/     > /' "$LOG"; fails=$((fails + 1)); }
expect_rc() { if [ "$rc" = "$2" ]; then ok "$1"; else bad "$1 (exit $rc, wanted $2)"; fi; }
expect_has() { if grep -q -- "$2" "$LOG"; then ok "$1"; else bad "$1 (no call matching: $2)"; fi; }
expect_not() { if grep -q -- "$2" "$LOG"; then bad "$1 (unexpected call matching: $2)"; else ok "$1"; fi; }

# Refused before any docker call.
for s in admin postgres Admin 'a b' 'a-b' '' abcdefghijklmnopqrstuvwxyz0123456789abcde; do
  for c in create drop; do
    run '' -- "$c" "$s"
    expect_rc "$c '$s' is refused" 2
    expect_not "$c '$s' made no docker call" '.'
  done
done

# Names that only create refuses (strict format, new reserved words).
for s in dozor redis 1abc _x; do
  run '' -- create "$s"
  expect_rc "create '$s' is refused" 2
  expect_not "create '$s' made no docker call" '.'
done

run '' -- create
expect_rc 'create without a slot is refused' 2

# Happy path.
run '' -- create s1
expect_rc 'create s1 succeeds' 0
expect_has 'create s1 makes the database' 'CREATE DATABASE "dozor_s1"'
expect_has 'create s1 adds the vhost' 'add_vhost slot_s1'
expect_has 'create s1 adds the user' 'add_user slot_s1'
expect_not 'a successful create deletes nothing' 'delete_\|DROP DATABASE'

# A failure undoes exactly what this run made.
run '' FAKE_FAIL=add_user -- create s2
expect_rc 'create s2 fails at add_user' 1
expect_has 'it removes the vhost it made' 'delete_vhost slot_s2'
expect_has 'it drops the database it made' 'DROP DATABASE IF EXISTS "dozor_s2"'
expect_not 'it does not delete a user it did not make' 'delete_user'

run '' FAKE_FAIL=add_vhost -- create s3
expect_rc 'create s3 fails at add_vhost' 1
expect_has 'it drops the database it made' 'DROP DATABASE IF EXISTS "dozor_s3"'
expect_not 'it deletes neither vhost nor user' 'delete_'

run '' FAKE_FAIL=set_permissions -- create s4
expect_rc 'create s4 fails at set_permissions' 1
expect_has 'it removes user and vhost it made' 'delete_user slot_s4'
expect_has 'it removes the vhost' 'delete_vhost slot_s4'

run '' FAKE_FAIL=create_db -- create s5
expect_rc 'create s5 fails at CREATE DATABASE (it exists)' 1
expect_not 'it removes nothing of the existing slot' 'delete_\|DROP DATABASE'

run '' FAKE_FAIL=database_sql -- create s6
expect_rc 'create s6 fails in database.sql' 1
expect_has 'it drops the database it made' 'DROP DATABASE IF EXISTS "dozor_s6"'
expect_not 'it touched no RabbitMQ' 'add_vhost\|delete_'

# Leftovers of another run: refused, never deleted.
run '' FAKE_VHOSTS=dozor,slot_s7 -- create s7
expect_rc 'create s7 refused: the vhost exists' 1
expect_not 'it created and deleted nothing' 'add_\|delete_\|DROP DATABASE\|CREATE DATABASE'

run '' FAKE_USERS=slot_s8 -- create s8
expect_rc 'create s8 refused: the user exists' 1
expect_not 'it created and deleted nothing' 'add_\|delete_\|DROP DATABASE\|CREATE DATABASE'

# drop needs the name twice.
run 'wrong
s9
' -- drop s9
expect_rc 'drop with a wrong confirmation fails' 1
expect_not 'it dropped nothing' 'DROP DATABASE\|delete_'

run 's9
s9
' -- drop s9
expect_rc 'drop s9 confirmed twice succeeds' 0
expect_has 'it drops the slot database' 'DROP DATABASE IF EXISTS "dozor_s9"'
expect_has 'it deletes the slot vhost' 'delete_vhost slot_s9'
expect_has 'it deletes the slot user' 'delete_user slot_s9'
expect_not 'it never names the administrator' 'dozor_admin'

# Legacy names of the old script: drop still reaches them.
for s in 1abc _x redis; do
  run "$s
$s
" -- drop "$s"
  expect_rc "drop legacy '$s' succeeds" 0
  expect_has "drop legacy '$s' drops the database" "DROP DATABASE IF EXISTS \"dozor_$s\""
  expect_has "drop legacy '$s' deletes the vhost" "delete_vhost slot_$s"
done

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
