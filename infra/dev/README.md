# Dev stand

`dev.compose.yml`, compose project `dozor-dev`: TimescaleDB on Postgres 16, Redis 7, RabbitMQ 4 (management), Mailpit. Everything binds to 127.0.0.1.

One stand serves the whole machine, all agent worktrees share it. **Start it from the main checkout only.** The compose file has no relative paths (SQL and scripts are embedded as inline `configs`), so another checkout would not recreate the containers, but only one place should own `up` and `down`. Every command names the project:

```sh
docker compose -p dozor-dev -f dev.compose.yml up -d --wait
docker compose -p dozor-dev -f dev.compose.yml down          # stops, volumes stay
```

PowerShell (Windows): the same `docker compose` lines work as they are; a port override is `$env:DOZOR_DEV_PG_PORT = '54330'` before the command. `db.sh` needs a POSIX shell: Git for Windows brings one, `& "C:\Program Files\Git\bin\sh.exe" infra/dev/db.sh create <slot>`.

| Service      | Default host port | Variable                    |
| ------------ | ----------------- | --------------------------- |
| Postgres     | 54329             | `DOZOR_DEV_PG_PORT`         |
| Redis        | 63799             | `DOZOR_DEV_REDIS_PORT`      |
| AMQP         | 56729             | `DOZOR_DEV_AMQP_PORT`       |
| RabbitMQ UI  | 15729             | `DOZOR_DEV_RABBITMQ_UI_PORT` |
| SMTP         | 10259             | `DOZOR_DEV_SMTP_PORT`       |
| Mailpit UI   | 18259             | `DOZOR_DEV_MAILPIT_UI_PORT` |

A changed port variable must be passed to every compose command. Redis has a password and `noeviction` (a full Redis refuses writes, it never drops keys); its `maxmemory` is a third of the container limit on purpose.

## Roles (DEVELOPMENT PASSWORDS ONLY, they live only here, in `dev.compose.yml` and in `.env.example`)

| Role           | Password             | Attributes                 | Rights                                                                                      |
| -------------- | -------------------- | -------------------------- | ------------------------------------------------------------------------------------------- |
| `postgres`     | `dev-only-superuser` | superuser                  | provisioning only, never used by the product                                                |
| `dozor_owner`  | `dev-only-owner`     | no superuser, no bypassrls | owns database, schema and all objects; runs migrations                                      |
| `dozor_app`    | `dev-only-app`       | no superuser, no bypassrls | CONNECT, USAGE on schema `public`, nothing else; table rights come from migrations (T-022)  |
| `dozor_system` | `dev-only-system`    | no superuser, BYPASSRLS    | the same; scheduler and outbox relay only, sees all organisations; migrations grant exactly what it needs |
| `dozor_operator` | `dev-only-operator` | no superuser, no bypassrls | admin API only (T-197, Q-98); CONNECT and USAGE come from migration 0004-24; no right on any table of a company, it reads them only through the aggregate functions of `dozor_stats` |
| `dozor_stats`  | none (NOLOGIN)       | no superuser, no bypassrls | owns the SECURITY DEFINER aggregates of migration 0004-25; SELECT of the columns they read through SELECT-only policies; nobody logs in as it |

The two operator roles and their one membership are provisioned by `pg_roles` of `dev.compose.yml` on the first start of a new volume (and in CI, which runs the same SQL). The one membership: `dozor_owner` may SET ROLE `dozor_stats` (INHERIT FALSE, ADMIN FALSE), which migration 0004-25 needs to give the functions to `dozor_stats`; the healthcheck allows exactly this membership and requires it. **A volume made before T-197** needs, once, from the main checkout: `sh infra/dev/db.sh roles` (creates both roles and the membership from `operator-roles.sql`, idempotent, cluster-wide, no slot; `db.sh create` refuses to run without them), then `docker compose -p dozor-dev -f dev.compose.yml up -d --force-recreate --wait postgres` so that the container gets the new healthcheck (until then the old one is unhealthy because of the membership).

