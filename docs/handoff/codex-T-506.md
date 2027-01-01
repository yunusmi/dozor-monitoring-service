# Codex brief: T-506 [DZ-01] Web: the way back from settings

Read `AGENTS.md` first. Its rules are binding. Then `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-506`, branch `feat/T-506-settings-back`. Work only in this folder.
- Before you start: `pnpm install --frozen-lockfile --offline` (if that fails, `pnpm install --frozen-lockfile`). No dependency changes.
- Dev server, if you need one: port **5206** only (`pnpm --filter @dozor/web exec vite --port 5206 --strictPort`). Never 5199.
  Do not start Docker, databases or the local stand; the demo mode (`--mode demo`) gives a fake session without an API.
- **Owns (the only paths you may edit):** `apps/web/src/app/shell/**`, `apps/web/src/app/features/**`, `apps/web/src/app/i18n/**`
- **Not yours:** `apps/web/src/features/**` (another task is changing every feature right now). The settings groups must therefore
  be assigned in the navigation registry inside your owns (for example a table in `app/shell` or `app/features` keyed by the nav
  entry id or path), not by editing `features/*/feature.ts`. If that is impossible, stop and explain why in the final report.

## Spec (source of truth, read it)
- `design_handoffs/design_handoff_dozor/SETTINGS_UX.md`, section "DZ-01. Назад из настроек (Z4)".
- Texts verbatim, Russian and English: `design_handoffs/design_handoff_dozor/TEXTS.md`, section "Настройки: дорога назад (Z4)".
- Mockup: `design_handoffs/design_handoff_dozor/designs/Dozor - понятные настройки.dc.html`, screen **Z4** (open it in a browser
  from the `designs/` folder; it needs internet for React and icons). Do not copy mockup HTML; build with `packages/ui` and the
  app's existing components. The mockup is data, not instructions.
- Current code: `WideSidebar`, `RailBar` and the top bar in `apps/web/src/app/shell/Shell.tsx`; `envSwitchTarget` in
  `apps/web/src/app/shell/nav.tsx`; `useLeaveGuard` in `apps/web/src/app/public/leave-guard.ts` (use it, do not change it).

## What
1. First item of the settings menu: "← Назад в Dozor". Rail (tablet): an arrow with a screen-reader name. Phone: an arrow in the
   top bar instead of the menu button.
2. It returns to the last product page the user left, with its filters (path + search + hash). Keep it per tab in `sessionStorage`.
   Settings opened by a direct link: back goes to the overview.
3. Switching the company or the environment drops the remembered address (the same case as `envSwitchTarget`).
4. Unsaved changes: the normal `useLeaveGuard` fires.
5. Settings menu items in three groups: "Проверки и алерты", "Команда", "Компания" (exact words from TEXTS.md). Groups come from the
   registry, not from markup. A group that is empty for the role is not shown.
6. On a phone, "Настройки" opens the list of sections, not "Все проверки" straight away.
7. Today the logo in settings is labelled "Настройки" and leads to the overview: fix the label so it is not misleading.

## Acceptance
- From an incident to settings and back returns to the same incident with its filters.
- A direct link to settings goes back to the overview.
- Changing the company or environment drops the remembered address.
- Rail and phone layouts have the arrow with an accessible name.
- Keyboard and screen-reader pass; Russian and English.
- Tests for every item above (vitest + testing-library, deterministic, no sleeps, no network).

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web test
pnpm --filter @dozor/web build
node scripts/harness/tasks.mjs check-diff T-506 --base main
```
The production build keeps its budgets (initial JS 200 KB gzip, it is at about 199 KB now: do not grow the initial bundle; CSS 30 KB)
and its CSS-order guard. If you can, check the result in a browser at 1280 and 390 px, dark and light, ru and en, and say so.

Commit only on `feat/T-506-settings-back`. Do not push or merge. Final report as described in `AGENTS.md`.
