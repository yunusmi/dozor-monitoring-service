# Status

## 2027-01-02 late afternoon | Production rc14 and rc15, images clean of the former name
- rc14 (9eb6e26e): T-567. Backup `dozor-20270102T111008Z.dump`, `environment.rc13` kept, no infra/site/migration changes. Smoke green.
- Public release `releases/9eb6e26e`: the rc12 release with the rebuilt demo (T-567 demo data); get.dozor.run keeps agent.sh 0.1.1.
- Image audit of all six rc14 images on the server: no former-name hits in files, history or config; no prod IP; secret-like hits are the node binary and a test fixture in migrate (/repo). Next (owner's yes): delete rc10-rc13 versions, then flip the packages to Public (T-542), then T-562.
- rc15 (c3cfa3f5): T-565 verified (review r2 APPROVE): certificate days look back at most 48 h; EXPLAIN 104.9 s -> 52.7 ms warm / 1.7 s cold on realistic data. Backup `dozor-20270102T112414Z.dump`, `environment.rc14` kept, smoke green, no api errors after start.
- T-589 (in review until CI proves it): the "Agent and recovery checks" job was red because its shallow checkout lacks the revision that infra/install/bundle.mjs archives; the job now fetches full history.

## 2027-01-02 afternoon | Production rc12 and rc13, agent 0.1.1
- rc12 (e38dfa8a): T-540, T-563, T-559, T-564, T-507, T-553, T-561. Backup `dozor-20270102T101459Z.dump`. Dozor nginx files were replaced after `nginx -t` in a throwaway container, then nginx reloaded. Public release `releases/e38dfa8a` with docs, demo and get + agent.sh.
- rc13 (f492ef4c): T-517, T-566. Backup `dozor-20270102T104057Z.dump`, `environment.rc12` kept, no infra/web/site/migration changes. Prod DOZOR_AGENT_IMAGE = agent 0.1.1 (digest 6945f988…). get.dozor.run/agent.sh serves 0.1.1. The agent 0.1.1 bundle is clean of the former name.
- In flight: T-565 (48 h lookback, fresh EXPLAIN, tests) and T-567 (the remaining 38 files, CI guard, demo). Codex: T-551 round 2, T-568, T-515. A one-shot continuation is scheduled at 19:07.
- Open: the red "Agent and recovery checks" on main (infra/install/test.sh). It passes in a local Linux container; the CI difference is not found yet.

## 2027-01-02 evening | package dozor-2027-01-02 registered, agent 0.1.0 released
- Package `design_handoffs/dozor-2027-01-02` (DZ-44..DZ-64) is in the tracker as T-567..T-587, ordered against running work (deps per its TASKS.md table). T-556 lost the RC2 incident screen to T-570. Decisions are in docs/DECISIONS.md. No code yet: this starts after the current waves.
- Drift from the package baseline bfe0c8e: the former client name is in 56 tracked files (the package says 52). T-567 (DZ-44) jumps the queue because it blocks public images. T-542 and T-562 now depend on it. Images rc10/rc11 must be rebuilt after it, and the old ones deleted, before any package goes public.
- GHCR: rc2..rc9 of the seven service images deleted (owner yes), old agent and chart packages deleted; `agent-v0.1.0` released (amd64+arm64, chart 0.1.0, signed assets). agent.sh, guide.txt and prod DOZOR_AGENT_IMAGE still name the deleted rc7: bump to 0.1.0 is pending (T-562).
- Merged today: T-540, T-564, T-507. In review or fixing: T-553 (round 2), T-561, T-563, T-517 (Codex round 2). Codex also has T-551 and T-566. T-559 in progress.
- Waves of the new package after the current ones: 1) T-567 then T-568; 2) T-569 -> T-570, T-571; T-572 after T-559; T-573 -> T-574; 3) T-576 -> T-577, T-578 -> T-579, T-580 -> T-581 (one after another); 4) T-586 -> T-587; 5) T-582 -> T-583, T-584 -> T-585, then T-575 last.
- Owner actions from the package: Telegram key on prod (T-502); VAPID keys after T-580; phone check after T-581; review the mute plan before T-578 code; open outbound port 43 for WHOIS when T-584 asks.

## 2027-01-02 day | Production rc11
- Tag v0.1.0-rc11 at bfe0c8ea (T-546, T-548, T-539, T-557). Prod: backup `dozor-20270102T084929Z.dump`, `environment.rc10` kept, pull/up/smoke ok, no migrations.
- Public release `releases/bfe0c8ea` (docs + demo with the branded error pages, get copied). All hosts 200, site 404 is branded.
- In flight: T-553 (review fixes), T-559, T-540 (in review), T-563, T-564. Codex: T-507, T-517 (owner relaunches).
- Owner-blocked unchanged: T-545 Metrica ID, R2 region, T-542/T-562 GHCR, T-502..T-505 credentials, prod min_locations count for T-560.

## 2027-01-01 night | Production rc10
Live v0.1.0-rc10 at e6ec1e95 (owner pushed; Release images 53170396264 passed). Backup dozor-20270101T170749Z.dump first; environment.rc9 kept on the server; pull, up, smoke passed; no migrations. Public release /opt/dozor-public/releases/e6ec1e95 (docs and demo rebuilt, get copied), previous 5cfadfc4 kept.
In rc10: T-501 full demo + T-532, T-509 dead G4 switches removed, T-541 one Settings item and new README screenshot, T-529 company.io examples, T-534 docs legal links, T-527 status root page, T-543 legal precision, T-544 admin dead code; harness: guard.remoteShellMain (main session may ssh, subagents never).
T-533 done outside the release: server-infra d3152a9 mirrors /opt/dozor/infra/prod/backups to the private R2 bucket (db-backups/dozor, 14 days), restore rehearsed. Pushed to GitHub server-infra too.
In flight: T-539 error pages (agent). Codex (after its limit, 2027-01-02): T-507, T-517. Waiting for the owner: T-545 Metrica counter ID, R2 bucket region (privacy text), T-531 region decision, T-542 public GHCR images, T-502..T-505 credentials.
Next: T-539 -> T-540, T-538.

Package dozor-next (design_handoffs/dozor-next, checked against e6ec1e95; only status docs changed since) added T-546..T-559 = DZ-30..DZ-43:
- Wave 1 (P0, alert correctness): T-546 DZ-30 checks never wait for hel/msk (no probe there; default checks ['fra','hel'] delay alerts and never close incidents), then T-547 DZ-31 one alert for one cause (wait up to 60 s for a dependency).
- Wave 2: T-557 DZ-41 emails -> T-558 DZ-42 Telegram; T-559 DZ-43 panel card; T-548 DZ-32 agent for everyone (audit old agent/chart versions, then owner makes packages public; agent.sh one command, --build from source, --no-docker systemd, amd64+arm64, first non-rc agent tag by the owner).
- Wave 3: T-552 DZ-36 check form (after T-546), T-553 DZ-37 services API -> T-554 DZ-38 services web, T-549 DZ-33 agents API (after T-548) -> T-550 DZ-34 agents web.
- Wave 4: T-551 DZ-35 loader ending; T-555 DZ-39 where a failure is seen from; T-556 DZ-40 rehearsal and cause.
Overlaps with open work: T-546 and T-549 touch files of T-517 (Codex, in progress): start after T-517 merges, engine part of T-546 can go first. T-551 and T-545 both touch apps/site layouts: one after the other. T-557/T-558 vs T-514/T-313 (notifier): in turn. T-554 after T-512; T-556 after T-523; T-559 not next to T-524.
Owner actions from the package: make dozor-agent and charts/dozor-agent public after the T-548 audit (T-542); say yes to the production migration of old hel/msk checks (T-546); tag the first agent release without -rc.

