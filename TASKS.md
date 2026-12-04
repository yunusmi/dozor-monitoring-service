> ⚠️ **Generated file — human-readable table only.** The source of truth is `.claude/tasks/roadmap.json`. Do not edit by hand: changes are overwritten and the gate turns red.
> Change tasks with `node scripts/harness/tasks.mjs claim|set|add …`; refresh this file with `node scripts/harness/tasks.mjs render --out TASKS.md`.

# Dozor roadmap

**Status legend:** ⬜ TODO · 🟡 IN_PROGRESS · 🔍 IN_REVIEW · ♻️ CHANGES_REQUESTED · ✅ VERIFIED · ⚙️ CONFIGURED · ⛔ BLOCKED · ❌ FAILED · ➖ NOT_APPLICABLE

## Phase -

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-128 | core checks: cron refuses instants outside the Date range or not finite, typed (found during T-108) | backend | T-108 | ⚙️ CONFIGURED | review ACCEPT (a9a325de45d74615e): core 1125/1125, lint, typecheck, check-diff OK; merged |  |
| T-129 | core rbac: API tokens follow the action transition table (found during T-108) | backend | T-108 | ⚙️ CONFIGURED | review round 2 ACCEPT (a05dc404105550061) at 6515ae9; merged fe00975; core on main lint/typecheck OK, tests 1139/1139; checks.test is a create-shaped draft probe (API guide at rbac.ts:412) |  |
| T-130 | core notify: review minors of T-108 (sanitize and value_cut) | backend | T-108 | ⚙️ CONFIGURED | review ACCEPT (a002ffa3dea81b12f) + M1-M3 fixed in 0470dd6; core 1124 tests; merged 8df880f |  |
| T-131 | Web service page: tab links to deploys K5, metrics K3 and heartbeat X5 (after T-081 and T-076 merge) | frontend | T-081, T-076, T-126, T-040 | ⚙️ CONFIGURED | round 2 review ACCEPT (a61b15177ebd4a703) at 82aafea; merged 4aba06d; services 73/73; web suite on main green (rerun 60/60 on action-key+incidents) |  |
| T-166 | API checks: CRUD, POST /checks/test with SSRF protection, SSL check auto-created per https host, secret references (split from T-032) | backend | T-032, T-033, T-034, T-144 | ⬜ TODO |  |  |
| T-167 | Web screens of T-038, T-039, T-040, T-041, T-064, T-076 against the real services/checks endpoints (split from T-032) | frontend | T-032, T-166 | ⬜ TODO |  |  |
| T-171 | Worker cloud check runner: isolated execution (child process or worker thread with limits), same secret header rule as the API, heartbeat evaluation (split from T-035) | backend | T-035 | 🟡 IN_PROGRESS |  |  |
| T-172 | Realtime relay from RabbitMQ to the API bus: validate and lowercase access/session/event messages (split from T-035, T-056 review L5) | backend | T-035, T-056 | 🔍 IN_REVIEW |  |  |

