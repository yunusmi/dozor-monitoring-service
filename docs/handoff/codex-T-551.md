# Codex brief: T-551 Opening loader, new ending

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/frontend.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-551`, branch `feat/T-551-loader-ending`. Work only in this folder.
- First run `pnpm install --frozen-lockfile --offline`; if that fails, drop `--offline`. Do not change dependencies.
- Do not start Docker, databases or the local stand.
- **Owns (the only paths you may edit):** `packages/ui/src/loader/**`, `apps/site/src/layouts/Base.astro`, `apps/status/src/layouts/Base.astro`, `apps/web/index.html`.
  If you need another file, stop and name it in your report.

## Spec
`C:\Projects\dozor-monitoring-service\design_handoffs\dozor-next\LOADER_ENDING.md`. The rules of the current loader come from T-537 (see `docs/DECISIONS.md` and the loader README or comments in `packages/ui/src/loader`).

## What (acceptance)
- The ending depends on the page:
  - On pages whose header has a visible Dozor mark, the mark flies into the header.
  - Everywhere else the whole screen fades.
  - The circle is removed.
- The mark lands exactly on the header mark at 390, 1280 and 1900 px widths.
- The header mark always comes back: after a normal end, under reduced motion, and when the safety timer fires.
- The loader still cannot be skipped and keeps every rule of T-537.
- The status page gets no script and its CSP is not loosened. Its ending must be pure CSS, or a fade there.
- The web app keeps one inline script. If `index.html` changes that script, update its CSP hash where the build computes it, and report that file if it is outside your owns.
- Durations stay 3.5 s and 2.3 s.
- The web initial JS budget (200 KB) still passes.

## Checks before the final report
```
pnpm --filter @dozor/ui lint
pnpm --filter @dozor/ui typecheck
pnpm --filter @dozor/ui test
pnpm --filter @dozor/site build
pnpm --filter @dozor/status build
pnpm --filter @dozor/status test
pnpm --filter @dozor/web build
node scripts/harness/tasks.mjs check-diff T-551 --base main
```
If you can, attach screenshots (Playwright, system Chrome) of the landing frame at 390, 1280 and 1900.

Commit only on `feat/T-551-loader-ending`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer, and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
