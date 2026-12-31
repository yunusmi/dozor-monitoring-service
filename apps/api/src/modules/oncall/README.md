# On-call module (T-060)

Schedules, overrides, vacations, swap requests and escalation policies (API.md "Дежурства, правила, уведомления"). Who is on call and
when always comes from `@dozor/core/oncall`; this module reads and writes rows and maps them.

## Endpoints

Every endpoint is a descriptor of `@dozor/contracts` (oncall, policies); since T-261 there are no local descriptors.

| Endpoint | Action | Tested in the database |
|---|---|---|
| `GET /schedules`, `POST /schedules` (layers with `restriction_list`) | schedules.view / .manage | yes |
| `PATCH /schedules/{id}` (handover day and time + `expected`, T-429) | schedules.manage | yes |
| `GET /schedules/{id}/timeline` (+ `warnings`) | schedules.view | yes |
| `GET /schedules/{id}/overrides`, `POST .../overrides` | view / manage | yes |
| `DELETE /schedules/{id}/overrides/{override_id}` (T-367) | schedules.manage | yes |
| `GET /vacations` (T-263) | schedules.view | yes |
| `POST /vacations`, `PATCH /vacations/{id}`, `DELETE /vacations/{id}` (T-263) | schedules.manage | yes |
| `GET /schedules/{id}/vacations` | schedules.view | yes |
| `PATCH /schedules/{id}/layers/{kind}` (+ `expected_members`, T-367) | schedules.manage | yes |
| `PUT /schedules/{id}/layers/{kind}/settings` (+ `expected`, T-387) | schedules.manage | yes |
| `POST /schedules/{id}/swap-requests` | schedules.manage | yes |
| `POST /swap-requests/{id}/accept`, `POST /swap-requests/{id}/decline` (T-261, T-469) | swaps.accept (reach self) | yes |
| `POST /swap-requests/{id}/cancel` (T-261, swaps.controller.ts) | schedules.manage | yes |
| `GET /me/swap-requests` (T-261, swaps.controller.ts) | schedules.view | yes |
| `GET/POST/PATCH /escalation-policies` | policies.view / .manage | yes |
| `POST /escalation-policies/{id}/simulate` (+ cycle, level, offset_min, recipients, warnings; `severity` in the body) | policies.view | yes |
| `GET /me/shift` (T-311) | schedules.view | yes |

`GET /me/shift` (shift.ts, shift.controller.ts): `{on_shift, until}` of the caller only. On call = in a layer (primary or reserve) of
any schedule of the company at the request instant, overrides applied (core `effectiveTimeline`), as the notifier's only_on_shift
counts it; a member who left is on vacation as in the timeline, and the notifier's only_on_shift agrees since T-335 (a person covering for a
departed member is on shift in both). `until` joins the caller's stretches over every schedule and layer; null when the stretch reaches
past SHIFT_HORIZON_MS (35 days, a parameter) or when off call. Overrides truncated at MAX_OVERRIDES are logged like the timeline.

The answers that grew with T-261 are new schemas of the contract next to the old ones (`ScheduleView`, `TimelineView`, `SimulateView`):
a client that parses `Schedule`, `Timeline` or `SimulateResponse` reads the new answers unchanged.

## Rules

- Limited members (Q-51 (3)) view schedules and policies, never change them (the foundation refuses `*.manage` to them), except that
  the person asked of a swap accepts or declines it (T-469, below). A limited member sees only the bindings of services one of whose
  environments is in scope.
- Vacations are company-wide. POST and PATCH take `user_id`, `starts_at`, `ends_at` as a full replacement.
  The half-open range lasts at most 731 days. Overlaps for the same person return 409, adjacent entries are allowed.
  GET /vacations returns the complete intersecting entries. GET /schedules/{id}/vacations clips layer members' entries to the
  query range (`reason: vacation`) and includes departed members for the whole range (`reason: left_company`). Membership
  deletion removes stored vacations. Absence suspends overrides, including accepted swaps, without moving the rotation anchor; a new
  override for a member away at any instant of its range is refused (409 conflict). Locks of a write: the company row (NO KEY UPDATE, as a
  member removal takes it first), the membership named (KEY SHARE), the vacation (NO KEY UPDATE, FOR UPDATE to delete). A write is refused
  (limit_reached) when MAX_CALENDAR_VACATIONS others lie within 731 days of it, so every read of a window of at most 731 days is complete.
  Every reader (timeline, warnings, simulate, `/me/shift`, the worker resolver, notifier and reminders) reads the calendar once per request
  or pass, never per schedule.
