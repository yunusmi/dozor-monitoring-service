# Status

**2026-12-05, afternoon (the owner is away until later today; the orchestrator keeps working).** The roadmap is `.claude/tasks/roadmap.json`; read it in `TASKS.md`. Decisions are in `docs/DECISIONS.md`.

## Checkpoint
- The integration branch is `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- 174 tasks are CONFIGURED: reviewed, merged, and package tests green on main.
  - Merged since the morning checkpoint: T-037 (web onboarding O2-O4), T-060 (API on-call), T-158 (org invites), T-208, T-210,
    T-216 (agent offline sweep), T-217, T-218 (agent gateway flow control), T-219, T-222 (engine throughput), T-224, T-225, T-226,
    T-228, T-231, T-233 (manual incidents, root release), T-237 (web incidents on the real API), T-242 (agent offline rules in core),
    T-245 (admins page for a broken policy copy), T-250 (invite preview), T-259, T-266 (agent gateway memory bound), T-276.
- **Main api typecheck is still red** until T-200 merges: `apps/api/src/modules/services/copy.ts(131)` misses the `notAfter`
  argument (T-227 is fixed on the T-200 branch). Unit and integration tests are green.
- Load-flaky integration tests (pass alone, fail sometimes when several worktrees test at once) are collected in T-278:
  worker scheduler/notifier two-instance tests, worker agents sweep (1 s scope timeout), escalation leftovers in a shared slot.
  T-202's probe-steps timing test is being made deterministic before T-202 merges.
- iOS and Android code has never been compiled here (no Xcode or JDK). The first Mac build is a manual check by the owner.
- The full gate on `main` and the qa-live/e2e pass are deferred to the end, by the owner's decision.
  - qa-live must include the T-206 admin smoke and the T-164 Back/history check.
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1`.

## In progress
| Task | State |
|---|---|
| T-202 probes outside the transaction | review ACCEPT, merge checks green except one timing test; implementer making it deterministic |
| T-090 status pages API | review ACCEPT; merges right after T-202 (uses the domains module) |
| T-221 notifier wiring | `WORKER_NOTIFIER` becomes required (no default); adding it to test envs and the root `.env.example`; then review |
| T-220 engine round_invalid page | pages admins once when a check turns invalid (new column `check_rounds.invalid`, migration 0003-80) |
| T-256 index for resolved check incidents | migration done; needs its `ops/recorded.ts` line after T-221 merges |
| T-177 archived environments | finishing |
| T-223 migration step test | review round 1 fixes |
| T-200 services SSL checks | review round 1 fixes; also fixes the main typecheck |
| T-232 escalate expect_level, Incident.escalation_level, manual flag, has_postmortem | implementing |
| T-246 agent last_seen_at on the DB clock, offline realtime from the sweep | implementing |
| T-258 invite limits follow-ups | implementing |
| T-280 web A5 follow-ups | implementing |
| T-285 web onboarding follow-ups | implementing |

## Next when dependencies clear
- T-284 (on-call follow-ups) after T-177 (shared test helper).
- T-053/T-054 (Telegram, push) after T-221.
- T-252, T-253, T-283 after T-246 (all touch the agents module).
- T-213 after T-200; T-241 after T-221; T-279 (worker archive race), T-275, T-261, T-286, T-278.

## Waits for the owner
- Open questions are in `TASKS.md`. New since the morning: Q-102..Q-111.
  - Q-102 onboarding company size field; Q-103 admins page vs personal rules; Q-104 invite mail limits (multi-company bypass,
    cross-company cap); Q-105 engine throughput target; Q-106 vacation calendar source (T-263 blocked);
    Q-107 manual incident while muted; Q-108 public status page parameters; Q-109 swap rights; Q-110 invite preview email full or
    masked; Q-111 agent connections per API process.
  - Still blocking: Q-98 (T-197 BLOCKED, operator role), Q-46 (web X-Dozor-Org, T-167), Q-58 (T-178), Q-84 (T-179), Q-99 (part of T-235).
- Interim choices that run until you answer are recorded in DECISIONS (T-051, T-060, T-233, T-242, T-245, T-250, T-266 rows).
- New decision of the orchestrator to confirm: the T-216 offline bound reads about 100 s instead of about 90 s (sweep grace 35 s, T-242 row).
- Q-83: the main checkout's node_modules is stale, and site/status typecheck is red on main only.
  - Fix it with `pnpm install --frozen-lockfile --force` when no agent runs.
- Operations notes for production:
  - Redact `/api/v1/heartbeat/*` paths in proxy and CDN logs, because the token is in the URL.
  - The admin app must be served with its CSP and security headers (T-206).
  - Migrations 0003-21 (outbox) and 0003-70 (incidents) build plain indexes inside the migration transaction: run them in a quiet window on a large database.
  - Every worker deployment must set `WORKER_NOTIFIER=on|off` once T-221 merges; at least one worker runs with it on.
- Deletion, only on a yes:
  - stray databases and slots of finished tasks (dozor_t0xx/t1xx, t162, t169..t169e, t194, t200, t225, t9231/t9232, the old t231
    pair, t222b, t222c and others);
  - `dozor-sequelize-*` folders in `%TEMP%`;
  - merged worktrees and branches;
  - the stale worktree `.claude/worktrees/T-087` (branch feat/T-087-tooling-test, no commits of its own);
  - a 45 MB stray task output file in the harness temp tasks folder (`bdjwf0anw.output`).
- T-075: who holds the signing key, the registry name, and self-update of the agent (T-068).

## Harness
- T-190 (gate test speed) and T-002 are waiting.
- G-HARNESS false positive: a subagent's read-only `node -e` that reads roadmap.json is refused. Subagents use Read or Grep instead.
  Worth a guard fix (harness change, owner's call).
- Subagents may not run `git merge main`, because the merge touches roadmap.json. The orchestrator merges main into worktrees.
- Reviewer agents cannot run tsc or integration tests (G-REVIEWER); the orchestrator runs them in the merge checks.
