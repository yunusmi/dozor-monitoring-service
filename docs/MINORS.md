# Review minors (one list, done at the end)

Owner decision 2026-12-09: review findings that are not security or data correctness are collected here instead of becoming tasks.
Each item: task it came from, where, what. Strike through when done.

## T-311 (alerting and on-call real API)
- m1 `apps/api/src/modules/oncall/shift.controller.ts:31-41`: /me/shift reads every schedule and up to 2001 overrides per schedule on each poll; narrow to schedules where the caller is a layer member or has an override, group overrides once (fix before /me/shift sees real load).
- m2 `apps/api/src/modules/oncall/shift.test.ts`: tests only in UTC; add a DST crossing, reserve layer with samePersonBothLayers=forbid, a departed member covered by the caller.
- m3 `apps/api/src/modules/oncall/oncall.integration.ts`: no test for a limited member whose environments are all gone (env_scope_denied).
- m5 `packages/contracts/src/alerting/index.ts:78,83`: IntegrationId closed enum and items cap in response mode reject a future fifth integration; settle with Q-122.
- m6 `packages/contracts/src/oncall/oncall.test.ts:30-41`: the integrations contract test belongs in an alerting contracts test.
- m7 `packages/contracts/src/alerting/index.ts:79-80`: AlertHistoryDays up to 3650 is not tied to retention; settle with Q-122.

## T-336 (web route clash)
- `apps/web/src/features/search/actions.ts:36`: the "silence" action goes to `/maintenance/new`, which X4 does not register (only `/maintenance`); the search test checks only the pathname. Other action targets there are assumed paths too (Q-46); fix with the menu task.

## T-271 (status page subscriber mail)
- M-1 `apps/worker/src/notifier/core/index.ts:58`: children are written even when no instance can send status mail (each deferred every 60 s until expiry); document next to notifier.status_email_off or skip the write.
- M-2 `apps/worker/src/notifier/status/sweep.ts:122-138`: a pass takes ceil(N/100) x 10 s; a window created less than one pass before its start is never announced. Fix: SELECT grant for dozor_system on maintenance_windows columns + index on starts_at (migration).
- M-4 `sweep.ts` announceDue: lock order window then company; take KEY SHARE on the company first.
- M-5 `apps/worker/src/notifier/status/mail.ts:44-46`: StatusMailSender does not check messageIdDomain like EmailSender.
- M-6 `apps/api/src/modules/public/mail.ts:43`: manage-mail subject only collapses whitespace; use core safeSubject/stripUnsafe.
- T-1 no concurrent test of the fan-out page lock (fanout.ts:60); T-3 touchedComponents, subscriptions=false and untouchedUpdate='nobody' never run against the database; T-4 MaintenanceSweep cursor and per-company failure untested; T-5 worker unsubscribe link not opened through the API route.
- `apps/web/src/app/features/registry.real.test.ts:1`: `// @vitest-environment jsdom` has no effect (the file runs in the node project); drop it or rename to .test.tsx.

## T-260 (found while running worker integration)
- `apps/worker/src/jobs/janitor/janitor.integration.ts` leaves triggered incidents with escalate_at due and a step with `targets: []` in the slot; a later `worker.integration.ts` run on the same slot logs escalation.invalid and fails "escalation timer wiring" (passes on a fresh slot). Test isolation, with T-278.
- T-260 review m4 `apps/worker/src/main.ts:13-14`: the 20 s janitor/expiry scope excludes up to 5 s of pool acquire; worst case equals the producers' 25 s. m9 test gaps: stop mid page loop in expiry; loose step count in janitor.test. m10: comment that the cursor after a stop counts the company in flight as visited.

## T-337 (web checks list and edit)
- Environment order in the edit diff signature depends on the saved order; sort before comparing.
- An empty secret prefix renders as an empty masked value; show the "set" placeholder instead.

## T-268 (incident status-page actions, snooze, automatic update)
- A persistent failure of the automatic status-page update retries the parent fan-out until its attempt limit, so the parent ends failed or expired although the people were paged; catch and log after bounded tries (apps/worker/src/notifier/core/fanout.ts).
- The concurrent automatic-update test does not force the two transactions to overlap; hold the first open after its page select with a barrier (apps/worker/src/notifier/status/auto.integration.ts).
- The automatic `status_page` event (actor null, auto true) is not sent over realtime and the incident timeline does not mark it as automatic.

## T-287 / T-339
- T-339: no two-worker test for the janitor over-age close (closeOverAge); same SKIP LOCKED pattern as orphans, which has one.
- T-287: hot path: the check.result realtime INSERT could fold into the storeResultOnce statement.

## T-341 (web G3 notifications)
- The "Ответ сервера" line of a failed test stays after a later add or edit notice; clear it with the notice (NotificationsPage.tsx).
- A server field mark stays after a later non-validation failure; reset it on submit (ChannelDialog.tsx).
- idempotency_in_progress should read "Возможно, уже сохранено"; after idempotency_conflict hint to check the list before retrying (a duplicate channel is possible).
- Escape or Back discards a filled dialog without asking; the leave guard ignores the dialog draft.
- The URL field asked again in edit mode has no aria-required.
- No suite-level tests for Escape, edit focus and focus return of ChannelDialog.
- T-339: the second settle history read (warm cache at a short window, rules raised to a longer one) has no test; worst case one round late once.
- T-339: a one-location check with rules above its column logs both quorum_clamped and quorum_misconfigured.

## T-310 (storage packages 2-3)
- DigestSetting.enabledAt is CreationOptional<Date | null> although the database requires it when enabled is true; document on the model or tighten the type.

## T-342 (history and overview API)
- Overview certificates capped at 10000 pairs without ORDER BY, so ssl_expiring undercounts unpredictably above the cap; open_incidents KPI capped at 1000 silently (older cap).

## T-338 (web A2 incident)
- The graph is not refreshed by realtime or polling; a dependency edit shows after 5 min on refocus or remount.
- The 1 h window margin assumes the client clock is at most 1 h behind the server.

## T-328 (digest, reminders, SLO burn)
- Cursors and the once-only problem log live in process memory: a restart starts from the first page and logs a problem once more.
- T-342: no test pins the ascending order and the 5000 cap of deleted checks in history.
- T-342: the hidden-changes integration test adds 5 PATCHes to a shared fixture and depends on test order.

## T-347 (web P1 status editor)
- The preview signature check never triggers in the running app (the signature is in the key and there is no placeholderData); fix the comment at Preview.tsx:59 or keep the notice with keepPreviousData.
- The preview answer cannot say which services the server used; a focus refetch before the list refetch can show new states under the old signature briefly (needs the API to return component service ids).
- The preview invalidation before the re-render refetches the key about to go inactive (one wasted request per publish or rebase).
- The fake preview always returns SAMPLE_PREVIEW, so the final assertion of the moved-services tests proves the redraw, not the state.
- T-347: the leave-guard focus test ("Stay is focused") failed once in the full web run under load and passes alone (74/74); same class as the onboarding focus flake.

