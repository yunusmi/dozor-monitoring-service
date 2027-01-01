# Codex brief: T-534 Links to Privacy and Terms on the docs pages

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-534`, branch `feat/T-534-docs-legal-links`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- Do not start Docker, databases or the local stand. The site is static (Astro).
- **Owns (the only paths you may edit):** `apps/site/src/components/SiteFooter.astro`, `apps/site/src/i18n/i18n.test.ts`.
  If you need a text key in `apps/site/src/i18n/ru.ts` / `en.ts`, reuse the existing legal labels first. The landing footer already has «Конфиденциальность» / «Условия». If a new key is unavoidable, stop and name it in your report, and the orchestrator will widen the owns.

## The problem
The landing footer on dozor.run links to Privacy and Terms. The docs pages on docs.dozor.run (ru and en) have no such links. The legal pages exist only on dozor.run (`/privacy/`, `/terms/`, `/en/privacy/`, `/en/terms/`). docs.dozor.run never serves them, and `infra/prod/site/split.mjs` and `verify.mjs` enforce that.

## What
- Every docs page footer links to both legal pages in its own language, with absolute URLs: `https://dozor.run/privacy/` and `https://dozor.run/terms/`, or `https://dozor.run/en/privacy/` and `https://dozor.run/en/terms/` on English pages. Take the origin from the existing site URL helper, do not hard-code it twice.
- The landing footer stays as it is.
- Extend the built-site test in `i18n.test.ts`: every docs page must carry both links, and each must resolve to a page of the build on dozor.run. The test already loads the legal pages into its page map.

## Checks before the final report
```
pnpm --filter @dozor/site lint
pnpm --filter @dozor/site typecheck
pnpm --filter @dozor/site test
node --test infra/prod/site/
node scripts/harness/tasks.mjs check-diff T-534 --base main
```

Commit only on `feat/T-534-docs-legal-links`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
