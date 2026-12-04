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

## For other tasks

- T-055 (API incidents): ack = core `acknowledge` applied with `changeStatement` (../incidents/rows.ts) in the request transaction, plus
  the audit entry. Manual escalation = `Escalator.manual` (the API cannot import apps/worker today: move it to a shared package, or
  reimplement it the same way). Map `ManualOutcome` to the answer (`refused` -> 409, `not_found` -> 404, `invalid` -> 500/report).
- T-052 (notifier): call `OnCallResolver.resolve` for audiences `step0`, `escalation` (with `index`) and `incident`, with `at` = the
  outbox row's `created_at`; `repeat` and `recovery` answer `routes`.
- Wiring: `worker.ts` must start `EscalationTimer` next to `RoundSweeper` (outside the owns of T-051).
