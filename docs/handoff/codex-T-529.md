# Codex brief: T-529 Signup email hint you@company.ru -> company.io

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-529`, branch `feat/T-529-signup-hint`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- Do not start Docker, databases or the local stand.
- **Owns (the only paths you may edit):** `apps/web/src/features/auth/**`.
  If a `.ru` example domain lives outside this folder in `apps/web`, do not edit it. Name each file and line in your report.

## What
The owner's rule is that examples never use the `.ru` zone (TONE.md). The sign-up and sign-in email placeholders say `you@company.ru`.
- Change them to `you@company.io` in ru and en.
- Update the tests that assert the placeholder.
- Run `git grep -n "company\.ru\|\.ru\b" -- apps/web/src` and report what is left outside your owns.

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web exec vitest run src/features/auth
node scripts/harness/tasks.mjs check-diff T-529 --base main
```

Commit only on `feat/T-529-signup-hint`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
