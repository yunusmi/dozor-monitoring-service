# Codex brief: T-507 [DZ-02] API: public_url of a status page and a check whether its address is free

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md`, `.claude/rules/backend.md` (if present) and `apps/api/src/modules/status/README.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-507`, branch `feat/T-507-status-public-url`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- **Owns (the only paths you may edit):** `apps/api/src/modules/status/**`, `packages/contracts/src/status-pages/**`.
  If you need `packages/contracts/src/endpoint-table.ts`, the OpenAPI package or a migration, stop and name the file in your report. The orchestrator widens the owns. Another task (T-509) is editing `endpoint-table.ts` right now.

## Spec
`design_handoffs/design_handoff_dozor/SETTINGS_UX.md` (status page address, public link) and `design_handoffs/design_handoff_dozor/TASKS_2026-12-31.md`, section DZ-02. API conventions: `design_handoffs/design_handoff_dozor/API.md`.

## Acceptance
- Every status page in API answers carries `public_url`:
  - `STATUS_PUBLIC_URL` + slug;
  - or `https://<domain>` when the page has a verified custom domain;
  - `null` when `STATUS_PUBLIC_URL` is empty.
  Read the variable from the existing API config. Do not hard-code dozor.run.
- A new endpoint checks whether an address (slug) is free. It needs the right to manage status pages, is rate limited like the other write-adjacent endpoints, and never reveals which company owns a taken slug.
- A taken address is still refused on create, with the existing error code.
- Contract tests (zod), unit tests, and integration tests in `status.integration.ts`.

## Database for integration tests
Integration tests need the local dev stand (`infra/dev/README.md`, Postgres on 127.0.0.1:54329). If it is not running, start it as that README says. Do not stop or delete shared containers. Use your own slot databases: `DOZOR_IT_DATABASES=dozor_t507,dozor_t507b`.

## Checks before the final report
```
pnpm --filter @dozor/contracts test
pnpm --filter @dozor/api lint
pnpm --filter @dozor/api typecheck
pnpm --filter @dozor/api test
DOZOR_IT_DATABASES=dozor_t507,dozor_t507b pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts src/modules/status
node scripts/harness/tasks.mjs check-diff T-507 --base main
```

Commit only on `feat/T-507-status-public-url`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
