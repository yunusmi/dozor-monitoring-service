# Status

**2026-12-04, night (owner away until tomorrow; the orchestrator keeps working).** Roadmap in `.claude/tasks/roadmap.json`, readable in `TASKS.md`. Decisions in `docs/DECISIONS.md`.

## Checkpoint
- Integration branch: `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- 114 tasks CONFIGURED (reviewed, merged, package tests green on main). Merged this evening and night: T-023 database ops, T-144 endpoint
  action, T-125, T-165 tokens re-read, T-159 secrets used_by, T-145, T-170, T-149 SLO/analytics, T-080 deploys/maintenance, T-168,
  T-157 policy version, T-146 API hardening (in-flight caps, TRUSTED_PROXIES), T-175 dev stand and CI follow-ups.
- iOS and Android code was never compiled here (no Xcode/JDK): the first Mac build is a manual check of the owner (T-100, T-102, T-110, T-136, T-161).
- The full gate on `main` (including the T-023 meta-test, `DOZOR_IT_NESTED_TIMEOUT_MS`) and the qa-live/e2e pass are deferred to the end (owner's decision).
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1`.

## In progress
| Task | State |
|---|---|
| T-030 API auth | security round 2 CHANGES_REQUESTED (critical: first sign-up keeps its password after the victim confirms; verify-email reveals accounts); last fix attempt (2 of 2) running: unconfirmed address = taken, verify-email checks the password |
| T-032 API services/environments | review round 1 CHANGES_REQUESTED: archived list + 409 field, core resolve for archived incidents, expired holders, invite-accept deadlock, tests; fixing |
| T-035 worker foundation | review round 1 CHANGES_REQUESTED: critical consumer stall (unacked message on a live channel, no re-subscribe), delay tiers, writer concurrency test; fixing |
| T-153 SLO/analytics gaps | in review; endpoint-table rows applied after T-154 merges |
| T-154 deploys list/metrics | applying its endpoint-table rows, then review |
| T-169 secret_values.not_after | implementer running checks |
| T-174 web retry on 429 | review: retry must not cross a session change; fixing |
| T-007 gate fixes (orchestrator) | review round 2 |

## Next when dependencies clear
T-152 ops models in ApiModels (PRIORITY: deploys/maintenance answer 500 until then; waits for T-169 to release `models/core`) → T-173 ·
T-158, T-162, T-164 (after T-030) · T-166 (after T-032) · T-171, T-172 (after T-035) · T-177, T-179 (after T-032) · T-176 (after T-007).

## Waits for the owner
- Q-46 (X-Dozor-Org header vs the web) blocks the web from the real API (T-167).
- Q-58: T-032 lets an API token see a single service the way its list does (interim, DECISIONS); T-178 waits for the answer.
- Q-72 rate numbers (in-flight caps 16 per person, 32 per machine are provisional).
- Q-73 and the rest of the open questions in `TASKS.md`.
- Recreate the shared postgres container of the dev stand, so the new T-175 health check applies:
  `docker compose -p dozor-dev -f dev.compose.yml up -d --force-recreate --wait postgres` (shared container, so only on your yes).
- Deletion, only on a yes: stray databases dozor_dozor_t080/t080b and dozor_dozor_t231/t232; slot dozor_t154; `dozor-sequelize-*` folders in `%TEMP%`; merged worktrees and branches.
- T-075: who holds the signing key, the registry name, self-update of the agent.

## Harness
T-007 (gate: renames, zero checks, junction start, strict args, closed stdin + CI=1, disk limit) in review; T-176 follow-ups; T-002 waits.
