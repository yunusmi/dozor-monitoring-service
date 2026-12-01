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

There are no default privileges for `dozor_app` and `dozor_system`: every migration grants explicitly. PUBLIC has no CONNECT or TEMPORARY on `postgres`, `template1` and the product databases, no rights on schema `public`, and new functions of `dozor_owner` get no PUBLIC EXECUTE. When `roles.sql` runs (first start of a volume only) it forces for the three roles: attributes, password, validity, connection limit, role-level settings (not per-database ones) and revokes their role memberships; it does not touch rights they hold on objects. `timescaledb` and `citext` are created at provisioning (they need the superuser; migrations must not create them). The provisioning SQL is in `dev.compose.yml` (`configs`); it runs on the first start of an empty volume, and a change does not re-apply to an existing volume.

The Postgres healthcheck goes over TCP and is green only when the current state is complete: roles, extensions, ownership of database and schema, no default privileges and no TEMPORARY for the app and system roles, no PUBLIC CONNECT on `postgres` and `template1`, `max_connections` (the stand sets 200; the image's own tuning script would otherwise choose). A half-initialised volume and a volume made by an older version of this file stay unhealthy: reset it (the owner decides, `docker compose -p dozor-dev -f dev.compose.yml down -v` deletes the data) or ask for a repair script.

## RabbitMQ

User `dozor_admin` / `dev-only-rabbit` (administrator), default vhost `dozor`. The built-in `guest` does not exist. Management UI: http://127.0.0.1:15729.

## One set of resources per agent slot

```sh
sh infra/dev/db.sh create <slot>   # database dozor_<slot>; RabbitMQ vhost and user slot_<slot>, password dev-only-rabbit-<slot>
sh infra/dev/db.sh drop <slot>     # asks for the slot name twice on stdin, then drops all of it
```

`create` is all or nothing and removes only what that run created; it does not touch the three cluster roles, so other slots are not disturbed. `drop` reports what it really deleted, and fails if something could not be deleted. Reserved slot names: `admin app owner system default guest postgres template0 template1 test`. The RabbitMQ names use the prefix `slot_`, so a slot can never reach `dozor_admin` or the vhost `dozor`. The script refuses a docker endpoint that is not local. Connection: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/dozor_<slot>`, `amqp://slot_<slot>:dev-only-rabbit-<slot>@127.0.0.1:56729/slot_<slot>`. The database is created from `template0`, so nothing from the image's init scripts leaks into slots (the shipped `template1` carries `timescaledb`).
