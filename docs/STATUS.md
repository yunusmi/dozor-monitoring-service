# Status

**2026-12-06. Paused by the owner: all agents are stopped.** The roadmap is `.claude/tasks/roadmap.json`; read it in `TASKS.md`. Decisions are in `docs/DECISIONS.md`.

## Checkpoint
- The integration branch is `main` (local). Nothing is pushed without the owner's request.
- Tracker: 215 tasks CONFIGURED, 5 IN_REVIEW, 2 IN_PROGRESS, 3 BLOCKED, 91 TODO.
  - Merged on 2026-12-05/06: T-304, T-103, T-305, T-061, T-315, T-256, T-215, T-084, T-112 (Android critical alerts), T-318 (agent results
    queue), T-201 (checks contract and results history), T-085 (web import Q3), T-094 (OpenAPI document), T-264 (notifier ru/en per
    recipient), T-223 (migration step test by catalog dump).
- **Main api typecheck is still red** until T-200 merges (`services/copy.ts(131)`).
- Load-flaky tests (pass alone): T-278. Seen again: web onboarding under a 30-min full run, worker notifier-wiring end to end.
- iOS and Android code has never been compiled here. The full gate, qa-live and e2e are deferred to the end (owner's decision).

## Stopped mid-work (resume here)
| Task | State | Next step |
|---|---|---|
| T-220 engine round_invalid page | review ACCEPT; full migration test was running on slots t220f/t220g (about 2.5 h) | read `scratchpad/mig-T-220.log` or rerun `mig-long.sh T-220 t220f t220g`; if green merge, then T-314 (widen owns, apply patch), T-177, T-310 |
| T-200 services auto SSL checks | review ACCEPT; integration with T-084 fixed in accba66, but `imports.integration.ts` Q-06 test answers 503 | implementer was diagnosing (no change yet); retry once, then the orchestrator decides |
| T-058 janitor (split: T-327, T-328, T-329, Q-120, Q-121) | review ACCEPT with minors | **uncommitted, unchecked** fixes in the worktree: purge after 31 days (restore race m1), comment wording, KEEP_NEWEST_ROUNDS test; run worker tests and `src/jobs/janitor` integration on t058, commit, merge |
| T-271 status page subscriber mail | in review; the reviewer was stopped after noting **worker typecheck errors on the branch** (main is clean) | fix the typecheck, rerun the review |
| T-311 alerting against the real API (split: T-332..T-335, Q-122) | in review; the reviewer stalled and was stopped | rerun the review |

## Next
- Data correctness first: T-323 (p95 on the services overview, after T-200), T-335 (only_on_shift and members who left).
- Spec features: T-268 (status-page update from an incident, after T-271), T-260 (oncall swap notices, after T-271), T-327 (janitor wiring),
  T-333 (channel test sends), T-334 (shared built-in templates), T-312, T-313, T-317 (after T-314).
- Batched minors at the end: T-306, T-308, T-309, T-316, T-319, T-320, T-321, T-322, T-325, T-326, T-330, T-331, T-332, T-278;
  then T-121 security review, T-120 E2E, qa-live, full gate.

## Waits for the owner
- Open questions are in `TASKS.md`. Blocking features now:
  - Q-46 (company on paths without {org}, token scopes): T-167, the main web screens against the real API.
  - Q-114 (Telegram chat ownership): T-300, T-303, Telegram channel tests.
  - Q-13 (AI model for RU): T-082. Q-119 (Go Terraform provider, new dependency): T-324.
  - New: Q-120 (heartbeat_runs retention, interim 30 days), Q-121 (company, account and archived environment deletion; interim:
    nothing is deleted), Q-122 (what the G4 integrations switches do).
  - Still: Q-98 (T-197), Q-58 (T-178), Q-84 (T-179), Q-116/Q-117/Q-118 (interim choices recorded).
- Q-83: the main checkout's node_modules is stale; fix with `pnpm install --frozen-lockfile --force` when no agent runs.
- Operations notes for production: redact `/api/v1/heartbeat/*` in proxy logs; admin app CSP (T-206); migrations 0003-21 and 0003-70
  build plain indexes (quiet window); every worker sets `WORKER_NOTIFIER=on|off`; status mail needs `STATUS_LINK_KEYS` and
  `STATUS_PUBLIC_URL` on the worker (T-271).
- Deletion, only on a yes: stray test databases and slots of finished tasks, `dozor-sequelize-*` in `%TEMP%`, merged worktrees and branches.

## Harness
- G-HARNESS refuses a subagent's read-only `node -e` on roadmap.json; reviewers cannot run tsc, integration or check-diff (the orchestrator does).
- Subagents may not merge main; the orchestrator merges main into worktrees.
- Agents often hit the 80-turn limit on large tasks; a resumed agent may deliver its last report only in the transcript.
