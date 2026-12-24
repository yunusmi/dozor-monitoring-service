# Services module (T-032)

Environments, services, their addresses per environment, dependencies, the dependency graph and the overview of the web A1. Checks
are T-166 (`modules/checks`), the web wiring T-167.

## API (API.md style)

```
GET    /environments                         → Environment[]                      view (company: limited members refused)
POST   /environments {name, key, oncall_enabled?} → 201 Environment               environments.create (admin)
PATCH  /environments/{id} {name?, oncall_enabled?} → Environment                  environments.edit (admin)        TODO-contracts
GET    /environments/archived               → [Environment + {archived_at, restorable_until}]   view           TODO-contracts
DELETE /environments/{id}                    → 204 (archive, Q-65)                environments.delete (admin)      TODO-contracts
POST   /environments/{id}/restore            → 200 Environment (within 30 days)  environments.delete (admin)      TODO-contracts
POST   /environments/{id}/copy[?dry_run=true] {name, key, rewrite:{from,to}, copy:{checks,rules,secrets,oncall}}
       → 201 Environment + {report} | dry_run: 200 {items[{service_id, service_name, from_url, to_url, matched}], report}   environments.copy (admin)
GET    /services?env=&type=&cursor=&limit=   → {items: Service[], next_cursor}    services.view (objects)
POST   /services {name, type, owner_team?, managed_by?, envs?[{env_id, base_url, enabled}]} → 201 Service   services.manage
GET    /services/{id}                        → Service                            services.view (objects)
PATCH  /services/{id} {name?, owner_team?, managed_by?} → Service                 services.manage
DELETE /services/{id}                        → 204                                services.manage
PUT    /services/{id}/envs/{env} {base_url, enabled} → ServiceEnv                 services.manage
PUT    /services/{id}/deps [{depends_on_id, confirmed?}] → ServiceDep[]           services.manage
PATCH  /services/{id}/deps/{to} {confirmed}  → ServiceDep                         services.manage                  TODO-contracts
GET    /services/graph?env=                  → {nodes[{id,name,type,state}], edges[{from,to,source,confirmed}]}   view (company)
GET    /services/{id}/history?env=&from=&to=&cursor=&limit=
                                             → {service_id, env_ids, from, to, uptime, days[], items[], next_cursor}   services.view (objects)
```

GET /overview moved to the `overview` module (T-342; same id, path and action).

History (S3/K6, T-342, `history.ts`): one timeline, newest first, of incidents whose root is the service (environments shown),
deploys (environments shown), maintenance windows naming the service (any environment), and check changes from the audit log (created,
updated with the setting names only, deleted; the check environments decide visibility through `objectView`). Window: default the last
91 days, at most 400 days; `from`/`to` are fixed into the cursor. The cursor is `(at, kind, id)` merged across the four sources; a page
may be shorter than `limit` while `next_cursor` is set. Day cells come from `uptime_daily_of_org` (UTC days; down below
`DAY_PARAMS.downBelowMilli`, Q-33 interim 95 %). Day cells and the window uptime are computed from the service's current checks:
deleting a check also removes its results from past days, so past day cells can change. The overview strip works the same way.
Only check changes the caller may see are read, so hidden changes never take up a page. Deleted checks are looked up oldest first
from `from`, capped at `MAX_GONE_CHECKS`.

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
  decrypted and encrypted again for the new environment. `copy.oncall`: copies the on-call switch. The dry run is audited as
  `environments.copy_preview`.
- **Copy: alert rules and on-call (T-179, Q-84 accepted 2026-12-20).** `copy.rules` (default true) copies the alert rules of the
  source environment, its row of `alert_rule_overrides` (G2 `/alert-rules`, T-310): written for the new environment inside the
  database (`INSERT ... SELECT`), exactly as stored. A source without its own rules copies nothing: both environments follow the
  company defaults. With `copy.rules: false` the new environment gets no override. The thresholds, flapping and locations that are
  columns of a check are not separate: a check is one row for every environment it runs in, so they go with `copy.checks` (Q-84:
  "thresholds together with the checks"). Alert rules name no channel and no secret, so there are no references to carry or drop.
  On-call schedules and escalation policies belong to the company (no environment in DATA_MODEL) and are never copied; with
  `copy.oncall` the copy says so. Every dry run and every copy answers `report: {rules: {requested, source_has_rules, source,
  copied}, not_copied: [{part: 'oncall_schedules' | 'escalation_policies', reason: 'company_wide'}]}` (`not_copied` empty without
  `copy.oncall`); the audit entry (`environments.copy_preview` / `environments.copy`) carries the same. `source` is the stored
  rules read by the contract schema of an override, null when there are none or the stored document does not pass it (it is copied as
  stored all the same; `source_has_rules` stays true). The copy asks core `canChange(member, 'rules.manage', new rule of the new
  environment)`, as PUT /alert-rules would; an admin always passes.
  **Locks:** the rules are read after the company row (NO KEY UPDATE, the first lock of a copy) and, for a copy, FOR SHARE until the
  COMMIT. PUT /alert-rules takes the company row first too, so a change of rules and a copy run one after the other and the copy copies
  what is committed (`services.integration.ts`, race test). The dry run takes no lock. Known limit outside this module: PUT
  /alert-rules replaces the whole document, so a client that read the rules before a copy and saves after it removes the override of
  the new environment (no If-Match in that contract).
  **Open decision (review M4):** with `copy.checks: false`, a check of a copied service without an own list (it follows its service)
  would start running in the new environment, because the service gets a row there. To keep it out, its `env_ids` are set to the
  environments the service had before the copy: a change to the SOURCE checks (they no longer follow new environments of their
  service). The alternative, a switched-off row in the new environment, would switch the whole service off there.