- Q-40: a new schedule, a new rotation order or an override that would put one person on both layers at once in the next 120 days is
  refused (409 invalid_state), as the web R1 checks it.
- Overrides: newer wins (Q-44, `created_at` of the database; of two with the same instant the greater id, swaps included: the row id is
  given to core as the worker gives it, read in the worker's order `created_at DESC, id`). An override that changes nothing, one that
  has ended, one longer than 731 days or for a non-member is refused; at most 2000 overrides of a schedule that have not ended.
- Q-44 under concurrency: `created_at` is the start of the transaction (`now()`), so a request that waited for the schedule lock can
  store an override older than one committed meanwhile. After the insert (manual override and swap accept) the stored row is checked:
  if it does not give the person the whole range, the request is refused with 409 `conflict` and rolls back; the client retries.
  (`clock_timestamp()` in the database is T-275.)
- Deleting an override (T-367): an engineer or above, audited (`before` is the override), `schedule.changed` after the COMMIT. Under
  the schedule lock: 404 for none (also a second delete of the same one), 409 `invalid_state` for one that has ended (kept as history),
  for a deletion that would put one person on both layers at once in what remains of its range (Q-40), and for a remaining range touched
  by more than 2000 overrides. A running override goes whole (the table has no UPDATE grant). A swap override can be deleted; the swap
  request stays accepted.
- Version of a rotation order (T-367): `expected_members` of `PATCH .../layers/{kind}` is the order the client read. Compared under the
  schedule lock with the stored order (same people, same order); a difference is 409 `conflict` (field `body.expected_members`) and
  nothing is written. Absent: no check (clients before T-367). No version column exists, so the order itself is the version.
- Settings of a layer (T-387): `PUT .../layers/{kind}/settings` replaces `rotation_days`, `offset_days` and `restrictions` of one layer
  (all three; null or an empty list is no restriction, stored as null). The members are `PATCH .../layers/{kind}`; the handoff day and
  time are columns of the schedule, shared by both layers (`PATCH /schedules/{id}`, below). `expected` (required) is the version: the three
  as the client read them, `restrictions` = the `restriction_list` of the answer (a stored element core skips was never shown and is
  not part of it). Under the schedule lock, in this order: the version (409 `conflict`, field `body.expected`), core's checks of the
  layer's settings (`validation_failed` at `body.rotation_days`, `body.offset_days`, `body.restrictions[j]`; the members are not
  judged, a person who left may stay listed), a schedule core cannot compute (409 `invalid_state`), more than 2000 overrides in the
  next 120 days (409 `invalid_state`), Q-40 over the next 120 days with the overrides (409 `invalid_state`); the field of the last two
  is the setting that changed (`body.rotation_days`, else `body.offset_days`, else `body`). Q-40 is judged on every change, also of
  the restrictions alone. Audited under the kind of the layer (`{primary: {...}}`, the diff keeps the changed keys only),
  `schedule.changed` after the COMMIT. A change of the length or the lag recomputes the rotation from the anchor date: the person
  on call now may change at once (as a new order does).