## 2027-01-01 evening | Production rc9
Live v0.1.0-rc9 at 5cfadfc4 (owner pushed; Release images 53159953610 passed). rc8 (T-535 landing copy, T-536 tone) went out earlier the same day. Backup dozor-20270101T153816Z.dump first; pull, up, smoke passed; no migrations. Public release /opt/dozor-public/releases/5cfadfc4 (new docs and demo, get copied), previous ba2e8fa1 kept.
In rc9: T-537 opening loader (not skippable, owner decision; site, docs, panel, status, demo), T-530 checks table on a phone, T-528 public-repo docs and SECURITY.md (reports to contact@dozor.run until GitHub private reporting is on). Loader markup checked live on dozor.run, docs, demo and app; none on get.dozor.run and the API.
Next: T-533 (owner command), T-501 demo (WIP c56585c4), T-541 (after T-501), T-534, T-527, T-509, T-539 -> T-540, T-538.

## 2027-01-01 late | owner packages: tone, loader, status branding, error pages
Taken in dozor-handoff-2027-01-01 and its addendum dozor-errors-2027-01-01 (copied over design_handoffs/design_handoff_dozor; no local edits there were lost; former client name scan clean). DZ-24 -> T-536 and DZ-27 -> T-535 were registered in 07cbc34c (T-535 already IN_PROGRESS, agent frontend, brief docs/handoff/codex-T-535.md). New: DZ-25 -> T-537 loader (after T-510, T-535), DZ-26 -> T-538 status branding (after T-507, T-508, T-537), DZ-28 -> T-539 panel error pages (after T-536), DZ-29 -> T-540 site/server error pages (after T-539). Not in one wave: T-539 with T-512 (packages/ui), T-537 with T-539 (apps/web/src/main.tsx), T-538 with T-540 (apps/status); T-536 and T-528 both change README.md. Decisions in docs/DECISIONS.md. No code yet.

## 2027-01-01 | Production rc7
Live v0.1.0-rc7 at ba2e8fa1 (main pushed by the owner, Release images 53125960355 passed). Backup dozor-20270101T103214Z.dump taken first.
compose.yml on the server replaced with the rc7 one (old kept as compose.yml.rc6; environment.rc6 is the pre-deploy copy of the environment file, same permissions, delete when rc7 is settled). Pull, up, smoke passed; migration 0004-26-oncall-vacations applied (owner yes).
Public release /opt/dozor-public/releases/ba2e8fa1 (new docs, demo and get copied from 605e44a1); current switched, previous 605e44a1 kept.
HTTPS 200: dozor.run (ru/en, privacy, terms, author photo), docs.dozor.run, demo, get, app login, /api/v1/openapi.json; docs.dozor.run/privacy/ 404 as intended; admin health with an invalid operator token 404.
In rc7: T-263, T-499, T-506, T-510, T-511. Paused: T-501 (WIP c56585c4 in worktree T-501, follow-ups unchecked; then review; T-532 ships with it). Codex trailers were reworded out of main before the push.
Found: Dozor backups never leave the server (T-533, needs the owner yes for server-infra).

Next, in order (the owner stopped for the subscription limit; resume on his command):
1. T-533 P0 offsite backups to the private R2 bucket: first when the owner says so (server-infra change needs his yes).
2. T-501 full demo: resume agent ae6d58ec4d86985b5 in worktree T-501 from WIP c56585c4 (checks, then independent review, merge, demo release to /opt/dozor-public). T-532 ships with it.
3. T-534 legal links in the docs footer (small, site only).
4. Wave 1 of the owner package: T-507 -> T-508, T-509, T-512, T-528 (frontend to Codex via docs/handoff briefs), then T-529, T-530, T-531 (region label; a prod change needs the owner yes).
5. MINORS batches (T-497, T-498, T-500, T-506, T-511 sections), owner credential tasks T-502..T-505.
Owner reminders: Telegram bot avatar via @BotFather; restore the ssh deny (git checkout -- .claude/settings.json .claude/hooks/lib/policy.mjs); stop the Codex stand dozor-t263-aca7671b; delete environment.rc6 and compose.yml.rc6 on the server once rc7 is settled; move the dozor-claude-code archive out of the repo; GitHub private vulnerability reporting and About; GHCR visibility; client name cleanup; open legal questions (deletion by email Q-121, GDPR controller, notification retention, signup link to the terms); time the "5 minutes" claim with a stopwatch.
Local commits after the rc7 push (status, T-533, T-534) wait for the next git push origin main.

## 2027-01-01 | rc7 batch
- Merged and VERIFIED: T-263 vacations server (capacity 9000/10000, migration 0004-26), T-499 vacations web, T-506 settings way back (done in Codex, reviewed here). Contracts endpoint table green on main again (468/468).
- In flight: T-511 legal pages (r2 review), T-510 landing (approved, merges after T-511: en.ts comment, legal pages in the built-site test), T-501 full demo (follow-ups: oncall demo switch, smoke.mjs, session fake name, DesktopAlerts; then review). T-532 (incidents row overlay) ships with T-501.
- Then: full gate on main, owner pushes main + tag v0.1.0-rc7, deploy (backup, pull/up with the approved vacation migration, smoke, docs/demo release), stop.
- Owner question from the T-506 review: on a phone, a settings page has the back arrow instead of the menu button, so moving to another settings section goes through "Назад в Dozor" and the menu again. Spec says exactly this; confirm or ask for a path to the section list.
- Commits 7e8f32dd, c4166efb, cd4f9206 (Codex) carry a Co-Authored-By trailer; unpushed, owner decides whether to reword before the push.

## 2026-12-31 late | everything paused by the owner, resume 2027-01-01
All agents stopped; every worktree is committed (WIP commits, nothing uncommitted). Resume each task from its branch:
| Task | Worktree / branch | Head | Where it stopped |
|---|---|---|---|
| T-263 vacations (server) | T-481 / feat/T-263-vacations | d9e1af93 | before the API oncall integration on slots dozor_t263a/b; then migration up/down/up, gate, review |
| T-499 vacations (web) | T-463 / feat/T-499-vacation-ui | fe8f2e03 | done and reviewed; merge with T-263, then e2e or qa-live |
| T-501 full public demo | T-501 / feat/T-501-public-demo | d62d3303 | real screens wired (6865e112 + WIP); was refining the demo overview; then checks, Playwright pass over every menu item, review. features/oncall change still to apply after T-499 |
| T-510 new landing | T-510 / feat/T-510-landing | 5a888f30 | WIP of the phone script (focus check in render()); then checks, qa-live vs mockups, review |
Worktrees are claimed by their first agent (G-WORKTREE): resume the same agents, or release the claim deliberately.
Next: wave 1 of the owner package (T-506, T-507 -> T-508, T-509, T-512, T-528).

## 2026-12-31 night | owner package 2026-12-31 taken in
- The package (made on 066e4cb) is copied into design_handoffs/design_handoff_dozor; its 23 tasks DZ-01..DZ-23 are T-506..T-528
  (waves in START_HERE.md). Decisions are in docs/DECISIONS.md. The archive itself stays untracked in
  design_handoffs/dozor-claude-code (local .git/info/exclude): owner-only/ holds the former client's name and must never be committed.
- GitHub shows the repository PUBLIC. Anything pushed is published.
- T-510 (DZ-05, new landing) started now at the owner's request; the rest of the waves start 2027-01-01.
- Waiting for the owner: link to the monitoring case in the first landing card; were the two Telegram-token-like strings in tests
  ever real (reissue in BotFather if unsure); are all names and emails in the mockups fictional; approve privacy and terms texts
  (T-511) before publishing; enable GitHub private vulnerability reporting; fill the repository About; GHCR images public or not;
  remove the former client's name (owner-only/dozor-cleanup, history rewrite and force-push by the owner); old screenshots in
  design_handoffs/design_handoff_dozor/screenshots are still tracked (the package keeps only 19-...png) - deleting them needs the owner.

## 2026-12-31 evening | paused by the owner (Claude session took over from Codex)
- VERIFIED and merged today: T-497 (bfc7479f), T-498 (fd087f31), T-500 (4bbe2d9a). Q-106 resumption recorded in DECISIONS.
- **T-499** (web vacation calendar): review APPROVE, fixes fe8f2e03 on feat/T-499-vacation-ui (worktree T-463), 230 tests, build
  in budget (initial JS 198.9/200 KB). Merge together with T-263; then e2e/oncall-vacations.spec.ts or a qa-live pass.
