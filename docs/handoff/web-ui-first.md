# Web screen, UI-first: common brief for Claude agents

Read this together with your task entry in `.claude/tasks/roadmap.json` (use Read/Grep, not `node -e`).

## Where and what
- Work only in your worktree `.claude/worktrees/T-NNN` (your first cd goes there) and only in the task's `owns`.
- Spec (not in git, read only): `C:\Projects\dozor-monitoring-service\design_handoffs\design_handoff_dozor\` - `designs\*.dc.html`
  (screen ids in `Dozor - карта экранов.dc.html`), `README.md` (tokens, layout), `BUSINESS_LOGIC.md` (rules, roles §1, answers in
  `.claude/tasks/roadmap.json` `questions`), `API.md`. Contracts: `packages/contracts/src/**`. Domain rules: `packages/core/src/**`
  (`@dozor/core` is a web dependency; import pure functions instead of mirroring them when it fits).
- There is no server API yet: build against the contracts with a source interface (`source.ts`: interface + HTTP source over the app's
  `ApiClient`), a fake source (`fake.ts`) for tests and demo mode, and write every API assumption at the top of `source.ts`.

## Conventions (copy from features/secrets, features/environments, features/team on main)
- Production code imports the app only through `apps/web/src/app/public.ts`; query keys via `queryKey()`; messages RU + EN via
  `defineMessages` (RU plurals); kit `@dozor/ui` and its tokens only, no raw colours.
- The fake is loaded only by a dynamic `import('./fake')` under `import.meta.env.DEV && import.meta.env.MODE === 'demo'`.
- Files LF, no raw control or invisible characters in sources (escape them as `\uXXXX`).

## Lessons from earlier reviews (do these from the start)
- Deny by default: unknown role or missing scope gets nothing; a limited scope (`unrestrictedScope: false`) gets nothing
  company-level (see `packages/core/src/config/rbac.ts`); route `access` matches the actions offered.
- Unknown outcome (network, 5xx, 408, `mayHaveBeenApplied`, `invalid_response`): say "may already be saved", refresh the data; keep the
  idempotency key for the retry. 403 shows the forbidden screen; 4xx is not retried.
- Dialogs: kit `Dialog`, focus trap and return; destructive confirm focuses Cancel; never preselect a value that changes data on Enter.
- Loading, empty, error (with retry) states for every list; keyboard alternative for any drag or pointer-only action.
- Time: inject the clock in tests; no live region that announces every second.

## Checks before the final report
```
pnpm --filter @dozor/web lint
pnpm --filter @dozor/web typecheck
pnpm --filter @dozor/web test
pnpm --filter @dozor/web build        # then grep apps/web/dist for strings from your fake: 0 hits
node scripts/harness/tasks.mjs check-diff T-NNN --base main
```
No new dependencies, no edits of `.claude/**` or `scripts/harness/**`, no git stash, no push, no port 5199 (use the port in your
prompt). Commit as you go with the trailer `Co-Authored-By: Claude <model> <noreply@anthropic.com>`. Retry budget 2.

## Final report
Hashes, check results (and the dist grep), each acceptance item with file:line, API assumptions and contract gaps, deviations from the
mockups, open questions.
