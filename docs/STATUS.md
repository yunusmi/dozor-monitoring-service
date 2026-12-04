# Status

**2026-12-05, morning (the owner is away until later today; the orchestrator keeps working).** The roadmap is `.claude/tasks/roadmap.json`; read it in `TASKS.md`. Decisions are in `docs/DECISIONS.md`.

## Checkpoint
- The integration branch is `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- 150 tasks are CONFIGURED: reviewed, merged, and package tests green on main.
  - Merged since the last checkpoint: T-166 (API checks and SSRF), T-169 (secret not_after), T-051 (escalation), T-052 (notifier),
    T-070 (agent gateway), T-074 (heartbeat receiver), T-191 (runner wiring), T-162 (auth contracts), T-164 (web reset via #token),
    T-185, T-188 (realtime across instances), T-194, T-195 (shared checker state in Redis), T-199, T-206 (admin origin), T-214.
- **Main api typecheck is red** until T-200 merges:
  - `apps/api/src/modules/services/copy.ts` calls `writeValue` without the `notAfter` argument that T-169 added.
  - The fix is part of T-200; T-227 records it.
  - Unit and integration tests are green.
- On main, all web tests pass (59 files, 1493 tests), but the run takes about 29 minutes on this machine.
- iOS and Android code has never been compiled here (no Xcode or JDK). The first Mac build is a manual check by the owner
  (T-100, T-102, T-110, T-136, T-161).
- The full gate on `main` and the qa-live/e2e pass are deferred to the end, by the owner's decision.
  - qa-live must include the T-206 admin smoke and the T-164 Back/history check.
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1`.

## In progress
| Task | State |
|---|---|
| T-200 services SSL checks (+ copy.ts typecheck fix) | round 1 fixes done; waits for one combined report, then review round 2 |
| T-055 API incidents | review round 1 running (reviewable subset; the rest is T-232..T-235, T-237) |
| T-224 web auth contract | in review |
| T-225 auth follow-ups | review ACCEPT; merge checks running |
| T-158 org invites | implementing |
| T-210 escalation timer wiring | implementing |
| T-208 runner thread count | implementing |
| T-222 engine throughput (500 checks took 73-104 s; target 10 s) | implementing |
| T-216 agent offline sweep | implementing |
| T-218 agents module follow-ups | implementing |
| T-226 heartbeat early /fail | implementing |
| T-202 probes outside the transaction | implementing |
| T-037 web onboarding O2-O4 | implementing |
| T-217 agent protocol invariant test | implementing |
| T-219 escalation to notifier contract (admins audience) | implementing |

## Next when dependencies clear
- T-213 after T-200 (T-227 closes with T-200).
- T-232 after T-158.
- T-215 (agent results to the engine) and T-186 after T-218 and T-222.
- T-220 after T-222; T-221 after T-210.
- Ready now: T-177, T-068, T-060, T-167 (T-167 waits on Q-46 in practice).
- Small follow-ups: T-228, T-229, T-223, T-231, T-233, T-234, T-237, T-230, T-201, T-203, T-182, T-196, T-192, T-209, T-211, T-212,
  T-204, T-205.
- T-198 waits on T-197.

## Waits for the owner
- Open questions are in `TASKS.md`. New since the last checkpoint: Q-88..Q-101. The ones that block work:
  - **Q-98: T-197 is BLOCKED.**
    - The catalog checks forbid SECURITY DEFINER functions, and only three DB roles exist.
    - FORCE RLS hides rows from the owner role, so the operator panel has no way to read across companies.
    - A decision is needed on an operator role or function; see also Q-24.
  - Q-46 (X-Dozor-Org header vs the web) blocks the web from the real API (T-167).
  - Q-58 blocks T-178; Q-84 blocks T-179.
  - Q-99 (which status page an incident update goes to) blocks part of T-235. The postmortem draft waits for the AI provider decision.
  - Interim choices that run until you answer:
    - Q-85 engine choices;
    - Q-89 / Q-91 / Q-92 escalation choices (see the DECISIONS row for T-051);
    - Q-100: an API token as the incident actor;
    - Q-101: the assignee filter matches acked_by.
  - Also open: Q-72, Q-73, Q-80..Q-82, Q-86, Q-87, Q-90, Q-93..Q-97.
- Q-83: the main checkout's node_modules is stale, and site/status typecheck is red on main only.
  - Fix it with `pnpm install --frozen-lockfile --force` when no agent runs.
- Operations notes for production:
  - Redact `/api/v1/heartbeat/*` paths in proxy and CDN logs, because the token is in the URL.
  - The admin app must be served with its CSP and security headers (T-206).
- Deletion, only on a yes:
  - stray databases and slots of finished tasks (dozor_t0xx/t1xx, t162, t169..t169e, t194, t200, t225 and others);
  - `dozor-sequelize-*` folders in `%TEMP%`;
  - merged worktrees and branches;
  - the stale worktree `.claude/worktrees/T-087` (branch feat/T-087-tooling-test, no commits of its own).
- T-075: who holds the signing key, the registry name, and self-update of the agent (T-068).

## Harness
- T-190 (gate test speed) and T-002 are waiting.
- G-HARNESS false positive: a subagent's read-only `node -e` that reads roadmap.json is refused. Subagents use Read or Grep instead.
  Worth a guard fix (harness change, owner's call).
- Subagents may not run `git merge main`, because the merge touches roadmap.json. The orchestrator merges main into worktrees.