- **T-263** (vacation server): paused mid-run on feat/T-263-vacations (worktree T-481, clean, head d9e1af93 incl. 9fab644a
  "vacation locks and bounded reads, one calendar pass in core, boundary tests"). Was about to run the API oncall integration on
  slots dozor_t263a/b. Left: that integration run, migration up/down/up, gate, independent review, merge. Resume the same agent
  (worktree claim) via SendMessage.
- Main is RED in @dozor/contracts (endpoint table 170 vs 166) until T-263 lands; harness red only from the owner's uncommitted
  .claude/settings.json + policy.mjs (ssh open).
- Then: owner pushes main, tags v0.1.0-rc7. **Owner said yes (2026-12-31, chat) to the production vacation migration (T-263) in
  the rc7 rollout**, and to rolling out the full demo (T-501) to demo.dozor.run with it. Backup before migrate, smoke after.
- 2026-12-31 later: T-263 resumed; T-501 (public demo with every real screen on sample data) in progress, owns without
  features/oncall until T-499 merges.

## 2026-12-31 | Android, self-hosting and private agent release

The hosted service still runs v0.1.0-rc6 with one region. No new application images or schema changes were applied to it.
Main 0383b4d4 passed CI 52770014700, Harness 52770014747 and agent/recovery 52770014721. The earlier d486445d
site test failed on the missing DOZOR_REGIONS entry, resolved by merging the matching site changes.

- T-459 VERIFIED. 05fc8b27, ce9985a6, 076985c8. Android supports an explicit custom HTTPS server.
  QR cannot select an unrelated server. Session, storage, pending callbacks and windows are isolated.
  Existing unbound sessions require a new login. Cloud FCM is disabled for custom origins.
  Gradle 794 demoDebug + 714 liveDebug + 714 liveRelease tests, no failures or skips. Three APKs built.
  Release is unsigned. No Android device, store publication or iOS build in this pass.
- T-463 VERIFIED. 2a279d6f, 884d4629, e990e2c4. Build both images for non-default DOZOR_REGIONS.
  CI verified eu,ru in the API and panel. The setting does not provision infrastructure or migrate data.
- T-464 BLOCKED for public release by owner decision. README, contributor guidance, security policy,
  attribution and bilingual site updated. 10 documentation checks, 25 site tests, 16 pages and 364 internal links.
  Live documentation root /opt/dozor-public/releases/605e44a1. Demo and get unchanged, installer still pinned to rc4.
  On e21f8fea the scanner checked 233591 tree entries, 0 restricted paths, 45 object-pattern pairs, 77 occurrences.
  Gitleaks reported 32 findings. Both exited 1. See docs/open-source/README.md for outstanding provenance,
  mockup privacy and private vulnerability reporting requirements. Re-audit all candidate refs before publication.
- T-122 VERIFIED. 06f842ef, e990e2c4, 54f43af5, 3aebc08d, 1f5376da, 09778755.
  Signed agent release agent-v0.1.0-rc7 on 0383b4d4, Actions 52773508612. Cosign, OpenSSL, SBOM, Helm and pull-back
  verification passed. Registry manifests denied anonymous access. GitHub package visibility API returned 403.
  TimescaleDB restore rehearsed on 2000 synthetic rows including failed safety probes. Production dozor.sh and
  backup/backup.sh deployed from d486445d. Only the backup scheduler was restarted for this change. Backup and smoke passed.
  Previous scripts in /opt/dozor-rollout-d486445d/old. No real restore. Existing API broker permissions retained for relay
  and agent commands. The owner selected one hosted region and self-hosted instructions for a second.

### Shared HTTPS recovery (T-496)

After the VPS restarted, dozor-proxy acquired the nginx address. infra-nginx failed to start, affecting all sites.
Starting nginx before the proxy restored access. Permanent fix 33a7a153 pins dozor-proxy to 172.29.74.3 while
infra-nginx stays on 172.29.74.2. server-infra 20e71c8 arrived by git pull --ff-only from the verified Git bundle.
Only the Dozor proxy was recreated for the permanent fix. Previous override in /opt/dozor-rollout-33a7a153/previous.yml.
One transient 502 during proxy startup cleared on retry. Live checks verified both reservations, nginx -t and health,
smoke, 14 documentation pages, six hosted URLs and four neighbouring URLs. No deliberate host reboot.
CI 52775418103 passed on rerun after cancellation. Harness 52775418069 and agent/recovery 52775418095 passed.

## 2026-12-28 | Production rc6

Live v0.1.0-rc6 at 2ec95c16. CI 52144807484, Harness 52144807441 and Release images 52273626259 passed.
Pull, up and smoke passed. API, worker, panel, status and landing run rc6. Previous version v0.1.0-rc5.
HTTPS checks returned 200 for landing, login, OpenAPI, docs, demo, get and get/agent. Status root returned the expected 404.
No new migrations, shared proxy changes or Compose changes. The private standalone installer archive remains pinned to rc4.

- T-493 and T-494 VERIFIED. Frozen install, four compatibility tests, both pnpm audits clean and 45/45 Turbo tasks passed.
- T-495 VERIFIED after the tag. Test-only fixes 7e366e0c and 58d46f70. Initially 38 failures and 5 skips, then one
  SQLSTATE 40P01 on a fresh stand. Timescale refresh and DROP VIEW can deadlock during aggregate rollback.
  Two final runs with workers enabled passed 307/307 each. Both disposable slots ended with 76 public tables.
  Production rollback behaviour is unchanged. For a real failed undo, inspect migration status before proceeding.
  The test recovery helper does not run in production. No production rollback was performed.
- T-466 local rehearsal used isolated Compose with images built from rc4 and an empty database. Smoke passed.
  Linux rerun checked file permissions with simulated Docker. Private GHCR download was not exercised end to end.
- Open work includes Android custom server selection, multi-region self-hosted configuration and publication review.
  Keep the repository private. See T-464 for the audit findings.

## 2026-12-27 | Production rc5

Live v0.1.0-rc5 at d1816af3. CI 52087746597, Harness 52087746531 and Release images 52090965280 passed.
The full local gate versus rc4 passed 45/45 Turbo tasks across 75 changed paths, including 3,128 web tests.
Harness, license, installer and static checks passed. Production Compose is a manual gate item.
Pull, up, smoke and post-deploy checks passed for API, worker, panel, status and landing. No migrations.
The previous application image tag is v0.1.0-rc4. The optional operator profile remains off.

- T-465 VERIFIED. infra/prod/site/verify.mjs checks the split build. Two landing pages, 14 documentation pages,
  364 local links, anchors and assets checked. Both live landing languages link to https://docs.dozor.run/.
- T-466 VERIFIED. https://get.dozor.run/ serves install.sh, /agent the plain text agent guide.
  The public standalone archive /releases/v0.1.0-rc4.tar is intentionally pinned to rc4. SHA-256
  a5fb72d412d029f991dac37c558cd46a5d76f8bfd3a57735290faa7780bd862e. Built by infra/install/bundle.mjs
  from 17 selected runtime files plus LICENSE. Private GHCR pull rights are required. ShellCheck,
  fake Docker reruns, actual Compose config and all three public download hashes passed. No clean VM install tested.
- T-467 VERIFIED. https://demo.dozor.run/ is a static build. Local Edge rendered overview and incidents without API
  traffic. The public deep link works and /api/v1/me returns 404. See infra/prod/demo/README.md.
- T-480 VERIFIED. server-infra main 5f5b443, delivered to /opt/server-infra by git pull --ff-only from a verified Git
  bundle since the VPS could not fetch GitHub. Dozor has no Git checkout on the VPS. Only the three shared config
  files from git archive were installed. Read-only static mount /opt/dozor-public/current points to releases/d1816af3.
  The rollout directory /opt/dozor-rollout-d1816af3/old holds the previous configs. Only infra-nginx (.2) and
  dozor-proxy (.3) use infra-dozor (172.29.74.0/29). Caddy trusts .2/32. Temporary nginx -t, staged HTTPS tests,
  Caddy validation, live health and five neighbouring site checks passed. Reload only via scripts/nginx-reload.sh.
