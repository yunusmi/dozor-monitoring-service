# admin: the operator API of Dozor (T-198; T-086, T-197, Q4 health, Q5 super-admin, BUSINESS_LOGIC 12)

Routes of `@dozor/contracts/admin` under `/api/admin/v1/`, for operators only (the operator target of `app/README.md`, "Operator routes").
Production routes require the direct peer configured by `OPERATOR_PROXY_IP` ([private deployment](../../../../../infra/prod/operator/README.md)).
Every handler runs in the transaction of the operator on the operator database (`DATABASE_OPERATOR_URL`, role `dozor_operator`) and
writes one row of `operator_audit_log` (reads too). Companies are read through the aggregate functions of dozor_stats only.

| Route | What |
|---|---|
| `GET /audit` | Operator audit log |
| `GET /health` | Q4: api, postgres, agents, scheduler, queues from `stats_health` / `stats_outbox`; `unmonitored` names the parts the API cannot see (workers, notifier, Redis, RabbitMQ, backups, disk) |
| `GET /regions` | Regional planned check load from `stats_check_load` (one row per data region with companies). No probe heartbeat registry yet, so `probes` is null, distinct from a confirmed empty list. |
| `GET /companies?region=&cursor=&limit=` | Q5: a page of companies (`stats_companies`, at most 500) with state and open flags, and platform totals (`stats_totals`, `stats_deliveries`, `stats_check_load`) |
| `GET /companies/{org}/limits` | Read-only limits for unverified domains from core. `checks_total` counts all checks from `stats_companies`. The current aggregates do not classify targets, so `unverified_checks` is null unless the total is zero. |
| `GET /signups?cursor=&limit=` | sign-up signals (`stats_signup_signals`) with the computed flags and the thresholds used |
| `GET /abuse-flags`, `GET /companies/{org}/flags` | the stored flags (open ones, at most 500 and `truncated`; all of one company) |
| `PUT` / `DELETE /companies/{org}/flags/{flag}` | open / clear a flag; a flag cleared by another operator cannot be reopened (409 `invalid_state`) |

| File | What |
|---|---|
| `policy.ts` | `AdminPolicy`, the ONE place of the windows and thresholds (`SHIPPED_ADMIN_POLICY`, checked by `checkAdminPolicy`; values marked OPEN wait for the owner) |
| `companies.ts`, `signups.ts`, `flags.ts`, `health.ts`, `abuse.ts` | the reads and changes behind the routes; `abuse.ts` `flagSignup` (malformed signals give `signals_invalid`, never "clean") |
| `controller.ts`, `module.ts` | routes; `adminModule(policy)` for tests with another policy |
| `cli/` | the operators registry command (issue, rotate, disable, list), see `scripts/operator/README.md` |

Tests: `admin.test.ts` and `http.test.ts` (no database), `admin.integration.ts` (slot databases, `test/vitest.integration.config.ts`).
