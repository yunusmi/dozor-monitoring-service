# On-call module (T-060)

Schedules, overrides, vacations, swap requests and escalation policies (API.md "Дежурства, правила, уведомления"). Who is on call and
when always comes from `@dozor/core/oncall`; this module reads and writes rows and maps them.

## Endpoints

| Endpoint | Action | Source | Tested in the database |
|---|---|---|---|
| `GET /schedules`, `POST /schedules` | schedules.view / .manage | contracts | yes |
| `GET /schedules/{id}/timeline` (+ `warnings`) | schedules.view | descriptors.ts | yes |
| `GET /schedules/{id}/overrides`, `POST .../overrides` | view / manage | descriptors.ts, contracts | yes |
| `GET /schedules/{id}/vacations` | schedules.view | descriptors.ts | yes |
| `PATCH /schedules/{id}/layers/{kind}` | schedules.manage | descriptors.ts | yes |
| `POST /schedules/{id}/swap-requests`, `POST /swap-requests/{id}/accept` | schedules.manage | contracts | yes |
| `GET/POST/PATCH /escalation-policies` | policies.view / .manage | contracts | yes |
| `POST /escalation-policies/{id}/simulate` (+ recipients, warnings, `severity`) | policies.view | descriptors.ts | yes |

`descriptors.ts` holds TODO-contracts descriptors: they belong in packages/contracts and are additive.

## Rules

- Limited members (Q-51 (3)) view schedules and policies, never change them (the foundation refuses `*.manage` to them). A limited member
  sees only the bindings of services one of whose environments is in scope.
- Vacations: there is no vacation calendar table. A member listed in a layer who left the company is on vacation for the whole question
  (as the worker's escalation reads it); `GET .../vacations` lists them with `reason: left_company`.
- Q-40: a new schedule, a new rotation order or an override that would put one person on both layers at once in the next 120 days is
  refused (409 invalid_state), as the web R1 checks it.
- Overrides: newer wins (Q-44, `created_at` of the database). An override that changes nothing, one that has ended, one longer than 731
  days or for a non-member is refused; at most 2000 overrides of a schedule that have not ended.
- Restrictions: the contract has one record per layer, stored as a list of `{type: 'critical_only', from, to}` (what the worker reads).
  A stored element of another shape is skipped by core and reported: `ignored_entries` is logged (`oncall.ignored_entries`, paths only)
  and returned in `warnings` of the timeline and the simulation.
- Policies: every PATCH bumps `version`, also an empty one. Bindings come in no particular order. Unchanged steps that name people or schedules which went since are not re-checked.
- Swaps: both people of an accepted swap get an outbox row (`source: 'oncall_swap'`, see swaps.ts). The notifier does not read that
  source yet.
- Simulate (interim, orchestrator 2026-12-05): severity critical when none is sent; the admins paged where nobody is on call are the
  owners and admins of every environment (an admin limited to some environments is not paged, a simulation has no environment).
- Limits: 200 schedules and 200 policies per company (the list size of the contract), 200 pending swap requests per schedule.