- T-464 remains IN_REVIEW. Keep the repo private. The redacted scan of d1816af3 returned 45 matches and no restricted
  paths in 4,248 commits and 36,901 objects. 74 binary bodies were skipped. Triage before any public release.
- Still open from rc4 are Android M1 (T-459) and Docker multi-region overrides (T-463). Review the existing dependency
  audit findings separately. The rc4 section below is historical.

## 2026-12-27 | Production rc4

Live version v0.1.0-rc4 at 75d98124 on origin/main. CI 52077187344, Harness 52077187453 and Release images 52079622211 passed.
Only DOZOR_VERSION changed on dozor-prod. Pull, up and smoke passed. API, worker, web, status and site run rc4.
The optional admin profile was off and remains off. No database migrations, changes to shared infrastructure or DNS.
External checks returned 200 for landing, panel, login and OpenAPI. Its server is https://app.dozor.run/api/v1.
The root of status.dozor.run returned the expected 404 without a page slug. Previous image tag for rollback is v0.1.0-rc3.

- T-468 90aeccf9 64fad90a and T-470 3f9fbc6b 8069edee 7f38b532 verified. Scoped rules and anonymous graph edges are live.
- T-488 6ef181de, T-489 d085890a and T-490 d7756ad9 verified per tracker acceptance. Operator API shipped.
  No heartbeat registry, nonzero unverified-domain breakdown or per-region delivery aggregate. The admin UI image was built only.
- T-459 41f86cd9 d014ac1c and T-463 bc5008fb ea4a9978 shipped for the hosted service.
  Android M1 custom host and Docker multi-region overrides remain open. No iOS testing or mobile publication in this release.
- Corrected Terraform fake API and contract assertions for Q-20 at 75d98124. Default min_locations is 1, explicit 2 is preserved.
- Full gate versus a95035d9 GREEN on 146 files, 42/42 Turbo, Go tests and vet, static server tests, E2E format and tracker validation.
  Native and production Compose steps skipped by gate. Final three-file delta gate also passed. All 196 tests in 13 API integration
  files passed in disposable slots. Seven Playwright executions passed including a desktop rerun, sign-up, company selection and
  rule persistence on desktop and mobile. No live operator login tested. Temporary slots removed. Local dozor-dev left running.
- Production dependency audit counted 1 low, 9 moderate and 2 high (domutils via svgo). No critical findings. No dependency changes.
- Future work on feat/post-rc3-integration at 12b31427 includes T-464, T-465, T-466, T-467 and T-480. Select remaining changes
  against current main. Preserve rc4 fixes. Keep repository private. See the previous checkpoint for deployment prerequisites.

## 2026-12-26 | Production and local follow-up

**Live** ? v0.1.0-rc3, origin/main a95035d9. T-474, T-478, T-481, T-483, T-487 and T-492 are VERIFIED.
CI 51610784480 and release images 51610790572 passed. The deployment changed DOZOR_VERSION only.
Pull, up, smoke and public checks of the panel, site, favicon and mail logo passed.

**Local only** ? feat/post-rc3-integration in the T-459 worktree. Independent code reviews covered all twelve items.
No second release or DNS change. Read this section before the historical notes below.

| Task | Local implementation and checks | Remaining work |
| --- | --- | --- |
| T-459 | 5de851d5, 6c575f26. packages/contracts/src/common/regions.ts:5, infra/prod/README.md:61, Android build.gradle.kts:32 and Pairing.kt:125. One hosted endpoint. Go tests passed. | The Android host is pinned at build time. M1 still needs user entry with credentials, queues and background requests bound to the chosen origin. Test iOS on macOS. |
| T-463 | 94e4b5ef, 6a2c0ef7. apps/api/src/modules/orgs/regions.ts:7 assigns the single region. API 6, web 279 and agent 41 tests passed. | Source builds support multiple regions. Stock Docker defaults to ru. Forward DOZOR_REGIONS in infra/prod/compose.yml:221 and the matching Vite build argument in infra/prod/Dockerfile:30 and dozor.sh for customized builds. |
| T-464 | d79dfe33. LICENSE:1 and docs/open-source/README.md:7. The redacted scan of df788811 covered 4,262 commits and 36,940 objects. | Keep private. 45 matches still need classification, 74 binary bodies skipped. Rescan the final publication candidate. |
| T-465 | 1ca408a2. infra/prod/site/split.mjs:1. Built 16 pages. Site 24 and shell 48 tests passed. | Publish and verify docs.dozor.run. |
| T-466 | cb777898, a173d7e8, 61a376e6, 54ea29df. infra/install/install.sh:29 and test.sh:36. ShellCheck 0.12.0 and stub Docker tests passed including checksum failure and reruns. | Publish get.dozor.run, archive and agent instructions. Check image availability and rehearse a fresh install. |
| T-467 | fba14679. apps/web/src/app/demo/static.tsx:27, offline.ts:1. 19 tests, production and demo builds, Edge smoke passed. | Publish isolated assets on demo.dozor.run. |
| T-468 | c465aaba, 938edd3f. rules.controller.ts:48,63. 205 targeted, 13 DB and 27 menu tests passed. | menu.test.tsx is an integration correction covered by the combined scope only. |
| T-470 | 5376d5e4, 9a3225b1, c4315a78. services/dependents.ts:14 and graph/source.ts:54 hide inaccessible endpoints. 19 web, 27 API, 45 DB and 467 contract tests passed. | Keep the regression tests for restricted members. |
| T-480 | b6cef492, f48fd058. infra/prod/shared/Caddyfile:30 trusts only 172.29.74.2/32. Static checks passed. Companion server-infra branch feat/T-480-dozor-edge at 32fddac passed Compose config validation. | Coordinate both repos. Update server-infra first, pull on server, validate nginx and plan shared network cutover before enabling Caddy trust. Nothing applied live. |
| T-488 | a2671a2b. admin/controller.ts:50 and RegionsPage.tsx:53. Regional check load is available. | No probe heartbeat registry yet. |
| T-489 | 894df7b4. admin/controller.ts:67. Audited read-only limits and total check counts. | Unverified-domain usage unknown for nonzero totals. |
| T-490 | 65f4b225. admin/activity.ts:14, admin/companies.ts:46,104 and AuditPage.tsx:7. 45 API and 140 panel tests passed. | Regional delivery counts unavailable. The region filter scans the aggregate in pages. Run admin.integration.ts:201-252 on the isolated stand when running. |

**Verification** ? 12b31427 is the local integration head. All 204 changed paths are covered by the combined task scopes.
At df788811 Turbo passed 45/45 (including 3,128 web and 2,085 API tests). Tracker validation, E2E formatting,
Go vet and tests, and static server tests passed. The full gate is RED solely because .claude/harness.config.json
has no coverage rule for LICENSE and infra/install/{agent,install.sh,test.sh}. Add real checks before marking VERIFIED.
The MIT text and agent command were reviewed manually. Only the orgs README and installer test changed after that run.
ShellCheck and the installer tests passed again at 12b31427, as did git diff --check and tracker validation.
Individual check-diff against main includes inherited work on stacked branches. T-463 and T-466 passed against their own bases.
Android Gradle 8.13 passed 785 demo and 705 live debug unit tests and assembled both debug APKs.
iOS, production images, full E2E and the new admin DB tests remain unverified. The local stand was off and was left off.

## 2026-12-24 evening (historical)
- **Production is live** on the shared VPS: https://app.dozor.run, https://dozor.run (landing), status.dozor.run/<slug>; images
  v0.1.0-rc2, smoke passed. T-482 (max_connections 100) and T-484 (landing on dozor.run, www 301) are VERIFIED.
