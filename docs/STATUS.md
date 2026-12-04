# Status

**2026-12-05, night (owner away until tomorrow; the orchestrator keeps working).** Roadmap in `.claude/tasks/roadmap.json`, readable in `TASKS.md`. Decisions in `docs/DECISIONS.md`.

## Checkpoint
- Integration branch: `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- 132 tasks CONFIGURED (reviewed, merged, package tests green on main). Merged since the last checkpoint: T-007 gate fixes, T-035 worker
  foundation, T-032 services/environments, T-172 realtime, T-174, T-175, T-176 gate follow-ups, T-180, T-181, T-183, T-184, T-187, T-189,
  T-154 deploys list/metrics, T-153 SLO/analytics gaps, T-030 API auth (security round 3: takeover closed), T-171 cloud check runner
  (worker_threads), T-050 incident engine, T-193, T-086 domains (admin routes wait for T-197/T-198).
- iOS and Android code was never compiled here (no Xcode/JDK): the first Mac build is a manual check of the owner (T-100, T-102, T-110, T-136, T-161).
- The full gate on `main` and the qa-live/e2e pass are deferred to the end (owner's decision).
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1`.

## In progress
| Task | State |
|---|---|
| T-166 API checks + SSRF | review round 1 CHANGES_REQUESTED (test run holds a DB connection up to 30 s; secrets sent to a chosen host unaudited); fixing |
| T-169 secret_values.not_after | migrations/catalog integration fails (45) after merging main; implementer diagnosing |
| T-051 escalation, T-052 notifier, T-070 agent gateway, T-074 heartbeat receiver, T-191 runner wiring | implementing (unblocked by T-050/T-171) |
| T-162 auth contracts, T-164 web reset via #token, T-185 SLO observed budget, T-188 realtime across instances, T-195 shared checker state | implementing |

## Next when dependencies clear
T-152 ops models in ApiModels (PRIORITY: deploys/maintenance answer 500 until then) and T-182 after T-169 · T-158 after T-162 (both touch
the endpoint table) · T-177, T-199, T-200, T-201, T-203 after T-166 · T-186 → T-192 · T-196, T-194 (engine) · T-197 → T-198 (admin) · T-202.

## Waits for the owner
- Open questions are in `TASKS.md`; the new ones tonight:
  - Q-85 interim engine choices;
  - Q-86 cleartext credentials, also TLS without certificate checking;
  - Q-87 T-166 interim choices: who sees the heartbeat token, the auto SSL check, the 10 s test cap, sending a secret to an unsaved host.
- Q-46 (X-Dozor-Org header vs the web) blocks the web from the real API (T-167). Q-58 blocks T-178; Q-84 blocks T-179.
- Q-83: the main checkout's node_modules is stale (site/status typecheck red on main only). Fix with `pnpm install --frozen-lockfile --force`
  when no agent runs.
- Deletion, only on a yes:
  - stray databases and slots (dozor_t0xx/t1xx of finished tasks);
  - `dozor-sequelize-*` folders in `%TEMP%`;
  - merged worktrees and branches; the stale worktree `.claude/worktrees/T-087` (branch feat/T-087-tooling-test, no own commits; T-087 now works in `T-087-panel`).
- T-075: who holds the signing key, the registry name, self-update of the agent.

## Harness
T-190 gate test speed (orchestrator) is waiting; T-002 waits.