## T-348 (web K4 and S1)
- Nothing pins that K1 passes the saved check's run_from to the certificate readings (the form fake ignores locations); assert it in the K1 test.
- K4 reads 50 recent points per check; an older decisive level beyond them is not seen.

## T-287 (worker realtime)
- agent-writer.integration.ts roundStart() recomputes the 30 s grid on every call; a grid boundary passing mid-test skips a round (seen once as a flake). Compute the base once per test.
- broker.ts: a publish on a channel already closing throws IllegalOperationError synchronously, so the scheduler logs tick_failed as an error instead of its outage warning (short window, existed before).
- No unit test for a main-publisher publish in flight during a connection loss failing at once.

## T-287 round 4 (review of 4d82b3cb)
- `apps/worker/src/amqp/broker.test.ts`: the refusal-on-live-connection test checks retry and backoff but not that `amqp.isolated_channel_closed` is still logged; add a `warned` assertion.
- `apps/worker/src/amqp/broker.ts` publisher close handler: same ordering issue as the isolated one (on connection loss `lost` is still false when the publisher channel closes, so `model.close()` is called during `toClosed`; on a blocked connection channels close twice). A one-microtask deferral would fix it.

## T-343 (web history, overview, X8) round 1
- `services/logic.ts:213` HISTORY_BATCH.want = 20 is documented as items per "show more", but `source.ts:262` asks for limit 50; align or fix the doc.
- `HistoryTab.tsx:44` shows raw API setting names (`timeout_ms, expect`) for changed fields, untranslated.
- `HistoryTab.tsx:56` "сегодня" uses the browser time zone while dates use the profile zone from useFormat; wrong near midnight if they differ.
- Heading levels differ between the Deploys tab (h2) and the History tab (h3, no "История · gateway" heading from the mockup).
- `Banners.tsx:46,49` NoticeBannerProps changed non-additively (secret dependents -> checks, agent checks nullable); re-exported via app/public.
- `overview/source.ts` is on the contracts-boundary TO_MIGRATE list but gains new `@dozor/contracts/services` imports; belong in overview/contract.ts.
- `overview/present.ts` KIND_LABEL and 11 kind* keys duplicate `services/present.tsx` kindLabelKey.
- `DozorNotices.tsx:26` scope.orgId falls back to '' so a query can run with an empty org id.
- API gaps for X8/A1 (not faked): no checks count per agent, secret used_by is ids not names, telegram/problems not registered, no Dozor version endpoint, no free-text A1 "where".

## T-177 round 2 (archived environments)
- `0003-95-archived-env-scopes.cjs:6` header says "more than 30 days"; code and README use 31.
- `tokens.integration.ts` archived `lone` branch accepts 201 [] or 403; pin the actual status.
- `tokens/access.ts` archivedEnvIds `.filter(row.archivedAt instanceof Date)` exists for another module's stub and fails open; the query already filters non-null, drop the filter and fix the stub.
- archivedEnvIds implemented three times (tokens/access.ts, secrets/store.ts, slo/store.ts); `apps/worker/src/janitor` sits beside `apps/worker/src/jobs/janitor`.
- janitor COMPANIES_SQL returns every company that ever archived an environment (rows are kept after purge), one tenant transaction each per pass; T-238 should size the run interval.

## T-345 (channels API gaps) round 1
- `oncall/policies.controller.ts:96-99` validates policy channels before lockCompany, so a create racing a channel DELETE can store a target that no longer exists; the worker cancels such deliveries (channel_gone). Fix: lock the company before validating.
- `apps/api/src/modules/alerting/README.md` route table and Channels section do not list delivery-stats, DELETE and test-all yet.
- `packages/openapi/src/terraform/index.ts`: dozor_channel still says "no delete yet"; map channels.delete.

