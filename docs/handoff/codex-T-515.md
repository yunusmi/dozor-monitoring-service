# Codex brief: T-515 What happens tonight (DZ-10)

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/backend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-515`, branch `feat/T-515-tonight`. Work only in this folder.
- First run `pnpm install --frozen-lockfile --offline`. If that fails, run it without `--offline`. Do not change dependencies.
- You may use your own database slot for integration tests, as you did in T-517. Remove it afterwards.
- **Owns** (the only paths you may edit): `apps/api/src/modules/oncall/**`, `packages/contracts/src/oncall/**`, `packages/core/src/oncall/**`.
  If you need `packages/contracts/src/endpoint-table.ts` or another file, stop and name it in your report. The orchestrator adds it to your owns.

## Spec
`C:\Projects\dozor-monitoring-service\design_handoffs\design_handoff_dozor\SETTINGS_UX.md`, the "tonight" part. Also read `design_handoffs/dozor-2027-01-02/ONCALL.md` for context: T-573 builds on this later, so keep the core calculation reusable.

## What (acceptance)
- An API answer to "what happens tonight": who gets alerted, where (channels), and who is next. It is computed in `packages/core` from the schedule, the policy, personal rules and routes. Core stays pure: no I/O, no clock, the time is passed in.
- Gaps are named explicitly: nobody on call, and critical goes nowhere.
- The chain test:
  - asks for confirmation;
  - never starts a real escalation and never sends real messages;
  - reports each recipient it would reach.
- Rights (viewer vs engineer) and rate limits on the new endpoints.
- Contracts are additive only. Update the endpoint table through the contract test.

## Checks before the final report
```
pnpm --filter @dozor/core test
pnpm --filter @dozor/contracts test
pnpm --filter @dozor/api lint
pnpm --filter @dozor/api typecheck
pnpm --filter @dozor/api exec vitest run src/modules/oncall
node scripts/harness/tasks.mjs check-diff T-515 --base main
```
Also run the oncall integration tests in your slot.

Commit only on `feat/T-515-tonight`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
