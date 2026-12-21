# Escalation timer and on-call resolver (T-051)

All rules are `@dozor/core/incidents` (`escalate`) and `@dozor/core/oncall` (`lookupStep`, `resolveTargets`); this directory loads
their input from the database and writes their output.

| File | What |
|---|---|
| `escalator.ts` | one decision of one incident: timer (`fire`, row lock `SKIP LOCKED`) or a person (`manual`, waits for the row) |
| `timer.ts` | the sweep: dozor_system pages due `escalate_at` (keyset cursor), dozor_app decides each in its company scope |
| `resolver.ts` | who an outbox message goes to: step targets at the decision instant, nobody on call pages the owners/admins (Q-40) |
| `schedules.ts` | on-call rows -> core `Schedule` (departed members become vacations, so the rotation does not shift) |
| `store.ts` | the row lock and the state of the check of an incident |
| `params.ts` | INTERIM values of the open questions (Q-29, Q-85 (4), manual while muted) |

## Timers are rows

The timer is `incidents.escalate_at`. Arming, moving and cancelling it are values of that column in the ONE conditional UPDATE of a
decision (`timerProblem` refuses a core timer command the column does not say). No delayed broker message exists. An ack (core
`acknowledge`) sets `escalate_at = NULL` in the same UPDATE as the status, so it cancels every timer in its transaction; the timer never
fires an acknowledged incident. `escalated`, the level and `last_notified_at` are written before the outbox row, in the same
transaction; the notifier sees only committed rows. A restarted worker finds every due timer in the table; a timer that came due while
no worker ran pages one step (core waits `last_step_at + wait`), never a burst.

A pass reads at most `maxPages` pages and decides at most `maxPerTick` rows (fired + failed). A row that cannot go on by itself (an
`invalid` timer, an acknowledged row with a stale timer, a thrown error) is held for `retryAfterMs` and excluded from the due query in
SQL, so held rows never starve the healthy ones behind them. A timer that cannot be decided (a broken copy of the policy, a broken row)
keeps its `escalate_at`, logs an error and pages the admins ONCE per incident: an outbox row `{reason: 'escalation_invalid', audience:
'admins'}` and a `note` event `{kind: 'escalation_invalid', field}` (the once-only mark), in one transaction under the row lock. The
`escalation.invalid` log line is written once per incident by one process (bounded set, 10,000 incidents). The notifier sends that row with
its own template event `escalation_invalid` and a built-in text ("the escalation policy copy of incident #N is broken and the timer has
stopped"), to the admins' own contacts only: no company channel gets it, whatever the routes of `escalation` say. INTERIM Q-103 (open):
the admins' personal rules apply and the incident severity is used (`ADMINS_PAGE_INTERIM_Q103` in the notifier's `audience.ts`).

## The panel (T-378)

Every change the escalator writes carries its realtime event in the statement of its UPDATE (`IncidentStore.applyChange` with a stamp,
incidents/realtime.ts): `incident.escalated` for a step (timer or person), `incident.updated` for a rearm or a stop (escalate_at is
shown). The note to the admins about a timer that cannot be decided is announced once as `incident.event` (`event_type` `note`, the id
of the note). Two timers never write two events: the row lock (`SKIP LOCKED`) lets one decide, and the other finds nothing due.

## For other tasks

- T-055 (API incidents): ack = core `acknowledge` applied with `changeStatement` (../incidents/rows.ts) in the request transaction, plus
  the audit entry. Manual escalation = `Escalator.manual` (the API cannot import apps/worker today: move it to a shared package, or
  reimplement it the same way). Map `ManualOutcome` to the answer (`refused` -> 409, `not_found` -> 404, `invalid` -> 500/report).
  Pass `expectLevel` = the `escalation_level` the person saw (the incident view sends it back): a double press, a retried request or a
  press after the timer moved on answers `unchanged` / `already_applied` (200, nothing sent) instead of skipping one more level. A
  negative or non-integer `expectLevel` answers `invalid` with field `expectLevel` (400).
- T-052 (notifier): call `OnCallResolver.resolve` for audiences `step0`, `escalation` (with `index`) and `incident`, with `at` = the
  decision instant (T-212: `payload.at`; a row without it falls back to the outbox row's `created_at`) and the plan base `payload.planBase`; `repeat` and `recovery` answer `routes`. The audience `admins` (reason `escalation_invalid`) answers
  `admins`: the owners and admins who may see the environment (the notifier pages them with the event `escalation_invalid`, by their own
  contacts, never through company channels; Q-103 interim as above). A step whose direct users all left the company answers `people` with
  the admins (fallback `all_on_vacation`) and the users in `departed`.
- Wiring: `worker.ts` must start `EscalationTimer` next to `RoundSweeper` (outside the owns of T-051).
- T-212 deploy note: `at` and `planBase` are optional in the strict notifier payload schema, so an old consumer rejects a message of a new writer.
  Nothing is deployed to production yet, so this release ships the reader and the writers together. Rule from the first production release on: any new payload field ships in a reader release first, the writers in a later one (a reader with the new schema reads old and new rows). No config switch. Who stamps what:
  the escalation timer stamps `planBase` only (its row is written in the decision transaction, so `created_at` is already the decision
  time on the database clock; the process clock is not used); the agent sweep stamps `planBase` and `at` (its event time is the
  database clock); the engine writers (incidents/engine.ts) are not stamped until T-279, and the API writers until T-299, so their rows
  fall back to `created_at` and the stored plan base.

## Snooze (T-268, T-385)

A snooze (`POST /incidents/{id}/snooze {minutes}`, table `incident_snoozes`) does NOT touch the timer: `escalate_at`, the levels and the
cycles go on exactly as without it (BUSINESS_LOGIC 4). The timer writes its `escalation` row as always; the notifier's fan-out
(`notifier/core/fanout.ts`, `SNOOZE_INTERIM`) leaves out every person whose snooze of that incident has not ended (database clock)
from the audiences `repeat` and `escalation` of a NON-CRITICAL (warning) message only (Q-40, T-385), so a later step or a repeated cycle
of a warning incident that names the person again reaches only the others and the company channels; a critical incident pages the
snoozed person as if there were no snooze. `escalation.integration.ts` ("escalation and a snooze") runs the timer and the real fan-out
against the slot for both severities.
