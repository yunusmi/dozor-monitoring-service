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
| `deploy-link.ts` | T-379: "possibly caused by deploy X" (BUSINESS_LOGIC 10) at the opening: the fence and the candidate read; the note is one more event of the opening statement |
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

- **Deploy fence (T-379):** an opening that inserts also locks, in the statement that takes the company row and after it, the
  `service_envs` rows of the related services (the root service and what it depends on, one level) in its environment FOR NO KEY
  UPDATE, then reads the deploys in a later statement. The deploy API reads the service_envs rows of the deployed service FOR SHARE
  before it stores a deploy, so a deploy and an opening never run past each other: the second waits for the COMMIT of the first and
  sees it (deploy-link.ts). Lock order of an opening: due row, company row, these rows. The deploy request takes no lock an opening
  holds (KEY SHARE on the company row and on the incident only).

## Deploy link (T-379, BUSINESS_LOGIC 10)

An incident opened within the window after a deploy of a related service in its environment gets the note of core `findDeployLink`
(`note`, `{kind: possible_deploy, deployId, version}`), computed from the start of the incident (the decision instant that went into
the row, never a later clock) and written by the opening statement with the incident, so `incident.opened` announces it (no event of its
own, like the other events of an opening). Window: `params.deployLinkWindowMs`, the interim 30 min of core (Q-23 open), the same
number the API's `DEPLOY_LINK_WINDOW_MS` imports from core (and core `DEPLOY_LINK_MAX_CANDIDATES`, 200, on both sides). The deploy API (apps/api deploys/link.ts) keeps linking the
incidents that are already there when a deploy arrives; both read the same input (one level of service_deps, suggested ones too; the
environment; `start - window <= at <= start` in the database; at most 200 deploys), so they choose the same deploy. A note for the same
deploy is never written twice (the API skips it, the unique index `incident_events_deploy_note_key` refuses it). A window core refuses
is logged as `incident.deploy_link_invalid` and the incident opens without the note. Agent offline incidents (no service) get no link.
Not fenced: a service_envs row or a dependency created while the opening runs.

## Rounds

`check_rounds` rows are created by the engine with the first result of a round (dozor_system cannot insert them; the scheduler only sets
`round_at`). Expected = cloud locations and agents of `run_from` at that moment (offline agents as offline; while the cloud runs of the
check are paused, T-353 `cloud_paused_reason`, only its agents: store.ts `runFromOf`, so the round is judged as an agent-only check is and
an incident the check opened can resolve; a paused cloud-only check gets no round). A cloud location is expected only while it is in
the working locations of the installation (T-546, DZ-30: `CLOUD_LOCATIONS` of config.ts, `EngineOptions.cloudLocations`; unset, the
`WORKER_LOCATIONS` of the process, or every region when it runs none): a check that still lists `hel` or `msk` on an installation that
runs only `fra` is judged by `fra` at once, never at the deadline. A stored undecided round stops waiting for a location that left the
list (rounds.ts `withWorkingLocations`, at read time, so a location that loses its probe during a failure does not hold the rounds until
their deadline), and the quorum counts only working locations (`countedLocations`). The scheduler publishes no run for a location outside
the list (`SchedulerOptions.cloudLocations`). A check that runs only from locations outside the list (e.g. only `hel` on an installation
of `fra`) gets no runs and no rounds, so nothing is monitored for it until T-560 migrates such checks to the working locations.
Deadline = slot + interval +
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
  Since T-423 (owner answer Q-20: one probe location in v1) the CONTRACT default of min_locations is 1: the web form, onboarding and
  imports create checks with 1 (T-428). `CHECK_COLUMN_DEFAULTS.minLocations` here stays 2 on purpose: it is the column default
  `check_when_changed` compares with, and stored checks were saved with 2; were it 1, every stored row at 2 would count as "changed"
  and its 2 would win over the company's alert rules. The cost: a new check at 1 counts as changed, so its own 1 wins over a rules
  quorum.
- **Quorum above the locations** (INTERIM, owner question next to Q-20, `params.rules.quorumAboveLocations`): `clamp` lowers a
  min_locations that came from the RULES and is above the check's own column to max(the cloud locations the check counts, the
  column) (`countedLocations`: clouds alone next to agents under Q-41), so one company-wide setting never silences a check that its
  own column would let open; it never goes below the column, so a one-location check at 2 (the column default, the contract
  default before T-423) stays `incident.quorum_misconfigured` as without rules. A check without cloud locations (agent only, heartbeat) has no quorum: nothing is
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
