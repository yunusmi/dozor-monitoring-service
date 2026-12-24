# Owner questions with recommendations (collected 2026-12-09/10)

Interim choices are already built and recorded in docs/DECISIONS.md; each item says what was built and what is recommended. Answer here or in chat.

## Owner answers of 2026-12-20
- **Every "Recommendation" and "Proposal" in this file and in roadmap.json questions is accepted as the owner's answer.** Interim
  choices that the recommendation keeps need no work. Recommendations that need work became tasks: T-367 (T-351 override delete and
  rotation version), T-368 (T-343 banner 14 days, T-253 hide run-now for cloud-only checks, T-244 new channel gets critical incidents),
  T-369 (T-340 swap requests after quiet hours), T-370 (T-177 Telegram bot_token references count as uses), T-371 (T-302 last account
  owns a Telegram id, masked account in the reply), T-372 (Q-114 shared bot with chat ownership proof). Q-06 (a) pause -> T-353; Q-98
  -> T-197 (Q-24 credentials still open); Q-84 -> T-179.
- Q-119: yes, Terraform provider in Go (T-324); Go installed here. Q-115: Firebase Messaging approved (T-373). Q-106: deferred (T-263
  blocked). Q-38: upgrade Node to >= 22.23 (T-366). Two migration tasks may run in parallel (pre-assigned numbers, merged one by one).
- Still open: everything without a recommendation, including Q-13 (AI model), Q-24 (operator credentials), Q-46, Q-58, Q-63 and the
  pre-production list below.

## Summary (2026-12-20): what to answer first
Full texts of Q-NN are in `.claude/tasks/roadmap.json` (`questions`; 102 of 122 open). The owner answers later; this list is the order.

**Blocking a task (the task cannot start without the answer):**
- ~~Q-13~~ answered 2026-12-23: ru → YandexGPT, eu → Claude, off without keys (T-082, T-235).
- Q-24 + Q-98 (T-197, T-198, T-207 operator panel): where operator credentials live; how the operator reads across companies under FORCE RLS (recommended: a new login role with audited read-only views).
- Q-46 (T-167 web screens against the real API): how the company is chosen on paths without {org}, cookie vs token clients, API token scopes, missing endpoints.
- Q-06 (T-353): checks on a domain whose confirmation was revoked: (a) pause them, recommended; (b) keep running; (c) keep the confirmation.
- Q-58 (T-178, security): may a member limited to some environments use a company-wide secret in a check aimed at their own host?
- Q-84 (T-179): environment copy with copy.rules: proposal to copy thresholds with the checks and leave on-call company-wide.
- Q-106 (T-263): on-call vacations: a vacation calendar in Dozor (new table and screen) or nothing for now.
- Q-119 (T-324): Terraform provider in Go (Go toolchain, cannot be built here) or OpenAPI only for now.
- Q-63 (T-068): agent delivery and self-update (signed manifest, where the signing key lives).
- Q-115 (Android push): approve the Firebase Messaging dependency; without it Android gets no pushes. Mobile tasks T-230, T-313 (iOS only), T-317 wait anyway; iOS waits for a Mac.

**Needed before production (deploy and accounts):**
- Q-17 domain, mail provider, APNs/FCM accounts; Q-69 app address (app.dozor.dev?); Q-72 proxy in front of the API and managed DB CA;
  T-203 who owns `CLOUD_PROBE_DENY_CIDRS`.
- Q-38 (security): Node 22.12 is vulnerable to HashDoS in JSON/Map; upgrade to >= 22.23 on servers and here.
- Q-114 / Q-11 Telegram: shared Dozor bot or only company bots (today the shared bot sends nothing).
- Q-20 probes in 3 regions in v1 (with one probe and min_locations = 2 an HTTP incident never opens).
- Q-12 leaked-password check: external HIBP or an offline list (RU region).

**Added 2026-12-20:**
- May two migration tasks run in parallel (pre-assigned numbers, merged one by one)? Today one at a time.
- Q-83 is resolved: main's node_modules was repaired with `pnpm install --frozen-lockfile --force` (2026-12-20).

