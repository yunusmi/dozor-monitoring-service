#!/bin/sh
# The one entry point of the server installation (README.md is the runbook). Runs docker compose with the project name and the
# environment file, so no command can forget them.
#   DOZOR_PROJECT   compose project name (default dozor)
#   DOZOR_ENV_FILE  environment file (default infra/prod/environment next to this script)
#   DOZOR_COMPOSE_OVERRIDE (in the environment file) one more compose file on top of compose.yml, a path inside this directory,
#                   e.g. shared/compose.shared.yml (the shared server of server-infra, README.md); empty: compose.yml alone
#
#   build                     build all images with the tag of the current commit; prints the DOZOR_VERSION to set
#                             (local names dozor/<target>: DOZOR_IMAGE_PREFIX stays empty). In this build mode no command ever
#                             pulls a Dozor image (dozor/<target> would be a Docker Hub name): a missing one is an error naming
#                             ./dozor.sh build; the third-party images, pinned by digest, are still pulled when missing
#   pull                      pull the images of CI (DOZOR_IMAGE_PREFIX, e.g. ghcr.io/<owner>/dozor-) of DOZOR_VERSION; needs
#                             `docker login ghcr.io` once (README.md, "Образы из CI")
#   check                     the environment file: present, private, every secret set, passwords hex, image prefix; with
#                             DOZOR_COMPOSE_OVERRIDE also that the override is a file here and merges with compose.yml
#   up                        start or update everything (certs, migrations, apps); waits until healthy
#   down                      stop and remove the containers (volumes and data stay)
#   ps | logs [service...]    state and logs (logs -f --tail 200)
#   migrate [status|rollback] migration status, or undo ONE migration step with the CURRENT (new) image: stops worker and api
#                             first; then set the previous DOZOR_VERSION and `up` (README.md, "Откат")
#   backup                    one backup now (the `backup` service also makes one every DOZOR_BACKUP_INTERVAL_HOURS)
#   restore <file> [database] restore a backup; into `dozor` it asks for the database name, stops the apps and the backup loop,
#                             takes a safety backup of the current database, restores, starts everything again
#   db-roles                  apply changed DOZOR_PG_*_PASSWORD values (the superuser's too): recreates postgres, updates the
#                             roles, then `up`
#   renew-certs               issue the server certificates again and restart postgres, redis, rabbitmq and the apps
#   rotate-key [--dry-run] [--batch <n>] [--org <uuid>]...
#                             step 3 of an ENCRYPTION_KEY rotation (README.md, section 9): encrypt every stored secret again under
#                             the active key; prints the rows per key id; exit 0 nothing left, 3 rows left (run again), 1 failed
#   rotate-key count          read only, as the superuser: every encrypted value and MAC per key id, also of accounts without a company
#   smoke                     smoke check of the running installation (smoke.sh)
#   compose <args...>         any other docker compose command with the same project, files and pull policy
set -eu
here=$(cd "$(dirname "$0")" && pwd)
project=${DOZOR_PROJECT:-dozor}
envfile=${DOZOR_ENV_FILE:-$here/environment}

dc() {
  # an invalid DOZOR_COMPOSE_OVERRIDE stops every command: never run without the override the file asks for
  extra=$(override) || exit 1
  # files: compose.yml, the override of DOZOR_COMPOSE_OVERRIDE, last the pull policy of build mode (see pull_never below)
  set -- --env-file "$envfile" "$@"
  [ -z "$pullnever" ] || set -- -f "$pullnever" "$@"
  [ -z "$extra" ] || set -- -f "$extra" "$@"
  docker compose -p "$project" -f "$here/compose.yml" "$@"
}

value() {
  # the value of one variable of the environment file (last assignment wins, quotes removed); never printed by the callers.
  # `export NAME=value` counts too: docker compose reads that form of the line, so this script must not miss it.
  sed -n "s/^\(export[[:space:]][[:space:]]*\)\{0,1\}$1=//p" "$envfile" | tail -n 1 | sed "s/^'\(.*\)'$/\1/; s/^\"\(.*\)\"$/\1/"
}