- **Realtime.** The ws contract has no service or environment events (only `service.state`, which the worker sends); an archive
  publishes `incident.resolved` for the incidents it closes and `accessChanged`, archive and restore after the COMMIT.

- **Archive (Q-65).** `DELETE /environments/{id}`: production is 409 `invalid_state` with `field: key`; 409 `conflict` with
  `field: agents` while an agent works only there, `field: env_scope` while a member, a pending invite or an API token that has not
  expired names only this environment (expired invites and tokens never block). Holders are read FOR SHARE, memberships before
  tokens (T-165), under the company row held NO KEY UPDATE: token and invite creation and the acceptance of an invite take that row
  first too, so a holder written meanwhile is seen (409) and the two never deadlock (`services.integration.ts`, fails without the
  lock). Then `archived_at` is set and every open incident is resolved by core `resolve` (reason `environment_archived`, the
  archiving person as actor, `ackOnResolve: leave_null`, round clock from `round_cursors`): one compare-and-set UPDATE on the
  columns of `expect` (zero rows: 409 `conflict`, `field: incidents`) plus its events; `incident.resolved` events and
  `accessChanged(ctx, org, null)` go out after the COMMIT. Scopes that also name other environments keep the id until the janitor
  (T-177): it grants nothing while archived and a restore brings everything back as it was.
  Archived environments are listed by `GET /environments/archived` with `archived_at` and `restorable_until` (archived_at + 30
  days); every other reader of this module skips them (`companyEnvIds`, lists, single environment, addresses of services, the
  sides of canChange); their names and keys stay taken. Restore after `restorable_until`: `invalid_state`.
- **Overview.** Uptime over 30 days from `uptime_daily_of_org`; p95 over the last 24 hours from the `latency_histogram` of
  `check_results_1h_of_org` (buckets of 100 ms, interpolated, 10 s and above is 10 000), never from raw rows; both per service over
  its checks in the environments shown. Open incidents of those environments that objectView lets the member see. State: the worst
  open incident of the service, else `ok` with a result in the last 24 hours, else `no_data`. At most 1000 services by name;
  `truncated: true` says there are more. Raw statements of the scope: the API has no models for results and incidents.
