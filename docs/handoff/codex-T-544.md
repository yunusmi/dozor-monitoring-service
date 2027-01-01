# Codex brief: T-544 Remove dead code from the admin panel (from the T-498 review)

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-544`, branch `feat/T-544-admin-dead-code`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- **Owns (the only paths you may edit):** `apps/admin/src/pages/NotAvailable.tsx`, `apps/admin/src/pages/NotAvailable.test.tsx`, `apps/admin/src/i18n/**`.
  If another admin file still imports these, for example a router or the menu, stop and name that file in your report. The orchestrator will widen the owns.

## What
The operator panel no longer shows a "not connected yet" page. The review of T-498 found leftovers:
- `pages/NotAvailable.tsx` and its test, which now tests the menu instead;
- the i18n keys `nav.announcements` and `notAvailable.*` (ru and en in `apps/admin/src/i18n/messages.ts`);
- the expectation in `apps/admin/src/i18n/messages.test.ts:50`.
Remove them when nothing uses them. If `NotAvailable.test.tsx` checks the menu, move that useful assertion into the existing menu or app test, only within your owns. Otherwise drop it and say so in the report.

## Checks before the final report
```
pnpm --filter @dozor/admin lint
pnpm --filter @dozor/admin typecheck
pnpm --filter @dozor/admin test
pnpm --filter @dozor/admin build
node scripts/harness/tasks.mjs check-diff T-544 --base main
```

Commit only on `feat/T-544-admin-dead-code`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