# The absolute path of the override file of DOZOR_COMPOSE_OVERRIDE, or nothing when it is empty (or there is no environment file).
# Only a regular file inside this directory: a relative path of plain names (no leading /, no segment starting with a dot, so no ..),
# ending in .yml or .yaml, not compose.yml itself, and no symbolic link on the way out of the directory.
override() {
  [ -f "$envfile" ] || return 0
  rel=$(value DOZOR_COMPOSE_OVERRIDE)
  [ -n "$rel" ] || return 0
  if ! printf '%s\n' "$rel" | grep -Eqx '([A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml' || [ "$rel" = compose.yml ]; then
    echo "DOZOR_COMPOSE_OVERRIDE: a compose file inside $here, given relative to it, e.g. shared/compose.shared.yml" >&2
    return 1
  fi
  file="$here/$rel"
  if [ ! -f "$file" ] || [ -L "$file" ]; then
    echo "DOZOR_COMPOSE_OVERRIDE: no regular file $file" >&2
    return 1
  fi
  base=$(cd "$here" && pwd -P)
  dir=$(cd "$(dirname "$file")" && pwd -P)
  case "$dir/" in
    "$base"/*) ;;
    *)
      echo "DOZOR_COMPOSE_OVERRIDE: $rel leads out of $here" >&2
      return 1
      ;;
  esac
  printf '%s\n' "$dir/$(basename "$file")"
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
  for name in DOZOR_PG_SUPERUSER_PASSWORD DOZOR_PG_OWNER_PASSWORD DOZOR_PG_APP_PASSWORD DOZOR_PG_SYSTEM_PASSWORD DOZOR_PG_OPERATOR_PASSWORD \
    DOZOR_REDIS_PASSWORD \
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
  if ! valid_prefix "$(value DOZOR_IMAGE_PREFIX)"; then
    echo "DOZOR_IMAGE_PREFIX: empty (local images of ./dozor.sh build) or a registry and a path ending in / or -, lowercase," \
      "e.g. ghcr.io/<owner>/dozor-" >&2
    bad=1
  fi
  if ! extra=$(override); then
    bad=1
  elif [ -n "$extra" ] && [ "$bad" = 0 ] && ! dc config --quiet; then
    # the files must merge, and the variables the override requires must be set (compose names the missing one)
    echo "DOZOR_COMPOSE_OVERRIDE: compose.yml with $extra does not make a valid configuration (message above)" >&2
    bad=1
  fi
  [ "$bad" = 0 ] || exit 1
}

# The prefix of the Dozor images: empty or dozor/ = the local names of `build`; otherwise an explicit registry host (with a dot,
# or localhost) and a lowercase path that ends in / or -, so an image name never falls back to Docker Hub by accident.
valid_prefix() {
  case "$1" in
    '' | dozor/) return 0 ;;
  esac
  printf '%s\n' "$1" | grep -Eqx '(localhost|([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?)(:[0-9]{1,5})?/([a-z0-9]+([._-][a-z0-9]+)*/)*([a-z0-9]+([._-][a-z0-9]+)*-)?'
}

# a registry prefix is set: the images come from CI, not from this server
registry_prefix() {
  prefix=$( [ -f "$envfile" ] && value DOZOR_IMAGE_PREFIX || true)
  case "$prefix" in
    '' | dozor/) return 1 ;;
    *) return 0 ;;
  esac
}

# Compose reads a variable of the shell before the environment file: the prefix (so the mode) is the one of the file for this script
# and for compose alike, also when the shell has another DOZOR_IMAGE_PREFIX.
if [ -f "$envfile" ]; then
  DOZOR_IMAGE_PREFIX=$(value DOZOR_IMAGE_PREFIX)
  export DOZOR_IMAGE_PREFIX
fi

# The API and panel are built for the same region set. Keep custom builds of the same commit side by side.
regions=$( [ -f "$envfile" ] && value DOZOR_REGIONS || true)
regions=${regions:-ru}
region_suffix() {
  case "$regions" in
    ru) ;;
    eu) printf '%s' '-eu' ;;
    ru,eu) printf '%s' '-ru-eu' ;;
    eu,ru) printf '%s' '-eu-ru' ;;
    *) echo "DOZOR_REGIONS: expected ru, eu, ru,eu or eu,ru" >&2; return 1 ;;
  esac
}