- **List fields (T-413, `summary.ts`).** `summary {state, checks}` on every row of `GET /services` (the rows of the page only) and on
  `GET /services/{id}`, `state` on every node of the graph: the readers and rules of the overview, not a copy (`serviceRecentHours`,
  the 24-hour part of `serviceFigures`; `stateOf`; the module overview's `readOpenIncidents` and `readCheckSummaries`). Environments shown: the list's `env` inside the
  scope, else every environment in scope (`GET /services/{id}` like its row without `env`; the graph `env` or every live one). Members
  only: an API token gets no `summary` whatever its scopes (incident severity and results are not for a write scope, Q-58 open; review
  of T-413). Three statements per page (two for the graph; the 30 days of uptime are not read), whatever the number of services; an incident naming a service outside them costs no read. Archived environments are never shown, so their results and
  incidents count nowhere. Same limit as the overview: at most 1000 open incidents of the environments shown are read (newest first).
- **Tokens (T-178, Q-58 answered 2026-12-24).** `services:write` reads the services it may write, within the environments of the
  token. A list goes by `tokenViewScope`. One service (`serviceView`, `seeService`/`assertSees` with `'services:write'`) is the token row
  and the CURRENT membership of its creator read again in the transaction (`loadTokenAccess(..., 'none')`; a change route already holds
  them with the share lock of the pipeline) and core `tokenObjectView(..., 'services:write', ...)`: an expired token, a token without the
  scope, a creator who lost the role, the environment or the membership see nothing (404). Changes use `tokenCanChange` with
  `loadTokenAccess(..., 'share')`, which locks the membership before the token (T-165 order). A token never gets `summary`.
- **Checks routes: interim stand-in.** The checks module calls `assertSees(..., 'checks:write')` for the service of a check (list and
  create the checks of a service, POST /checks/test). Core shows nothing to `checks:write`, so on those routes only a token sees the
  service as a viewer with the environments of the token would (`checksRouteStandIn` in `access.ts`, DECISIONS 2026-12-04 / T-032): a
  checks:write token keeps its checks routes; it never reaches the routes of this module (`insufficient_scope`).

## Not done here

- Readers outside this module skipping `archived_at`, and the janitor: T-177.
- Core reads for `checks:write` (the parent service of a check): the stand-in of the checks routes above stays until then.
- An address only an agent may use (`address_via: agent`, Q-39) cannot be set through the API: the contract has no field for it.

## SSL checks that follow an address (T-200, `ssl-auto.ts`)

`PUT /services/{id}/envs/{env}` calls `plannedSslChecks` of the checks module after the address row is written, in the same
transaction (service row locked first). Each missing https `host:port` of the enabled addresses gets an SSL check made like the
checks module makes it (`SSL_DEFAULTS` 14/3 days, severity critical, audited `checks.sslAuto`); existing checks are never changed or
widened.
- **Template.** The oldest HTTP check of the service that runs in the environment of the address (own list or the service's). A
  service with no such HTTP check gets nothing: there is nothing to copy locations, interval, timeout and flapping from, and no
  default is invented. `POST /services` creates a new service with no checks, so it plans nothing.
- **Any change plans.** The plan covers every address of the service, so a later change also creates checks missing for older ones.
- **No right to manage checks** (a token with only `services:write`, a role without `checks.manage`): the address is set, no SSL check
  is created, no error.
- **Removal.** Removing, switching off or replacing an address deletes no SSL check (the old one stays until a person deletes it).
- **Limit.** Over 1000 checks of a service: `limit_reached` for a caller who may manage checks, the whole change rolls back.
- **Stale locations (Q-62).** An HTTP check may still name an agent that was deleted. The copy leaves such locations out
  (`minLocations` is capped at what is left); a template with no location left is skipped, and the address change still succeeds.
- **Order.** `serialiseCompany` first (see the limits below), then the environments, then the service; per planned check authorisation
  comes before the limit, so a caller who may not manage checks never learns of it.
- **Imports** (`imports/engine.ts`) create services through `POST /services` with the address in the body and never call `PUT envs`, so
  this trigger does not run for them: the SSL checks of an import are those `checks.create` adds to an HTTP check, judged there by the
  same `enforceLimits` (a refusal is a skip of that service in the import's report).
- **Limits of unconfirmed domains (Q-06).** `PUT envs` takes `serialiseCompany` (NO KEY UPDATE on the company; then the environments, then
  the service: the order of `checks.create`), because the count of the company's checks must not be passed by two requests at once.
  Every SSL check is judged with `enforceLimits` of the checks module before it is created (as `addSslChecks` there); the HTTP checks
  the new address moves are judged by `reach.ts` (next section). **Decision:** a refusal (`domain_not_verified`, `limit_reached`, the
  code of the checks module) fails the address change and rolls the whole transaction back, as `checks.create`.
  `COUNT_SCAN_LIMIT` is provided by this module with the default of the checks module.

## Limits of unconfirmed domains after other changes (T-213, `reach.ts`)

A change that is not a save of a check can still move a cloud check onto a host no confirmed domain covers. `enforceReach` judges the
moved checks as the checks module judges a saved one: the same hosts (`hostsOf`), the same exemptions (`subjectToLimits`: heartbeats,
agent-only checks while `AGENT_CHECKS_EXEMPT`), the same count of the other unconfirmed checks of the company (scan `COUNT_SCAN_LIMIT`,
fail closed above it), the same errors (`checkUnverifiedDomainLimits` of domains/limits.ts, field `body.interval_s`).

- **Moved** = after the change the check reaches an unconfirmed host it did not reach unconfirmed before (a new host, or one whose
  confirmed domain was deleted). A check that stays on unconfirmed hosts it already had is not judged again (it was judged when it got
  them; a legacy check is not refused for an unrelated change).
- **Where:** `PUT /services/{id}/envs/{env}` (an address new, changed or switched on), `POST /environments/{id}/copy` (a rewritten,
  switched-on address in the new environment for checks that follow the service or name the source with `copy.checks`), `POST
  /environments/{id}/restore` (the checks run in it again), and `DELETE /domains/{id}` of a confirmed domain (every check of the
  company is a candidate; above the scan the deletion is refused, fail closed).
- **Q-06 is open:** refused, never paused (there is no paused state of a check; T-199 refuses for checks). The whole change rolls back.
- **Lock order:** every caller takes the company row NO KEY UPDATE first (`serialiseCompany`), as a save of a check does, then its own
  rows; the count is read after the change was written, in its transaction. The dry run of a copy writes nothing and is not judged.
- **Not covered:** a confirmed domain revoked by a look whose proof is gone (`VERIFY_POLICY`, domains/policy.ts) is a fact, not a
  request that can be refused; its checks keep running unjudged until they are saved again. Copy and restore create no SSL checks
  (T-200 covers `PUT envs` only).
