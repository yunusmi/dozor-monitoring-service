# Status

**2026-12-01, evening.** Roadmap in `.claude/tasks/roadmap.json`, readable in `TASKS.md`. The owner is away until the next day; scope of the permission: `docs/DECISIONS.md`, last rows.

## Checkpoint
- Integration branch: `main` (local). Nothing is pushed without the owner's request; `origin/main` is at `5ea033a`.
- Last full gate on `main`: GREEN at `b47a474`, 43 of 43 tasks, 0 cached. Not proven by it: the YAML of `.github` (no ruby or PyYAML here, SKIPPED) and the typecheck of `apps/status` and `apps/site` (`astro check` cannot start, prints an error and still exits 0; both apps have no source yet).
- CI has never run on GitHub.
- The session runs WITHOUT project hooks (`--setting-sources=user`): the rules are kept by hand. A new session after Reload Window loads them.

## Accepted (VERIFIED or CONFIGURED)
- core: T-011 checks, T-014 notifications, T-015 logic, T-016 and T-017 access rules, T-013 step 1 and S1 (on-call)
- T-004, T-005, T-010 (harness, workspace), T-021 (dev stand), T-072 and T-018 (Postgres, Redis, RabbitMQ checkers)
- CONFIGURED means: accepted by a review, waiting for a gate without the gaps above.

## BLOCKED, waits for the owner
| Task | What is left |
|---|---|
| T-029 mailer | product code accepted, three lines in test servers; not merged |
| T-024 contracts | three small edits (N1-N3); an older version is on main |
| T-028 crypto | two small edits (X1 shows a value in logs, X2); an older version is on main |
| T-020 toolchain | on main; the production refusal of `db:*` checks another URL than the CLI uses, the CLI can print the password, `astro check` does not run (dependency decision) |
| T-013 on-call, step 2 | question Q-56 |
| T-034 cloud checkers | two critical findings in `wire.ts` (round 2); not merged |
| T-027 web foundation | four critical findings (round 2); not merged |
| T-026 UI kit | browser tests need a step in CI, N2-N13; an older version with the tokens.css bug is on main |
| T-012 incidents | two critical findings after the extra round; an older, worse version is on main |

The last review report of each is kept by the orchestrator and goes to the implementer as soon as the block is lifted.

## Open harness work
T-002 (guard, review unfinished), T-006 (roadmap coverage, unowned files, task sizes), T-007 (gate; its YAML part waits for a yes on the `yaml` package). Only the orchestrator changes the harness.

## Waits for the owner besides the blocks
- Questions: all open ones are in `TASKS.md`. Those that hold work first: Q-38 (Node upgrade, has a security reason now), Q-53 to Q-62, Q-45 to Q-48.
- Deletion, only on a yes: dev stand slots `t022`, `t022b`, `t022r` (review rows), `t072`; branch `feat/T-072-data` and its worktree (a throwaway test key in its history, never merged); merged `worktree-agent-*` branches.
