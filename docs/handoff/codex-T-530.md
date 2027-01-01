# Codex brief: T-530 The checks table scrolls the whole page on a phone

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-530`, branch `feat/T-530-checks-phone`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- If you need a dev server, use port **5230** only: `pnpm --filter @dozor/web exec vite --port 5230 --strictPort --mode demo`. The demo mode gives a fake session and does not need the API.
  Do not start Docker, databases or the local stand.
- **Owns (the only path you may edit):** `apps/web/src/features/checks/checks.css`.
  You may need a test or markup change outside this file, for example a wrapper element in `ChecksPage.tsx`. In that case, stop and name the file in your report, and the orchestrator will widen the owns. Several files in `features/checks` belong to the paused task T-501 (demo data). Do not touch `fake*.ts`.

## The problem
You found this yourself during T-506. At 390 px the "Все проверки" table at `/settings/checks` is wider than the screen, so the whole page scrolls sideways. The cause is `checks.css:96`, the table's minimum width.

## What
- At 390 and 360 px the page has no horizontal scroll (`document.documentElement.scrollWidth <= clientWidth`).
- Fix it in one of two ways:
  - the table adapts to the narrow screen, for example by dropping less important columns or stacking cells;
  - the table scrolls inside its own container, with a visible hint that there is more to the right.
- The desktop layout at 1280 px stays exactly as it is.
- Use the existing tokens and `packages/ui` patterns. Do not add new colours.

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web test -- src/features/checks
pnpm --filter @dozor/web build
node scripts/harness/tasks.mjs check-diff T-530 --base main
```
The production build must stay within its budgets (CSS 30 KB) and pass its CSS-order guard. Check the page in a browser at 1280, 390 and 360 px, in dark and light themes, and say so in the report, with screenshots if you can.

Commit only on `feat/T-530-checks-phone`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