check_regions() {
  suffix=$(region_suffix) || exit 1
  if registry_prefix; then
    if [ -n "$suffix" ]; then
      echo "CI images use DOZOR_REGIONS=ru. Empty DOZOR_IMAGE_PREFIX and run ./dozor.sh build from a checkout for other regions." >&2
      exit 1
    fi
    return 0
  fi
  version=${DOZOR_VERSION:-$(value DOZOR_VERSION)}
  case "$version" in
    *-ru-eu) built_for=-ru-eu ;;
    *-eu-ru) built_for=-eu-ru ;;
    *-eu) built_for=-eu ;;
    *) built_for= ;;
  esac
  if [ "$built_for" != "$suffix" ]; then
    echo "DOZOR_VERSION does not match DOZOR_REGIONS. Run ./dozor.sh build and set the tag it prints." >&2
    exit 1
  fi
}

# Build mode (DOZOR_IMAGE_PREFIX empty or dozor/): the Dozor images exist only where `build` made them. Their names dozor/<target>
# are Docker Hub names, and the tag is a public commit, so whoever holds the namespace dozor there could serve a missing one. Every
# compose call (up, run, create, the one-shot migrate, the dependencies of `run`, also `./dozor.sh compose ...`) therefore gets one
# more file last: pull_policy never for the seven Dozor services; `compose pull` skips them. The third-party images keep the default
# policy (pulled when missing): they are pinned by digest, which `images` checks before the commands that start containers.
# Registry mode: no such file; the Dozor images come from the registry of the prefix (`pull`, or `up` when one is missing).
pullnever=
if ! registry_prefix; then
  pullnever=$(mktemp "${TMPDIR:-/tmp}/dozor-pull-never.XXXXXX")
  trap 'rm -f "$pullnever"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' HUP TERM
  printf '%s\n' '# written by dozor.sh for one command (build mode): a Dozor image is never pulled' 'services:' >"$pullnever"
  for service in migrate api worker web status admin site; do
    printf '  %s:\n    pull_policy: never\n' "$service" >>"$pullnever"
  done
fi