There are no default privileges for `dozor_app` and `dozor_system`: every migration grants explicitly. PUBLIC has no CONNECT or TEMPORARY on `postgres`, `template1` and the product databases, no rights on schema `public`, and new functions of `dozor_owner` get no PUBLIC EXECUTE. When `roles.sql` runs (first start of a volume only) it forces for the five roles: attributes, password, validity, connection limit, role-level settings (not per-database ones) and revokes their role memberships except the one of `dozor_owner` in `dozor_stats`, which it grants again with its options; it does not touch rights they hold on objects. `timescaledb` and `citext` are created at provisioning (they need the superuser; migrations must not create them). The provisioning SQL is in `dev.compose.yml` (`configs`); it runs on the first start of an empty volume, and a change does not re-apply to an existing volume.

The Postgres healthcheck goes over TCP and is green only when the current state is complete: roles, extensions, ownership of database and schema, no default privileges and no TEMPORARY for the app and system roles, no PUBLIC CONNECT on `postgres` and `template1`, the two operator roles of T-197, no role memberships of the five roles in either direction except exactly `dozor_owner` in `dozor_stats` (SET only), the database-wide default privileges for functions of `dozor_owner` (the function entry: only the owner, no PUBLIC EXECUTE), `max_connections` (the stand sets 200; the image's own tuning script would otherwise choose). A half-initialised volume and a volume made by an older version of this file stay unhealthy: reset it (the owner decides, `docker compose -p dozor-dev -f dev.compose.yml down -v` deletes the data) or ask for a repair script.

**`docker compose down -v` deletes every slot.** `-v` removes the volumes, and all slot databases of all worktrees live in the one `pgdata` volume (with the RabbitMQ vhosts and users of the slots in `rabbitmqdata`): every agent's data goes at once, and the first start of the empty volume provisions only the default database `dozor`. Never run it on your own; the owner decides. Plain `down` and `stop` keep the data.

## Changing dev.compose.yml on a running stand

Compose decides whether to recreate a container from a hash of its service definition. The content of an inline `configs` entry (the SQL, `health.sh`, `health.sql`) is NOT part of that hash (checked with `docker compose config --hash` on Compose 2.30: two files that differ only in config content give the same hash). So `up -d` after editing only a config does **not** recreate the container, and a running container keeps the old files. To apply the change, recreate the service from the main checkout, volumes stay:

```sh
docker compose -p dozor-dev -f dev.compose.yml up -d --force-recreate --wait postgres
```

This briefly drops the connections of every worktree to that service. A change to anything else of the service (image, command, environment, ports, healthcheck) does recreate it on the next `up -d`. `pg_init`, `pg_roles` and `pg_database` run only on the first start of an empty volume, so a change there does not reach an existing volume at all; `database.sql` is also read by `db.sh create` inside the container, so the container needs the recreation to see a new version.

## RabbitMQ

User `dozor_admin` / `dev-only-rabbit` (administrator), default vhost `dozor`. The built-in `guest` does not exist. Management UI: http://127.0.0.1:15729.

## One set of resources per agent slot

```sh
sh infra/dev/db.sh create <slot>   # database dozor_<slot>; RabbitMQ vhost and user slot_<slot>, password dev-only-rabbit-<slot>
sh infra/dev/db.sh drop <slot>     # asks for the slot name twice on stdin, then drops all of it
sh infra/dev/db.sh roles           # the operator roles of T-197 (above), no slot; create refuses to run without them
```

`create` is all or nothing and removes only what that run created; it does not touch the three cluster roles, so other slots are not disturbed. `drop` reports what it really deleted, and fails if something could not be deleted. The slot format of `create` is `[a-z][a-z0-9_]{0,39}`, anything else is refused before any docker call; `drop` also accepts the legacy `[a-z0-9_]{1,40}` (and only the old reserved words are refused), so slots of older versions can still be removed. Reserved slot names (everything the stand uses itself): `admin app owner system default guest postgres template0 template1 test dozor rabbit rabbitmq redis mailpit root public`. `create` refuses a slot whose RabbitMQ vhost or user already exists (`add_vhost` would not fail on it) and never deletes what it did not make. `sh infra/dev/db.test.sh` tests this against a fake `docker` (nothing real is touched). The RabbitMQ names use the prefix `slot_`, so a slot can never reach `dozor_admin` or the vhost `dozor`. The script refuses a docker endpoint that is not local. Connection: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/dozor_<slot>`, `amqp://slot_<slot>:dev-only-rabbit-<slot>@127.0.0.1:56729/slot_<slot>`. The database is created from `template0`, so nothing from the image's init scripts leaks into slots (the shipped `template1` carries `timescaledb`).
