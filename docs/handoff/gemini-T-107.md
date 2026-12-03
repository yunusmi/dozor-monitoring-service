# Gemini brief: T-107 Web: fixes after the T-105 review (css-order plugin, palette ids, test name)

Read `AGENTS.md` first. Its rules are binding.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-107`, branch `feat/T-107-web-minors`. Run Gemini in this folder.
- Before you start, install dependencies: `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`.
- **Owns (the only paths you may edit):** `apps/web/src/app/build/**`, `apps/web/src/app/shell/**`, `apps/web/src/features/search/**`
- This is a small task. Do not change behaviour beyond the items below.

## What and acceptance
1. **The CSS-order plugin fails closed** (`apps/web/src/app/build/css-order.ts`). It checks the stylesheets linked from `index.html` in link order
   so that the app's own CSS comes after the UI kit's. Today it silently passes in three cases. Make each one an error with a clear message:
   - `ctx.bundle` is undefined;
   - a linked stylesheet href is not found in the bundle (today it counts as an empty stylesheet via `?? ''`);
   - no linked stylesheet contains the `.app-skip` marker, so the check looked at nothing.

   Add one more cheap check: no stylesheet in the bundle **outside** the page links contains a kit marker rule. The kit markers are the
   `.dz-*` classes the plugin already knows. Add unit tests for every case in the existing test file, next to the current css-order tests.
2. **Palette ids** (`apps/web/src/app/shell/Palette.tsx`): group heading ids (`${listId}-g0`, ...) and option ids (`${listId}-${row.key}`) share one id space.
   Give them separate prefixes, for example `${listId}-h-…` for headings and `${listId}-o-…` for options, so that they can never collide.
   `aria-labelledby` and `aria-activedescendant` must still point at the right elements. Add a test where a row key is literally `g0`.
3. **Test name** (`apps/web/src/features/search/palette.test.tsx:30`): the title still says the entities come "after the commands", but they now come
   first. Rename the test to match what it asserts.

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web test
pnpm --filter @dozor/web build
node scripts/harness/tasks.mjs check-diff T-107 --base main
```
The production build must still pass with the stricter plugin. If it fails, the plugin found a real problem, or your check is too strict. Explain which.

Commit only on `feat/T-107-web-minors`. Do not push or merge.