## Phase 1 — Harness and preparation

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-002 | Guard: cover PowerShell and Git Bash drive paths | claude |  | ♻️ CHANGES_REQUESTED | 2026-12-02 claims round 3: everything asked was fixed (04df2e4); B1 and follow-ups recorded; the owner froze harness work, so they wait |  |
| T-006 | Fill harness placeholders: CLAUDE.md, agents, rules, docs (status, decisions, dependencies) | orchestrator |  | ♻️ CHANGES_REQUESTED | no placeholders left in CLAUDE.md, agents, rules; gate GREEN; tasks.mjs validate ok |  |
| T-007 | Gate: rename hides the source path, zero checks are green, junction start, empty --base, lookup of programs in the current directory (found during T-004) | orchestrator | T-005 | ⚙️ CONFIGURED | review round 2 ACCEPT (a259e3eb341b5aeaa); harness tests 2290 (2288 pass, 0 fail, 2 skipped) at d1432bf; main since then only tracker/docs; check-diff OK |  |
| T-097 | Data checkers follow the reworked config contract (found during T-024) | backend |  | ⚙️ CONFIGURED | merged together with T-024 and T-098 |  |
| T-098 | Infrastructure checkers follow the reworked config contract (found during T-024) | backend |  | ⚙️ CONFIGURED | c94b648: kafka, k8s, node follow the contract; 1294 tests of the three folders (agent's report); merged ff573d9 |  |
| T-096 | Data checkers: follow-ups of the T-097 review | backend | T-097 | ⚙️ CONFIGURED | merged; checkers tests on main after the merge |  |
| T-095 | Incident engine: follow-ups of the T-012 review round 5 | backend | T-012 | ⚙️ CONFIGURED | merged; 1077 core tests run by the reviewer, tsc clean (orchestrator) |  |
| T-089 | Web foundation: follow-ups of the T-027 review round 3 | frontend | T-027 | ⚙️ CONFIGURED | merged; 355 web tests run by the reviewer |  |
| T-088 | Web: follow-ups of the T-089 review | frontend | T-089 | ⚙️ CONFIGURED | merged 6a5361d; on main 363 web tests green, tsc clean; main gate GREEN before the merge |  |
| T-079 | Tooling test: the config-folder check counts only its own folder (found by the gate of T-089) | backend | T-020 | ⚙️ CONFIGURED | merged; on main 41 tooling tests green; lint and typecheck of packages/database clean (implementer) |  |
| T-078 | Checker tests: a closed port can be taken by another process on a busy machine (found by the gate of T-095) | backend | T-073 | ⚙️ CONFIGURED | merged; on main src/node 448 tests green; implementer ran 3 times green, lint and typecheck clean |  |
| T-105 | Web: mount the X7/X8 states and banners in the app, X6 search inside the Ctrl+K palette (found during T-067) | frontend | T-067 | ⚙️ CONFIGURED | merged; production build ok on the merged branch (index 83.96 kB gzip, Shell 83.88 kB, budget passed); on main web tests green, tsc clean |  |
| T-106 | Crypto: T-009 review minors (zeroing wording, Cf in TOTP labels, TOTP input normalisation) | backend | T-009 | ⚙️ CONFIGURED | merged; on main 1430 crypto tests green, tsc clean |  |
| T-107 | Web: T-105 review round 2 minors (css-order plugin fails closed, palette ids, test name) | frontend | T-105 | ⚙️ CONFIGURED | merged; branch: lint, typecheck, 427 web tests, production build green (orchestrator); main gate GREEN before the merge |  |
| T-068 | Agent self-update: signed release manifest, no downgrade, real version in version.ts (found during T-075) | backend | T-075, T-070 | ⬜ TODO |  |  |
| T-069 | Agent: flaky scheduler test (scheduler.test.ts:230, values recorded twice; found during the T-075 review) | backend | T-071 | ⚙️ CONFIGURED | merged 0eed5e3; on main 103 agent tests green; 20 runs under load green (implementer) |  |
| T-077 | Web: css-order unlinked check matches only real kit rules (found during the T-107 review) | frontend | T-107 | ⚙️ CONFIGURED | review ACCEPT (a554dbc67018e0ef8) + minors 1-2 fixed in ddcc905; build/build tests 28/28, lint, typecheck, web build; merged c2edab5 |  |
| T-108 | core: behaviour follow-ups of the T-014 and T-017 reviews (split from T-019) | backend | T-019 | ⚙️ CONFIGURED | e |  |
| T-109 | Lint for core: node:test calls as known-safe promises, Intl only in src/time, no ES2023 methods in product code (found during the T-019 review) | backend | T-019 | ⚙️ CONFIGURED | review round 2 ACCEPT (a93f6911a97937210, ad3da78); repo-wide lint 15/15; merged 590d9c3 |  |
| T-114 | Web: feature code gets contract types and toClient through app/api/contracts.ts and app/public (found during the T-042 review) | frontend | T-042 | ⚙️ CONFIGURED | review round 2 ACCEPT (a20589587829c0ed1) at 8168441; merged 33a2d66; on main app/api+secrets 160/160; rule per DECISIONS 2026-12-04 (contract.ts adapters); Secret stays in app/api/contracts.ts as in… |  |
| T-115 | Web: session and environment switcher refresh after an environment is created, copied, renamed or deleted (found during the T-041 review) | frontend | T-041 | ⚙️ CONFIGURED | review ACCEPT (ac8f37fa9f30809c9): lint, typecheck, 879/880 twice with a different unrelated timing flake each run (T-133); merged eb4a4b2; major 1 and minors moved to T-132 |  |
| T-116 | core/incidents: manual restart of a finished escalation plan (planBase), after T-013 step 2 | backend | T-013 | ⚙️ CONFIGURED | merged; on main core 1112 tests green, typecheck clean |  |
| T-117 | Web company X2 and audit log X3; leave the company (found during the T-065 review) | frontend | T-065 | ⚙️ CONFIGURED | review round 2 ACCEPT (a72edee34a7e63855, 050c921): lint, typecheck, 40/40 tests; merged c32d112 |  |
| T-118 | Web team: review round 2 minors (found during the T-065 review) | frontend | T-065 | ⚙️ CONFIGURED | review round 2 ACCEPT (a12ab131ad99eac88, b00758b): team 71/71, lint, typecheck, check-diff OK; merged; the team item of T-133 done here |  |
| T-119 | UI kit: light theme contrast of ghost and primary buttons, outline tag and card kicker; axe region on narrow layouts (found by the T-057 live check) | frontend | T-026 | ⚙️ CONFIGURED | review round 2 ACCEPT (af8b54cb4162cfe06) at c67f3ae; merged 2b543dc; ui on main lint/typecheck OK, 560/560 |  |
| T-123 | Web incidents: review round 2 nits (found during the T-057 review) | frontend | T-057 | ⚙️ CONFIGURED | n |  |
| T-124 | Contracts: escalation policy repeat_pause_min (Q-19) and version, policy snapshot ids, onNobody notify_admins in core (found during T-063) | backend | T-063, T-013 | ⚙️ CONFIGURED | review ACCEPT (a5a88ec275ec9e1da); merged 2968ac4; contracts 248/248, core pass 29/fail 0 on main |  |
| T-125 | Web: desktop notifications fed by the incident stream, tab counter; one QR renderer in the kit (found during the T-066 review) | frontend | T-066, T-036 | ⚙️ CONFIGURED | review round 2 + final fix (0ee073a) checked by the orchestrator; reviewer ae947a7271ee03dfc; merged 8dd3a6a; after main merge web src/app+profile+auth 543/543, tc/build clean, dist grep 0; ui 568 (i… | review (ae947a7271ee03dfc): baseline from stale cached data after an off-shift gap; minors 2-6 |
| T-126 | Web services: review round 2 minors (found during the T-039 review) | frontend | T-039 | ⚙️ CONFIGURED | n |  |
| T-127 | Web overview: review round 2 minors (found during the T-038 review) | frontend | T-038 | ⚙️ CONFIGURED | review ACCEPT (a218b3d8b86bcaaa9): overview 32/32, lint, typecheck, check-diff OK; merged |  |
| T-132 | Web: drop cached queries of an archived environment in the App snapshot effect; T-115 review minors (found during the T-115 review) | frontend | T-115 | ⚙️ CONFIGURED | review round 2 ACCEPT (adc3f356201aaea32) at 245192a; merged 03bc7d6; on main web lint/typecheck OK, environments+session+shell 208/208; minors moved to T-142 |  |
| T-133 | Web: timing flakes under full-suite load (found during the T-115 and T-117 reviews) | frontend | T-115 | ⚙️ CONFIGURED | review ACCEPT (a20589587829c0ed1) at 9bb88d8; merged 9bc5f74 (LF on main); on main incidents+postmortem+services+alerting 235/235; 3x full-suite evidence pending until T-138 makes main green; review … |  |
| T-134 | core slo: move the Intl.DateTimeFormat of slo/day.ts into src/time and drop the lint exemption (found during T-109) | backend | T-109 | ⚙️ CONFIGURED | review ACCEPT (a781a1800d672a87e) + fixes c190d16; merged ffaa3be; core on main lint/typecheck OK, tests 1130/1130 |  |
| T-135 | Web SLO/maintenance/metrics: review round 2 minors (found during the T-081 review) | frontend | T-081 | ⚙️ CONFIGURED | final review ACCEPT (ae38a2af0269540de); merged 9194c6c; web suites on main 726/726 |  |
| T-136 | iOS: wire widgets, watch and iPad of T-104 into project.yml and Core (found during T-104) | mobile | T-104, T-102 | ⚙️ CONFIGURED | review round 2 ACCEPT (a636f92f8477a70c9) at 618b822; merged f71f3b3; check-diff OK 13 files; not compiled (no Xcode): xcodegen, build of 5 targets and xcodebuild test PENDING the owner's Mac | review (a636f92f8477a70c9): syncExtras treats an unknown session as sign-out; openTotal cost and order; queued state in openTotal; N+1 on-call timelines; test gaps |
| T-137 | Web incident page: link to the postmortem N3 (found during T-083) | frontend | T-083 | ⚙️ CONFIGURED | review ACCEPT (a61b15177ebd4a703) at 32c00bf; merged 4ad58d7; incidents 56/56, lint/typecheck OK; has_postmortem gap in Q-71 |  |
| T-138 | Web: main is red after the T-115, T-117 and T-081 merges (audit, company, deploys, states tests) | frontend | T-115, T-117 | ⚙️ CONFIGURED | review ACCEPT (aa833631bcc207bd5) at 69bf103; merged ca9a14d; implementer full web suite after merging main 1268/1268; affected 6 files 127/127 in review; main full suite rerun in progress |  |
| T-139 | core heartbeat: integer instants in evaluateHeartbeat and validateHeartbeatConfig; stale cron test comment (found during the T-128 review) | backend | T-128 | ⚙️ CONFIGURED | review round 2 ACCEPT (a2c4033c2e3d485a2) at 885ce85; merged 15e6099; core on main lint/typecheck OK, tests 1134/1134; validateHeartbeatConfig now rejects nowMs < 0 (same bound as evaluateHeartbeat) |  |
| T-140 | Web shell: the narrow bottom actions slot is a landmark (axe region at 390px, found during T-119) | frontend | T-119 | ⚙️ CONFIGURED | review ACCEPT (a37932adc9f886452); merged 8dbafa6; check-diff OK 3 files |  |
| T-141 | Web checks and postmortem: review minors (found during T-040 and T-083) | frontend | T-040, T-083 | ⚙️ CONFIGURED | review ACCEPT (af38e6cac764e9ab9) at 59cbed2; merged 09539cd; on main checks+postmortem 149/149; lint/typecheck clean in review |  |
| T-142 | Web environments: review round 2 minors (found during T-132) | frontend | T-132, T-114 | ⚙️ CONFIGURED | review ACCEPT (a7384d31d1bdfa1d0); merged 1a0de76; environments 71/71 in review run |  |
| T-143 | API: production bundle lists the modules (found during T-025) | backend | T-025 | ⚙️ CONFIGURED | review ACCEPT (a1fbd2bc1be096006) + follow-ups 68a62b0; merged 1c17425; api 73/73 and build OK on main |  |
| T-144 | Contracts: endpoint descriptor carries the core action (found during T-025) | backend | T-025, T-147, T-151 | ⚙️ CONFIGURED | review ACCEPT (a9c8ef8da942e8156); merged; after main merge contracts 253/253, api 272/272, web typecheck clean; integration 96/96 on t251/t252 (implementer); check-diff OK 34 files; follow-ups T-165… |  |
| T-145 | Database: re-export Op for modules, README audit diff line (found during T-025) | backend | T-025 | ⚙️ CONFIGURED | orchestrator review of the diff (Op re-export from @dozor/database/client, pagination uses Op, op.test, README audit diff and nested timeout lines); merged 3d091a2; after main merge api 277/277, data… |  |
| T-146 | API: per-caller in-flight cap, TRUSTED_PROXIES, custom DB CA (found during the T-025 security review) | backend | T-025, T-151 | ⚙️ CONFIGURED | security review round 2 ACCEPT (a5fb6d837655cb496); after main merge tc 0, lint 0, unit 357/357, IT 108/108 (t251/t252), check-diff OK 9 files | security review (a5fb6d837655cb496): path_token pings share an in-flight bucket; anonymous callers uncapped; default 6 too tight; minors |
| T-151 | API foundation hooks for realtime (found during T-056): ws adapter, afterCommit, exports, modules check | backend | T-025 | ⚙️ CONFIGURED | review ACCEPT (a99049d4344305aea); merged 478e137; check-diff OK 13 files; api 72/72, integration 26/26, gate green |  |
| T-152 | Audit sources per Q-62 (found during T-150): telegram, push, system in contracts, database and the action-token principal; usage descriptor in contracts | backend | T-151, T-023, T-150, T-146 | ⬜ TODO |  |  |
| T-153 | SLO and analytics contract gaps (found during T-149): observed_min, series, analytics records, no-data burn rates, analytics.view for limited members | backend | T-149, T-147 | 🔍 IN_REVIEW |  |  |
| T-154 | Service deploys list and metrics endpoints, deployed_by optional for sessions (found during T-080) | backend | T-080, T-023 | 🔍 IN_REVIEW |  |  |
| T-155 | Crypto: password test refuses digits from the worktree path in the stack (found during T-124) | backend |  | ⚙️ CONFIGURED | review ACCEPT (a50ae51b0fccfa33a); merged 0a29c46; crypto 1430/1430 on main |  |
| T-156 | Web policies: simulation pages admins when nobody is on call, shows the fallback, reads version (found during T-124) | frontend | T-124 | ⚙️ CONFIGURED | review ACCEPT (acb443606f07b3581); merged 57a0da8; policies + contracts-boundary 49/49 after main merge, web tsc clean; check-diff OK 9 files |  |
| T-157 | Escalation policy version starts at 1 in the database and at 0 in the contract: align (found during T-124) | backend | T-023, T-124 | ⚙️ CONFIGURED | review ACCEPT (afa8dc1fc48aa0b3c); merged; after main merge contracts 253/253, core fail 0, web policies 40/41 under load with the 20-level editing test passing alone (load flake); check-diff OK 10 f… |  |
| T-158 | Orgs follow-ups (found during T-031): invite list/resend/revoke, invite teams, accept route, invite mail, leave for limited members | backend | T-031, T-030, T-147, T-056, T-151 | ⬜ TODO |  |  |
| T-159 | Secrets follow-ups (found during T-033): checkers export the header rule, contract ca_expires_at, secret_values not_after, used_by column decision | backend | T-033 | ⚙️ CONFIGURED | review ACCEPT (ae5cc02c16c53baa7); merged b744294; after main merge api 277/277, contracts 253/253, tc clean; checkers 3187/3187 (implementer); check-diff OK 7 files; item 4 moved to T-169 |  |
| T-147 | Core + API: viewer object routes for limited members (found during the T-025 review I1) | backend | T-025 | ⚙️ CONFIGURED | security review ACCEPT after fail-closed fix (a591348); merged cb8fd79; api 117/117 and tc clean after main merge, core tests fail 0; check-diff OK 5 files |  |
| T-148 | Web test setup: one async wait timeout and named demo ids (found during T-138) | frontend | T-138 | ⚙️ CONFIGURED | review ACCEPT (a67a0818af51f76a7); merged e9349a4; web suites on main 726/726 |  |
| T-161 | iOS: dozor:// URL and dev.dozor.incident user activity routing to tabs and incidents (found during T-136) | mobile | T-136 | ⚙️ CONFIGURED | review ACCEPT (a8ed33fd78f97bbde) at 3cd3a2c; merged; not compiled (no Xcode): build, XCTest and the cold-start widget check PENDING the owner's Mac; minors: sheet vs critical-alert cover, iPad split… |  |
| T-162 | Auth contracts and exports (found during T-030): auth/me descriptors move to contracts (remember, forgot/refresh audited:false, logout, refresh, pairing expiry, DELETE /me/sessions, password change, … | backend | T-030, T-144 | ⬜ TODO |  |  |
| T-163 | Web: environment copy placeholders use example.com, not the demo customer domain padelapp.club (found during the T-036 build check) | frontend |  | ⚙️ CONFIGURED | orchestrator review of the 4-string diff (RU/EN placeholders to example.com); environments 71/71, lint/tc/build clean, dist grep padelapp 0; merged |  |
| T-164 | Web auth: password reset reads the token from the URL fragment (#token=), not the query (found during the T-030 security review) | frontend | T-030, T-125 | ⬜ TODO |  |  |
| T-165 | Tokens: implement Authenticator.reread, fix the token/membership lock order, drop route-level actions (found during T-144) | backend | T-144 | ⚙️ CONFIGURED | review ACCEPT (ae2afba48d1aa4f25), minors fixed in 7036d19; merged 6b41c50; after main merge api 275/275, tc clean; integration 97/97 on t150 (implementer); check-diff OK 8 files |  |
| T-168 | Web: move helpers shared by agents, heartbeat and graph (useActor, scope, subjectOf, list error state) into app/public or a shared helper (found during T-076 review, left by T-125) | frontend | T-125 | ⚙️ CONFIGURED | review ACCEPT (a526c9a245c93156b); merged 277130a; after main merge web agents/heartbeat/graph/profile/app 496/496, tc clean; check-diff OK 12 files; follow-up to T-167 |  |
| T-169 | secret_values.not_after: migration 0003-03 (nullable timestamptz, backfill of ca_cert rows), model attribute; the secrets API fills it on write and lists without decrypting (found during T-159) | backend | T-023, T-159 | 🔍 IN_REVIEW |  |  |
| T-170 | Database: the extension meta-test nested-run timeout is configurable (DOZOR_IT_NESTED_TIMEOUT_MS) and the final gate reruns it on a quiet machine (found during T-023) | backend | T-023 | ⚙️ CONFIGURED | orchestrator review of the diff (DOZOR_IT_NESTED_TIMEOUT_MS feeds INTEGRATION_TIMEOUT_MS and run() default); merged 73be708; database tc and lint clean; the meta-test itself reruns in the final gate |  |
| T-173 | Idempotency request_hash as HMAC under keyring label dozor/v1/mac/idempotency, with a 24h dual-compare against the old SHA-256; README/.env.example list of the T-146 env vars and the per-process limi… | backend | T-146, T-152 | ⬜ TODO |  |  |
| T-174 | Web: a mutation refused with 429 rate_limited by the in-flight gate (refused before the body is read) is retried once after Retry-After with the same idempotency key (found during the T-146 review) | frontend | T-146 | ⚙️ CONFIGURED | review round 2 ACCEPT (a233b5223c98e0a4d); after main merge web api 126/126, tsc 0; check-diff OK 2 files |  |
| T-175 | Dev stand and CI follow-ups: db.sh slot safety, health checks, README warning, CI browser for ui tests, .prettierignore worktrees (found during T-007) | implementer |  | ⚙️ CONFIGURED | review round 2 ACCEPT (adc6103c7624d08d4); db.test.sh all passed after main merge; check-diff OK; the new health SQL applies to the running stand only after the shared postgres container is recreated… |  |
| T-176 | Gate follow-ups (found during T-007): N3-N8 of the T-005 review, gate.test.mjs speed, checker success line for astro check | orchestrator | T-007 | 🔍 IN_REVIEW |  |  |
| T-177 | Archived environments grant nothing anywhere (found during the T-032 review): every reader and validator skips environments.archived_at; the janitor strips archived ids from scopes after 30 days | backend | T-032 | ⬜ TODO |  |  |
| T-178 | Core: SCOPE_SHOWS['services:write'] shows the service, so the services module uses tokenObjectView instead of the T-032 viewer stand-in (blocked by Q-58) | backend | T-032 | ⬜ TODO |  |  |
| T-179 | Environment copy: copy.rules (spec default true) and on-call schedules are copied, or the answer and the audit say they were not (found during the T-032 review) | backend | T-032 | ⬜ TODO |  |  |
| T-180 | astro check in apps/site and apps/status silently checks nothing: @astrojs/check fails to load (@napi-rs/wasm-runtime cannot find @emnapi/core) and astro prints [ERROR] but exits 0 (found during T-17… | implementer |  | ⚙️ CONFIGURED | merged 0ee3a6f; site vitest 23/23, status 14/14, typecheck Result 19/1 files 0 errors, lint 0, status build 0; check-diff OK 6 files. Main checkout node_modules is stale (Q-83): site/status typecheck… |  |
| T-181 | Worker follow-ups from the T-035 review round 2: no consumer registered after stop, claimed copies defer within their slot, confirm timeout shorter than the claim scope | backend | T-035 | ⚙️ CONFIGURED | merged 1c8eae5; worker vitest 55/55, typecheck 0, lint 0; check-diff OK 7 files |  |
| T-182 | Secrets follow-ups from the T-169 review: database README for not_after and the narrowed trigger, deploy note against mixed API versions, batched lazy fill, no false not_a_ca_bundle log | backend | T-169 | ⬜ TODO |  |  |
| T-183 | Services overview follow-ups (found during the T-032 review): p95 not above latency_max, recent ignores no_data, archived list only restorable | backend | T-032 | ⬜ TODO |  |  |
| T-184 | Web: incident event reason environment_archived has an i18n text (found during the T-032 review) | frontend | T-032 | ⬜ TODO |  |  |
| T-185 | SLO /budget judges on observed time (found during the T-153 review): left_pct and used_min on the same basis as the web; docs say approximately | backend | T-153 | ⬜ TODO |  |  |
| T-186 | Index incident_alerts (org_id, first_at) for analytics (found during T-153) | backend | T-153 | ⬜ TODO |  |  |
| T-187 | Worker AMQP heartbeat is ignored (found during the T-172 review): amqplib takes heartbeat only from the URL query | backend | T-181 | ⬜ TODO |  |  |
| T-188 | Realtime across API instances (found during the T-172 review): API-side publish, accessChanged and sessionEnded go through dozor.realtime with echo suppression | backend | T-172 | ⬜ TODO |  |  |
| T-189 | Database ops fixture: policy copies fail core readSnapshot after T-157 made policy version start at 1 (found during T-154; red on main) | backend | T-154 | ⬜ TODO |  |  |

## Phase 2 — Foundation

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-011 | core/checks: assertions, thresholds, cron and heartbeat deadline, jitter | backend | T-010 | ⚙️ CONFIGURED | accepted by the independent review in round 3 and merged; VERIFIED waits for a gate without skipped checks (YAML) |  |
| T-012 | core/incidents: FSM, flapping, location quorum, grouping, cooldown, closing | backend | T-010 | ⚙️ CONFIGURED | merged; tsc clean and 1092 core test marks green in the worktree with main merged (orchestrator) | review round 3 (the extra one): 2 critical (F1 a legal gap of 0 stops all alerting of a check, F2 absorb silences an unacknowledged critical outage) and F3-F8; only the owner lifts the block; Q-55 is… |
| T-013 | core/oncall: rotations, overrides, restrictions, timeline, escalation plan and simulate | backend | T-010 | ⚙️ CONFIGURED | merged 2266083; on main core 1107 tests green, typecheck clean | step 2 (escalation contract) waits for the owner: Q-56, an edited policy and open incidents |
| T-014 | core/notify: backoff, expiry, routing matrix, personal rules, quiet hours, templates | backend | T-010 | ⚙️ CONFIGURED | merged cc80126: core tests exit 0 on main after the merge; gate GREEN only in the branch (agent's report); VERIFIED waits for a full gate on main and the YAML check |  |
| T-015 | core/slo: error budget, burn rate, uptime strips, MTTA/MTTR analytics | backend | T-010 | ⚙️ CONFIGURED | accepted by the independent review in round 3 and merged; VERIFIED waits for a gate without skipped checks (YAML) |  |
| T-016 | core/config: environment copy rewrite, slug, RBAC matrix, dependency graph | backend | T-010 | ⚙️ CONFIGURED | accepted by the independent review in round 3 and merged; VERIFIED waits for a gate without skipped checks (YAML) |  |
| T-020 | Toolchain with dependencies: turbo, TypeScript, ESLint, Vitest, package skeletons | implementer | T-010 | ⚙️ CONFIGURED | ead9071: B1 (.sequelizerc never read), B2 (temp config removed), subfolders and dot-files refused, host postgres only inside a container, 60 s default test timeout; gate GREEN in the branch (agent's … | owner lifted the block on 2026-12-02; waits for a free agent slot (limit 8); the astro part waits for the dependency decision |
| T-021 | Local stand and CI: dev.compose.yml (Timescale, Redis, Mailpit), GitHub Actions | implementer | T-020 | ⚙️ CONFIGURED | review: accepted at 4e3a822. By reading, not verified: CI on GitHub (has never run), an AMQP login as a slot user, a really failed init |  |
| T-022 | Database: access, environments, services, checks, secrets, agents + RLS | backend | T-020, T-021 | ⚙️ CONFIGURED | merged b877b83; orchestrator full integration on 7fa5d1c 1152/1152; implementer 808/808 on the touched files at 96467da; on main 434 unit tests green, tsc clean |  |
| T-023 | Database: results hypertable, incidents, on-call, notifications, status pages, SLO, deploys | backend | T-022 | ⚙️ CONFIGURED | review fixes accepted; merged 449b050; DB integration on t231/t232: 1950/1951, the one failure is the extension meta-test hitting its hard-coded 40 min nested-run limit under load (the same 4 files p… | Q-49 proof (2026-12-02): everything the owner asked holds (no rights of dozor_app on the hypertable, chunks, aggregates, internal tables; views by app.org_id isolate; compression, retention, aggregat… |
| T-024 | Contracts: zod schemas of the REST, WebSocket and agent protocols | backend | T-020 | ⚙️ CONFIGURED | merged into main 2026-12-02 together with the checker follow-ups | retry budget 2 of 2 is used; round 3 found N1-N3, three small edits, no new review round needed (the orchestrator checks the diff); waits for the owner |
| T-025 | API foundation: NestJS (Express), module autoload, tenant transaction, errors, audit, idempotency, rate limit | backend | T-022, T-024, T-019 | ⚙️ CONFIGURED | round 2 ACCEPT general (a23b06433797638f3) and security (aef8f002175c828db); integration 23/23 on dozor_t251/t252; merged a52e8dc; check-diff OK 42 files; api unit 68/68 on main |  |
| T-026 | UI kit: Nocturne tokens, light theme, components | frontend | T-020 | ⚙️ CONFIGURED | merged into main 2026-12-02 together with the checker follow-ups | a critical finding after review round 2 (N1: the browser tests make CI red, needs a CI decision), N2-N13; not merged; waits for the owner |
| T-027 | Web foundation: routing by feature glob, shell, theme, i18n, API client, WebSocket invalidation | frontend | T-024, T-026 | ⚙️ CONFIGURED | merged 582b7c7; demo mode served at 127.0.0.1:5199 | critical findings after review round 2 (B1-B4); gate GREEN at 482c21b with two empty astro steps; not merged; waits for the owner |
| T-028 | Secrets crypto: AES-256-GCM envelope, key rotation, redaction in logs | backend | T-020 | ⚙️ CONFIGURED | cc585fe: the bracket blocker and key lines; 1260 bound-parameter cases in the differential test; merged 84066d5, 1242 crypto tests on main; three PEM-armoured test texts checked: none decodes to a key | retry budget 2 of 2 is used; extra round found X1 (a regression: a value before its name is shown) and X2 (Sequelize optimistic lock error shows values), a few lines each; waits for the owner |
| T-030 | API auth: signup, email code, login, sessions, password reset, MFA, refresh tokens, OAuth, pairing | backend | T-025, T-028, T-029, T-009 | 🔍 IN_REVIEW |  | security review (aaafcb0b222af08e5): OAuth pre-hijack (critical), email-code guessing across codes, pending signup password overwrite, lockout race; minors 5-14 |
| T-031 | API orgs: company, members, roles, invites, leaving (split; tokens and audit are T-150) | backend | T-029, T-016, T-017 | ⚙️ CONFIGURED | round 2 ACCEPT (a9ab62bfefdb88571); merged 46beefd; api 112/112 after main merge, shared integration 50/50 on t251/t252; check-diff OK 14 files |  |
| T-150 | API tokens, token authenticator, audit log, usage and exports (split from T-031) | backend | T-029, T-016, T-017 | ⚙️ CONFIGURED | round 3 ACCEPT (ab550edca0449f599); adapted to T-151 in 5594ea5; merged 2fea3d8; api 167/167, tc/lint clean after main merge; integration 76/76 on t150; check-diff OK 19 files |  |
| T-032 | API services: environments, copy with dry run, services, envs, deps, graph, overview (checks split to T-166, web wiring to T-167) | backend | T-025, T-016, T-034, T-033, T-017, T-147, T-144 | ⚙️ CONFIGURED | merged 3303bc7; api vitest 369/369, typecheck 0, lint 0; core 29/29; integration services+orgs on t032/t032b 36/36; check-diff OK 19 files |  |
| T-033 | API secrets | backend | T-025, T-028 | ⚙️ CONFIGURED | review round 2 ACCEPT (a9b417fbb2eb350a3) at f48d6a6, notes a/c done in 3b5a29a; merged 6df08e9; api 253/253, tc clean after main merge; integration 20/20 on t033; check-diff OK 11 files |  |
| T-034 | Checkers library: HTTP, SSL, DNS, TCP with phases and SSRF protection | backend | T-020, T-011 | ⚙️ CONFIGURED | 73228b8 (N1-N5) and 75b3afb (tests follow the merged contract, a tab in a header value refused as the contract does); merged ebf3356; 3155 checker tests on main | critical findings after review round 2 (C2 a response header ends the process, C3 one-byte chunks block the event loop), I5-I8; not merged; waits for the owner |
| T-035 | Worker foundation: RabbitMQ topology, scheduler with jitter and leader lock, result writer (check runner split to T-171, relay to T-172) | backend | T-023, T-034, T-028, T-033, T-008 | ⚙️ CONFIGURED | review round 2 ACCEPT (a608304898a4cc064); after main merge worker unit 49/49, tc 0, lint 0, IT t035 12/12; check-diff OK 32 files; round-2 minors in T-181 |  |
| T-036 | Web auth: O1, A1-A6 | gemini | T-027, T-024 | ⚙️ CONFIGURED | review round 3 ACCEPT (a20336278e9b50551) at 41be84c; merged 82487af; after main merge web 1442/1443 (overview poll test flaky under load, 32/32 alone), lint/tc/build clean; dist grep: only padelapp … |  |
| T-037 | Web onboarding: O2-O4 | frontend | T-027, T-031, T-032, T-036, T-070 | ⬜ TODO |  |  |
| T-038 | Web overview A1 with W1-W2 | frontend | T-027, T-024 | ⚙️ CONFIGURED | 0 |  |
| T-039 | Web services: S2, S3, S5, K4, K6 | frontend | T-027, T-024 | ⚙️ CONFIGURED | merged 8f6788f; on main 30 web files, 688 tests, tsc clean, build ok, dist grep of fake strings 0 |  |
| T-040 | Web endpoint form S4 and check forms G1, K1 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review round 2 ACCEPT (a5626fa1a1c7a3f33) at 61d1a43; merged e6cc423; checks 95/95, build OK, dist grep 0 fake hits; web lint/typecheck on main OK; full web suite red only in T-138 areas |  |
| T-041 | Web environments S1 and copy dialog | gemini | T-027, T-024 | ⚙️ CONFIGURED | merged 390035f; on main 23 web files, 518 tests green, tsc clean |  |
| T-042 | Web secrets S6 | frontend | T-027, T-024 | ⚙️ CONFIGURED | merged 37dea41; on main 23 web files, 518 tests green, tsc clean; dist search 0 fake strings (implementer) |  |
| T-149 | API SLO and analytics (split from T-080) | backend | T-015 | ⚙️ CONFIGURED | review ACCEPT (a7bc8624decbcd507); adapted to main in ede218c (descriptor actions, viewScope on slo routes, shared integration config); merged 8676177; after main merge api 304/304, tc clean; integra… |  |
| T-019 | core under the toolchain: typecheck, lint, shared time helpers | backend | T-011, T-012, T-014, T-015, T-016, T-020, T-017 | ⚙️ CONFIGURED | merged 493b2ba; on main core 1087 tests, lint and typecheck green; orchestrator confirmed the Kelvin fix with a run |  |
| T-029 | packages/mailer: SMTP sender used by auth, invites and the notifier | backend | T-020, T-021 | ⚙️ CONFIGURED | the gate of the branch was red only on a T-020 tooling test timing out under load, outside T-029 | retry budget 2 of 2 is used; three lines in test servers remain (B1); product code accepted; not merged; waits for the owner |
| T-009 | packages/crypto for auth: argon2id wrapper, TOTP, backup codes (found during the review of T-028) | backend | T-028 | ⚙️ CONFIGURED | merged 415e419; branch gate GREEN (implementer); on main 1425 crypto tests green; parameters await Q-48 |  |
| T-017 | core/config: answers to Q-51 (viewing with a limited scope, invites, underscore hosts) | backend | T-016 | ⚙️ CONFIGURED | merged; core tests exit 0 on main after the merge; gate GREEN in the branch (agent's report); VERIFIED waits for a full gate on main and the YAML check |  |

## Phase 3 — Incidents and notifications

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-050 | Incident engine: results to incidents in one transaction with outbox | backend | T-012, T-035, T-016 | 🟡 IN_PROGRESS |  |  |
| T-051 | Escalation timers and on-call resolver | backend | T-013, T-050 | ⬜ TODO |  |  |
| T-052 | Notifier: outbox relay, retries, email, webhook | backend | T-014, T-050, T-029 | ⬜ TODO |  |  |
| T-053 | Telegram channel: messages, topics, callback buttons | backend | T-052, T-025, T-055 | ⬜ TODO |  |  |
| T-054 | Push channel: APNs critical, FCM data, one-time ack tokens | backend | T-052, T-025, T-055, T-030 | ⬜ TODO |  |  |
| T-055 | API incidents | backend | T-025, T-012, T-051, T-147, T-144 | ⬜ TODO |  |  |
| T-056 | WebSocket gateway | backend | T-151 | ⚙️ CONFIGURED | security round 2 ACCEPT (a208ea289d2633cc1); adapted to T-151 in 554ee91; merged 24a37b3; api 236/236, tc/lint clean after main merge; check-diff OK 14 files |  |
| T-057 | Web incidents: I1, A2, W4, N2 block | frontend | T-027, T-024 | ⚙️ CONFIGURED | merged; on main 28 web files, 628 tests, tsc clean, production build ok |  |
| T-058 | Janitor, digest, shift reminders | backend | T-052, T-013, T-015, T-061 | ⬜ TODO |  |  |

## Phase 4 — On-call and settings

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-060 | API on-call: schedules, overrides, swaps, policies, simulate | backend | T-025, T-013, T-052 | ⬜ TODO |  |  |
| T-061 | API alert rules, channels, routes, templates, digest, personal rules | backend | T-025, T-014, T-052, T-053, T-054 | ⬜ TODO |  |  |
| T-062 | Web on-call R1 and override dialog | frontend | T-027, T-024 | ⚙️ CONFIGURED | 0 |  |
| T-063 | Web escalation policy R2 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review round 3 ACCEPT (a2a684e1c07fbadab) at 5b42835; merged f0cb817; policies 38/38, lint/typecheck clean; qa-live widths/themes deferred to the final QA pass |  |
| T-064 | Web settings G2, G3, G4, N5 | frontend | T-027, T-024 | ⚙️ CONFIGURED | n |  |
| T-065 | Web team: T1 members and invites, T2 API tokens (X2/X3 moved to T-117) | frontend | T-027, T-024 | ⚙️ CONFIGURED | merged 904a6b0; on main 26 web files, 579 tests, tsc clean, production build ok |  |
| T-066 | Web profile X1, sessions, desktop notifications M13 | frontend | T-027, T-024 | ⚙️ CONFIGURED | merged; orchestrator in the worktree: lint and tsc clean, 33 profile tests green; implementer: 661 web tests, build ok, dist grep 0 |  |
| T-067 | Web search X6, empty states X7, errors X8 | frontend | T-027 | ⚙️ CONFIGURED | merged e84e915; on main 402 web tests green; branch tsc and lint clean; implementer gate GREEN at 7a317d1 |  |

## Phase 5 — Agent and checks

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-070 | Agent gateway: WSS, tokens, config.sync, offline incident | backend | T-025, T-033, T-032, T-050 | ⬜ TODO |  |  |
| T-071 | Agent: connection, scheduler, result buffer, discovery with consent | implementer | T-024, T-028, T-034, T-072, T-073 | ⚙️ CONFIGURED | merged; on main 86 agent tests green, tsc clean, build and --help ok (orchestrator); main gate GREEN before the merge |  |
| T-072 | Checkers: Postgres, Redis, RabbitMQ | backend | T-020, T-011 | ⚙️ CONFIGURED | correction (review of T-018): the merged version still has B1, a queue list of 256 KiB blocks the event loop for 0.9 s; fixed in T-018 before any use |  |
| T-073 | Checkers: Kafka, Kubernetes, node-exporter | backend | T-020, T-011 | ⚙️ CONFIGURED | clean run at 5834522 with free space: 1768 tests, gate GREEN 43 of 43, 0 cached; merged 6d42a74; on main lint, typecheck and 2037 tests of @dozor/checkers green (with T-018) |  |
| T-074 | Heartbeat receiver and runs | backend | T-025, T-011, T-050 | ⬜ TODO |  |  |
| T-075 | Agent packaging: Docker, Helm, binary, signed update | implementer | T-071 | ⚙️ CONFIGURED | merged; orchestrator: docker run --read-only --cap-drop ALL --help exit 0, user 65532, no ports; on main agent tests green, tsc clean; main gate GREEN before the merge |  |
| T-076 | Web agents T3, heartbeat X5, dependency graph K2 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review ACCEPT + install fixes e3459e9; merged 9714b4d; main full web run: agents, heartbeat and graph tests green (the red files on main are audit/company/deploys/states, T-138) |  |
| T-018 | Checkers data: follow-ups of the T-072 review | backend | T-072 | ⚙️ CONFIGURED | merged 104fe19; lint, typecheck and 761 tests of @dozor/checkers green on main; VERIFIED waits for a full gate on main |  |

## Phase 6 — Reliability and platform

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-080 | API deploys and maintenance (split from T-080; SLO and analytics are T-149) | backend | T-015 | ⚙️ CONFIGURED | review ACCEPT; adaptation review ACCEPT (aa63bc6e598cb5526); merged 38ca5a3 with T-165 lock order; after main merge api 344/344, tc/lint clean, integration 108/108 on t080; check-diff OK 13 files; en… |  |
| T-081 | Web SLO N1, analytics I2, deploys K5, metrics K3, maintenance X4 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review round 2 ACCEPT (a854324773696ea62, da60bd2); merged ecf1e22; deploys tests red on main after the merge with T-115 (stale fixtures or session change), fixed in T-138; minors in T-135 |  |
| T-082 | AI summary and postmortem draft | backend | T-055 | ⬜ TODO |  |  |
| T-083 | Web postmortem N3 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review round 2 ACCEPT (a8ffac48ffba16992) at ebfb8c1; merged 29a12a6; postmortem 50/50, build OK, dist grep 0 hits; web lint/typecheck on main OK; full web suite on main has pre-existing failures tra… |  |
| T-084 | Imports: Grafana, Uptime Kuma, Prometheus, PagerDuty | backend | T-032, T-060, T-061, T-090 | ⬜ TODO |  |  |
| T-085 | Web import Q3 and integrations | frontend | T-027, T-084 | ⬜ TODO |  |  |
| T-086 | Anti-abuse, domain ownership, super-admin API and health Q4, Q5 | backend | T-031, T-032 | ⬜ TODO |  |  |
| T-087 | Operator panel Q4, Q5 | frontend | T-086, T-026 | ⬜ TODO |  |  |

## Phase 7 — Public: status page, landing, docs

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-090 | Status pages API, public API, badge, subscriptions, domain verification | backend | T-025, T-055, T-015, T-052 | ⬜ TODO |  |  |
| T-091 | Public status page C1, Q1, EN5 | frontend | T-090, T-026, T-020 | ⬜ TODO |  |  |
| T-092 | Web status page editor P1 | frontend | T-027, T-024 | ⚙️ CONFIGURED | review round 2 ACCEPT; merged ea35815; main web: 906/906 tests, tsc 0, lint and build ok |  |
| T-093 | Landing L1 and docs Q2 | frontend | T-026, T-020 | ⚙️ CONFIGURED | review R1-R3 fixed in 707d34c; merged c976e2a; check-diff OK 20 files; site tests 9/9 on main |  |
| T-094 | Terraform provider and OpenAPI | implementer | T-032, T-055, T-060, T-061, T-080, T-090 | ⬜ TODO |  |  |

## Phase 8 — iOS

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-100 | iOS foundation: project, tokens, API client, auth, M1 | mobile | T-024 | ⚙️ CONFIGURED | merged; never compiled (no Xcode here): acceptance 'builds on macOS' is PENDING the owner's first Mac build |  |
| T-101 | iOS alert B1, incident B2, incidents M2, offline queue | mobile | T-100 | ⚙️ CONFIGURED | merged; never compiled (no Xcode here): the owner's Mac build and tests are PENDING |  |
| T-102 | iOS services M3-M4, on-call B3, M6, profile M5 | mobile | T-100, T-101, T-024 | ⚙️ CONFIGURED | final review ACCEPT (af4580322a43f8cf8) of cc10117+9a58778; merged ccc2d5c; check-diff OK 22 files; not compiled (no Xcode): PENDING the owner's Mac build |  |
| T-103 | iOS critical alerts, actions, Live Activity, M7-M9 | mobile | T-101, T-054 | ⬜ TODO |  |  |
| T-104 | iOS widgets M10, watch M11, iPad M12 | mobile | T-101 | ⚙️ CONFIGURED | review round 2 ACCEPT (a1f85bcee152dee08, d0b56b7); check-diff OK; merged 4b90749; wiring in T-136; build on the owner's Mac (manualCheck) |  |

## Phase 9 — Android

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-110 | Android foundation: Gradle, tokens, API client, auth | mobile | T-024 | ⚙️ CONFIGURED | merged; never compiled (no JDK here): Gradle sync, unit tests and assembleLiveRelease are PENDING the owner's Mac build |  |
| T-111 | Android incidents D3, D4, offline queue | mobile | T-110 | ⚙️ CONFIGURED | d |  |
| T-112 | Android critical alert D1, D2, channels D5 | mobile | T-110, T-054 | ⬜ TODO |  |  |
| T-113 | Android services, on-call, profile, widgets D6 | mobile | T-110, T-111, T-024 | ⚙️ CONFIGURED | review round 2 ACCEPT (a1e4a6c0a11c8d799, fb1b40f); merged cd68681; build on the owner's Mac pending (manualCheck) |  |

## Phase 10 — Launch

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-120 | E2E: prototype 1 and prototype 2 scenarios | qa | T-057, T-037, T-062, T-063, T-036, T-038, T-039, T-040, T-041, T-051, T-052, T-064, T-065, T-071, T-081, T-091, T-092 | ⬜ TODO |  |  |
| T-121 | Security review of the whole service | orchestrator | T-030, T-031, T-032, T-033, T-070, T-053, T-054, T-055, T-056, T-071, T-074, T-075, T-082, T-084, T-086, T-090 | ⬜ TODO |  |  |
| T-122 | Production images, compose, backups, runbook (deploy is run by the owner) | implementer | T-120, T-121 | ⬜ TODO |  |  |

Closed: 8 — `tasks.mjs render --scope all`

## Open questions

- **Q-02** Until answered otherwise: where mockups contradict BUSINESS_LOGIC / DATA_MODEL / API, the .md documents win. Confirm?
- **Q-03** G2 sets escalation to 30 min, R2 and prototypes use policy levels 5/10/15 min. Is the G2 value only a default for a new policy?
- **Q-04** G2 calls flapping "failures in a row", BUSINESS_LOGIC says N of the last M (not necessarily consecutive). Which one?
- **Q-05** Heartbeat URL: /hb/{token} (X5, BUSINESS_LOGIC) or /api/v1/heartbeat/{token} (API.md)? Deploys: /api/deploys (G4) or /api/v1/deploys (API.md)?
- **Q-06** O1 promises "no limits on checks", BUSINESS_LOGIC 12 limits unverified domains to 20 checks, one per 5 min. Which text is correct?
- **Q-07** M1 has "own server" login and docs have Self-hosted, but self-hosted is out of scope. Remove from the apps?
- **Q-08** CPU critical threshold: none (G2) or 98% (DATA_MODEL, prototype 2)? MFA backup codes: 10 (BUSINESS_LOGIC) or 8 (A4)?
- **Q-09** Uptime strip: 90 days (A1 header, README) but 45 bars drawn; EN1 says "45 days". One bar = 2 days? Also: where bars are anchored, worst day or average, how today (not finished) looks With fixed 2-day bars the strip has 45 or 46 bars depending on the day
- **Q-11** Telegram: one shared Dozor bot or a bot token per company (S6 shows secret telegram-bot-token, G3 shows @padel_alerts_bot)?
- **Q-12** Leaked-password check: external HIBP k-anonymity API or an offline list? Matters for the RU region
- **Q-13** AI summary: which model, and where does it run for the RU region? (owner open question from CONTEXT.md)
- **Q-14** X2 "Sign-in only via" (SSO enforcement) is drawn, but SSO is planned for later. Hide in v1?
- **Q-16** Severity raise Warning -> Critical on an open incident (I1 INC-144): not described in BUSINESS_LOGIC. Same incident, immediate notification?
- **Q-17** Domain dozor.dev and store names are not verified (CONTEXT.md). Email provider, APNs and FCM accounts: which?
- **Q-18** Should design_handoffs/ (16 MB with screenshots) be committed? Not committed and ignored by git for now
- **Q-20** Are there probes in 3 regions in v1? CONTEXT decisions say yes, the CONTEXT plan moves multi-region probes to "later". With min_locations = 2 and one point no HTTP incident ever opens
- **Q-21** Which channels win: the routes matrix (BUSINESS_LOGIC 4), the channels of a policy step (R2) or the personal rules (X1, BUSINESS_LOGIC 6)? DATA_MODEL has no place for step channels
- **Q-22** AI: "similar incidents" as a source and "the model sees only this incident" exclude each other (BUSINESS_LOGIC 11, N2)
- **Q-23** Deploy link: 30 min after a deploy (BUSINESS_LOGIC 10) or 2 h (N2, EN2)?
- **Q-24** Where do the operator credentials live (Redis, SMTP, APNs, FCM, OAuth)? README allows only DATABASE_URL and the encryption key Also: DATABASE_MIGRATION_URL and the system role in the server environment?
- **Q-25** Thresholds: in checks.config or in alert-rules per environment with two levels? (The closing part is answered, see Q-43)
- **Q-26** Full list of spec contradictions and gaps found by the review of T-006 (endpoints, tables, rules without a task): to be turned into tasks and questions
- **Q-27** Does the flapping window restart after an incident closes? (2 of 3 may reopen on a single new failure)
- **Q-29** Incident opened during maintenance and still failing after the window ends: notify then? Incident opened before the window: mute during it?
- **Q-30** only_on_shift: does it also mute critical alerts? Quiet hours: drop or postpone a warning? Also: directly named people; postponed push, Telegram and email all arrive at the same minute after quiet hours
- **Q-31** May an incident of a service go into the dependency incident when the service already has its own open one? Is recovery sent for maintenance incidents?
- **Q-33** Status page: which incident severity gives degraded, partial and major outage? From which share of failures is a day down, not degraded? Also: rank of maintenance, components without services or data, manual override (no column) Also: what does a component show when data is unknown during planned works?
- **Q-35** Heartbeat: does /start satisfy "no signal by cron + grace", does it clear a previous /fail, how long may a run last? Jobs in the repeated or missing DST hour? The DST policy has to be chosen per schedule: "first" is blind for */5, "both" gives a false alert for a daily job; a ping a second before the fire; repeated fail/start flaps May maxRunMs be unlimited together with own_fires or whole_run (a…
- **Q-36** HTTP conditions: status list or 2xx, json_path without a value, text equality, max_ms strict or inclusive; timeout bounds
- **Q-37** SLO: rolling forecast horizon, minimum sample for a burn alert, maintenance incidents in MTTA/MTTR, 100% target, SLO of the kind 29 of 30 Also: are SLO targets allowed whose burn alert can never fire? How is downtime inside a partly observed bucket counted? Minimum coverage for a forecast? [T-081 assumed for the web until answered: MIN_BURN_EVENTS = 10; analytics night 22:00-08:00, noisy = 3 or m…
- **Q-38** Node 22.12 on this machine is too old for some dev dependencies: upgrade to >= 22.23? SECURITY reason (2026-12-01, reproduced on 22.12.0 in reviews): chosen numeric keys and strings make Map, Set and JSON.parse quadratic (HashDoS, 600 KB of JSON blocks 2.3 s), and a response header named constructor or __proto__ throws inside http; both are believed to be fixed in later 22.x releases (from knowle…
- **Q-41** Incidents: a check with both cloud and agent locations, may one failing agent confirm a failure while all clouds are OK? Is an unconfirmed failure counted as OK in the flapping window?
- **Q-45** Light theme: 9 text/background pairs of the handoff fail WCAG AA (for example accent on background 3.62 instead of 4.5), dark theme: card meta text 4.26. Retune the tokens or accept? Are the added shapes of degraded/down bars and dots fine? Also (T-026 round 2): a stack of 3 toasts (the prototype replaces the current one); the shape cue on by default; the last timeline line (the mockup shows it);…
- **Q-46** API: how the company is chosen on paths without {org}; how the client says web (cookie) or mobile (tokens); which endpoints accept API tokens and does write imply read; one action token for ack, escalate and snooze; endpoints the screens need but API.md lacks (list in the T-024 report); /me/orgs and who is on call now: the web foundation guesses their shape \| T-025: the API takes the company on …
- **Q-47** Checkers: no traffic and maxmemory 0 count as OK? hit rate since server start or between runs? thresholds strict or inclusive (K1 against BUSINESS_LOGIC 3)? queues without statistics? Also (T-072 round 2): the first run without a baseline, after a restart or a lost state, counts as OK; a queue mask that matches nothing counts as OK (a typo is green for ever); a vhost where no queue has statistics…
- **Q-48** Crypto decisions to confirm: ENCRYPTION_KEY format, token prefixes, webhook secret at least 16 bytes, email code purposes login and change-email Also: mask shows the last 4 characters, Telegram webhook secret at least 32, IP addresses and names are not hidden in logs, limits of redaction. From T-028 round 3: inside brackets the names of an object decide for all its values; params: hides only to t…
- **Q-53** Cloud checks, choices to confirm: limits of headers (8192 bytes in total), banner 256 bytes, 10 redirects, 120 s, 10 MiB; HTTPS needs TLS 1.2; POST, PUT, PATCH without a body; custom headers dropped when the origin changes; a name with one forbidden address is refused; an expired certificate always fails; may json_path values of the customer appear in results unmasked. After round 1 of T-034: par…
- **Q-54** API rights: who edits notification routes, templates and the digest (now admin, alert rules are engineer); may engineers see the names of secrets (now admin only); what a repeated idempotency key returns for an operation whose answer is not stored \| T-025 review: a repeated Idempotency-Key whose answer was not stored (storeResponse:false, >512 KiB, non-JSON) must not answer idempotency_conflict,…
- **Q-55** Incidents, readings of T-012 to confirm: (1) DIFFERS FROM THE LETTER OF Q-43: a round with a silent location that could still confirm the failure is blind and does not close the incident; (2) the wake of Q-28 is once per check per incident, a check that recovers and fails again does not wake again; (3) an absorbed own incident may be escalated by hand; (4) in an agent-only check any one agent con…
- **Q-57** Limited access, readings of T-017 to confirm: a check without its own environments takes those of its service; a visible SLO, maintenance window or status page shows names of services from other environments; who may see members, integrations and agents without changing them (now: not members with a limited scope); emoji joiners allowed in environment names only
- **Q-58** SECURITY: may a member limited to some environments create a check whose header or password references a company-wide secret while the host is their own (the value would be sent to that host)? Also, limited members: they may change alert rules but cannot see them; they see no company profile, channels, routes, templates, digest; an on-call engineer cannot accept a swap of their own shift; depende…
- **Q-59** Infrastructure checks: consumer lag exactly at the threshold (BUSINESS_LOGIC 3: greater or equal, K1: greater); a complete 401 or 403 of the target: a failure that alerts, or no data that never alerts (an expired token would go unnoticed); restarts strictly greater; may SASL PLAIN without TLS be allowed at all; where the Kubernetes address, token and CA and the Kafka TLS settings are configured. …
- **Q-60** Panel: a switch of company or environment drops an unsaved form without a question, is a confirmation wanted? Should users see that live updates are off?
- **Q-61** Mail: addresses are refused when the local part holds anything but letters, digits and . _ + - (valid ones with an apostrophe are refused; may a person with such an address sign up?); Auto-Submitted on every message, also sign-in codes and invites; a server with a dead first address is not retried on the second. T-029 round 1: also refused are local parts starting with _ or + or ending with -, an…
- **Q-63** Agent delivery (T-075): is a .cjs file that needs Node.js 22.12+ on the host enough as the binary, or a standalone executable (Node SEA)? Self-update wanted (T-068)? Agent endpoint on bare dozor.dev or only ru./eu.dozor.dev? Registry name, where the public signing key is published, who holds and where is stored the release signing key
- **Q-66** Mobile critical alert screen (B1, T-101): who gets the full-screen alert inside the app: only the person on call for the incident (and escalation targets), or every signed-in member who can see it? Should a dismissed alert stay dismissed across relaunches?
- **Q-67** Custom domains of status pages (T-092 review): only subdomains (status.example.com, CNAME to pages.dozor.dev), or also apex domains (example.com) through ALIAS/ANAME or A records? Should Cyrillic domains (.рф, punycode TLDs like xn--p1ai) be accepted (the contract DomainName refuses them today)?
- **Q-68** Public status API prefix (T-093 review): /api/public/v1/{page}/... as mockup Q2 and the landing docs show, or /public/v1/... under base https://dozor.dev/api/v1 as API.md says? The answer goes into T-090 acceptance and the docs page.
- **Q-69** Landing and app addresses (T-093): where does the app live (app.dozor.dev?) so the site links Sign in / Create account to it (today https://dozor.dev/login and /signup, which would collide with the site at /)? App Store / Google Play links: none yet, the site shows "About the app". Inter font on the site needs @dozor/ui and @fontsource/inter as dependencies of apps/site (both already in the repo)…
- **Q-70** Postmortems (T-083 review): (1) should PUT /incidents/{id}/postmortem carry a version (updated_at or If-Match) so concurrent edits get a 409 instead of a lost update? (2) who may unpublish a published postmortem, and may its follow-up tasks still be ticked off after publication (today published is read-only)? (3) AI draft: does it propose tasks, and does it keep or replace the existing ones? Does…
- **Q-71** API tokens (T-129): may a CI token with the incidents:write scope write postmortems (postmortems.manage)? Today the scope covers every incident-kind action: create, ack, escalate, resolve, note and postmortems.manage. Also: should an incident with a postmortem expose has_postmortem in IncidentDetail, so the incident page can link to it before resolution (T-137)? Also: may a CI token with incident…
- **Q-72** API deployment (T-025 security review): (1) the API sits behind a proxy in production? Then it needs an optional TRUSTED_PROXIES setting, or every client shares one rate-limit bucket. (2) Will the database be managed, with a private CA? Then a custom CA setting is needed (relates to Q-24). (3) Per-caller limit on concurrent requests, to stop one user from holding every DB connection: which number…
- **Q-73** Sign-up with an existing email (T-036 review): today the web shows "Could not create an account with this email. Try signing in or resetting your password.", which confirms that the account exists, while forgot-password and resend hide it. Hide it on sign-up too (always "check your email", and the existing owner gets a notice), or keep the clear message? Also: login lockout and rate limit must an…
- **Q-74** Realtime (T-056): do members limited to some environments receive on-call schedule changes (schedule.changed has no environment)? The gateway assumes yes.
- **Q-75** Realtime (T-056): which origins may open /ws with the cookie session: only the API host itself (current default) or a configured list for proxy/CDN setups? Also the cookie must not be Path=/api/v1 (T-030).
- **Q-76** Realtime (T-056): add the close codes 4401 (signed out), 4403 (no access) and 4408 to the contracts and API.md (relates to Q-46)?
- **Q-77** Company data export (T-150): may the owner export members' names and emails, and should agent IP addresses be included (left out now)? Should limited members see the usage cards?
- **Q-78** Realtime events (T-056): should each event carry a per-object version or sequence number so a client can drop an event older than the data it has? Today events carry only at and are invalidation hints; the client refetches on reconnect and after each batch.
- **Q-79** Auth (T-030): (a) signup answers 201 per the contract, the brief says 202: which? (b) OAuth links an existing account automatically when the provider email is verified: allowed, or require a login first? (c) during a lockout the API answers account_locked whatever the password (no password oracle), the brief words it differently: ok? (d) passwords are checked only against a short common list, no …
- **Q-80** Auth step-up (T-030 security review): should turning on 2FA, minting a pairing code and similar sensitive actions require a recent password or second factor? Today a stolen web cookie is enough, and a mobile session minted that way lives as long as it is refreshed. Also: keep the unknown-address login throttle in shared storage (Redis/DB) so lock state does not reveal which emails have accounts a…
- **Q-81** Service metrics (README K3: p50/p95/p99, 5xx, slow routes, source Prometheus). T-154 computes them from our own check probes (probe latency, probes per second, failed-probe share, one row per check), because there is no Prometheus integration yet. Keep probe metrics as an interim with honest labels, or hide the metrics card until a real metrics source (Prometheus/OpenTelemetry) exists - and which…
- **Q-82** T-032 M4: copying an environment with copy.checks=false. Source checks that follow their service stay pinned to the environments they had before the copy, so the new environment gets the service without those checks. The alternative is a switched-off check row in the new environment, but that switches the whole service off there. Is the current behaviour (pinning) acceptable?
- **Q-83** Main checkout node_modules is stale: pnpm kept an old skipped list, so @emnapi/core is missing and astro check cannot load (found during T-180). Repair: pnpm install --frozen-lockfile --force at the root, about 1 minute, changes no git files, but rewrites the shared node_modules. I will run it when no agents are running, unless you object.
