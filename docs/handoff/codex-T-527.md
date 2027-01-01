# Codex brief: T-527 [DZ-22] A friendly root page for status.dozor.run

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-527`, branch `feat/T-527-status-root`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- Do not start Docker, databases or the local stand. Use the app's tests. If you need a dev server, use port **5227** only.
- **Owns (the only paths you may edit):** `apps/status/src/pages/index.astro`, `apps/status/src/i18n/**`.
  Not yours: `apps/status/src/pages/[slug]/**`, `apps/status/src/pages/404.astro`, `apps/status/src/layouts/**`, `apps/status/src/middleware.ts`. The opening loader, error pages and branding tasks own those. If you need to change one of them, stop and name it in your report.

## Spec
- `design_handoffs/design_handoff_dozor/TASKS_2026-12-31.md`, section "DZ-22. Корень status.dozor.run". Today the root answers «Такой статус-страницы нет». It should become a short page that says:
  - what this address is: public status pages of the companies that use Dozor;
  - a link to https://dozor.run;
  - a hint to check the address. It looks like `status.company.io` or `status.dozor.run/company`. Wording from `design_handoffs/design_handoff_dozor/ERRORS.md`, the 404 variant for a status page.
- The tone follows `design_handoffs/design_handoff_dozor/TONE.md`.

## Rules
- **Never reveal the list of pages.** No slugs, company names or counts, and no extra database or API call for them.
- The status app runs **no scripts** and its CSP must not be loosened. Plain HTML and CSS only.
- Russian and English through the status app's i18n, as the other status pages choose the language.
- Keep the current response code of the root unless the spec demands otherwise. If you think it should change, say so in the report instead of changing it.
- The opening loader (T-537) must not appear on this root page.

## Checks before the final report
```
pnpm --filter @dozor/status lint
pnpm --filter @dozor/status typecheck
pnpm --filter @dozor/status test
pnpm --filter @dozor/status build
node scripts/harness/tasks.mjs check-diff T-527 --base main
```
Add a test: the root renders the explanation in ru and en, links to dozor.run and contains no slug from the fixtures.

Commit only on `feat/T-527-status-root`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