- T-271: an update tied to an incident whose root service is not on the page - send to component subscribers or only whole-page ones? count grouped dependent services too? re-enabling subscriptions resumes mail without re-confirmation - ok?
- T-337: edit that changes only severity/interval saves without a new test run; edit ticking every environment keeps a list (interim) or becomes "all"; extra G1 chips Сеть/Другие; Q-51 limited members need a can_change flag in the services contract.
- T-338: API gaps grouped_into, attempts per result point, check timeout in results, grouped event data shape in the contract.
- T-336: /down-for-maintenance as the path of the Dozor maintenance page.
- T-339: check columns flap_n/flap_m/min_locations vs company alert rules - which wins? interim check_when_changed (a column changed from its default wins). Cooldown 0 = repeat every failing round (interim). Rules-wide min_locations above a check's location count blocks that check (next to Q-20). Q-25 thresholds still unread by result evaluation.
- T-260: swap expiry writes no audit row (worker has no audit_log.source value, Q-62 item 5); notify about requests whose shift started long ago? (interim in T-340: no notice after 60 min); Q-120 heartbeat window 30 days.
- T-337 round 2: a check whose config has keys this client does not know cannot have its config edited in the web (foreignConfig block) until the API offers a partial config patch.
- T-339 review: a company min_locations above a check's location count - clamp to the check's locations (interim) or block/warn? A limited member may PUT /alert-rules but cannot GET it (pre-existing T-061 design) - the right is unusable; allow GET of own environments or drop the PUT right?

