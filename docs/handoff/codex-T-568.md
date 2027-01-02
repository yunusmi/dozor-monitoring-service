# Codex brief: T-568 Team and secrets fit a phone (DZ-45)

Read `AGENTS.md` first; its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-568`, branch `feat/T-568-phone-widths`. Work only in this folder.
- First run `pnpm install --frozen-lockfile --offline`. If that fails, run it again without `--offline`. Do not change dependencies.
- Do not start Docker, databases or the local stand.
- **Owns (the only paths you may edit):** `apps/web/src/features/team/**` and `apps/web/src/features/secrets/**`.
  The acceptance also asks for a test that walks every panel page at 390 and 360. Put it inside one of your owns folders if you can. If it has to live elsewhere, or another page overflows, stop and name the files and pages in your report. Do not fix pages outside your owns.

## Spec
`C:\Projects\dozor-monitoring-service\design_handoffs\dozor-2027-01-02\SMALL.md`, section DZ-45, plus `TEXTS.md`. Build from `packages/ui`; do not copy mockup code.

## Acceptance
- At 390 and 360 px, «Участники» and «Секреты» show rows (cards) instead of wide tables.
- Every action is visible without sideways scrolling.
- A test walks every panel page at 390 and 360 and asserts `scrollWidth <= clientWidth`. Use vitest with jsdom or happy-dom layout if the project already does that; otherwise report how the project tests layout and what you did.
- Screenshots at 390 and 360, taken with Playwright and the system Chrome against `pnpm --filter @dozor/web dev` with the fake/demo data. Attach the paths. If you cannot run a browser, say so.

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web exec vitest run src/features/team src/features/secrets
node scripts/harness/tasks.mjs check-diff T-568 --base main
```

Commit only on `feat/T-568-phone-widths`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