- **Verified today:** T-475, T-473, T-479, T-476, T-178, T-469, T-207, T-482, T-484, T-486, T-485, T-477.
- **Stopped mid-flight (the Claude subscription ended ~18:50; all agents died with HTTP 403).** Every worktree is clean and committed,
  but none of these has an independent review yet and most did not finish their harness gate:
  | Task | Branch head | What is left |
  |---|---|---|
  | T-483 brand on web/site/status/ui | c398ab67 | gate, review, merge; then the admin commit (App.tsx ShieldStar -> DozorMark, favicons) |
  | T-481 checks:write via core | bf77667e | gate, review, merge; then close the DECISIONS row 58 (text in the T-481 agent report, see below) |
  | T-478 ws for paged member | 0d182f64 | gate, review, merge |
  | T-474 no Docker Hub fallback | 35ae535c | gate, review, merge |
  | T-487 oncall tie test | 1f402ac7 | gate, review, merge |
  | T-492 branded channel test mail | 0f4c8aa1 | gate, review, merge |
  T-481 DECISIONS text: "2026-12-24 (T-481): checks:write tokens now see checks and, on the checks routes only, the service of a check
  through core tokenObjectView (creator's current role and environments, token expiry); checksRouteStandIn is removed. A checks:write
  token still gets 403 insufficient_scope on the services routes; services:write gains nothing."
- **Batch full DB run (13:29-18:51): 2643 of 2646.** The 3 failures are all EBUSY file locks in node_modules while sequelize-cli ran
  db:migrate:undo (Windows, other agents running in parallel), in migrations.integration.ts "a failed migration" for 0002-05,
  0003-21, 0003-80. Environmental; rerun that file alone when the machine is idle.
- **Next after the merges:** owner pushes main and tags v0.1.0-rc3 -> Release images -> server update (DOZOR_VERSION=v0.1.0-rc3,
  ./dozor.sh pull && up, smoke) -> a password-reset mail to see the branded HTML. Then T-459, T-465/466/467 (docs., get., demo.),
  T-463, T-464; T-468, T-470; T-488..T-490.
- **Owner:** set the Telegram bot avatar via @BotFather (design_handoffs/dozor-brand/png/social/telegram-bot-avatar-640.png);
  decide when to restore the ssh deny in .claude/settings.json and policy.mjs (uncommitted owner edits; proposed after rc3); Q-147.

## 2026-12-24 day
- **Operator panel unblocked:** Q-98 (2026-12-20) and Q-24 (2026-12-23) were answered, but T-197 stayed BLOCKED by mistake. T-197
  (roles dozor_operator/dozor_stats, operators, operator_audit_log, abuse_flags, org_signups, aggregate functions) is in progress in
  worktree T-197b (slots dozor_t197a/b); then T-198 (operator sign-in and admin routes) and T-207 (panel on the real API).
- **Harness:** T-006 VERIFIED (map, zones and rules match the repository; Q-26 closed by COVERAGE.md). T-002 guard follow-ups done
  (5edc3aa5: B1, N1, worktree add --force, update-ref, cd/UNC parsing; harness tests 2312 pass, 0 fail) and in review.
- **Cleanup (owner's go-ahead):** 93 per-task test databases dropped (kept: dozor, dozor_t449a/b for batch runs); temp t457-mut and
  t446 removed. About 250 old worktrees under .claude/worktrees are left until the owner says.
- **Owner:** push failed with HTTP 401 (expired token in the store credential helper), see the chat for the fix.

## 2026-12-24 morning
- **Tracker (~09:45):** 425 done (332 CONFIGURED + 93 VERIFIED), 13 not applicable. Open: 4 TODO (T-122 after the deploy; T-198/T-207 operator panel, Q-24; T-313 iOS), 5 BLOCKED
  (T-178, T-197, T-263, T-399, T-438), and the 2 harness tasks (T-002, T-006). Nothing else is in progress.
- **Batch full DB run after T-449: 2490 of 2491 green** (main, slots dozor_t449a/b, 04:44-07:34, 2 h 50 min). All three causes of the
  earlier red run are gone. T-449, T-196, T-275, T-329 and T-425 are VERIFIED.
  - The one failure was a test-order defect older than T-449: the 0004-03 step test ran that migration's down and up while 0004-20
    was applied, so 0004-03's up put back its own outbox kind check and dropped the kinds 0004-20 adds. The rest of the file then ran
    on that wrong slot. The 0004-18 catalog check that T-449 added caught it.
  - T-458 fixes it: the 0004-03 step test takes the later migrations back first, as a real rollback does. Production rollbacks were
    never affected. Review approved; the whole migrations file ran green (293/293, 07:53-09:43). T-458 is merged (1367fca5)
    and VERIFIED.
- **Full gate on main: GREEN** (gate-main10, 08:11, turbo ~13 min, no bad-port flake). Only the T-458 test/README change was merged after it.
- **Review-minor batches verified overnight (owner's go-ahead):** T-453, T-454, T-455, T-456, T-457 (web: notification and
  onboarding texts, delete refusals in Russian, on-call access screens, typed service links, the address dialog after an unknown
  save, maintenance preset notices, checks test-run signatures, a postmortem test that failed around 00:00 UTC). Each was reviewed
  independently. Many MINORS items were already fixed by earlier batches; each batch's line in docs/MINORS.md says which.
- **For the owner:**
  - Next steps: deploy (owner), then T-122. Open question Q-146 (Redis budget; recommendation: park T-438).
  - **Deploy target (owner, 2026-12-24):** the shared "Moment notes" server, which also runs other projects. Its nginx/docker/etc.
    configs live in the repo https://github.com/yunusmi/server-infra. Read that repo's instructions before the deploy. Every server
    config change goes into that repo first, then onto the server. Server steps (ssh) are the owner's, or need his explicit yes.
  - DNS records are created; the netsh port range is set (owner, 2026-12-24). Android AVD Pixel_7_API_36 exists. iOS needs a Mac.
  - The push still fails with 401 (expired GitHub credential): owner to re-login through Git Credential Manager.
  - Test databases you can drop: dozor_t999a/b (left dirty by the red run) and the per-task slots dozor_t0xx…t450.
  - Temp leftovers: `C:\Users\yunus_mil\AppData\Local\Temp\t457-mut` holds junctions into the T-457 worktree's node_modules, so
    `rmdir` the junctions before deleting it; `C:/Users/yunus_mil/AppData/Local/Temp/t446/mut` is a detached worktree.
  - New prod variables are listed in the section below (mail shares, NOTIFIER_WEBHOOK_PORTS for the api service). Check
    STATUS_LINK_KEYS before the deploy.

## 2026-12-24 night, after midnight (superseded by the morning section)
- **Tracker (05:50):** 415 done (332 CONFIGURED + 83 VERIFIED), 13 not applicable. Open: 5 in review (T-449, T-196, T-275, T-329,
  T-425, all waiting only for the green full DB run that is going), 4 TODO (T-122 after the deploy; T-198/T-207 operator panel, Q-24;
  T-313 iOS), 5 BLOCKED (T-178, T-197, T-263, T-399, T-438), and the 2 harness tasks (T-002, T-006).
- **Verified since the early-morning section:** T-440, T-441, T-442, T-443, T-444 (web minors), T-445 (Android minors: build with
  Gradle 8.13; unit tests live 704 / demo 784 green, lint 0 errors), T-446 (channel-test e-mail share), T-447 (password_changed via the
  account lane), T-448 (password change limit), T-257 (catalog dump).
- **Batch full DB run (migrations 0004-14 … 0004-23) was RED:** 46 of 2403 tests. There are three causes, and the rest is a cascade
  on a broken slot:
  1. The 0004-18 step test runs that migration's down while 0004-22 (T-425) is still applied. A 0004-22 policy reads
     telegram_claims, so the down fails with 2BP01. This is test order only: real rollbacks go in reverse.
  2. Node 26 loads `packages/database/.sequelizerc` as ESM, so the "config holds no connection" test gets a ReferenceError. That run
     still fails closed.
  3. The nested run of extension.integration.ts timed out at 2400 s. Full runs must set `DOZOR_IT_NESTED_TIMEOUT_MS=7200000`, and I
     forgot it. The broken teardown then cascaded.
  
  T-449 fixed all three (plus a fourth red found on the way: models.integration.ts did not know the clock_timestamp() default of
  0004-23). Two review rounds, then merged (a34dabce); its own run of extension.integration.ts passed 10/10 in 66 min. The repeat
  full DB run on main started 2026-12-24 04:45 on slots dozor_t449a/b (log in the session scratchpad, batch-db-full2.log); if it is
  green, T-449, T-196, T-275, T-329 and T-425 become VERIFIED. Slots dozor_t999a/b are left dirty by the red run (test databases,
  safe to drop).
- **More review-minor batches verified (owner's go-ahead for minors):** T-453 (notifications and onboarding texts and refusals),
  T-454 (on-call, services, checks, incidents), T-455 (checks signatures, postmortem date flake, stale comments), T-456 (address
  dialog, on-call access screen, default test location). Several MINORS items turned out to be fixed already by earlier batches;
  each batch's MINORS line says which.
- **Gate flake on this laptop:** `@dozor/api` HTTP tests can fail with "fetch failed / bad port" because the Windows dynamic port
  range here starts at 1024, so `listen(0)` sometimes gets a port fetch refuses (6000, 10080, ...). Rerun passes. Owner fix (admin
  shell): `netsh int ipv4 set dynamicport tcp start=49152 num=16384`. Linux CI is not affected.
- **Full gate on main: GREEN** after the T-445/T-257 merges (gate-main9, 2026-12-24 ~01:00). Android assembleDemoDebug + assembleLiveDebug: BUILD SUCCESSFUL on main (APKs in apps/android/app/build/outputs/apk/{demo,live}/debug).
- **Also verified after midnight:**
  - T-450, backend minors B7. A refused password change no longer costs a password try. The channel-test webhook ports follow
    NOTIFIER_WEBHOOK_PORTS (new prod variable for the api service; default `any`, like the worker). Mail shares moved to `mail/shares.ts`.
  - T-451: the web recognises every channel-test refusal sentence.
  - T-452: the a11y name of the on-call layer settings button.
- **qa-live (web, local stand, 2026-12-24 ~03:00):** ran `node e2e/run.mjs`, the Playwright scenarios of both handoff prototypes
  (screens 19-31). It covered 6 projects (desktop, tablet and mobile, each in light and dark), with axe, console and network checks
  and screenshots.
  - First run: 44 of 56 passed. The 12 failures were one defect: axe serious label-content-name-mismatch on screen 28, from T-387.
  - T-452 fixed it, and the R1 on-call rerun passed 12 of 12.
  - This is viewport emulation in Chromium, not an OS simulator or a device.
  - Not covered here: the Android emulator pass, including the T-445 check that closing M8 returns to Profile (the SDK has the emulator
    and the android-36 image but no AVD; creating one needs the owner's OK), and iOS (no Mac).
- **Then:** green full DB run (T-449) → deploy (owner) → T-122. Open owner question Q-146 (Redis budget; recommendation: park T-438).
- **New prod variables** in `infra/prod/compose.yml` and `environment.example`: AUTH_MAIL_*, STATUS_MAIL_*, CHANNEL_TEST_MAIL_SLOTS,
  AUTH_PASSWORD_CHANGES_*. The four mail shares together must not exceed 8 (default 2+4+1+1). Check STATUS_LINK_KEYS before the deploy:
  a bad value stops API and worker.
- **Owner notes:** T-434 needed a third review round (the round-2 fix had an overflow lockout). Gradle 8.13 for the Android build was
  downloaded from services.gradle.org (sha256 verified) into the session scratchpad: the wrapper cache had only a partial file.

## 2026-12-24 early morning (superseded by the section above)
- **Tracker:** 404 done (332 CONFIGURED + 72 VERIFIED), 13 not applicable. Open: 7 in review, 1 in progress, 5 TODO, 5 BLOCKED,
  and the 2 harness tasks (T-002, T-006).
- **Verified overnight:** T-121 (security review closed: every finding fixed or asked), T-434 (sign-in mail limits: per-client
  window with IPv6 /64 and /48, per-account caps, deferred resend/forgot; three security rounds), T-435 (public CORS reads only,
  HSTS, strict STATUS_LINK_KEYS, secret header names), T-436 (key rotation runbook and re-encryption job), T-437 (one policy read
  for manual incidents), T-439 (status-page mail share and budget), review-minor batches T-441, T-442, T-444 (demo INC-143 now
  dated from today, audit labels).
- **In review:** T-257 (catalog dump; approved, its catalog/extension integration run is going), T-440 (notifications minors),
  T-446 (channel-test e-mail share; STATUS_MAIL_SLOTS default becomes 1 so 2+4+1+1 = 8 mailer sends), and the batch tasks
  T-196, T-275, T-329, T-425 (waiting for the batch full DB run, still running). In progress: T-443 (onboarding minors).
- **Left:** T-445 (Android minors, needs Gradle: run when RAM allows), the full gate after the merges, qa-live on the local stand.
  New owner question: Q-146 (Redis budget for several API replicas; recommendation: park T-438 while one API process runs).
- **New prod variables** (in `infra/prod/compose.yml` and `environment.example`): AUTH_MAIL_* (T-434), STATUS_MAIL_* (T-439);
  a bad STATUS_LINK_KEYS (unpadded, base64url, weak) now stops API and worker at start: check the production value before the deploy.
- **Housekeeping for the owner:** a T-446 agent left a detached scratch worktree at `C:/Users/yunus_mil/AppData/Local/Temp/t446/mut`
  (subagents may not remove worktrees); `git worktree remove --force` it when convenient.

## 2026-12-23 night (superseded by the early-morning section above)
- **Tracker:** 395 done (332 CONFIGURED + 63 VERIFIED), 13 not applicable. Open: 4 in review, 4 in progress, 5 TODO,
  4 BLOCKED, and the 2 harness tasks.
- **main:** the full gate is GREEN on e4e4b491 (gate-main24). This is the first full run after the evening merges.
- **Verified tonight:** T-372 (shared Telegram bot with chat proof), T-431, T-430, T-433, T-420, T-429 (handover edit, Q-142 rule),
  T-381 (status-page subscriptions by Telegram and webhook).
- **Merged, waiting only for the batch full DB run:** T-329 (retention, 0004-19), T-196 (engine clock, 0004-21), T-425
  (Telegram-moved mail, 0004-22; fails closed without a company). T-275 (0004-23) is in review.
- **T-121, whole-service security review: done.** Report in `docs/security/review-2026-12-23.md`. No CRITICAL or HIGH findings.
  The fixes are in progress: T-434 (mail abuse limits), T-435 (CORS reads only, HSTS, strict link keys, secret header names) and
  T-436 (safe key rotation and a re-encryption job). Owner questions Q-143 (backup encryption needs `age`), Q-144 (confirm before a
  Telegram move) and Q-145 (OAuth linking by e-mail).
- **Next:** T-275 merge → T-257 (catalog dump) → the batch full DB run for 0004-14 … 0004-23. After it, set T-329, T-196, T-425 and
  T-275 to VERIFIED. Then merge T-434/T-435/T-436 → full gate → qa-live on the local stand → small items from `docs/MINORS.md`
  (the owner allowed this once the main list is done).
- **Owner answers today:** Q-137…Q-140 (recommendations accepted), Q-141 (outbox rows kept forever), Q-142 (handover edit as Q-140).
  dozor-prodtest is stopped (owner).

## 2026-12-23 evening (superseded by the night section above)
- **Tracker:** 388 tasks done (332 CONFIGURED + 56 VERIFIED), 13 not applicable. Open: 3 in review, 1 in progress, 12 TODO, 5 BLOCKED,
  2 harness tasks (T-002, T-006). The list is in `TASKS.md`.
- **main:** the last full gate was GREEN on fbfcb301 (gate-main23). Merged after it: T-432 and T-431 (targeted tests green). Run
  `node scripts/harness/gate.mjs run` once before a deploy. main is far ahead of origin; only the owner pushes main.
- **Merged today:** T-367, T-371, T-382, T-383, T-387, T-397, T-398, T-403, T-404, T-405, T-410, T-416, T-418, T-419, T-421, T-422, T-423,
  T-424, T-426, T-427, T-428, T-432, T-082 (AI summary and postmortem draft, Q-13), T-431 (check.error in e-mail and push).
- **Waiting to merge (approved, small fixes in progress):**
  - T-372 (shared Telegram bot with chat proof): security-review fixes in its worktree. After the merge, add two lines to
    `apps/worker/src/notifier/telegram/sender.ts` factsOf (`checkError: incident.checkError, checkKind: incident.checkKind`), which
    completes T-431 for Telegram.
  - T-420 (ownership transfer step-up): merge only after T-430 (wiring of the account mail sender), else transfer letters wait.
  - T-329 (retention grants, migration 0004-19): implementer still running its DB tests.
- **Next tasks in order:** T-430 (wire account mails; after T-372) → T-420 merge → T-425 (Telegram-moved mail; after T-372) →
  T-433 (web G3 chat proof) → T-381 (status-page subscriptions by Telegram/webhook) → T-196, T-275 (small migrations) → T-257 (catalog
  dump, last migration-related task) → the batch full DB run (migrations 0004-14 … 0004-20) → T-121 security review of the whole
  service → qa-live on the local stand → deploy (owner) → T-122.
- **Blocked on the owner:** T-429 (Q-139 handover edit rule), T-263 (Q-106 vacations), T-197/T-198/T-207 (operator panel, Q-24),
  T-178, T-399 and T-313 (iOS, no Mac). Open questions with recommendations: `docs/OWNER_QUESTIONS.md` (new today: Q-137 OAuth-only
  owner transfer, Q-138 EU inference geography, Q-139 handover edit, Q-140 rotation recompute; still open: Q-69, Q-17, Q-72, Q-11 rest,
  parts of Q-58 and Q-59).
- **Before the first deploy (owner):** shared-bot Telegram channels saved before T-372 need their chat confirmed by a code (T-433 web);
  set `TELEGRAM_BOT_TOKEN`, AI keys (`ANTHROPIC_*`, `YANDEX_GPT_*`, optional) and SMTP in the server env (examples in `.env.example` and
  `apps/worker/.env.example`); apply migrations 0004-17 … 0004-20 before the API and the worker (each migration header gives the
  order); 0004-20 validates the whole outbox under ACCESS EXCLUSIVE, run it in a quiet window.
- **How to run locally:** `infra/dev/README.md` (dev stand: `cd infra/dev && docker compose -p dozor-dev -f dev.compose.yml up -d --wait`,
  never `down -v`); production compose and backups: `infra/prod/README.md`. Android: build commands in `apps/android/README.md`.

**2026-12-20.** The Mac handoff of 2026-12-10 is void: the owner sold the MacBook and the Mac session never started. All work,
including heavy integration runs and the gate, continues on the Windows laptop. The roadmap is `.claude/tasks/roadmap.json`; read it
in `TASKS.md`. Decisions are in `docs/DECISIONS.md`, deferred review minors in `docs/MINORS.md`, **owner questions with
recommendations in `docs/OWNER_QUESTIONS.md`**. The product spec is in git since 2026-12-10: `design_handoffs/design_handoff_dozor/`.

## Pending verification runs (skipped on 2026-12-10, now run here)
1. `git pull` on main. Dev stand: `cd infra/dev && docker compose -p dozor-dev -f dev.compose.yml up -d --wait` (see
   `infra/dev/README.md`; never `down -v`). Harness self-test:
   `node --test .claude/hooks/tests/*.test.mjs scripts/harness/tests/*.test.mjs` (first run on macOS; report anything red).
2. Create test slots for the runs below with `sh infra/dev/db.sh create <slot>` (the Windows slots do not exist on the Mac).
3. Run the checks that were skipped on Windows (heavy runs moved to the Mac), then the gate `node scripts/harness/gate.mjs run`.
   Fix red results as tasks of their own ("found during" the task named here):
   - database (`cd packages/database`, `DOZOR_IT_DATABASES=dozor_<a>,dozor_<b> DOZOR_IT_NESTED_TIMEOUT_MS=7200000 pnpm exec vitest run
     --config config/vitest.integration.mjs ...`): `src/client/integration/migrations.integration.ts` (0003-99, 0004-02, 0004-03 up/down/up),
     `src/models/ops/storage-p23.integration.ts` (T-251).
   - api (`cd apps/api`, `DOZOR_IT_DATABASES=... pnpm exec vitest run --config test/vitest.integration.config.ts ...`):
     `src/modules/checks/run-now.integration.ts` (T-253, two API processes, needs the slot's RabbitMQ vhost),
     `src/modules/agents/agents.integration.ts`, `src/modules/agents/handoff.integration.ts`, `src/modules/checks/checks.integration.ts`
     (T-253, T-320), `src/modules/alerting` (T-316), `src/modules/orgs src/modules/auth src/modules/public src/modules/me
     src/modules/status src/modules/incidents/status-page.integration.ts` (T-251).
   - worker (`cd apps/worker`, `DOZOR_IT_SLOT=<a> pnpm exec vitest run --config vitest.integration.config.ts ...`):
     `src/domains/reverify.integration.ts`, `src/janitor/scopes.integration.ts` (T-359), `src/notifier/invite/invite.integration.ts`,
     `src/notifier/oncall/worker.integration.ts`, `src/integration/notifier-wiring.integration.ts` (T-251).
   - full unit suites once: `pnpm test` from the root.
4. Then continue with **Next** below.

## Working rules of the owner
- Every subagent, implementers and reviewers, runs on **Opus** (`model: "opus"`).
- Work strictly from the design handoff and the coverage map `docs/COVERAGE.md`. Remaining spec features first.
- **No invented tasks.** Review minors go to `docs/MINORS.md`, batched for the end. Only security or data-correctness findings get a
  task ("found during T-NNN") or are fixed before the merge.
- Faster waves: larger coherent tasks, several agents in parallel (2-5), one review round for low-risk code. Migration tasks may run in parallel
  (owner, 2026-12-23) at most two at a time: each gets its own migration number and narrow owns, runs only targeted DB tests, and
  merges one by one (recorded catalog hashes re-checked after each merge); free RAM is the limit.
- Flow per task: claim → worktree `.claude/worktrees/T-NNN` on `feat/T-NNN-slug` → implementer → IN_REVIEW → `reviewer` agent → the
  orchestrator runs the tests and `check-diff` → CONFIGURED with evidence → decision row in DECISIONS.md, minors in MINORS.md, owner
  questions in OWNER_QUESTIONS.md → merge into main. The executor never approves its own review; a post-review commit is confirmed by
  the same reviewer.
- Owns: an implementer stops and lists paths outside owns; the orchestrator widens owns in roadmap.json (then `render --out TASKS.md`,
  `validate`, commit) and resumes it.
- No permission prompts for routine steps (`guard.askMode: "allow"`); guard denials are reported to the owner, never worked around.
- main is pushed by the owner (G-PUSH-PROT); `feat/*` pushes are allowed. Never `git stash`, never `docker compose down -v`.
- The full gate, E2E (T-120), qa-live and the T-121 security review were deferred to the end by the owner.
- Reply to the owner in Russian.

## Checkpoint
- Merged on 2026-12-20: T-190 (gate tests in six parallel shards, 173 s -> ~40 s), T-255 (tenant scope in two round trips), T-249
  (teams on invites, 0004-11). main's node_modules was repaired (`pnpm install --frozen-lockfile --force`: `@emnapi/core` links were
  missing since 2026-12-01 and broke the status app's typecheck).
- Tracker (2026-12-15): 314 CONFIGURED; 21 TODO and 3 BLOCKED are migrations queued one at a time, owner-blocked work, mobile and the
  end-of-project runs (see `TASKS.md`). main is 131 commits ahead of origin (only the owner pushes).
- Merged on 2026-12-15 (Windows): T-308 (invite page), T-349 (history indexes, 0004-07/08), T-330 (janitor minors), T-186
  (incident_alerts index, 0004-09), T-301 (Telegram callback MAC and contracts), T-302 (Telegram account link), T-325 (OpenAPI minors),
  T-326 (notifier texts in the recipient's locale), T-332 (`me.settings` action), T-248 (token creator, lock order), T-265 (core
  decideRelease), T-240 (incident SQL shared by API and worker), T-192 (heartbeat_runs event index, 0004-10). Each with the full
  database suite or the affected API/worker integration run by the orchestrator.
- Merged on 2026-12-14 (Windows): T-173, T-209, T-261, T-300, T-303, T-312, T-333, T-358, T-360, T-362, T-363, T-364, T-365.
- Merged on 2026-12-10 (afternoon/evening): T-357 (status-module revoke releases sibling claims), T-319 (import token out of the
  idempotency hash), T-334 (built-in notification templates), T-314 (push token ownership, 0004-02), T-152 (audit sources
  telegram/push/system, 0003-99; deploys and maintenance answered 500 before), T-359 (worker audit source system), T-321 (web imports
  minors), T-322 (services tests), T-316 (alerting minors), T-320 (agent results order), T-253 (run a check now, cross-process relay),
  T-251 (invite mail through the outbox, 0004-03; one SMTP mailer per API process; owner: keep 5 attempts).
- Merged in the morning 2026-12-10: T-306, T-247, T-267, T-297, T-284, T-203, T-278, T-331, T-309, T-239, T-355, T-252, T-299, T-281,
  T-205, T-356, T-295, T-323.
- Data/security bugs fixed today: T-323 (Timescale put null latencies into a neighbour bucket), T-239 (a push action token could act on
  another incident), T-355 (cloud probes could resolve internal names), T-356/T-357 (claims kept after revoke/delete; a deadlock),
  T-319 (token in the idempotency hash), T-314 (a phone kept getting the previous account's pages), T-152 (deploys/maintenance 500),
  T-320 (agent results could be published out of order after a first-connect timeout).
- iOS and Android code has never been compiled (package 5, with the owner on the Mac).

## In flight
- T-270 (durable status subscriber links, migration 0004-12), slots `t270a/b`.
- T-120 (web E2E of prototypes 1 and 2, Playwright, own API/worker/web on its slots `t120a/b`): started early on the owner's go
  (2026-12-20) so defects are fixed in parallel with the last migrations. No iOS: the owner has no Mac.

## Owner decisions of 2026-12-20
- The full database integration suite (~4 h) runs ONCE per batch of migration tasks; each task merges on targeted runs (its migration
  block, the per-migration step test, catalog, affected API/worker integration). The batch run on main follows the last migration below.
- Old test slots and merged worktrees on the local stand are removed (kept: active tasks; T-072, T-164, T-289 hold unmerged or
  uncommitted work and wait for a look).
- iOS work waits (no Mac). Owner questions are answered later.

## Next
- Migrations one at a time (0004-13 onwards): T-329 (retention grants), T-275 (on-call storage follow-ups), T-196 (engine clock on
  incident_events.at). T-257 (catalog dump covers more kinds; rewrites every recorded hash) last, alone. Then the batch full DB run.
- Waiting for the owner: T-353 (Q-06), T-068 (agent self-update, T-075 question), T-082/T-235 (AI model, Q-13), T-167 (Q-46),
  T-324 (Q-119), T-263 (Q-106), T-178, T-179, T-197/T-198/T-207 (operator panel, Q-24); mobile T-230, T-313, T-317.
- At the end: batched minors (`docs/MINORS.md` and the minors tasks), T-121 security review, T-122 production images, qa-live, full gate.

## Waits for the owner
- `docs/OWNER_QUESTIONS.md`: every interim choice with a recommendation (today: T-205, T-323, T-334, T-314, T-253).
- Older open questions are in `TASKS.md`: Q-46, Q-114, Q-13, Q-119, Q-120, Q-121, Q-122, Q-98, Q-58, Q-84, Q-24, Q-102.
- Mobile: the apps never send the sign-up password to verify-email (T-205); APNs notices without an incident carry no recipient and
  Q-116(4) sign-out unregister (T-314); T-230 auth contract.
- Operations notes for production:
  - redact `/api/v1/heartbeat/*` in proxy logs; admin app CSP (T-206);
  - migrations 0003-21, 0003-70 and 0003-94 build plain indexes (quiet window; 0003-94 only after the T-287 worker runs everywhere);
  - migrations 0004-07 and 0004-08 build plain indexes (T-349): quiet window; time 0004-08 on a copy of audit_log first, audited writes fail with 55P03 after 30 s while it builds;
  - migration 0004-09 builds a plain index on incident_alerts (T-186): quiet window; worker engine writes wait up to their 10 s scope timeout, then retry;
  - migration 0004-10 builds a plain index on heartbeat_runs (T-192): quiet window; API heartbeat signal inserts wait up to their 30 s scope timeout;
  - migration 0004-11 adds invites.teams (T-249): run it before the API and the worker (a new build on the old schema fails every invite read), and switch all API instances together (an old instance drops the teams of an invite on resend or accept);
  - migration 0004-12 adds subscriber link hashes (T-270): migration, then API, then worker (rollback: worker, API, down); during a rolling API deploy a v2 link opened on an old instance answers token_invalid, and an old instance stopping a subscriber via v1 does not clear confirm_hash, so a v2 confirm link under 24 h old could resubscribe the address: switch all API instances together; keep the pre-T-270 STATUS_LINK_KEYS key listed as long as old (v1) unsubscribe links in sent mail must work;
  - T-301: deploy the API before the workers, keep `TELEGRAM_CALLBACK_KEYS` on the API (verify-only) until old buttons no longer matter, then unset it and remove the legacy branch; register every company bot again (save or test its channel) after the deploy and before removing any keyring key;
  - every worker sets `WORKER_NOTIFIER=on|off`; status mail needs `STATUS_LINK_KEYS` and `STATUS_PUBLIC_URL`; scheduled sends
    `WORKER_SCHEDULED_SENDS`; domain re-verification `DOMAIN_REVERIFY_*` (T-277);
  - `CLOUD_PROBE_DENY_CIDRS` is required on every API and worker (T-355; egress UDP/TCP 53 to `CLOUD_PROBE_RESOLVERS`);
  - after 0003-98, once as dozor_owner outside a transaction: `CALL refresh_continuous_aggregate('public.check_results_1h', NULL, NULL)`
    and the same for `public.uptime_daily` (T-323);
  - deploy order: 0003-99 before the worker of T-359 (audit source system); 0004-03 → worker → API for T-251; a worker with
    `NOTIFIER_EMAIL=on` now needs `ENCRYPTION_KEY` (T-251) and optionally `PUBLIC_URL`;
  - with `AMQP_URL` set every API process opens one more broker connection (T-253 command relay).
- Deletion, only on a yes (Windows laptop): stray test databases and slots, `dozor-sequelize-*` in `%TEMP%`, merged worktrees and
  branches under `.claude/worktrees`, the leftover `diag-notify`, `t182b-mut` and the old `T-314` worktree.

## Test notes
- A full database integration run on a loaded machine needs `DOZOR_IT_NESTED_TIMEOUT_MS` above the 40-minute default (7200000 worked).
- Load-flaky (pass alone): web onboarding focus test under a full run, worker T-210 escalation after push.integration, T-278;
  T-320 handoff tests use real timers (300/150 ms).
- core package tests run through `pnpm test` (scripts/run-tests.mjs, node:test), not vitest.

## Harness
- G-HARNESS refuses a subagent's read-only `node -e` on roadmap.json and reviewers cannot run node: the orchestrator runs tests and
  `check-diff`. The guard also refuses command text with `.env` names and greps over `*.json` (G-SECRET).
- The orchestrator merges main into worktrees before review and merge. A worktree stays bound to its first agent (G-WORKTREE): a new
  agent on an old task gets a fresh worktree.
- Never `cd` into a worktree in the main session (running subagents follow its cwd); use `git -C` or a subshell.
- Agents sometimes leave a hung `python -` process or a background `gate.mjs run`; check after a wave.
