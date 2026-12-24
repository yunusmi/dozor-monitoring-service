# Incidents module (T-055, T-233)

Incidents of a company: list, one incident with its timeline and alerts, ack, resolve, manual escalation, notes, postmortem. Incidents
are opened by the worker (T-050); escalation timers run in the worker (T-051). This module writes a person's actions the same way.

## API (API.md style)

```
GET  /incidents?status=&env=&service=&assignee=&from=&cursor=&limit= → Page<Incident>         incidents.view (objects)
GET  /incidents/{id}?events_cursor=&events_limit=  → IncidentDetail (events, alerts, ai_summary)  incidents.view (objects)
POST /incidents {env_id, service_id|null, severity, title} → 201 Incident                     incidents.create (engineer; token incidents:write)
POST /incidents/{id}/ack {source}                  → 200 Incident                              incidents.ack (engineer; token incidents:write; action token)
POST /incidents/{id}/escalate {expect_level?}      → 200 Incident                              incidents.escalate (same)
POST /incidents/{id}/resolve                       → 200 Incident                              incidents.resolve (engineer; token)
POST /incidents/{id}/notes {text}                  → 201 IncidentEvent                         incidents.note
POST /incidents/{id}/snooze {minutes}              → 200 Incident                              incidents.ack (engineer; token; action token)
POST /incidents/{id}/status-page {state, message}  → 201 IncidentEvent                         status_page.manage (unlimited engineer; token)
GET  /incidents/{id}/postmortem                    → Postmortem (404 while none)               incidents.view (objects)
PUT  /incidents/{id}/postmortem {status, body, tasks} → 200 Postmortem                        postmortems.manage
POST /incidents/{id}/postmortem/draft              → 200 Postmortem (AI suggestion, not stored) postmortems.manage (T-235)
```

- **AI (T-082, T-235; `draft.ts`, `../ai/README.md`).** `ai_summary` of GET one and of the list is the AI state (`summaryView` of
  `@dozor/contracts/incidents/ai`): `ready` with the summary, `pending`, `failed`, `unavailable` (company switch off or no provider for the
  region: the clients hide the AI controls), or null. Other answers (ack, resolve, ...) carry only a stored summary or null.
  The draft: the rights and locks of a postmortem save, then the company switch and region (409 `ai_unavailable`),
  the probe slots (`DRAFT_CAPS`), one per minute per incident (429, compare-and-set of `draft_try_ms` in the AI document), the audit entry;
  the model is asked outside the transaction (app/probe-steps.ts) with only this incident's data, cleaned and fenced; a failure is 503.
  The answer is a Postmortem with status `draft` and the id of the stored postmortem (or a new id), never stored: the person saves it.

## Rules

- **Seeing (Q-51).** Every route reads the live environments of the company in the request and asks viewScope / tokenViewScope. The
  list filters by it (`env_id = ANY`). One incident goes through objectView of core (`kind: 'incident'`, its environment and the stored
  environments of its root service; `service: 'none'` for an agent incident or a service that is gone) and is a 404 when not visible.
  Events and alerts are shown only when the environment of the incident is in objectView().envIds for a limited caller. A token sees
  what a viewer with its environments sees (interim of the services and checks modules, until T-178).
- **The paged person (T-471, Q-58 owner 2026-12-24; `sightOf` in access.ts).** A member limited to some environments who was paged
  about an incident sees it and acknowledges it even outside their environments (a dev-only engineer on call for a production incident;
  an incident whose service has since left their environment, T-017 reading 1). "Paged" = a row of `incident_pages` (T-380) of this
  person and incident: the notifier's fan-out writes one per person it planned a personal delivery for (first notice, repeat, escalation
  step, severity raise, admins page; never a recovery or a company channel). Asked only when objectView refuses (one indexed statement,
  read after the incident lock in a change), and only for a live environment. It opens: GET one whole (events and alerts), the list
  (`OR EXISTS incident_pages` in the same statement), the postmortem GET, and `incidents.ack` (ack and snooze), asked of core
  canChange for the same role without the limit (a paged viewer: `forbidden`). Resolve, escalate, notes and postmortems stay
  `env_scope_denied`. An unlimited member, an API token (never paged) and every other limited member are unchanged. Interim:
  `ALERTED_ACCESS_PARAMS` below.
