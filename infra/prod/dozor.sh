#!/bin/sh
# The one entry point of the server installation (README.md is the runbook). Runs docker compose with the project name and the
# environment file, so no command can forget them.
#   DOZOR_PROJECT   compose project name (default dozor)
#   DOZOR_ENV_FILE  environment file (default infra/prod/environment next to this script)
#
#   build                     build all images with the tag of the current commit; prints the DOZOR_VERSION to set
#   check                     the environment file: present, private, every secret set, passwords hex
#   up                        start or update everything (certs, migrations, apps); waits until healthy
#   down                      stop and remove the containers (volumes and data stay)
#   ps | logs [service...]    state and logs (logs -f --tail 200)
#   migrate [status|rollback] migration status, or undo ONE migration step (only when the release notes say so)
#   backup                    one backup now (the `backup` service also makes one every DOZOR_BACKUP_INTERVAL_HOURS)
#   restore <file> [database] restore a backup; into `dozor` it stops the apps first and asks for the database name
#   db-roles                  apply changed DOZOR_PG_*_PASSWORD values to the database roles
#   renew-certs               issue the server certificates again and restart postgres, redis, rabbitmq and the apps
#   smoke                     smoke check of the running installation (smoke.sh)
#   compose <args...>         any other docker compose command with the same project and file
set -eu
here=$(cd "$(dirname "$0")" && pwd)
project=${DOZOR_PROJECT:-dozor}
envfile=${DOZOR_ENV_FILE:-$here/environment}

dc() {
  docker compose -p "$project" -f "$here/compose.yml" --env-file "$envfile" "$@"
}

value() {
  # the value of one variable of the environment file (last assignment wins, quotes removed); never printed by the callers
  sed -n "s/^$1=//p" "$envfile" | tail -n 1 | sed "s/^'\(.*\)'$/\1/; s/^\"\(.*\)\"$/\1/"
}

check() {
  if [ ! -f "$envfile" ]; then
    echo "no environment file at $envfile: cp $here/environment.example $envfile and fill it in (README.md)" >&2
    exit 1
  fi
  mode=$(stat -c '%a' "$envfile" 2>/dev/null || echo unknown)
  case "$mode" in
    600 | 400) ;;
    unknown) ;;
    *) echo "warning: $envfile is readable by others (mode $mode): chmod 600 $envfile" >&2 ;;
  esac
  bad=0
  for name in DOZOR_PG_SUPERUSER_PASSWORD DOZOR_PG_OWNER_PASSWORD DOZOR_PG_APP_PASSWORD DOZOR_PG_SYSTEM_PASSWORD DOZOR_REDIS_PASSWORD \
    DOZOR_RABBITMQ_ADMIN_PASSWORD DOZOR_RABBITMQ_API_PASSWORD DOZOR_RABBITMQ_WORKER_PASSWORD; do
    if ! value "$name" | grep -Eqx '[0-9a-f]{32,128}'; then
      echo "$name: set it to 32..128 hex characters (openssl rand -hex 32)" >&2
      bad=1
    fi
  done
  for name in ENCRYPTION_KEY CLOUD_PROBE_DENY_CIDRS DOZOR_VERSION WORKER_NOTIFIER; do
    if [ -z "$(value "$name")" ]; then
      echo "$name: not set" >&2
      bad=1
    fi
  done
  [ "$bad" = 0 ] || exit 1
}

case "${1:-}" in
  build)
    repo=$(cd "$here/../.." && pwd)
    tag=$(git -C "$repo" rev-parse --short=12 HEAD)
    if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
      echo "the working tree has changes: commit or reset them, an image tag must name exactly one commit" >&2
      exit 1
    fi
    app_url=$( [ -f "$envfile" ] && value PUBLIC_APP_URL || true)
    site_url=$( [ -f "$envfile" ] && value PUBLIC_SITE_URL || true)
    for target in api worker status web admin site migrate; do
      docker build -f "$here/Dockerfile" --target "$target" --build-arg "PUBLIC_APP_URL=$app_url" --build-arg "PUBLIC_SITE_URL=$site_url" \
        -t "dozor/$target:$tag" "$repo"
    done
    echo "built dozor/*:$tag. Set DOZOR_VERSION=$tag in $envfile, then ./dozor.sh up"
    ;;
  check)
    check
    echo "environment file looks complete"
    ;;
  up)
    check
    dc up -d --wait --remove-orphans
    dc ps
    ;;
  down) dc down ;;
  ps) dc ps ;;
  logs)
    shift
    dc logs -f --tail 200 "$@"
    ;;
  migrate)
    check
    dc run --rm migrate "${2:-status}"
    ;;
  backup)
    check
    dc run --rm --no-deps backup once
    ;;
  restore)
    check
    file=${2:?usage: restore <file> [database]}
    target=${3:-dozor}
    if [ "$target" = dozor ]; then
      echo "This REPLACES the database dozor with $file. Everything written after that backup is lost."
      printf 'Type the database name (dozor) to continue: '
      read -r answer
      [ "$answer" = dozor ] || { echo "cancelled" >&2; exit 1; }
      dc stop worker api web status
    fi
    dc run --rm --no-deps backup restore "$file" "$target"
    if [ "$target" = dozor ]; then dc up -d --wait; fi
    ;;
  db-roles)
    check
    dc exec -u postgres postgres sh /etc/dozor/postgres/provision.sh roles-only
    echo "roles updated; restart the apps: ./dozor.sh compose restart api worker"
    ;;
  renew-certs)
    check
    # the CA stays; only the server certificates are made again
    dc run --rm --no-deps --entrypoint sh certs -c 'rm -f /certs/postgres/server.crt /certs/redis/server.crt /certs/rabbitmq/server.crt && sh /etc/dozor/certs/make-certs.sh'
    dc restart postgres redis rabbitmq
    dc restart api worker
    dc up -d --wait
    ;;
  smoke)
    shift
    sh "$here/smoke.sh" "$@"
    ;;
  compose)
    shift
    dc "$@"
    ;;
  *)
    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
