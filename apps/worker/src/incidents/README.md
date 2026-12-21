# Incident engine (T-050)

Results -> rounds -> incidents, in the transaction of the result writer (`../results/writer.ts`) or of the round sweep. All rules are
`@dozor/core/incidents`; this directory loads their input, applies their output and writes the outbox.

| File | What |
|---|---|
| `engine.ts` | per result: create the round, decide every undecided round in order, apply the outcome, lift and repeat after a failure |
| `store.ts` | every statement (tenant scope, dozor_app); conditional updates, `lockCheckDue` |
| `rows.ts` | rows <-> core `Incident`, the ONE conditional UPDATE of a decision, event inserts |
| `notifications.ts` | one outbox row per `notified` event, by its reason (contract item 3); recovery per closure |
| `policy.ts` | binding choice, policy copy at opening (Q-56 A; without a usable policy: the admins' copy, version 1), wait after step 0 |
| `rounds.ts` | expected locations, deadline, history window |
| `access.ts` | incident as a core/config object (T-017), place rule of an opening (T1) |
| `sweep.ts` | rounds past their deadline (silent location) are decided by a sweep: dozor_system finds them, dozor_app settles them |
| `conflict.ts` | what a conflict is; the whole transaction is retried (at most 5 times, jittered pause) |
| `params.ts` | INTERIM values of the open questions (Q-04, Q-16, Q-27, Q-29, Q-31, Q-41, Q-55) in one place |
| `alert-rules.ts` | the company's alert rules (T-339): stored documents read field by field, defaults + environment override, what the engine takes |
| `rules-cache.ts` | the rules per (company, environment): row-version check every settle, bounded LRU, TTL |
| `realtime.ts` | T-378: the realtime event of every incident change (`incident.opened/updated/escalated/resolved`), written by the statement of the change itself (notifier/realtime/README.md, "Incident changes of the worker") |

## Locks and conflicts

- `check_due` row of the check, `FOR NO KEY UPDATE` (writer and sweep): results of one check are handled one after another, so the
  last result of a round sees the others and decides it. Without it parallel writers miss each other and the round waits for its deadline.
- `orgs` row: `FOR KEY SHARE` at the start (every insert references it), `FOR NO KEY UPDATE` before an opening: openings of a company
  take numbers one after another (`max(number) + 1`). **Every other path that creates incidents (manual incident API, agent offline,
  T-070) must take the same lock**, or it collides on `incidents_number_key`.
- Every incident write is `UPDATE ... WHERE <expected columns> IS NOT DISTINCT FROM <read values>`; zero rows, the unique index
  `one_open_per_check`, a concurrent alert row, a deadlock or a serialization failure roll everything back (the result too) and the
  transaction runs again. Changes of one decision are applied in incident id order.
- **The price of one transaction:** the result is stored only together with the engine's work. An engine error that repeats on every
  attempt (a defect, a row that makes a statement throw) rolls the result back each time; after the consumer's retries the job is
  dead-lettered and the result is lost. Every give-up is logged at error level as `incident.engine_gave_up` (check id, env id).

## Rounds

`check_rounds` rows are created by the engine with the first result of a round (dozor_system cannot insert them; the scheduler only sets
`round_at`). Expected = cloud locations and agents of `run_from` at that moment (offline agents as offline; while the cloud runs of the
check are paused, T-353 `cloud_paused_reason`, only its agents: store.ts `runFromOf`, so the round is judged as an agent-only check is and
an incident the check opened can resolve; a paused cloud-only check gets no round); deadline = slot + interval +
timeout + run margin + write timeout of the consumer (20 s). A round older than the cursor is never created; a cursor further in the
future than the clock skew is not trusted (core round.ts). A round left undecided behind the cursor is judged as it stands once its
deadline passed, so the sweep stops finding it. A round core cannot decide (`invalid`) is logged at error level and closed as blind
(or with the verdict `judgeRound` gave it): it takes no place in the window, later rounds go on, the sweep does not find it again. The
round is marked `check_rounds.invalid` in the statement that stores its verdict, and the company admins are paged (outbox row, source
`round_invalid`, T-220) once per run: only when the previous decided round of the check and environment is not marked. A valid round
keeps the default mark and re-arms the page. In an archived environment or for a check outside its service (nobody can act there) no page goes and the round is not marked, so the check stays armed and the first invalid round after a restore pages; a duplicate or stale round is never decided again and pages nothing.

## Alert rules (T-339)

Every settle (a stored result, a round sweep) reads the rules of the check's environment in its settle statement (`settleLoad`, part
`r`: no round trip of its own, in the transaction of the result writer or of the sweep): `alert_rules.defaults`
of the company with `alert_rule_overrides.rules` of the environment on top, field by field; a field the company never set is the
INTERIM value (`INTERIM_ALERT_RULES`, the same as the API's `INTERIM_RULES`: 2 of 3, two locations, 15 / 5 min, 7 days, no age limit,
the DATA_MODEL thresholds). The thresholds of the defaults replace the interim list; the override's metrics go on top.