# Before a command that starts containers: in build mode every Dozor image of the configuration (enabled profiles) is on this
# server, with a message naming `build` instead of the bare "No such image" of compose; in both modes every other image is pinned
# by digest, so pulling a missing one can never fetch something else.
images() {
  check_regions
  list=$(dc config --images) || exit 1
  bad=0
  for image in $list; do
    case "$image" in
      dozor/* | docker.io/dozor/*)
        if [ -z "$pullnever" ]; then
          echo "$image: a local name of ./dozor.sh build, but DOZOR_IMAGE_PREFIX is a registry; it would be pulled from Docker Hub" >&2
          bad=1
        elif ! docker image inspect "$image" >/dev/null 2>&1; then
          echo "$image: not on this server. With an empty DOZOR_IMAGE_PREFIX the Dozor images are built here and never pulled:" \
            "./dozor.sh build, then DOZOR_VERSION=<the tag it prints> in $envfile (or the images of CI: README.md, \"Образы из CI\")" >&2
          bad=1
        fi
        ;;
      "${DOZOR_IMAGE_PREFIX:-dozor/}"*) ;;
      *@sha256:*) ;;
      *)
        echo "$image: not pinned by digest (name@sha256:...); this script pulls no image by tag alone" >&2
        bad=1
        ;;
    esac
  done
  [ "$bad" = 0 ] || exit 1
}

case "${1:-}" in
  build)
    if registry_prefix; then
      echo "DOZOR_IMAGE_PREFIX is set in $envfile: this installation runs the images of CI (./dozor.sh pull)." \
        "To build on this server instead, empty DOZOR_IMAGE_PREFIX (local names dozor/<target>)" >&2
      exit 1
    fi
    repo=$(cd "$here/../.." && pwd)
    tag=$(git -C "$repo" rev-parse --short=12 HEAD)
    if [ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]; then
      echo "the working tree has changes: commit or reset them, an image tag must name exactly one commit" >&2
      exit 1
    fi
    suffix=$(region_suffix) || exit 1
    tag="$tag$suffix"
    app_url=$( [ -f "$envfile" ] && value PUBLIC_APP_URL || true)
    site_url=$( [ -f "$envfile" ] && value PUBLIC_SITE_URL || true)
    for target in api worker status web admin site migrate; do
      docker build -f "$here/Dockerfile" --target "$target" --build-arg "PUBLIC_APP_URL=$app_url" --build-arg "PUBLIC_SITE_URL=$site_url" \
        --build-arg "DOZOR_REGIONS=$regions" -t "dozor/$target:$tag" "$repo"
    done
    echo "built dozor/*:$tag. Set DOZOR_VERSION=$tag in $envfile, then ./dozor.sh up"
    ;;
  pull)
    check
    check_regions
    if ! registry_prefix; then
      echo "DOZOR_IMAGE_PREFIX is empty: the images dozor/<target> are built on this server (./dozor.sh build), not pulled." \
        "For the images of CI set DOZOR_IMAGE_PREFIX=ghcr.io/<owner>/dozor- (README.md, \"Образы из CI\")" >&2
      exit 1
    fi
    # only the Dozor images of the enabled profiles (COMPOSE_PROFILES); third-party images are pinned by digest in compose.yml
    all=$(dc config --services)
    services=$(printf '%s\n' "$all" | grep -Ex 'migrate|api|worker|web|status|admin|site' | tr '\n' ' ' || true)
    if [ -z "$services" ]; then
      echo "no Dozor service in the compose configuration" >&2
      exit 1
    fi
    # shellcheck disable=SC2086 # one word per service
    if ! dc pull $services; then
      echo "pull failed. Logged in? docker login ghcr.io --username <GitHub user> with a token with read:packages" \
        "(README.md, \"Образы из CI\"). Does the tag DOZOR_VERSION exist (Actions run \"Release images\")?" >&2
      exit 1
    fi
    echo "pulled ${prefix}<target>:$(value DOZOR_VERSION) for: $services. Next: ./dozor.sh backup, then ./dozor.sh up"
    ;;
  check)
    check
    check_regions
    echo "environment file looks complete"
    ;;
  up)
    check
    images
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
    images
    if [ "${2:-status}" = rollback ]; then
      # The schema goes back one step under the image that knows the migration (still the new DOZOR_VERSION); the apps of the new
      # version must not run on the older schema, so they stop first. Next: the previous DOZOR_VERSION, then `up`.
      dc stop worker api
      dc run --rm migrate rollback
      dc run --rm migrate status
      echo "one step undone; repeat for each migration of the release, then set the previous DOZOR_VERSION and ./dozor.sh up"
    else
      dc run --rm migrate "${2:-status}"
    fi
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
      images # before anything stops: the end is `up`
      echo "This REPLACES the database dozor with $file. Everything written after that backup is lost."
      printf 'Type the database name (dozor) to continue: '
      read -r answer
      [ "$answer" = dozor ] || { echo "cancelled" >&2; exit 1; }
      # the backup loop too: its next pg_dump must not run against the half-restored database (`up` starts it again)
      dc stop worker api web status backup
    fi
    # into `dozor`, backup.sh first writes a safety copy of the current database (a usual dozor-<time>.dump)
    dc run --rm --no-deps backup restore "$file" "$target"
    if [ "$target" = dozor ]; then dc up -d --wait; fi
    ;;
  db-roles)
    check
    images
    # The postgres container reads the passwords from its environment: recreate it with the new values first (the data volume
    # stays). Until provision.sh has run, a changed superuser password fails the healthcheck; the apps reconnect afterwards.
    dc up -d --no-deps postgres
    tries=0
    until dc exec -T -u postgres postgres pg_isready -q >/dev/null 2>&1; do
      tries=$((tries + 1))
      [ "$tries" -lt 60 ] || { echo "postgres does not accept connections: ./dozor.sh logs postgres" >&2; exit 1; }
      sleep 2
    done
    dc exec -T -u postgres postgres sh /etc/dozor/postgres/provision.sh roles-only
    echo "roles updated; recreating the services that use them"
    dc up -d --wait --remove-orphans
    dc ps
    ;;
  renew-certs)
    check
    images
    # the CA stays; only the server certificates are made again
    dc run --rm --no-deps --entrypoint sh certs -c 'rm -f /certs/postgres/server.crt /certs/redis/server.crt /certs/rabbitmq/server.crt && sh /etc/dozor/certs/make-certs.sh'
    dc restart postgres redis rabbitmq
    dc restart api worker
    dc up -d --wait
    ;;
  rotate-key)
    check
    shift
    if [ "${1:-}" = count ]; then
      # Read only. Key ids are not secret (every envelope and MAC names its key in clear); no value leaves the database. The
      # superuser sees every row, also the accounts that belong to no company, which no role of the application may list.
      # Envelope v1: byte 0 version, byte 1 length of the key id, then the key id. MACs: v1.<key id>.<mac>.
      # The session starts read only (default_transaction_read_only): a write in this text fails instead of running as the superuser.
      dc exec -T -e PGOPTIONS='-c default_transaction_read_only=on' -u postgres postgres \
        psql -X -q -d dozor -v ON_ERROR_STOP=1 -P pager=off <<'SQL'
SELECT col AS "column", key_id AS "key", count(*) AS "rows" FROM (
  SELECT 'secret_values.value_enc' AS col, encode(substring(value_enc FROM 3 FOR get_byte(value_enc, 1)), 'escape') AS key_id
    FROM public.secret_values
  UNION ALL
  SELECT 'checks.heartbeat_token_enc', encode(substring(heartbeat_token_enc FROM 3 FOR get_byte(heartbeat_token_enc, 1)), 'escape')
    FROM public.checks WHERE heartbeat_token_enc IS NOT NULL
  UNION ALL
  SELECT 'user_credentials.totp_secret_enc', encode(substring(totp_secret_enc FROM 3 FOR get_byte(totp_secret_enc, 1)), 'escape')
    FROM public.user_credentials WHERE totp_secret_enc IS NOT NULL
  UNION ALL
  SELECT 'outbox.invite_email.token ' || CASE WHEN status = 'pending' THEN 'pending' ELSE 'final' END,
         encode(substring(decode(payload->>'token', 'base64') FROM 3 FOR get_byte(decode(payload->>'token', 'base64'), 1)), 'escape')
    FROM public.outbox WHERE kind = 'invite_email'
  UNION ALL
  SELECT 'backup_codes.code_hash unused', split_part(code_hash, '.', 2)
    FROM public.backup_codes WHERE used_at IS NULL AND code_hash LIKE 'v1.%'
  UNION ALL
  SELECT 'email_codes.code_mac open', split_part(code_mac, '.', 2)
    FROM public.email_codes WHERE consumed_at IS NULL AND expires_at > now()
) AS keyed
GROUP BY 1, 2
ORDER BY 1, 2;
SQL
    else
      images
      # The worker image of DOZOR_VERSION with the worker's environment: DATABASE_URL (dozor_app, the scope of each company and
      # account), DATABASE_SYSTEM_URL (dozor_system, the list of companies only) and ENCRYPTION_KEY. Ctrl+C stops it; a page
      # in flight rolls back, what committed stays, and a second run goes on from there.
      dc run --rm --no-deps worker node dist/rekey.cjs "$@"
    fi
    ;;
  smoke)
    shift
    result=0
    # where web is published, from the environment file (no secrets)
    bind=$( [ -f "$envfile" ] && value DOZOR_BIND || true)
    port=$( [ -f "$envfile" ] && value DOZOR_WEB_PORT || true)
    DOZOR_BIND=${bind:-127.0.0.1} DOZOR_WEB_PORT=${port:-8080} sh "$here/smoke.sh" "$@" || result=1
    if [ -z "${2:-}" ]; then
      # the status app has no port on the host: its own 404 page, asked from the web container over the front network
      if dc exec -T web node -e "fetch('http://status:4321/').then((r) => process.exit(r.status === 404 ? 0 : 1), () => process.exit(1))"; then
        echo "ok    status app / inside the network (404)"
      else
        echo "FAIL  status app / inside the network (expected its 404 page)"
        result=1
      fi
    fi
    exit "$result"
    ;;
  compose)
    shift
    # CLI pull flags take precedence over the per-service policy. Keep it even for the compose pass-through.
    if ! valid_prefix "${DOZOR_IMAGE_PREFIX:-}"; then
      echo "invalid DOZOR_IMAGE_PREFIX: see ./dozor.sh check" >&2
      exit 1
    fi
    if [ -n "$pullnever" ]; then
      for arg do
        case "$arg" in
          --) break ;;
          --pull | --pull=* | --policy | --policy=*)
            echo "build mode: compose pull policy cannot be overridden; use ./dozor.sh build" >&2
            exit 1
            ;;
        esac
      done
    fi
    dc "$@"
    ;;
  *)
    sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
