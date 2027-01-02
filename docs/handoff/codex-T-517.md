# Codex brief: T-517 [DZ-12] Checks: compare a number of the JSON answer (gte, lte) in HTTP checks

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/*.md` for the paths you touch.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-517`, branch `feat/T-517-json-number-compare`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- **Owns (the only paths you may edit):** `packages/core/src/checks/**`, `packages/contracts/src/common/check-config.ts`, `packages/checkers/src/cloud/**`, `apps/api/src/modules/checks/**`, `apps/api/src/modules/agents/**`.
  If you need anything else (web form, agent app, worker, migration), stop and name the file in your report. The orchestrator widens the owns or splits a task. Do not touch `apps/web`.

## Spec
`design_handoffs/design_handoff_dozor/METRICS_AND_TRACING.md`, the part about comparing a number from the JSON answer, and `design_handoffs/design_handoff_dozor/TASKS_2026-12-31.md`, section DZ-12.

## Acceptance
- An HTTP check can compare a number at `json_path` with `gte` and/or `lte`:
  - `gte`/`lte` need `json_path`;
  - they exclude `equals`.
  Validate this in the contract (zod) and in core.
- Numeric strings pass (`"42"`, `"4.2"`). NaN, `null`, empty text and non-numbers are a clear failure, with a reason in words.
- `toHttpConfig` passes the new fields to the checker.
- An agent older than this feature must never answer `ok` for such a check. The result is `no_data` with a text that asks to update the agent. Find how the agent protocol reports versions or capabilities in `apps/api/src/modules/agents/**`.
- The incident text says the value and the expectation in words, for example «значение 57, ожидалось не больше 50», in ru and en through the existing i18n of incident texts.
- Unit tests for core and the checker; contract tests.

## Checks before the final report
```
pnpm --filter @dozor/core test
pnpm --filter @dozor/contracts test
pnpm --filter @dozor/checkers test
pnpm --filter @dozor/api lint
pnpm --filter @dozor/api typecheck
pnpm --filter @dozor/api test
node scripts/harness/tasks.mjs check-diff T-517 --base main
```
If API integration tests of `checks` or `agents` need a database, use the local dev stand (`infra/dev/README.md`) and the slots `DOZOR_IT_DATABASES=dozor_t517,dozor_t517b`. Never stop or delete shared containers.

Commit only on `feat/T-517-json-number-compare`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.

## Round 2: review fixes (2027-01-02)
The independent review returned CHANGES. Work in the same worktree and on the same branch. main has already been merged in.

1. **Blocker.** The problem is at `packages/contracts/src/agent-protocol/index.ts:120-122`. The new `json_bounds` field in `Hello` breaks a new agent against an older server. `Hello` is a `z.strictObject`, so the old server rejects the hello (`apps/api/src/modules/agents/protocol.ts:79-80`) and the agent loops on reconnects. This happens on a server rollback and on self-hosted servers. Do not add fields to `Hello`. Detect support from `hello.version` instead: the agent supports numeric bounds when its semver is at least the first release with the feature. Put the minimum version in one constant and test both directions: old agent with new server, new agent with old server. If you really need a field in `Hello`, stop and say why.
2. `packages/core/src/checks/bounds.ts:1`: `UPDATE_AGENT` exists only in Russian, yet it is stored in `error` and returned by `check.test`. Give it a stable code, and put `code` and `subject` in the no_data payload (`store.ts:308`, `agent-writer.ts:206`) so the UI can translate it. Keep ru and en texts.
3. `missingComparison` treats an ok without assertions as stale. The agent drops assertions itself when the payload fails the contract (`apps/agent/src/results/map.ts:428-434`), and a genuine new-agent ok then turns into no_data «обновите агента». Distinguish the two cases, for example by the agent version from the session, and add a test.

Checks: the same as in round 1. Also run `agents.integration.ts` and `incidents.integration.ts` in your DB slot. Commit, do not push, and report as described in `AGENTS.md`.
