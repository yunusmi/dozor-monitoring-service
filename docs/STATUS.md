# Status

**2026-12-04, evening.** Roadmap in `.claude/tasks/roadmap.json`, readable in `TASKS.md`. Decisions in `docs/DECISIONS.md`.

## Checkpoint
- Integration branch: `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- 96 tasks CONFIGURED (reviewed, merged, package tests green on main). Today merged: T-151 API realtime hooks, T-031 orgs,
  T-156 web policy fallback, T-147 viewer object routes, T-102 iOS services/on-call/profile, T-150 tokens and audit, T-056 WebSocket gateway.
- iOS and Android code was never compiled here (no Xcode/JDK): the first Mac build is a manual check of the owner (T-100, T-102, T-110, T-136).
- The full gate on `main` and the qa-live/e2e pass are deferred to the end (owner's decision); package tests run per task.
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1`.

## In progress
| Task | State |
|---|---|
| T-023 database ops | review fixes done; DB integration suite (migrations up/down) running on dozor_t231/t232; merge when green |
| T-080 deploys/maintenance, T-149 SLO/analytics | ACCEPT; merge after T-023, rerun their integration on merged migrations |
| T-033 secrets API | round 2 ACCEPT; implementer merges main and runs final checks |
| T-036 web auth | round 3 ACCEPT; full web suite, build and dist grep running before merge |
| T-030 API auth | implementer working (integration tests, locks) |
| T-144 endpoint descriptor carries the action, central viewScope checks | started |
| T-136 iOS widgets/watch/iPad wiring | started |

## Next when dependencies clear
T-146 (after T-144, same files) · T-152 (T-023, T-146) · T-153 (T-149) · T-154 (T-080, T-023) · T-157 · T-158 (T-030) · T-159 (T-033) · T-145 (T-023) · T-125 (T-036) · T-160 (T-036) · T-032/T-055 (T-144).

## Waits for the owner
- Q-46 (X-Dozor-Org header vs the web) blocks the web from the real API.
- Open questions in `TASKS.md`, newest Q-74..Q-78 (schedule.changed for limited members, /ws origins, ws close codes in contracts, export contents, realtime event versions).
- Deletion, only on a yes: stray databases dozor_dozor_t080/t080b and dozor_dozor_t231/t232; `dozor-sequelize-*` folders in `%TEMP%`; merged worktrees and branches.
- T-075: who holds the signing key, the registry name, self-update of the agent.

## Harness
T-002 and T-007 follow-ups wait (orchestrator).