## T-343 round 2
- History is not refreshed by local edits: `useServices.ts:92` useRefreshServices, `DeploysPage.tsx:131` stale() and `checks/CheckFormPage.tsx:346` do not touch the new `service-history` resource, so a deploy or check change appears only after the 60 s staleTime. Add HISTORY_RESOURCE to those refreshes.
- `services.test.tsx:320` copies the matchesKey predicate instead of calling matchesKey/InvalidationBatcher.
- `HistoryTab.tsx:116` no test for the profile time zone part of "сегодня".
- X8: agents that never connected get no banner; the uptime KPI turns accent below the SLO target; 90 days shown as 45 bars per the mockup (implementer's calls).

## T-340 (person-addressed deliveries) round 1
- `notifier/oncall/plan.ts:117-121`: a notice whose step quiet hours push beyond MAX_WAIT_MS (60 min) is dropped and logged as notifier.step_beyond_max_wait, as for incidents; a night swap request to someone with quiet hours is never delivered (owner question with noticeRule).
- `notifier/oncall/planner.ts:87`: staleness and swap state are checked only when the parent is planned; a delayed step can be sent after the swap was decided (bounded by MAX_WAIT_MS).
- Webhook and company push channels get no notice (`notifier.channel_unsupported.<type>`); telegram has a notice branch but is not in NOTICE_SENDERS because telegram is not wired yet.
- channels.integration.ts:240-246 bounded test: the 3 newest rows are now status_email, so the sum<=3 check can never fail; insert one fresh delivery row and assert sum >= 1 (T-345 round 2).

## T-296 (archived environments, maintenance and deploys)
- `apps/worker/src/jobs/janitor/params.ts:16` and `jobs/janitor/README.md:27` still say restore uses isRestorable with the app clock; it is now SQL on the database clock. `apps/api/src/modules/services/README.md` does not mention it.
- `packages/core/src/environments/index.ts:20` isRestorable is used only by tests; mark it as the reference the SQL must match or drop it. `archive.ts:13` re-exports RESTORE_DAYS unused.
- "Live environments of the company" now queried in deploys/module.ts:39 and maintenance/module.ts:30 as well as the three archivedEnvIds copies (T-177); one shared helper later.
- `deploys/testing.ts:29` treats an undefined WHERE value as NULL while Sequelize throws; make the stand-in throw.
- SQL restore boundary pinned only by a text match (services.test.ts:191) plus ±60 s integration cases.
- Incidents resolved by an archive still use ctx.now for resolved_at.

## T-351 (web R1) round 1
- `Rotation.tsx:70-74` parent drafts[kind] is not cleared when the saved order replaces the draft (no visible effect).
- `fake.ts:13-18` the fake serves vacations from both window() and vacations(); core gets each twice in demo mode.
- The vacations list under "Отпуска из календаря пропускают смену" is the implementer's reading; the mockup shows only that line.
- GET /schedules/{id}/overrides still not read; the override list is rebuilt from timeline segments.
- Test pollution: `notifier/push/push.integration.ts` leaves incidents with escalate_at = now()+5 min and an empty policy snapshot; a later `integration/worker.integration.ts` run on the same slot (5+ min later) sees escalation.invalid (seen in T-287 and T-340). Clear escalate_at in the push test teardown.
- `notifier/core/params.ts:37` NO_SENDER_WAIT_MS comment still says "A delivery"; it applies to notices too. `oncall/payload.cycle.test.ts` source check matches only single-quoted '../core/payload' (T-340 round 2). The full worker integration run on a fresh slot (t340x) failed the T-210 escalation test with escalation.invalid x3 from earlier files' incidents (push.integration pollution above); alone on fresh t340y it passes 6/6.

## T-351 round 2
- `OnCallPage.tsx:197` placeholderData can be older than the previous hour (H ok, H+1 failed, H+2 loading uses H) and counts as success; only matters with complete === true (fake/demo). Require !isPlaceholderData for blocking.
- `fake.ts:47` returns complete: true while giving only the window's overrides, but the Q-40 check looks 120 days ahead (demo only).
- No test for placeholderData across an hour change or a schedule switch while the ahead read loads; `openPair` 'ok' unused (r1.test.tsx:231).
- "120 дней" hard-coded in vacationsAheadFailed; the non-blocking warning uses role="alert" and the error style (Rotation.tsx:144).

## T-350 (K4 certificate, S1 summary) round 1
- `environments-summary.ts:26` open_incidents counts through incidents_env_idx (org_id, env_id) and checks every incident ever for status <> 'resolved'; cost grows with history (GET /environments is used by S1, agents, iOS). A partial index on unresolved incidents needs a migration.
- `features/services/source.ts:64-71,154,188` still reads a row-level `cert {issuer, expires_at}` that no endpoint serves; K4 now comes from result points.
- Issuer shown as the stored DN ("CN=R11, O=Let's Encrypt, C=US"), not the mockup's "Let's Encrypt R11".
- SAN always null: the worker (checks/result.ts) and the agent (results/map.ts) do not store alt_names.

## T-335 (notifier departed members) round 1
- `notifier/core/load.ts:188-189` schedule problems are collected over all company schedules, so one broken unrelated schedule adds notifier.schedule_problems to every fan-out, with no schedule id; log once per schedule with its id (escalation does).
- `load.ts:176` notifier overrides query has no MAX_OVERRIDES cap/order (escalation and /me/shift cap); schedules query unbounded (pre-existing).
- First notifier.integration.ts departed test uses the real clock with a weekly handoff (negligible flake).
- `checks.integration.ts:639` asserts `p.cert?.issuer ?? null`, which also passes when the cert key is missing; assert toBeNull. `CertInfo.tsx:177` comment says "newer result" but the deciding result can be older. A blank SAN entry discards the whole reading (fail-closed by design). (T-350 round 2)

## T-279 (engine opening vs archive) round 1
- `incidents/store.ts:719-720` comment says a change of the services of the environment takes the company row; service delete does not (safe through the checks cascade). The unbind integration test models a writer that does not exist today.
- `integration/incidents.integration.ts` openWhileHeld: `written` is awaited after held.done, so a write rejection during polling may surface as an unhandled rejection first.
- `insertIncident` (agent offline sweep) does not re-check the place under the lock (same race kind).
- `apps/worker/src/escalation/README.md:52` and `incidents/notifications.ts` Notified.stamp comment still say the engine writers are unstamped until T-279.
- Load flake seen again: web onboarding.test.tsx "each step puts the focus on its heading" failed in the T-350 full web run (2124/2125), passes alone 36/36.

## T-344 (menu, X7) round 1
- X7 search text mentions environment and status filters; search has only the environment (mockup text).
- `alerting/NotificationsPage.tsx:505` templates link uses raw `dz-btn dz-btn-ghost` classes instead of the Button API.

## T-238 (archived environments, rest) round 1
- Lock order: archive takes company -> environment -> agents FOR SHARE (services/archive.ts:83); the offline judgement takes agent FOR NO KEY UPDATE -> company; concurrent runs can end in 40P01 for one side (data stays consistent; pre-existing). The race test models the archive without the agent locks.
- `orgs/invites.controller.ts:159-161` resend re-validates the stored scope: an invite naming an archived environment answers 400 on body.env_scope, a field the resend request does not have.

## T-344 round 2
- `features/oncall/OnCallPage.tsx:258` the policies link uses raw `dz-btn dz-btn-ghost` classes instead of Button (same as `NotificationsPage.tsx:505`); the current "Расписания" tab is a plain span with no tab roles.
- The first T-344 r1 entry (search text names an environment and a status filter) no longer applies: search stopped using the shared text.
- `features/states/ListEmpty.tsx:17` the `search` empty-state kind and its `emptySearch*` texts and states.test row are unused since T-344 (outside its owns): drop them. A `parent` field in the feature contract would replace the shell's SECTION_OF table.

## T-277 round 1
- `domains/probe.ts:57` 401/403/3xx/400 count as proof gone (consistent with the API revoke; a WAF challenge or a new apex->www redirect starts the streak).
- `domains/sweep.ts:275` the probe error is logged whole while the probe header promises no error text (names and codes only, harmless).
- `domains/decide.ts:43` the streak start (worker clock) is compared with verified_at (API clock); a worker clock ahead can keep an old streak across a re-confirmation.
- The proof constants and probe are copied from api domains/{challenge,verifier}.ts; a change on one side must follow on the other.
- `apps/api/src/modules/agents/store.ts` AgentStore does not pass a logger to markOffline, so `incident.open_refused` (T-238 m8) is not logged in production yet (one-line change outside T-238's owns).

## T-238 round 2
- `agents/agents.integration.ts:~469-476` and `worker agents/sweep.integration.ts:344`: the lock-wait watcher counts any waiting `dozor-api-it` session, so another waiting session can end the loop early (flaky, low probability); narrow it by query text.
- `worker.ts` ScopeJanitorTimer catch and `janitor/scopes.ts:198`: once aborted, a genuine failure at the same moment is swallowed too (retried next run).

## T-282 round 1
- `auth/security.integration.ts` 12-racer test asserts wall time under 10 s (may flake on slow runners).
- `auth/README.md:46-49` does not say the reuse rule is enforced in one transaction.

## T-254 round 1
- `orgs/accept.controller.ts` lock order users -> credentials -> reset/email-code rows vs reset (reset row -> credentials -> users) and verify-email (code -> users): a simultaneous takeover and reset by the mailbox owner can end in 40P01 -> 409 try again (benign; note in the header comment).
- No mail to the mailbox after a takeover (reset sends password_changed); a forwarded invite letter silently replaces an unconfirmed sign-up (recoverable by reset). Product call.
- T-213 r1: the refusal from DELETE /domains and restore carries field body.interval_s and names no blocking check (additive follow-up: blocking check id in details); no integration test for limit_reached on PUT envs or for copy not re-judging an already-unconfirmed host; the shared createSslChecks refactor (MAX_CHECKS_PER_SERVICE out of checks.controller.ts) not done.

## T-277 round 2
- Scheduler-on worker integration tests (`integration/worker.integration.ts`, `notifier-wiring.integration.ts`, ...) would start the real re-verification sweep if they ran past its 60 s first tick: real DNS/HTTP looks at leftover verified rows and releases of page claims other tests set without domain rows. Pass `domainProofProbe` (always unreachable) and a long `domainReverifyTickMs` from the integration env helper.
- `worker domains/decide.ts` COVERAGE copies the API's DOMAIN_RULES.coverage placeholder; since the sweep releases uncovered page claims, a drift would flip claims every pass (cross-reference comment in api `domains/name.ts`).
- `apps/worker/README.md` says looks time out after 5 s; a file look can take about 2 x 5 s (HTTP plus the host-gone DNS look).

## T-352 round 1
- A certificate with more than 50 names, or with dropped names, stores a shorter list; "и ещё N" (`features/checks/CertInfo.tsx:59`) counts only stored names, and an all-dropped list is `[]` (reads as "no names").
- Stale comments after T-352: `apps/api/src/modules/checks/cert.ts:6-7` and `packages/contracts/src/checks/index.ts:153-154` say the worker does not store SAN; `apps/web/src/features/checks/cert.ts:14-15`, `allSource.ts:16` likewise.
- `MAX_SAN_NAME = 256` repeated in worker, agent and api cert.ts (could come from contracts like MAX_CERT_SAN).
- `features/services/SslTab.tsx:64` with no environment selected every row says "нет данных о сертификате" (fails closed, wording only); one request per SSL row in parallel (G1 caps at 6).

## T-269 round 1
- `contracts/status-pages/index.ts:83-84` preview incident/update ids are described as opaque PublicId but typed Uuid.
- A malformed slug on GET /public/v1/{page}/feed.rss now answers 400 validation_failed (ContractPipe) instead of the edge's 404, like the other public reads.
- The edge test pinning RSS to an in-flight cap (429 above it) was removed; no test pins an anonymous public route to the foundation InFlightGate.
- Stale comments: `apps/status/src/lib/subscribe.ts:12` and `api.ts` (LinkTokenBody/RSS as TODO-contracts), `apps/web/src/features/status/source.ts` (local domain_challenge and preview types) can switch to the contract schemas.

## T-346 round 1
- `packages/database/migrations/0003-94-outbox-pending-narrow.cjs:11` says "this down first" for rollback, but 0003-95 sorts after it: a one-step db:rollback undoes 0003-95; name the migration (--name) or undo 0003-95 first. (Editing the comment changes the recorded hash.)
- `migrations.integration.ts:534-541` reads the worker source at collection time through the package's node_modules junction; a missing junction fails the whole file, not one block (call it lazily).
- Plan tests run with enable_seqscan off on an empty table: they prove the index can be used, not that it is chosen at production row counts.
- `apps/worker/src/notifier/realtime/README.md:76-80,146` and `0003-92-outbox-realtime.cjs:14` still describe the narrowing as a follow-up.

## T-244 round 1
- `onboarding/NotifyStep.tsx:60` a channel row shows only the detail (no type, no shared/own bot marker as channelDetail on the settings page).
- `onboarding/AgentStep.tsx` DiscoveredCard vs mockup: raw kind enum instead of "PostgreSQL" with icon and "добавить"; the consent line is hidden once discovery exists; the list is read once after connect (an early empty answer never refreshes). For T-252's wiring.
- `onboarding/ServicesStep.tsx:253` one role=status per saved row (2N announcements).
- `onboarding.test.tsx:708` title says "Открыть Dozor" and "Позже" leave the wizard but only the first is clicked.
- T-244 r2: `onboarding/probeLane.ts:1` imports AbortedError from app/api/errors (export it from app/public); the worst case per probe is ~80 s when another tab holds the company's probe slot (the step can be skipped).
- T-229 r1: the ['abort','write'] order check is weak (the written state check is what catches it); README step 3 should say a handler that ignores the signal loses its write (notifier.result_lost); expiredAtTake's maxAttempts parameter has no effect.
- T-354 r1: notifier/core/topology.ts must stay a leaf (no imports from amqp/; comment); notifier-wiring.integration.ts:198 the elapsed check repeats the waitFor timeout; relay publish without mandatory: a queue deleted while running still costs one lease (optional mandatory + return as failure, as the API handoff does).
- T-182 r1: the limited-reader test calls caExpiries directly (the GET /secrets wiring for a limited user is untested until T-147); no test of a second batch over 1000 rows.
- T-272 r1: status-probe.integration.ts:202-238 test 2 exercises the shared VERIFY_CAPS, not the gate (rename or assert the "a network check of the company is running" message); probe-gate.test.ts:55 comment claims a cross-route cooldown nobody asserts; domains/gate.ts:17 doc says "of the domains module" (status injects it too); status/README.md:42 long line.
- T-211 r1: http.test.ts:161 curl -d case runs on a fixture route (add a form-urlencoded case to heartbeat.integration.ts); body-policy.test.ts:46 agreement covers ALL_ENDPOINTS only, not module-local descriptors; json-body.ts:150 readCapped waits forever on an already-ended stream (unreachable today; guard with readableEnded); `Expect: 100-continue` gets 100 before the 413 (bandwidth only); bodies refused before the pipeline (401/403/429/400 query) are drained by Node up to requestTimeout (pre-existing); web HeartbeatPage.tsx:65 snippet `curl -fsS -m 10 URL` sends GET to POST-only routes (snippet task).
- T-274 r1/r2: the feed now reads check_results_1h, whose refresh reaches 3 days back (uptime_daily went 7), so results written more than 3 days late are not shown; ~24x more aggregate rows per snapshot; the panel's service history still uses UTC days (differs from the public page for non-UTC companies); expired/stopped subscriber rows are never deleted; the parallel confirm test depends on timing; the I-1 probe test lacks the "X confirmed" case; days.integration.ts has a ~1 s window at the turn of the hour against the aggregate refresh; a confirm refused at the cap shows the generic error page on apps/status.
- T-267 r1: no unit test calls columnList with a bad name (the module assert is the guard); columnList/nullsFor exported but used only in rows.ts; api incidents/rows.ts:8 and agents/incidents.ts:44 keep their own incident column strings (no comma counting).
- T-306 r1: scheduler.ts:174 `now -this.#lastSeedAt` spacing; after stop-start-stop the second stop waits only for the newest tick (not reachable: the worker starts the scheduler once); notifier/push/off.ts warns only when a delivery arrives (cancellations after the last warn are reported with the next one; counts() not exported to metrics yet); a dropped stamp is logged under incident/escalation.unknown_notify_reason (a separate event name would be clearer).
- T-247 r1: modules.test.ts:44 the parallel pre-import differs from the sequential start-up order (a future import cycle across module directories could make the test order-dependent); the comment at :26-29 still quotes the old 2-7 s timing.
- T-297 r1: INC-143 uses fixed dates and leaves the demo's default 30-day list after about 2026-12-24 (derive both samples from now); INC-143's env differs from the other sample incidents (the only one a limited demo member can act on); the postmortem fake keeps one record and one context for every incident (pre-existing); the demo test covers the loaders, not the hook's DEMO branch.
- T-203 r1/r2: the env example file does not list CLOUD_PROBE_DENY_CIDRS / CLOUD_PROBE_RESOLVERS (T-355 or the owner; the guard blocks agents from that file).
- T-284 r1/r2: GET overrides still cuts at 2000 by created_at DESC, id without saying so (a tie at the boundary keeps the loser); a long backdated override can be refused for a cut window of ended overrides; on a cut window a range-dependent core refusal may reflect only the newest 2000 (README could say so).
- T-278 r1/r2: resolveOpenIncidents() is copied in escalation and worker integration files, a custom Broker in scheduler and notifier files (helpers in integration/support.ts); other startWorker files (notifier-wiring, realtime/wiring, notifier/oncall/worker, checks/runner) still leave incidents or agents; the parallel module pre-import now lives in two api tests (a shared helper next to modules.ts if a third needs it).
- T-252 r1/r2: two connections of one agent on one process at the same moment can both write (at most 2); seen_at vs discovered_at differ after an unchanged list (documented); host rule accepts non-hosts like `%` or `..` (format only; consumers validate); the CHECK on agents is validated with a full scan under ACCESS EXCLUSIVE (small table; NOT VALID + VALIDATE would avoid it); inserts rely on the implicit FK KEY SHARE on orgs after the agent lock.
- T-331 r1: envs.integration.ts leaves archived environments out of the equality (archiving resolves open incidents per Q-65) and does not assert that check_due moves for the no-env check; the engine's in_service accepts disabled service_envs rows (a fourth reading of the rule, harmless for heartbeats).
- T-309 r1: step-1 eviction (old domain) and the savepoint wiring in step 3 have no dedicated tests; one callback does both evictions; apps/api/src/app/README.md:187 does not mention afterCommit yet; an uncertain COMMIT result (connection lost during COMMIT) skips the eviction until TTL.
- T-239 r1 (security): an idempotent replay with a token for another incident returns the member's own stored answer (fix: compare the token's incident with params.id before idempotent.begin(), or a separate owner for action-token keys); push/incidents READMEs say "a member who left (404)" though the usual answer is 401 token_invalid (row deleted by cascade); incidents.statusPage answers 404 for a token while lockedForChange answers token_invalid (unreachable); the actions check for snooze is covered only by a unit test.
- T-355 r1: worker.ts:262 and runner/index.ts:148 fall back to `cloudProbeSettings({})` when a hand-built WorkerConfig has no cloudProbe (loadConfig always sets it; failing closed in production would be hardening); the agent timing change (first c-ares try timeoutMs/7 plus a hard deadline) is documented only in the worker and api READMEs, not in the agent notes.
- T-299 r1: incidents.controller.ts:135,165 still pass ctx.now to escalate/open, which now ignore it (drop the parameter); realtime incident.opened/escalated (controller :152, :386) publish at: ctx.now (app clock) while rows hold the database instant; apps/worker/src/escalation/README.md:52 still says API writers fall back to created_at "until T-299"; no integration test holds a lock to prove the instant is after the wait (unit statement order covers it); escalate.ts:206-210 a broken policy copy answers invalid after the clock read (writes nothing).
- T-281 r1: the defect was already gone since T-269 (RSS is a controller route behind the one InFlightGate); in-flight.test.ts:120 compares IN_FLIGHT with itself and :122 only checks a constant; the client-abort test takes ~4 s (api.close on aborted connections or the 3 s until loop — worth a look); IN_FLIGHT lets modules acquire directly, a forgotten release would leak slots (documented in app/README); apps/api/src/modules/public/pages.ts:27 comment still mentions the RSS middleware.
- T-205 r1: VerifyEmailPage.tsx:95-102 never resets `recheck`, so after a lost answer and a successful retry the 'unknown' notice overwrites a real 'mismatch' (setRecheck(false) on submit; test lost answer → retry → mismatch); the mismatch text (messages.ts:87, :300) names only "someone else signed up", while the same person signing up twice with different passwords gives the same outcome.
- T-356 r1/r2: settleLook takes all release locks for a not_found look even on a never-confirmed row (M-3, harmless extra locking); public/domains.ts:5-10 header still says only the status editor evicts names; DELETE holds covered pages during enforceReach (public subscribe and fan-out wait, bounded by the request).
- T-295 r1: subscribe.astro:80 reads the name after getComponents (not in parallel), and subscription.astro:51 now makes a cached status read on GET, so an unreachable API costs up to 10 s (+5 s on POST) before the slug fallback; apps/status README "A broken link never reaches the API" should say it never reaches confirm/unsubscribe; the rename delay (API 30 s + status cache 30 s + CDN 30 s) belongs in the apps/status README known gaps; no PATCH {name} → GET /status integration test (status.integration.ts).
- T-323 r1: packages/database/README.md:353 could say histograms leave out null latencies since 0003-98; new API tests write at hour-2h/-3h and migrations.integration at now-1d, below the 1h end_offset (flaky if a background refresh moves the watermark; run_job as ops.integration.ts:345 does); ops.integration.ts:337-339 leaves future-dated rows in the slot; no automated test compares refresh/retention policy offsets (T-257).
- T-357 r1/r2: the `onProofGone: keep` path (dead under today's VERIFY_POLICY) reads domain rows unlocked under page P's lock and has no integration test; every not_found look takes the broader lock set even on a never-confirmed row (as the domains-screen settleLook); domains/claims.ts header and domains/README.md still say only the domains screen releases claims; the worker's COVERED_PAGES_SQL filters confirmed pages before locking (a page confirmed after its snapshot keeps an orphan claim until the next sweep pass).
- T-319 r1: imports/oncall.ts:25 comment still says step 3 has no afterCommit (the on-call handlers are built without the publisher, module.ts:54 — wiring it now looks possible); a PagerDuty account swap under a reused Idempotency-Key replays account A's answer silently (README could name PagerDuty; T-173 could hash an HMAC of the token); the 25 s whole-probe timed_out → 503 branch is untested; keys stored before the deploy conflict once on retry; an uploaded export `file` can carry secrets and stays in the bare SHA-256 until T-173.
- T-334 r1: the "two known differences" of a saved default are incomplete (line feeds in titles kept, control characters deleted not spaced, 1000-code-point vs 200-char cut, push trailing LF) — reword in builtin.ts:112-114 and both READMEs; a saved push default with no service/env/start logs template_unrenderable on every send; saving the default fixes the caller's language for all recipients (alerting README should say so); DEFAULT_TEMPLATE_CHANNELS and BUILT_IN_EVENTS not frozen at runtime; render.test.ts "the texts are those of core" is a tautology.
- T-314 r1 (security): rare cross-trim deadlock when two accounts hold each other's token at the 20-device cap and register at once (me.controller.ts:258; one request aborts and retries); iOS hex tokens are case-sensitive in hash and equality (lowercase before hashing would close it); the losing account has no trace of the removed device (an info log of device ids would help support); every devices query in a scope with app.user_id evaluates claim_read (sha256 per row; cheap at 20 rows); android/web regexes allow 4096 chars but the 0002-04 btree unique refuses ~2.7 kB (500) — cap at ~2048; no direct DB-level negative test that a claim of token X cannot reach a row with token Y; me.integration.ts copies the worker's loadDevices query.
- T-152 r1: telegram/ack.ts:44 `PressDeps.audit?: unknown` is dead but still filled by telegram.controller.ts:26 (remove both in a task owning the controller); push.integration.ts:95 comment still says "INTERIM until T-152 ... source api"; the NOT VALID down branch of 0003-99 is tested only with a recording stand-in (verified by hand on a slot, no integration case); 0003-99 sorts before 0004-02 already on main, so `db:migrate:undo` undoes 0004-02 first; http.test.ts:885 resets `logged` but never asserts it; worker sweep.ts and janitor/scopes.ts still audit source api (move to system).
- T-359 r1: apps/worker/README.md:173-174 still lists "audit source api of worker jobs" as open and does not state the deploy order (0003-99 before this worker); "the worker has no audit source of its own" is stale in apps/worker/README.md:139, apps/worker/src/jobs/janitor/README.md:68, apps/worker/src/oncall/expiry.ts:11 (behaviour unchanged: those jobs write no audit row); owns listed a nonexistent apps/worker/src/janitor/README.md.
- T-321 r1: errInProgress (imports/errors.ts:43, messages.ts:84) can loop for 24 h when the API died after committing the key or the answer was not stored (Q-54) — add "check the services" as errKeyConflict does; the conflict text points at data the user did not knowingly change (cleared optional token); the layout test matches CSS text (reformat-fragile; bottom placement still needs a qa-live look); the http.test fake rejects with a bare TypeError, so the real client path to "may already have run" is not covered end to end.
- T-322 r1: services.integration.ts:599 pins only code and field of the http:// refusal, not the reason (assert message /base_url_https_required/); the seeded SSL check on reach.unconfirmed.test stays in org a for later tests (harmless today).
- T-316 r1: every setWebhook 4xx counts as refused (telegram.ts:98, channel-test.ts:63) — a 400 "bad webhook" (PUBLIC_URL) or 429 after repeated Test presses tells the admin to check a valid token; classify only 401/404 as refused; the web shows TEST_ERRORS English sentences raw inside the Russian frame (NotificationsPage.tsx:104,138; map to i18n keys or a stable code); alerting README DELETE sentence omits the FOR SHARE lock of escalation policies (channels-store.ts:158); the PATCH integration test relies on secret bad-bot created by an earlier test; masking for token callers is covered only by the revealsUrls(null) unit test.
- T-320 r1: real-timer tests (300/150 ms) could flake under a >150 ms event-loop stall (fake timers would make them deterministic); no test for the replaced-connection case (old session timeout fails the new session waiters); agents README:25-28 does not describe the T-320 rule; existing path after first connect: r1 nacked and r2 confirmed still lands r2,r1,r2 (worker de-dup covers it); deleting the replay shovel mid-move counts one return per in-flight message.
- T-253 r1: the relay command queue is also its reply queue with prefetch 32 and handlers without their own timeout (command-relay.ts:354,387) — a DB stall can fill the window so own replies time out as not_connected (T-360); the holder does not know the asker gave up (command-relay.ts:404) — a late run still reserves the 10 s cooldown, so the retry gets 429 (T-360); a broker consumer cancel (message null, command-relay.ts:372, same in ws/relay.ts:483) leaves the relay dead until restart (T-360); cooldown uses Date.now (wall clock steps back -> long rate_limited); RunNowGate counts the caller window before the company window; run-now.integration.ts:183 first case can flake while B relay connects (wait for both relays).
- T-251 r1/r2: the shared API mailer limit (mail/mailer.ts:66, 8 sends) lets a burst of status-page subscriptions refuse sign-in mail as busy (consider 12 or separate slots); orgs.test.ts:433 imports worker source (test-only pin); an unknown key id fails the invite row permanently during a key rotation (runbook line added); invite README token_unreadable bullet still says "no instance would do better"; invite.integration.ts checks token_hash only for truthiness, not equality with the issued hash; apps/worker/.env.example has no PUBLIC_URL line.
- T-360 r1/r2: same-tick edge at the deadline (socket.send just before the abort; asker hears not_connected while the run happened, retry 429 for 10 s; documented); a holder clock ahead by more than the reply timeout drops every foreign request and only the once-a-minute expired log shows it (no alert); per-consumer prefetch and cancel-reconnect are tested only against the in-memory fake broker; run-now.integration.ts does not cover 32 hanging requests.
- T-209 r1: replayOf (app/pipeline.ts:195-200) sends a stored answer as stored, not through the current response schema — a contract change that removes a field still replays it for 24 h (consider re-parsing replays); heartbeat.test.tsx:188 "dropped after the screen is gone" cannot fail (React ignores updates on unmounted components); checks.integration.ts:86 formatting.
- T-312 r1: the "later escalation" query (push/sender.ts:359-366) walks the company's outbox tail after the parent with a jsonb filter — for long-delayed or retried push steps in a big company it grows with outbox traffic (consider a partial index `(org_id, (payload->>'incidentId'), id) WHERE kind='notify' AND payload->>'source'='incident'`); no DB test has an earlier escalation with level > 0 before a repeat parent (push.integration.ts:212-253; only a unit regex pins `id > $2`); the invariant is also worth a line in apps/worker/src/escalation/README.md; contracts push `.max(6)` is redundant with the regex.
- T-173 r1: the agents module wiring of the `AMQP_URL` token (agents/module.ts:95-110) has no test — dropping it from `inject` silently means no broker in development; `idempotencyMac` throws on a lone surrogate (crypto hmac/idempotency.ts:531), so a request with an Idempotency-Key and a bare `z.string()` field holding one answers 500 instead of 400 (the old hash mapped it to U+FFFD); `api.proxy_untrusted` at start has no test and fires on every loopback dev start; the legacy SHA-256 compare (app/idempotency.ts:241) has no tracked removal after the rollout, and the README describes only the forward 409 window, not the rollback one.
- T-362 r1: the orgs.integration capture stub records a letter at `deliver`, not after commit (orgs.integration.ts:55-57) — a request rolled back after `deliver` keeps a phantom letter and `tokenOf` (`find`) could pick it; nothing pins "rolled back after deliver -> no outbox row" for the shipped delivery; the foreign-row case pins the read-invite-then-decrypt order of mail.ts; `backoffOver` filters by id only and its comment assumes a 30 s first delay. Root cause: the T-251 integration tests had never run (left for the Mac) — the 0004-03 migration test is handed to T-358.
- T-261 r1: the old `restrictions` record now shows the first restriction core applies (not the first well-shaped one) — differs only for rows the API never writes; `appliedByCore` probes core through `ignoredEntries` on a dummy schedule (export `usableRestriction` from core later); `restriction_list` wording ignores that core applies none on schedule config problems; a zod-level refusal of a list element may name `restrictions`, not `[j]`; no DB race test for decline vs cancel or decline vs worker expiry; a non-party gets 403/409 (reveals existence within the company); apps/web/src/features/oncall/source.ts:10 still points at the deleted descriptors.ts; api ws/cluster.test.ts flaked once under load (passed 10/10 alone).
- T-300 r1: layering — core audience.ts imports `channelAddress` from telegram/sender.ts (move the parser to telegram/format or a config module, T-301); stale comments telegram/state.ts:5-6, api telegram/problems.ts:3, web features/states/notices.ts:14 (T-301/T-303); NOTIFIER_TELEGRAM=off does not stop the fan-out writing telegram rows, an old consumer fails them during a rolling deploy (README: finish the rollout quickly); 0004-05 can land before 0004-04 (no dependency; a one-step rollback undoes by name); the «Беру» button on company-bot messages is live while T-301 I3 (webhook secret per channel) is open — a press does nothing until T-302 linking; storage-p23's 0003-92 down fails (red, not damaged) if the slot holds an invite_email row; the order-dependent storage-p23 slot damage came with 0004-03 (T-251) and was fixed inside T-300. Stale banner after disable/edit is T-363.
- T-364 r1: oncall/plan.ts:182 still reports a company push channel as `notifier.channel_unsupported.push` for notices (two codes for one case); under Q-21 `priority`/`only` a usable company push channel in an earlier source ends the walk, so people would get no page at all (core routing.ts:245-253) — bears on Q-21 and the push question; the admin sees no product signal (G3 shows the push channel «подключён»); long test titles.
- T-363 r1: worker telegram mark could lock the channel FOR SHARE and skip when disabled or the address differs (closes the re-mark race; today self-heals on the 15 min retry, or persists if that was the last attempt); a re-enabled channel shows a row kept from before until the next message passes; rotating the value of the same bot secret (the usual fix for bot_token_invalid) does not clear the banner; `telegramAddressOf` docstring overstates (looser than the worker: no CHAT_ID regex, topic range, secret length); the DELETE's `org_id = $1` and the call position are untested defence in depth (RLS, rollback); api telegram README does not yet mention the disabled filter and the PATCH clear.
- T-333 r1: push test `ok` means queued — with no APNs/FCM worker the row waits until it expires (60 min) and the TTL counts from send time, so a deferred test can arrive late; test-all × test slots allow up to 16 email sends at once against the shared mailer limit of 8 (sign-in mail may get `busy` briefly); rotating a bot token in the secret does not re-register the webhook — a test does, once per 60 s; the T-300 MINORS note about 0004-05 before 0004-04 is settled by the T-358 renumber to 0004-06.
- T-361 (moved to minors by the owner, 2026-12-14; from T-312): the mobile apps treat `escalation_level` as contractual — iOS PushPayload.swift and Android AlertPush.kt parse it strictly (Android regex `^(0|[1-9]\d{0,5})$` instead of toIntOrNull), PushActions/AlertActions comments ("not in the contract yet") and behaviour without a level, parser tests for "+3", "03", "1000000", READMEs. Released apps already send the field as `expect_level`.
- T-303 r1/r2: «будут погашены через M мин» — M is the oldest alert's expiry only (mockup wording); owner-visible copy not in the handoff (« · {name}» in the title, five problem-kind texts, the empty-queue sentence); a negative test waits a fixed 50 ms; `mayChannels = mayAgents` alias needs its own condition only if the API ever lets limited members read problems (T-301 aligns the API to refuse them).
- T-358 r1: rare deadlock between the janitor's (expires_at, PK) batch and an owner cascade deleting a company or account (aborts one, recoverable); idempotency deletes are not in the `janitor.tick` info log; slots or stands that ever applied the old 0004-04 name need its down run by hand before the next undo (only T-358's own slots did).
- T-308: the expired-invitation copy is not in the handoff («Эта ссылка больше не работает. Попросите администратора организации отправить новое приглашение.»; "администратора" may be narrow if owners also invite); the legacy ?token= capture/cleanup logic is repeated in InviteAcceptPage and ResetPasswordPage (a shared hook later).
- T-349 r1/r2: cursor paging in services/history.ts `belowCursor` is an OR filter, so deeper pages walk from `to` down to the cursor (bounded by the 400-day window); a row comparison `(at, id) < ($x, $y::uuid)` is a leakproof Index Cond with the same rows (needs history.test.ts:181 and a page-2 EXPLAIN assertion); the plans rely on planner costs (fragile with other data shapes) and the EXPLAIN test matches Sort with a regex; the 0004-08 deploy note names only API writers, the worker's audit_log inserts (domains/sweep.ts, janitor/scopes.ts) also wait during the build; the guard test `tables()` only sees `public.`-qualified names.
- T-330 r1: statements.ts:160 overstates the end-signal lookup ("walked from the newest row, found at once"; the planner does not guarantee it, a rare old `fail` among many pings can be linear per candidate; older than T-330); the quadratic-prune unit test matches SQL text only (the start-only integration case is the real regression test); the env cursor moves to the end of the page before the loop (janitor.ts:286), so a stop leaves the rest of the page for the next full pass (delay only, older than T-330); sweep.ts names an index (org_id, check_id, event, at DESC) that does not exist yet — T-192 adds it, until then a start-only job's last_end lookup is linear per check; purge memory and walk cursors live per worker process (a restart revisits purged environments once).
- T-186 r1: the 0004-09 header omits the environments → incidents → incident_alerts cascade and calls the heartbeat/deadline sweeps "deferred with backoff" (they are timer loops that drop the evaluation and log `incident.engine_gave_up`); the plan assertions accept only `Index (Only )?Scan using incident_alerts_first_at_idx` (a Bitmap Index Scan on the same index would go red; same fragility as T-349); the analytics query still reads all the company's incidents (Seq Scan filtered by org) because incidents are not bounded by the period.
- found during T-186: under load (gate run alongside a 4782 s DB suite) `@dozor/web#test` reported one unhandled rejection "ReferenceError: window is not defined" from the react-dom/tanstack-router Transitioner after jsdom teardown, attributed to src/app/features/registry.real.test.ts (all 2260 tests passed); not reproduced on main (85 files, 2260/2260, no errors).
- T-301 r1: apps/web/src/features/states/notices.ts:17 still points to the deleted apps/api/src/modules/telegram/descriptors.ts (now @dozor/contracts/telegram); the verify-only legacy callback branch (telegram-callback.ts legacy keys, TELEGRAM_CALLBACK_LEGACY_KEY_BYTES, settings.ts legacyKeys) must be removed together with TELEGRAM_CALLBACK_KEYS after the rollout; keyring.ts's rotation comment does not say that every company bot must be registered again before a key is removed (no tooling for it); apps/api/.env.example does not list the API's Telegram variables.
- found during T-301: apps/api/src/modules/push/authenticator.test.ts:138 makes a "wrong" token by replacing the last character with `x`, so it fails about once in 62 runs when the token already ends in `x`.
- T-302 r1: the single-use ledger depends on account_audit_log keeping at least 24 h (`TELEGRAM_LINK_MAX_TTL_MS`) of link entries — not yet written in packages/database/README.md for a future retention job; `ack.ts` MAX_LINKED = 5 (more than five members linking one Telegram id make the later ones' personal buttons `invalid`; contrived, older than T-302); no GET or unlink route for the Telegram contact and the profile UI does not use the link yet; `TELEGRAM_BOT_USERNAME` is not in an .env example.
- T-302 r2: contract.test.ts case label "4097 emoji (zod counts code points)" is wrong (zod max counts UTF-16 units); a whole Telegram message is dropped when any one field is out of bounds (a /start with a 36-char language_code would be ignored; Telegram does not send such values).
- T-325 r1: component names are not pinned (an identical alias in `common` or in an earlier-sorting module silently takes a name over; a rename shows up only in generated clients); one key can be offered as one export's output and another's `.input`, so a response subtree may be named `m.B.input`; names come from every module whatever the document's audience (a public component may be named `agents.*`, cosmetic); the "added area" build test cannot fail (no shared subtree with the real contracts); the fidelity helper only checks `x-dozor-minimum/maximum` when present and collapses two parameters of one name; the closed-response `$ref` and description/format tests never failed (the code was already right; no mutation run, guard refused the temp mirror).
- T-326 r1: apps/worker/src/escalation/README.md:30 paraphrases the old English escalation_invalid page ("…is broken and the timer has…"); push notices read the person's locale again through noticeTexts/personOf although the membership query already returned it (the core README's "once per attempt" is not strictly true there); the round-branch English tests and the push integration case are regression guards (they pass on the old code).
- T-332 r1: apps/api/src/modules/alerting/README.md:13 and :39-42 still say the rules routes use `org.leave` (INTERIM: T-311) and call a dedicated action a follow-up (now `me.settings`); the cross-company integration case in alerting.integration.ts (~882) relies on a rule written by an earlier case in the same describe; the new integration cases guard behaviour that was already right.
- T-248 r1: the new comments (incidents/access.ts:205, incidents.controller.ts:127, lock.ts:1-9, README:31-34) say company → membership/token → incident, but over HTTP the pipeline locks membership and token first; POST /incidents then takes the company FOR NO KEY UPDATE (serialiseOpenings) while member removal takes company NO KEY UPDATE then membership FOR UPDATE, so a create by a token or member racing the removal of that member can deadlock (40P01 → 409, nothing half written; older than T-248, any route taking the company FOR NO KEY UPDATE after the pipeline); no tokens-module test that `creatorId` is null when created_by changed between the two reads; the status-page route now runs assertScopeAlive (403 instead of 404 for a limited caller with all environments gone, unreachable today); an unlimited caller may still add notes and postmortems to resolved incidents of an archived environment during the restore window, while publish refuses archived (spec silent; older than T-248); `creatorId` lives on a subtype because deploys/access.test.ts builds a TokenAccess literal; tokens.integration.ts waitForLockWait still has no datname/statement filter.
- T-265 r1: the two "one definition" core vectors (release.test.ts:291-320) compare decideRound with decideRelease through the same releaseChange, so they pin the wiring, not the rule (the literal vectors do); the API release.test.ts decideRelease vectors now repeat the core ones; core escalation.ts (firstNotice/take) and notify.ts (repeat) keep their own release-when-it-speaks branches (separate rules).
- T-240 r1: apps/api/src/modules/agents/incidents.ts:44-154,282 (agent-offline path) keeps its own INCIDENT_COLUMNS, a coercing toIncident (str/pick/num/bool instead of refusing broken values), its own conditional UPDATE (an empty patch returns without proving `expect`), one-by-one event inserts, an outbox insert without a schema check and a different INSERT column list; apps/api/src/modules/services/archive.ts:154-171 has its own conditionalUpdate (no org_id in WHERE, relies on RLS) — moving them is a behaviour change; other remaining duplicates: api escalate.ts windows/plainIncident/CLOCK_SQL/shareCompany/timerProblem and api policy.ts readBindings/readPolicy/readAdmins vs the worker's; D2: worker incident messages are not checked against IncidentNotifySchema at insert; the worker no longer warns `dropped planBase` for repeat/incident/unindexed escalation messages (intended); the interim engine round parameters (Q-16, Q-27, Q-29, Q-31, Q-41) now live in packages/database/src/incidents/params.ts; the T-299 decision row's "bounds are one copy in incidents/rows.ts" and apps/worker/src/escalation/README.md:50-53 are outdated; import order nits in worker payload.ts:21-22 and params.ts:10; no mutation run.
