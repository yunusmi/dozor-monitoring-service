# Status

**2026-12-02, evening.** Roadmap in `.claude/tasks/roadmap.json`, readable in `TASKS.md`. Decisions in `docs/DECISIONS.md`.

## Checkpoint
- Integration branch: `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- Last full gate on `main`: GREEN after the T-022 merge (turbo everything, harness tests, validate, compose). Not proven by it: the YAML of `.github` (no ruby or PyYAML here, SKIPPED) and the typecheck of `apps/status` and `apps/site` (`astro check` cannot start, T-093 waits for a dependency decision). Merged after that gate: T-105 (web tests and the production build checked by hand).
- CI has never run on GitHub.
- Demo panel (fake data, no server): `pnpm --filter @dozor/web exec vite --mode demo --port 5199 --strictPort --host 127.0.0.1` from the main checkout, http://127.0.0.1:5199/.

## Accepted (CONFIGURED: reviewed, merged, package tests green on main)
- core: T-011, T-012 + T-095 incidents, T-014, T-015, T-016, T-017
- packages: T-024 contracts, T-028 + T-009 + T-106 crypto, T-029 mailer, T-022 database (identity, services, checks, secrets, agents, RLS)
- checkers: T-034 cloud, T-072 + T-018 data, T-073 Kafka/k8s/node, T-097, T-098, T-096, T-078
- web: T-026 UI kit, T-027 + T-089 + T-088 foundation, T-067 search/states, T-105 states mounted and search in Ctrl+K
- agent: T-071 (connection, scheduler, buffer, discovery with consent)
- tooling: T-020, T-021 dev stand, T-079

## In progress
| Task | State |
|---|---|
| T-023 database ops (results hypertable, incidents, on-call, notifications, ...) | PAUSED by the owner: Q-49 proof done, variant a; migrations 0002-01..05 and models/ops started, UNCOMMITTED in the worktree, not checked |
| T-019 core toolchain (dependency on T-013 removed, it held the API chain) | PAUSED by the owner: started, time helpers moved, UNCOMMITTED in the worktree, not checked |
| T-075 agent packaging | PAUSED by the owner: committed 68ab2d8, 3c442ff (image packs the signed bundle); docker run check and review not done; local test image `dozor-agent-t075:test` (206 MB) still exists |
| T-013 on-call step 2 | waits for Q-56 |

## Waits for the owner
- Q-48: argon2id m=64 MiB, t=3, p=1; backup codes 10 Crockford characters (T-009 report).
- Q-51 / T-105: empty-state step roles; Q-60: a banner when only live updates are down; X6 deviations (no G E shortcut).
- T-075: who holds the signing key, the registry name, self-update of the agent.
- T-093: the `@emnapi/core` dependency for `astro check`.
- `temp_file_limit` for `dozor_app` on the dev stand server (T-021): statement_timeout is the only bound today.
- Deletion, only on a yes: 8 `dozor-sequelize-*` folders in `%TEMP%` (generated configs with the dev password); dev stand slots; branch `feat/T-072-data`; merged `worktree-agent-*` branches.
- Questions: all open ones are in `TASKS.md` (Q-38 Node upgrade first).

## Harness
Frozen by the owner's wish; T-002 and T-007 follow-ups wait.