- **In effect:** flap_n / flap_m (the window; the statement reads the history sized by the rules the cache already holds, or the
  check's own columns on a cold cache; when the fresh rules ask for a longer window, one more bounded history read follows; the engine
  cuts it to the effective window), min_locations (the quorum), cooldown_warning_min /
  cooldown_critical_min (the repeats). A cooldown of 0 min ("no cooldown") is `params.rules.zeroCooldownMs` (1 ms: a repeat may go
  with every failing round), because core needs a positive cooldown.
- **The check's own columns** (`checks.flap_n/flap_m/min_locations`, DATA_MODEL defaults 2 / 3 / 2) against the rules is an OPEN question
  (`params.rules.checkColumns`): `rules`, `check`, or INTERIM `check_when_changed` (a column changed from its default wins; the flap
  pair is one unit, so it always comes from one validated source; min_locations on its own, so a one-location check keeps its 1).
- **Quorum above the locations** (INTERIM, owner question next to Q-20, `params.rules.quorumAboveLocations`): `clamp` lowers a
  min_locations that came from the RULES and is above the check's own column to max(the cloud locations the check counts, the
  column) (`countedLocations`: clouds alone next to agents under Q-41), so one company-wide setting never silences a check that its
  own column would let open; it never goes below the column, so a one-location check at the default 2 stays
  `incident.quorum_misconfigured` as without rules. A check without cloud locations (agent only, heartbeat) has no quorum: nothing is
  clamped. Logged once per check, environment and rules version as `incident.quorum_clamped`. `block` keeps it as set. A
  min_locations the check carries itself is never clamped.
  `incident.quorum_misconfigured` is also given once per check, environment and rules version (a change of the rules re-arms it).
- **Open questions stay parameters:** the rules change nothing of `round`, `quorum` (other than min_locations), `flapWindow`, `lift`,
  `suppressWhen` (Q-04, Q-16, Q-27, Q-29, Q-31, Q-41, Q-55).
- **Fail closed:** a stored document that is not an object, a known field of the wrong type or out of the contract's range, or an
  effective flap_n above flap_m gives the INTERIM rules for the whole environment (never a mix), logged at error level as
  `incident.alert_rules_unusable` with org, env, part (`defaults`/`override`/`effective`) and the top-level field name only. Unknown
  fields are ignored.
- **Fresh and bounded:** the settle statement sends the row versions (`xmin`) the cache knows; a document travels and is parsed only when its row
  changed, so a committed change applies from the next round settled after it, in every process. At most 10 000 (company,
  environment) entries (LRU); an entry is reloaded 30 s after it was loaded whatever the versions say (`RulesCacheOptions`).
- **Lifecycle:** orphan_close_days and max_open_days are applied by the janitor per environment (jobs/janitor, `companyLifecycle`, the
  same resolution). **Not read yet:** the thresholds (the result evaluation, outside this directory; Q-25 open). Metric names other than
  core `THRESHOLD_METRICS` make a document unusable.

## Outbox payload (`kind = 'notify'`)

`{ v: 1, source: 'incident', incidentId, envId, severity, reason, audience, index? }`, keys only. `audience`: `step0` (opened,
maintenance_ended, first_notice: the opening audience, never step targets nor repeat routes), `repeat`, `escalation` (T-051),
`incident` (severity_raised, critical_in_quiet_root), `recovery`. The notifier (T-052) resolves people and channels.

## Not here (follow-up tasks in the tracker)

- Manual escalation, ack and resolve (API). The escalation timer (`escalate_at`, T-051) is started by `worker.ts` next to the round sweep (T-210).
- A quorum that can never be met (fewer locations than min_locations, `underProvisioned: block`, Q-20): logged once per check as
  `incident.quorum_misconfigured`; showing it on the check needs an API/UI follow-up.
- Manual escalation of an incident nobody was told about (step 0 first or not): escalation path, T-051.
- Other creators of incidents (manual incident API, agent offline T-070) must take the company row lock for the number.
- Occurrences of repeating maintenance windows (the `repeat` format is not specified): only the stored occurrence mutes.
- Agent results (T-070, T-074): they need the same `afterResult` call in their own transaction. Heartbeat results reach `afterResult` from the heartbeat sweep (T-191).