- Handover of a schedule (T-429, owner answers Q-139 and Q-142): `PATCH /schedules/{id}` sets `handoff_dow` and `handoff_time` with
  `expected` (required, the day and time as read; no version column exists). No migration: the anchor moves and the member lists turn
  (handoff.ts, pure, every position asked of core `layerTimeline`). The change takes effect from the next handover after now: the shift
  of the primary layer that holds now ends at its first new handover; when the shift length is not a whole number of weeks several
  anchors on the new weekday give different phases, and the one whose first new handover is nearest the handover that was due anyway is
  taken (the earlier of two equally near; for a weekly rotation there is one: the first new weekday and time after now). Of the anchors
  a whole number of rotations of the primary apart, the one nearest the stored anchor. Each layer keeps its lag; its list is turned (the
  same cyclic order, another first person) so that the person the stored rotation puts on call now stays on until that layer's first new
  handover and the next one of the stored order follows. Past shifts are computed from the moved anchor and redraw (as for a new shift
  length, Q-140); `members` changes, so the `expected_members` a client holds is stale after it (accepted, Q-142). Under the schedule lock,
  in this order: the version (409 `conflict`, field `body.expected`), the plan (409 `invalid_state` when core cannot compute the stored or
  the new schedule), more than 2000 overrides in the next 120 days (409 `invalid_state`), Q-40 over the next 120 days with the overrides
  (409 `invalid_state`); the field of the last two is `body.handoff_dow` when the day changed, else `body.handoff_time`. One UPDATE of the
  schedule (day, time, anchor: the CHECK of the anchor's weekday holds) and one of each turned layer; audited (`handoff_dow`,
  `handoff_time`, `anchor_date` and `{primary|secondary: {members}}`, the diff keeps the changed keys), `schedule.changed` after the
  COMMIT. The same day and time as stored writes nothing and sends no event (still audited, an empty diff: the endpoint is audited).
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
- Restrictions: stored as a list of `{type: 'critical_only', from, to}` (what the worker reads). A request sends null, the one record of
  before, or a list of at most 10 (T-261; an empty list is stored as null); every element must be exactly `{type, from, to}`, and a
  refusal of core names the element (`body.layers[i].restrictions[j]`) when a list was sent. The answer keeps `restrictions` (the first
  applied one, or null) and adds `restriction_list`: the elements core applies, in stored order (of the first 10, those of the shape with
  usable times). They are read from the database as the worker reads them (other keys of a stored element are not looked at); a stored
  element core cannot use is skipped and reported: `ignored_entries` is logged (`oncall.ignored_entries`, paths only) and returned in
  `warnings` of the timeline and the simulation.
- Policies: every PATCH bumps `version`, also an empty one. Bindings come in no particular order. Unchanged steps that name people or schedules which went since are not re-checked.
- Swaps: every change writes outbox rows (`source: 'oncall_swap'`, see swaps.ts) to whom core names: a request to the person asked, an
  accept to both, a decline to the person who asked, a cancel to the person asked. The notifier reads them (T-340).
- Decline and cancel (T-261): only the person asked declines (403 `oncall.swap.not_recipient`), only the person who asked cancels (403
  `oncall.swap.not_requester`); nobody else, an owner or admin neither (the narrowest rule; the spec is silent, owner question). Only a
  pending request whose shift has not started (409 `already_handled`, `expired`); one whose shift started stays pending until the
  worker expires it (T-260). The row is read FOR NO KEY UPDATE and changed by a conditional update, so an accept, a decline, a cancel or
  the expiry on one request run one after another and only the first changes it. Audited (before/after), no `schedule.changed` (the
  timeline does not change). Engineer or above for all four (Q-109, whether a viewer in a rotation may take part, is open).
- The answer of the person asked (Q-58, owner 2026-12-24, T-469): accept and decline are the action `swaps.accept` (reach `self`), so
  the person asked answers also when limited to some environments (any valid scope, also one whose environments are gone). Asking and
  cancelling stay `schedules.manage` (a limited member may not ask). Every other limited member gets what the foundation answered
  before, `env_scope_denied` (403), also for a request that does not exist (no oracle of request ids); this is checked first, before
  the schedule is read. A member of every environment who is not the person asked gets core's 403 `oncall.swap.not_recipient` and a
  404 for a missing request, as before. A request that is no longer pending is 409 `invalid_state` (`already_handled`) for the
  person asked, limited or not. A decline changes the request only (no override, no `schedule.changed`).
- `GET /me/swap-requests` (T-261): the caller's requests of this company, asked and asking, newest first (`created_at`, then id), keyset
  pages of 1..200 (default 50), filters `status` and `direction` (`incoming`, `outgoing`). Viewing (`schedules.view`): a viewer and a
  limited member see their own too.
- Simulate (interim, orchestrator 2026-12-05): severity critical when none is sent; the admins paged where nobody is on call are the
  owners and admins of every environment (an admin limited to some environments is not paged, a simulation has no environment).
- Limits: 200 schedules and 200 policies per company (the list size of the contract), 200 pending swap requests per schedule.