- **Changing (`lock.ts`).** Company `FOR KEY SHARE`; for an API token the membership of its creator and the token `FOR SHARE`
  (tokens/access.ts, with the creator's user id: this module never reads api_tokens); then the incident `FOR NO KEY UPDATE` (waiting,
  never SKIP LOCKED). The removal of a member locks the membership, then its ON DELETE SET NULL updates the token and incidents.acked_by:
  a change that held the incident first would deadlock with it (T-248). Then seeing (404) and
  canChange / tokenCanChange with the stored incident (`before` = `after`: core action flow `update`). Then core decides and ONE
  conditional UPDATE (`changeStatement` of `@dozor/database/incidents`, the one the worker writes with, T-240) writes it with its
  events, audited in the same transaction; realtime `incident.acked|resolved|escalated|event` after COMMIT, only when something changed.
- **Ack.** core `acknowledge`: status, acked_at, acked_by and `escalate_at = NULL` in the same UPDATE, so the ack cancels every timer of
  the incident with the status. The worker timer skips a row an ack holds; an ack waits for a step in progress and commits after it
  (`incidents.integration.ts`, the worker's SQL shape). A repeat is a no-change (200, nothing written); a resolved incident is 409.
- **Resolve.** core `resolve` (reason `manual`, closed_round_at = round_cursors.last_round_at of its check, ackOnResolve
  `leave_null` = the engine's interim). No recovery message (core: a manual closing sends none). A repeat is a no-change.
- **Resolving a root (`release.ts`).** Grouped ALERTS (incident_alerts of the root, BUSINESS_LOGIC 4 opening 3) are part of the root
  and end with it. An incident of its own absorbed into the root (`grouped_into`, only under Q-31 `group_first_absorb_own`) is
  RELEASED, not resolved: core says it speaks again when its root stops carrying the alarm, closing included, and its own check still
  decides when it closes. Core's release: grouped_into and escalation_waits cleared with a `released` note; one never told gets its
  step 0 (`first_notice`, step-0 audience) and its timer from its own copy; a muted one (label or window) stays absorbed for the timer.
  Only absorbed incidents in the environment of the root are touched (the engine absorbs within one environment; a row that says
  otherwise is left alone, so a caller limited to the root's environment never releases one elsewhere).
  Lock order: company KEY SHARE, the root FOR NO KEY UPDATE, then the absorbed incidents FOR NO KEY UPDATE in id order (at most 1000
  per resolve, warned; the rest stay absorbed: a triggered one with a timer is released by the escalation timer within 60 s, an
  acknowledged one or a labelled one with escalate_at null only by a repeat or a failing round of its check). Each released incident
  is audited and published (`incident.updated`).
  Dormant deadlock: under Q-31 `group_first_absorb_own` the API locks the root, then its children, while the engine applies the child
  and the root of a group in id order. Postgres aborts one side; for the API that is a 409 and a retry with the same Idempotency-Key
  runs again. It cannot happen under today's `own_first`, which never absorbs.
- **Manual creation (`open.ts`).** An opening of the engine with the same rows (`open.test.ts` pins them against core decideRound
  and the worker's statements): number max + 1 under the company row FOR NO KEY UPDATE; the bound policy copied (Q-56) or the
  admins copy (the rules of `@dozor/database/incidents`, shared with the worker, T-240); events `opened` (actor: the person
  or the token, `manual: true`) and `notified`; one outbox row of the step-0 audience checked by the notifier's
  IncidentNotifySchema (`@dozor/contracts/incidents`); escalate_at = now + the wait after step 0. Kind `check` without
  root_check_id and opened_round_at (the table has no manual kind), no alert row, so no round closes it and it is never grouped into a dependency incident. It HAS a
  root_service_id, so it becomes a grouping root for alerts of the services that depend on its service, and it never closes on its
  own: only a person's resolve ends it (listed under Q-107). The company row FOR NO KEY UPDATE is taken FIRST, before every check: an
  environment is archived under the same row (archived_at is a non-key update that KEY SHARE does not stop), so a check made before
  the lock could open a paging incident in an environment archived meanwhile, which nobody could ack or resolve (integration test
  "an environment archived while the opening waits"). The price: a refused caller also waits for the openings. Refusals in the
  order of POST /deploys: a service not seen 404, an environment outside a limited scope env_scope_denied, a missing environment
  validation_failed, an archived one invalid_state, an environment not of the service validation_failed, then core canChange /
  tokenCanChange (`incidents.create`, flow `create`). The title is audited by its length only.
- **Escalate.** `escalate.ts` is the worker's `Escalator.manual` rebuilt with the same rules, interim parameters and statements
  (`escalate.test.ts` repeats the worker's cases as shared vectors). escalated / unchanged -> 200 with the incident, not_found -> 404,
  refused -> 409 `invalid_state`, invalid (broken row or policy copy) -> 500, logged without values.
- **Escalate body (T-232).** `{expect_level?}` is the `escalation_level` the client saw (every Incident carries it). Another level by now
  is `unchanged: already_applied`: 200 with the current incident, nothing sent, nothing written (the audit entry has an empty diff);
  so one press pages at most one level over HTTP (T-051). No body or `{}` = the old behaviour. The body is optional in the contract, so
  the endpoint table fingerprints only the response (`contract.test.ts` pins the body by parsing).
- **Incident view (T-232).** `escalation_level`; `manual` = the incident has an `opened` event with `data.manual = true` (what
  `open.ts` writes; the row has no manual kind); `has_postmortem` = a postmortems row exists. Both are EXISTS subqueries of
  VIEW_COLUMNS, so the list costs no extra query.
- **Timeline.** Oldest first by (at, id) at millisecond precision, keyset `events_cursor`. incident_events is append only: of the
  `possible_deploy` notes of an incident (T-154) only the newest by (at, id) is shown.
- **Idempotency.** Every POST takes `Idempotency-Key` (pipeline); a repeat without one changes nothing (core no-change).

- **Snooze (T-268, snooze.ts).** Per person and incident (incident_snoozes of T-310): upsert, `until = now() + minutes` on the
  database clock (the clock the worker's fan-out compares with), a new snooze replaces the end. Bounds of the contract (1..1440). The same
  locks and access as ack (action `incidents.ack`): a push action token (`dz_ack_`, iOS SNOOZE) acts as its member, an API token for its
  creator (Q-100 interim). A resolved incident is 409. Nothing about the incident changes: the escalation goes on (BUSINESS_LOGIC 4); the
  fan-out leaves the person out of repeats and escalation steps of a non-critical incident only; a critical one still pages the person
  (Q-40, T-385; apps/worker/src/notifier/core/fanout.ts SNOOZE_INTERIM). Audited.
- **Status page update (T-268, status-page.ts).** The body names no page: the pages whose components show the root service of the
  incident (KEY SHARE, id order, at most `maxPages`) each get publishStatusUpdate (row + status_email outbox row), then ONE `status_page`
  event `{state, message, page_ids, update_ids, auto: false}`, audited with the length of the text; realtime `incident.event` and the
  public snapshot of the pages dropped after COMMIT. A member needs `status_page.manage` (company reach: a limited member or token is
  refused by the pipeline); a token also needs its creator to have it. Every status of the incident may publish (a `resolved` update
  after the fix). Editing = the next update (status_updates is append only). Open: `INCIDENT_PAGE_PARAMS` below.

## Interim values and open questions

- `INCIDENT_PAGE_PARAMS` (T-268, open): `whenNoPage: 'refuse'` (409 when no page shows the service or there is none; other answer
  `all_pages`), `environments: 'production'` (the public feed's rule; a staging incident is 409; other answer `any`), `maxPages: 50`.

- `ALERTED_ACCESS_PARAMS` (T-471, open): `pages: 'rung'` (a page counts once its `at` has come, the instant of the request: a page that
  quiet hours moved later opens nothing until then; other answer `planned`, every recorded page). A push action token alone is no
  page (ack_tokens are not read): the fan-out records the page of every push it plans.

- `assignee` of the list = `acked_by` (the contract does not define it).
- API token actor (orchestrator interim until Q-100): acked_by = the creator of the token (refused `forbidden` when the creator left); incident_events.actor_id = the token id.
- Escalation parameters: `INTERIM_MANUAL_PARAMS` (Q-29, Q-85 (4), Q-89), equal to the worker's; change both places together.
- Manual opening, `INTERIM_MANUAL_OPEN_PARAMS` (open, reported with T-233): `whileMuted: 'notify'` (a person opening an incident of a
  service in a suppressing window pages step 0 at once, as Q-89 `allow`; `label` would follow the engine, but no round ever lifts the
  label of an incident without a check); `checkKind: null` (a binding that names a check kind never binds a manual incident).
- Action tokens (T-054 authenticator in modules/push, T-239 binding): ack, escalate and snooze accept a push/Telegram `dz_ack_` token
  (contract WRITE_OR_ACTION), the other routes answer 401. The principal carries the incident of the token: a route of another incident
  answers 404 (`assertOwnIncident`, before anything is read or locked; also called by the routes that never accept the way). The token
  is used up in the transaction of the request (`useActionToken` in `lockedForChange`, after the incident lock and the access check;
  the route's push action ACK / ESCALATE / SNOOZE must be in the token's `actions`, other routes refuse the token `token_invalid`):
  a refused action (403 role, 404, 409 resolved, any fault) rolls the use back, so a press that changed nothing never burns it; a
  success or a no-change repeat uses it. Of two requests with the same token the second waits for the incident row and then is
  `token_invalid` (401). The integration tests use the real authenticator and token rows as the worker writes them.

## Not done

- Nothing open: the AI draft is built (T-235, with T-082).
