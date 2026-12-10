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
| `GET /me/shift` (T-311) | schedules.view | contracts oncall `meShift` | yes |

`GET /me/shift` (shift.ts, shift.controller.ts): `{on_shift, until}` of the caller only. On call = in a layer (primary or reserve) of
any schedule of the company at the request instant, overrides applied (core `effectiveTimeline`), as the notifier's only_on_shift
counts it; a member who left is on vacation as in the timeline, and the notifier's only_on_shift agrees since T-335 (a person covering for a
departed member is on shift in both). `until` joins the caller's stretches over every schedule and layer; null when the stretch reaches
past SHIFT_HORIZON_MS (35 days, a parameter) or when off call. Overrides truncated at MAX_OVERRIDES are logged like the timeline.

`descriptors.ts` holds TODO-contracts descriptors: they belong in packages/contracts and are additive.

## Rules

- Limited members (Q-51 (3)) view schedules and policies, never change them (the foundation refuses `*.manage` to them). A limited member
  sees only the bindings of services one of whose environments is in scope.
- Vacations: there is no vacation calendar table. A member listed in a layer who left the company is on vacation for the whole question
  (as the worker's escalation reads it); `GET .../vacations` lists them with `reason: left_company`.
- Q-40: a new schedule, a new rotation order or an override that would put one person on both layers at once in the next 120 days is
  refused (409 invalid_state), as the web R1 checks it.
- Overrides: newer wins (Q-44, `created_at` of the database; of two with the same instant the greater id, swaps included: the row id is
  given to core as the worker gives it, read in the worker's order `created_at DESC, id`). An override that changes nothing, one that
  has ended, one longer than 731 days or for a non-member is refused; at most 2000 overrides of a schedule that have not ended.
- Q-44 under concurrency: `created_at` is the start of the transaction (`now()`), so a request that waited for the schedule lock can
  store an override older than one committed meanwhile. After the insert (manual override and swap accept) the stored row is checked:
  if it does not give the person the whole range, the request is refused with 409 `conflict` and rolls back; the client retries.
  (`clock_timestamp()` in the database is T-275.)
- Instants: every time of a request (override and swap ranges, timeline/overrides/vacations ranges, `start_at` of simulate) must lie in
  1970..9999 UTC, the instants core computes; outside it is `validation_failed` at its field.
- Truncation: at most 2000 overrides per schedule are read for a question (the newest). When there are more, the timeline and every
  simulated step naming that schedule carry `overrides_truncated` (logged as `oncall.overrides_truncated`). A write is never judged on a
  cut window (T-284): an override, a swap request or a swap accept whose range touches more than 2000 overrides, and a new rotation
  order with more than 2000 overrides in the next 120 days (Q-40), is refused with 409 `invalid_state` (field `body.ends_at` for the
  override and the swap request, `body.members` for the order) before anything is written. A swap request or accept gets core's own
  refusal first (not the recipient, handled already, a swap with oneself, ...); only one core takes is refused for the cut.
- `GET .../overrides` lists in winning order: the newest `created_at` first, of the same instant the greater id (core's order; the
  store reads `created_at DESC, id` as the worker, so the controller sorts the ties).
- Restrictions: the contract has one record per layer, stored as a list of `{type: 'critical_only', from, to}` (what the worker reads); a
  request must send exactly `{type, from, to}`. They are read from the database as the worker reads them (other keys of a stored element
  are not looked at); a stored element of another shape is skipped by core and reported: `ignored_entries` is logged
  (`oncall.ignored_entries`, paths only) and returned in `warnings` of the timeline and the simulation.
- Policies: every PATCH bumps `version`, also an empty one. Bindings come in no particular order. Unchanged steps that name people or schedules which went since are not re-checked.
- Swaps: both people of an accepted swap get an outbox row (`source: 'oncall_swap'`, see swaps.ts). The notifier does not read that
  source yet.
- Simulate (interim, orchestrator 2026-12-05): severity critical when none is sent; the admins paged where nobody is on call are the
  owners and admins of every environment (an admin limited to some environments is not paged, a simulation has no environment).
- Limits: 200 schedules and 200 policies per company (the list size of the contract), 200 pending swap requests per schedule.