## T-339 alert rules
- Company quorum (rules min_locations) above the number of locations a check runs from: interim `clamp` (lowered to the check's locations, only when the rules raise it above the check's own min_locations; Q-20 `block` kept for the check's own value). Alternative `block` (no alerts until fixed). Next to Q-20.
- `rules.checkColumns` interim `check_when_changed`: a check's own columns win only when they differ from the column defaults.
- Cooldown 0 = a repeat may go every failing round (`zeroCooldownMs = 1`).
- max_open_days closes with event reason `orphaned` (core has no age reason) and a still-failing check opens a new incident and pages again.

## T-341 notifications
- Delivery backoff: README and mockup say 30→480 s, the engine stops after 5 attempts (30/60/120/240 s), so 480 s is never used. Change the text or add a sixth attempt?

## T-328 digest, reminders, SLO burn
- SLO burn buckets on the epoch grid: a burn alert at 10:59 can repeat at 11:00 (new 1 h bucket). Alternative: once per burn episode (until the rate drops below the threshold).
- After an override ends, the person who resumes gets a "your shift starts" reminder (core run semantics). Keep or only for shifts that start after a gap?
- SLO burn recipients: interim the critical alert route (`critical_route`); alternative: company admins. An SLO has no environment or escalation policy.
- Digest missed for more than 60 min (worker downtime) is skipped that day (maxLateMs interim 60 min).
- Digest sections by check type (interim): services = http, cron; infrastructure = postgres, redis, rabbitmq, kafka, k8s; resources = server.

## T-347 status editor
- The API has no draft/publish for status pages: saving publishes at once and a new page is public on creation. The mockup suggests a draft. Add a server-side draft, or keep "save = publish" with the local unsaved-changes tag?

## T-343 (X8 banners)
- INTERIM_NOTICE_PARAMS: secret expiry banner shows secrets expiring within 30 days (API ssl_expiring uses 14); at most 3 agents listed. Recommendation: 14 days to match SSL, 3 agents per mockup.

## T-177 (archived environments)
- Janitor audit rows use AUDIT_SOURCE = 'api' (no 'system' source exists). Recommendation: add a 'system' source later; 'api' is acceptable for now.
- Secret values bound to an archived environment are hidden (ARCHIVED_VALUE_PLACES = 'hidden'). Recommendation: keep hidden.
- Telegram bot_token secret references are not counted as uses (only webhook signing secrets). Recommendation: count them in a follow-up.

## T-296 (maintenance and archived environments)
- A member with access to every environment still sees maintenance windows naming a service that lives only in an archived environment (windows are company-wide, services are not archived). Recommendation: keep showing them; they expire on their own.

## T-345 (channels)
- Deleting a channel that an escalation policy step targets: interim refuse with 409 naming the policies (alternative: detach, which rewrites on-call policies). Recommendation: keep refuse.
- "Test every channel" skips disabled channels; cap 20 channels per call, 4 at once, 50 s. Recommendation: keep.
- Delivery counters: 24 h window, read bounded to the newest 20 000 outbox rows (marked "truncated" above that). Recommendation: keep; add an index later if large companies need exact numbers.

## T-340 (swap notices, reminders, burn alerts)
- Swap notice not sent when the shift started more than 60 minutes ago or already ended (T-260 m3). Recommendation: keep 60 min.
- Which personal rule applies to swap notices and shift reminders: interim 'warning' (quiet hours apply; a step pushed beyond 60 min is dropped). Recommendation: treat swap requests as 'warning' but deliver after quiet hours instead of dropping.
- A person's "only on my shift" rule does not block their own swap notice or reminder. Recommendation: keep.
- The scheduled sends (digest, reminders, burn) are off by default (WORKER_SCHEDULED_SENDS); recommendation: on in production once deployed.

## T-351 (R1 on-call web)
- No way to delete an on-call override: API.md has no DELETE /schedules/{id}/overrides/{id} and the mockup shows none. Recommendation: add the endpoint (admin/engineer, audited) and a delete action.
- Reordering a rotation has no version check (last save wins). Recommendation: add an expected version to PATCH layers and answer 409 conflict; the web already handles it.
- No vacation calendar: the only "vacation" today is a member who left the company. Recommendation: leave until the owner wants a calendar.

## Found during T-335 (data correctness, being fixed tonight)
- The notifier did not treat an on-call member who left the company as on vacation: a schedule target resolved to the departed person and the cover was never paged. Fix in progress (T-335), no decision needed; reported for awareness.
- (T-177) Deleting, renaming or retyping a secret that a webhook channel signs with is refused with 409, while a secret used by a check may still be deleted. Recommendation: keep refusing for webhook signing secrets.

## T-344 (menu)
- The handoff does not say where «Настройки» leads: it opens the first settings page the member may open (today «Все проверки»). Recommendation: keep.
- Screens the spec menu does not list (dependency graph, analytics, SLO, maintenance, escalation policies, imports, templates, security, sessions) are reachable through ⌘K and a few in-page links. Recommendation: confirm this is the intended navigation.

## T-238 (archived environments, rest)
- A member PATCH may keep an archived environment the member already has, even as the only one left (a restore brings it back). Recommendation: allow (it grants nothing while archived).
- A member scoped only to archived environments: viewing routes answer 403; environment actions answer each handler's own 404. Recommendation: keep.
- The scope janitor runs every 60 s over at most 10 companies (about 10 h for a full pass over 6000 companies). Recommendation: keep; strips are not time-critical.

## T-213 (unverified-domain limits on services changes and domain removal)
- **Revoked domain (Q-06):** when a confirmed domain's proof disappears (manual "check" on the domains screen, and soon automatically by the T-277 re-verification sweep), its confirmation is revoked, but the fast cloud checks on that host keep running; a revoked domain can then be deleted without any judgement. Options: (a) pause those checks (needs a paused state = schema change), (b) keep them running (today), (c) keep the confirmation on proof loss (onProofGone: 'keep'). Recommendation: (a) pause, in a follow-up task T-353 once you decide.
- **Restore can now be refused** (domain_not_verified / limit_reached) if the restored environment's checks would breach the unverified-domain limits; Q-65 said "comes back as it was". Recommendation: keep the refusal (the limits are the anti-abuse rule), the error tells what to fix.
- Interim: PUT envs re-judges only checks that newly reach an unconfirmed host (T-200 re-judged all); DELETE of a confirmed domain is refused above 20 000 checks in the company (fail closed).

## T-277 (periodic re-verification of confirmed domains)
- Interim timing: re-probe every 6 h, release a confirmation after 72 h of a definitely missing proof (env DOMAIN_REVERIFY_INTERVAL_HOURS / _GRACE_HOURS). Transient DNS/HTTP failures never count. Recommendation: keep 6 h / 72 h.
- A file-confirmed host that now resolves only into Dozor's own or denied addresses is never released (Q-24 deny list). Recommendation: accept until Q-24 is answered.
- Visible effect: deleting (or losing) a domain now unpublishes, within one pass, the custom domain of any status page only that domain covered. Recommendation: keep (otherwise the name stays blocked for its new owner); add a notice in the UI later.
- Worker jobs write audit source `api` (interim) until a `system` source exists (T-152 / Q-62).

## T-244 (onboarding O3/O4)
- O3 "http status before the service exists": the API tests an HTTP check only against a saved service (service_id). Built: tcp probe before saving, real HTTP probe right after "Добавить N сервисов" (one extra "Дальше" click). Alternative: allow POST /checks/test by full URL without service_id (backend change). Recommendation: keep as built.
- A non-2xx answer after saving still keeps the service and check (with a note). Should it block creating the check? Recommendation: keep (the check will simply show the failure).
- Step 4 (notifications) has no mockup; built from the existing channel dialog. A new channel is not added to routes, so no events go to it until routing is set in "Уведомления". Which events should a new channel get by default? Recommendation: critical incidents by default.

## T-269 (status page contracts)
- A status-page update naming a component id that is not on the page: refused with 400 (built) or ignored and treated as a new component? Recommendation: refuse (safer, clear error).

## T-211 (request body limits)
- Heartbeat pings (`POST /heartbeat/{token}[/start|/finish|/fail]`): a body up to 64 bytes is accepted and dropped, so `curl -d status=ok` works; a larger body gets 413. Should a heartbeat accept a payload such as the job's log output (as healthchecks.io does, e.g. up to 10–100 KB, stored with the ping)? The spec does not say. Recommendation: not now (no storage or UI for it in the handoff); revisit with the heartbeat check page.

## T-274 (status feed days, subscriber cap)
- The status page has no time zone of its own. Day bars now follow the company's time zone (`orgs.timezone`, UTC if unknown); the alternative is UTC for every page, or a time zone field on the page. Note: the public status app still prints times in UTC. Recommendation: company zone now; a page field later if customers ask.
- Subscriber cap per page: placeholder 10 000, counting confirmed subscribers only (unconfirmed requests do not hold a place, so the cap reveals nothing about who is subscribed). Recommendation: keep 10 000 for the free service.
- On a full page an already-subscribed address asking again gets the same 409 as a new one (no "manage" mail), so the answer does not reveal who is subscribed. Recommendation: keep.

## T-203 (public resolvers for check test runs)
- With `CLOUD_PROBE_RESOLVERS` unset, every hostname a customer types into a check test run goes to Cloudflare (1.1.1.1, 1.0.0.1); DNS checks without a resolver already ask 1.1.1.1 (Q-53). Alternatives: another public resolver (Quad9 9.9.9.9 has a no-logging policy), or Dozor's own recursive resolver on a separate public network. Recommendation: keep 1.1.1.1/1.0.0.1 for now, mention it in the privacy policy; consider an own resolver before launch.
- Production deploy must set `CLOUD_PROBE_DENY_CIDRS` (Dozor's public, load-balancer and NAT64 ranges); the API refuses to start without it. Who owns this list in ops?

## T-205 (verify-email password outcome) — for the mobile session
- The iOS and Android apps never send the sign-up password to verify-email (apps/ios/Core/Models/Models.swift:71, apps/android/.../HttpAuthSource.kt:32). So every sign-up from the apps clears the password and mails a reset link, and the app says nothing. Since T-205 the answer carries `password_kept`, so the apps can send the password and show the notice. Fix it in the mobile work?
- New web texts (no wording in the spec), Russian first: `verifyPasswordMismatchText` («Пароль, введённый при регистрации, не совпал с сохранённым для этого адреса: возможно, с этой почтой уже регистрировался кто-то другой. Мы сбросили пароль и отправили на почту ссылку для установки нового. Вы уже вошли в аккаунт.») and `verifyPasswordUnknownText` («Вы уже вошли в аккаунт. Если на почту пришло письмо со ссылкой для установки нового пароля, пароль из регистрации не сохранился: задайте новый по этой ссылке.»). Is the copy OK?

## T-323 (deploy metrics during a full outage)
- After the p95 fix, an hour in which every probe timed out has no latency, so the deploy screen's 24h/7d point series skips it (the contract requires p50/p95/p99 per point; the raw 1h path already skipped such minutes). The outage then is not visible as a point on the error chart, only in the summary. Should such hours appear as points with an error rate and empty latencies (contract change)?

## T-334 (default notification templates)
- The template editor now opens with Dozor's built-in text (the worker's lines) in the editor's language. The N5 mockup example (`🔴 CRITICAL — {{env.name}} …` with cause, regions, on-call) was not used: the spec .md files give no default text and the renderer never fills cause/regions/on-call. Keep the built-in lines as the default?

## T-314 (push token ownership) — for the mobile session
- APNs notices without an incident (round_invalid, escalation_invalid) carry no recipient id, so the account now signed in on a phone may still see such alert text addressed to the previous account until the new account's app registers. On iOS the system draws alert pushes itself (no Notification Service Extension), so the recipient only lets the app refuse actions and in-app banners. Add a root-level `recipient` to every APNs payload (contract change) as part of T-317?
- Q-116(4) is still open: should the apps unregister their device on sign-out (DELETE /me/devices/{id})?

## T-253 («Проверить сейчас»)
- Cloud locations: today a check that runs only from the cloud answers 409 to the button. Hide the button for such checks, or make cloud locations run on demand too (a worker path, a new task)? Recommendation: hide it for cloud-only checks now.
- Who may press it: engineer and up with the right to change the check, people only. Allow API tokens with checks write? Allow viewers? Recommendation: keep as is.
- Interim numbers: 10 per person and 60 per company per minute (per API process), at once 1 per person / 4 per company / 20 per process, one run per agent and check per 10 s, 5 s wait for the holding process. Confirm or change.
- Should a manual run feed the incident engine and the flapping guard like a scheduled result, and should the app be told when the result arrives (WebSocket) or only after a refresh?

## T-209 (heartbeat ping URL)
- A member limited to some environments sees the ping URL only when they cover every environment of the check (the same rule as «Проверить сейчас»). Recommendation: keep.
- Creating a heartbeat no longer returns its URL; it is shown only through the audited reveal (one audit entry per click in X5). Recommendation: keep.

## T-300 (Telegram channels, Q-114 interim)
- Until Q-114 is answered the shared bot sends nothing: only channels with the company's own bot are delivered; shared-bot channels and personal Telegram contacts (also on the admins page) are skipped with a log code only. A company that routes critical alerts only to a shared-bot channel gets no page and no X8 banner, only a worker log line. Is that acceptable for now, or should the shared bot be switched on (one constant in audience.ts plus the notice senders in core/index.ts)? Recommendation: answer Q-114 before the first real customer uses Telegram.
- Q-24: the variable names `NOTIFIER_TELEGRAM` and `TELEGRAM_BOT_TOKEN` stay provisional.

## T-261 (on-call swaps)
- Who may decline or cancel a swap request? Today only the two people in it (the one asked declines, the one asking cancels); an owner or admin gets 403 acting for others. Should admins be able to cancel any request? Recommendation: keep, add an admin cancel later if asked.
- Q-109 now covers four endpoints (create, accept, decline, cancel all need schedules.manage, i.e. engineer of every environment): a viewer or a limited engineer can be in a rotation and be asked for a swap but can never accept or decline it.

## T-364 (company push channel)
- Whom does a company channel of type `push` (G3 «Push в приложение», routing column Push) reach when it is on the routing matrix or a policy step: (a) the people paged by the current step (they already get push through their personal rules), (b) whoever is on call now, (c) every member with a registered device? Should it bypass personal rules and quiet hours? Interim (T-364): nothing is sent, the worker logs `notifier.push_channel_unsupported`; before T-364 it fell into the email branch (and with stray addresses in its config even sent email). Also: should the API refuse or warn when such a channel is saved? Note for Q-21: under `intersection` a concrete push channel would drop the paged people's personal push (core routing.ts).  Under `priority`/`only` a usable company push channel in an earlier source would end the walk, so the people would get no page at all.

## T-301 (Telegram buttons and webhook secrets)
- How long does `TELEGRAM_CALLBACK_KEYS` stay on the API after the T-301 deploy? While it is set, «Беру» buttons sent by T-053 workers still work; once it is unset they answer «Кнопка недействительна», and a later release removes the legacy code. There is no default in code. Recommendation: a few days after the last T-053 worker stops.
- After the API deploy every company bot answers 401 until its channel is saved or tested once (its webhook secret changed on purpose). Under Q-114 interim company bots are the only paged Telegram path. Acceptable while nothing is in production, or should a one-off re-registration job come first?

## T-302 (linking a Telegram account)
- A Telegram account already linked to another Dozor account is today linked to both. Keep both, refuse, or move ("last account owns", like push devices, DECISIONS 2026-12-10 `device_claims`; refusing or moving needs a cross-account index migration)? Related: the `/start` reply «Telegram подключён к вашему аккаунту Dozor» does not name the account, so a person tricked into opening someone else's link links their Telegram to that account without noticing; naming it (e.g. a masked e-mail) would show it to whoever opens a forwarded link. Recommendation: move (last account owns) and name the account masked.
- A link and the Telegram contact survive session revocation and password change; a stolen session can link the thief's Telegram within 10 minutes and keep receiving personal alerts and personal ack buttons (no unlink route; same accepted risk as push devices until Q-116(4)). Should "sign out other sessions" and a password change drop the Telegram contact?
- Link lifetime 10 minutes (like the pairing code), only the newest link works, one Telegram contact per person (re-linking replaces it), and one sendMessage reply to `/start` under the Q-114 interim: confirm. Q-24: `TELEGRAM_BOT_USERNAME` is provisional.

## Owner answers of 2026-12-21
- Q-46: yes, as recommended (web follows the API as built; API adds `GET /me/orgs`) -> T-374.
- Q-45: yes, as recommended (tokens retuned to WCAG AA in both themes) -> T-376.

- Q-124..Q-128 (2026-12-21): recommendations accepted. Q-124: Terraform registry namespace at publication; the panel notes "managed by Terraform" and asks to confirm (T-402). Q-125: unconfirmed traffic edge when a discovered host:port matches another service address (T-401). Q-126: Google code scanner for Android QR sign-in, dependency approved (T-403). Q-127: Android tablet layout now (T-404), Wear OS later. Q-128: "Позвать на помощь" pages the next escalation level with a note (T-405).

## T-366 (Node 26)
- Q-129: agents installed directly on customer machines (without Docker) still need only Node.js 22.12+ (bundle target node22); the Docker agent image, CI, dev and production are on Node 26.15.1. With the Node 22 CI job gone nothing runs the agent on 22 any more. Recommendation: keep the 22.12 floor for customer hosts (customers often cannot upgrade Node quickly) and add a small CI job that runs @dozor/checkers and @dozor/agent on Node 22.12. Alternative: raise the customer floor to Node 26.

## T-391 (O4 discovered services)
- Q-130: what «добавить» on a discovered item creates is not in the spec. Built (interim, one constant DISCOVERY_QUICK_ADD): a service of the found type named host:port without an address, in production if the agent serves it (else the agent's first environment), plus a TCP check of host:port from this agent only. A real postgres/redis/rabbitmq/kafka check needs credentials, so it is left to the services section. Recommendation: keep this.

## T-412 (agent discovery networks)
- Q-131: may an agent be told to scan public address ranges? Neither the T3 page nor the agent refuses them today; scanning a public range from a customer's network would port-scan third parties. Built (interim, T-412): only private ranges (RFC 1918 and 100.64.0.0/10), IPv4, no host bits, at most 100 networks and 4096 addresses in total (the agent's own limits). Recommendation: keep private only.

## T-382 (company-required 2FA)
- Q-132: who and what the company 2FA requirement binds. Built (interim, constants SHIPPED_COMPANY_MFA / SHIPPED_MFA_SWITCH): the owner is bound too; no grace for sessions that exist when it is switched on (refused from their next company request; a grace needs a new column); the owner can switch it on only after setting up their own 2FA (backup codes alone do not count); switching off is never refused. Open: should one-time action tokens (push/Telegram) and API tokens created by a member without 2FA be refused too, and should /me/mfa/disable be refused for a member of a company that requires 2FA? Recommendation: keep the interim rules; refuse /me/mfa/disable while any company of the member requires 2FA; leave API tokens and action tokens working (they are already bound to a person who signed in). Also built (interim) and part of this question: the Telegram «Беру» acknowledgement (public webhook, acts as the linked member) is not bound by the requirement, like the other one-time actions; a member without 2FA cannot leave the company until they set it up (no company route is exempt); worker notifications still deliver incident content to members without 2FA; if the owner disables their own TOTP at the moment they switch the requirement on, they lock themselves out of the company until they set it up again.

## T-395 (Android M5 switches)
- Q-133: switching off "Critical" or "Warning" in M5 (iOS and Android) deletes the personal rule of that severity, and under the interim worker policy (withoutRule: all_verified_contacts, T-221) a person without a rule is notified on every verified contact at once - "off" means louder, not silent. The contract cannot express "do not notify me" (a rule needs at least one step). Built (interim): iOS parity, the mapping is one function. Options: (a) "off" keeps a minimal rule (push only); (b) add an explicit "muted" rule to the contract and the worker; (c) hide the severity switches and keep only the X1 rule editor. Recommendation: (a) now, (b) if muting is wanted.

## T-367 (on-call overrides)
- Q-134: deleting an override (built as the executor chose): (1) an override that has ended cannot be deleted (409), so who was on call stays on record; (2) deleting a running override removes the whole row, its past part included (shortening it to "now" needs an UPDATE grant, a migration); (3) an override made by an accepted swap can be deleted, the swap stays "accepted" and nobody is notified; (4) expected_members on PATCH layers is optional for old clients (the web always sends it). Recommendation: keep (1), (2), (4) as built; for (3) notify both people of the swap later if wanted.

## T-383 (ownership transfer)
- Q-135: (1) no re-authentication or second factor is asked for the transfer and nobody is notified, so a hijacked owner session can hand the company to a cooperating admin with one request. Recommendation: require the second factor (or the password) for the transfer and e-mail the old and new owner through the outbox. (2) In a company that requires 2FA, the new owner without 2FA is blocked from company pages until they enable it (the policy holds); recommendation: refuse the transfer to an admin without 2FA in such a company. (3) The former owner becomes admin (interim); recommendation: keep.

**Answered 2026-12-23 (owner accepted the recommendations):** Q-24, Q-63, Q-58 (secret part), Q-20, Q-12, Q-23, Q-59 (401/403 part), Q-86, Q-129, Q-130, Q-131, Q-132, Q-133, Q-134, Q-135 - see DECISIONS.md 2026-12-23; tasks T-420..T-424.

## T-371 (Telegram link moves)
- Q-136: when a Telegram account is linked to a new Dozor account, the previous account loses it silently (no message, no audit on its side; the same as device_claims). A forwarded link could take Telegram alerts away from an on-call person; the only signal is the masked e-mail in the bot's reply. Recommendation: e-mail the previous account "Telegram отключён от вашего аккаунта" through the outbox (small follow-up).

## T-420 (ownership transfer hardening)
- Q-137: an owner who signs in only through OAuth (no password) and has no 2FA cannot confirm a transfer; today the only way is to turn on 2FA. Recommendation: keep it (2FA is a minute to set up and is the stronger factor).
  **Answered 2026-12-23: recommendation accepted** (keep: an OAuth-only owner turns on 2FA to transfer).

## T-082 (AI)
- Q-138: eu companies go to the global Anthropic endpoint, with no EU-only processing (inference geography). Must eu incident data be processed only in the EU? Recommendation: keep the global endpoint for now (the scrub step removes personal data and IPs); revisit before a paying EU customer.
  **Answered 2026-12-23: recommendation accepted** (global endpoint for now; revisit before a paying EU customer).

## T-387 (on-call layer settings)
- Q-139: the schedule handover (weekday and time, e.g. "пт 10:00") can be set only when the schedule is created; changing it today means deleting the schedule (losing overrides, swaps, history). To allow editing, a rule is needed for the rotation when the weekday changes. Recommendation: the change takes effect from the next handover after now; the current shift is extended or shortened to the new handover, then the rotation continues in the same member order (past shifts are not redrawn). Task T-429 waits for this answer.
  **Answered 2026-12-23: recommendation accepted** (the change applies from the next handover after now; the current shift stretches or shrinks to it; same member order; past shifts not redrawn). T-429 unblocked.
- Q-142 (found during T-429): "past shifts not redrawn" needs a rotation-epoch table, an engine change and every schedule reader (a migration). **Answered 2026-12-23: as in Q-140** — no migration; the anchor moves, the current shift and the future follow the new handover, each layer's member list is rotated cyclically so the order continues, and past shifts on the timeline redraw (the dialog warns).
- Q-140: changing the shift length or reserve lag recomputes the rotation from the schedule's start date, so past shifts on the timeline redraw and the person on call now may change at once (the dialog warns). Recommendation: keep it for v1 (same as the member-order change from T-367).
  **Answered 2026-12-23: recommendation accepted** (keep the recompute from the start date for v1).

## T-329 (retention)
- Q-141: how long finished outbox rows (sent alerts, mails, webhooks; the delivery log) are kept. The spec gives no number; the janitor prunes nothing until it is set (`outboxRetentionMs`). Recommendation: 30 days (the same as raw check results, Q-62), enough to investigate a missed alert.
  **Answered 2026-12-23: keep forever** (lists are paginated). T-329 removes outbox pruning; dozor_system gets no right to delete finished outbox rows.

## T-121 (security review of the whole service, 2026-12-23 night)
- Q-143: database backups (`infra/prod/backup/backup.sh`) are plain `pg_dump` files, and the runbook says to copy them off-site. A dump holds every company's personal data and the password hashes. Encrypting them needs a tool in the backup image, which is a new dependency. Recommendation: `age` (small, modern). The server holds only the public key, the private key is kept off the server, and `restore` takes it from the operator. Until you answer, keep backups on encrypted storage only.
- Q-144: Telegram linking is "the last linker wins" (T-371). Someone can send an on-call person their own link, and if that person presses Start, their Telegram moves to the other account. Personal pages then stop, and in a shared company chat their «Беру» presses count as the other person's acks. Since T-425 the previous account gets a mail. Recommendation: when the id is already linked to another Dozor account, the bot asks for one more tap ("Перенести Telegram на аккаунт c***@d.ru?") before moving it.
- Q-145: an OAuth sign-in (Google/GitHub) with a verified e-mail equal to an existing Dozor account is linked to that account automatically. Example: a re-registered expired company domain. TOTP still applies if it is on. Recommendation: if the account has a password, ask for it (or an e-mail code) once before linking a new provider.

## T-434 (mail abuse limits)
- Q-146: the hourly budget for sign-up/reset mail is per API process. With several API replicas each has its own budget. A shared budget in Redis (T-438) means connecting the API to Redis: the `ioredis` package is already declared in `apps/api`, but the API has no Redis connection today, and compose passes `REDIS_URL` only to the worker. That is new infrastructure wiring (env, TLS client certificate, a Redis user for the API). Recommendation: your server runs one API process, so the process budget is already the whole budget. Keep T-438 parked until a second API replica appears.
  **Answered 2026-12-24: park T-438** until a second API replica appears.

## T-207 (operator panel on the real API, 2026-12-24)
- Q-147: the Q5 menu has "Объявления" (announcements), but the handoff has no screen or rules for it. Recommendation: a banner text (ru/en), severity, start/end time, audience (all companies or one), shown at the top of the panel; the operator creates it in the admin panel. Until you answer, the section stays "not connected".

**Answered 2026-12-24 (owner accepted the recommendations):** Q-58 (rest) - tasks T-468..T-471, T-178 unblocked; Q-146 - T-438 parked. See DECISIONS.md 2026-12-24.
