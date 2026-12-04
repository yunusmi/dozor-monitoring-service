# Services module (T-032)

Environments, services, their addresses per environment, dependencies, the dependency graph and the overview of the web A1. Checks
are T-166 (`modules/checks`), the web wiring T-167.

## API (API.md style)

```
GET    /environments                         → Environment[]                      view (company: limited members refused)
POST   /environments {name, key, oncall_enabled?} → 201 Environment               environments.create (admin)
PATCH  /environments/{id} {name?, oncall_enabled?} → Environment                  environments.edit (admin)        TODO-contracts
POST   /environments/{id}/copy[?dry_run=true] {name, key, rewrite:{from,to}, copy:{checks,rules,secrets,oncall}}
       → 201 Environment | dry_run: 200 {items[{service_id, service_name, from_url, to_url, matched}]}   environments.copy (admin)
GET    /services?env=&type=&cursor=&limit=   → {items: Service[], next_cursor}    services.view (objects)
POST   /services {name, type, owner_team?, managed_by?, envs?[{env_id, base_url, enabled}]} → 201 Service   services.manage
GET    /services/{id}                        → Service                            services.view (objects)
PATCH  /services/{id} {name?, owner_team?, managed_by?} → Service                 services.manage
DELETE /services/{id}                        → 204                                services.manage
PUT    /services/{id}/envs/{env} {base_url, enabled} → ServiceEnv                 services.manage
PUT    /services/{id}/deps [{depends_on_id, confirmed?}] → ServiceDep[]           services.manage
PATCH  /services/{id}/deps/{to} {confirmed}  → ServiceDep                         services.manage                  TODO-contracts
GET    /services/graph?env=                  → {nodes[{id,name,type}], edges[{from,to,source,confirmed}]}   view (company)
GET    /overview?env=                        → {as_of, env_id, services[{id,name,type,state,uptime,p95_ms,env_ids}],
                                                open_incidents[], kpis{services_total,services_ok,services_failing,open_incidents,uptime}}
                                                                                  services.view (objects)          TODO-contracts
```

Services routes also take an API token with `services:write` (Terraform, CI). Descriptors marked TODO-contracts live in
`descriptors.ts` until they move to `@dozor/contracts`.

Errors: `validation_failed` (unknown or repeated environment or dependency, an address that is not https for the cloud, a name or key
against the rules of core, field named), `conflict` (taken name or key, `prod`/`production` twice), `dependency_cycle` (409),
`limit_reached` (100 environments), `not_found` (also for a service or environment the caller may not see), `env_scope_denied`.

## Rules

- **Seeing (Q-51).** Handlers of `services.view` routes read the environments of the company in the request and call `viewScope`
  (member) or `tokenViewScope` (token). A list is filtered by the services that have a row of `service_envs` in a visible environment
  (the asked `env` narrows it); every service shows only the addresses of the visible environments. One service goes through
  `objectView` / `tokenObjectView` and is a 404 when not visible. A limited member none of whose environments exists gets
  `env_scope_denied`.
- **Dependencies are never filtered by the scope (Q-58, T-076).** `PUT deps` replaces the whole list, so a reader must have seen all of
  it; `PATCH deps/{to}` changes one edge without a read-modify-write. A new edge is manual and confirmed; an edge found by traffic stays
  one and only `confirmed` changes. Cycles of counting edges (core `findCycle`, `wouldCreateCycle`) are refused with
  `dependency_cycle`, also when confirming a traffic edge would close one.
- **Changing.** Every change of a service goes through `canChange` (member) or `tokenCanChange` (token, read again with a share lock):
  `before` is the stored service read and locked in the same transaction (its `service_envs` rows and the own environments of its
  checks), `after` what will be stored; a creation is `before: 'new'`, a deletion `after: 'deleted'`. Environments that no longer
  exist are dropped from the checks' lists (they grant nothing). A limited caller must cover every environment of the service.
- **One transaction** for a service and its environments; a failing address rolls the service back.
- **Locks** (backend.md): KEY SHARE on the company before inserting a service and on the environments named; NO KEY UPDATE on the
  service row for a change, on the company row for environment creation/rename/copy and for every dependency write (the cycle check
  covers the whole graph of the company; `services.integration.ts` fails without it); FOR UPDATE only on a deleted service.
- **Copy.** `planEnvironmentCopy` of core decides. Every service of the source gets a row in the new environment: the rewritten
  address when the host matched and the result passes as is; otherwise the source address copied as is and switched off
  (`enabled: false`), so the new environment never checks a host of the source before a person edits it. The dry-run preview lists
  services with an address. `copy.checks`: checks with an own list naming the source also get the new environment; without it,
  checks that follow their service are pinned to the environments it had before. `copy.secrets`: the values of the source are
  decrypted and encrypted again for the new environment. `copy.oncall`: copies the on-call switch. `copy.rules` and the on-call
  schedules have no tables yet and change nothing. The dry run is audited as `environments.copy_preview`.
- **Realtime.** The ws contract has no service or environment events (only `service.state`, which the worker sends), so nothing is
  published here.

## Not done here (see the T-032 report)

- `DELETE /environments/{id}` and `POST /environments/{id}/restore` (Q-65): an archive needs a column (`environments.archived_at`)
  and its grant, and every reader must skip archived rows. `deletionRefusal` in `environment-rules.ts` already holds the 409 rules.
- Overview figures: `check_results` and `incidents` are not on main; every service is `no_data`, uptime and p95 are null.
- An address only an agent may use (`address_via: agent`, Q-39) cannot be set through the API: the contract has no field for it.
