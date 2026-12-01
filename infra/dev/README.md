# Dev stand

`dev.compose.yml` (project `dozor-dev`): TimescaleDB on Postgres 16, Redis 7, Mailpit. All ports bind to 127.0.0.1 and can be overridden.

```sh
docker compose -f dev.compose.yml up -d --wait
docker compose -p dozor-dev -f dev.compose.yml down        # stop, volumes stay
```

| Service  | Default host port | Variable                                    |
| -------- | ----------------- | ------------------------------------------- |
| Postgres | 54329             | `DOZOR_DEV_PG_PORT`                         |
| Redis    | 63799             | `DOZOR_DEV_REDIS_PORT`                      |
| SMTP     | 10259             | `DOZOR_DEV_SMTP_PORT`                       |
| Mailpit UI | 18259           | `DOZOR_DEV_MAILPIT_UI_PORT`                 |

Redis runs with a password and `maxmemory-policy noeviction` (BullMQ). A changed port variable must be passed to every compose command.

## Roles (DEVELOPMENT PASSWORDS ONLY, they live only here and in `.env.example`)

| Role           | Password          | Attributes                  | Rights                                                                                                   |
| -------------- | ----------------- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `postgres`     | `dev-only-superuser` | superuser                | provisioning only, never used by the product                                                             |
| `dozor_owner`  | `dev-only-owner`  | no superuser, no bypassrls  | owns database, schema and every object; runs migrations                                                  |
| `dozor_app`    | `dev-only-app`    | no superuser, no bypassrls  | DML on tables, USAGE/SELECT/UPDATE on sequences, EXECUTE on functions; RLS always applies; no DDL        |
| `dozor_system` | `dev-only-system` | no superuser, BYPASSRLS     | same DML rights, sees all organisations: only for scheduler and outbox relay; no DDL                      |

Rights on objects arrive through `ALTER DEFAULT PRIVILEGES FOR ROLE dozor_owner`, so migrations run as `dozor_owner` need no per-table GRANT. `dozor_app` never owns tables, so RLS policies always apply to it (verified on the stand). Extensions `timescaledb` and `citext` are created at provisioning (they need the superuser, migrations must not create them).

## One database per agent slot

```sh
sh infra/dev/db.sh create <slot>   # creates dozor_<slot> with the same roles, extensions and default privileges
sh infra/dev/db.sh drop <slot>     # drops dozor_<slot> (roles stay)
```

Connection: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/dozor_<slot>`. The default database `dozor` is created on first start of an empty volume; a changed init script does not re-run on an existing volume (reset only with the owner's agreement).
