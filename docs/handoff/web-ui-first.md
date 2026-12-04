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
- `@dozor/contracts` is imported only in your feature's `contract.ts` (one adapter per feature) or in tests; shared types
  come from `app/public`. `app/api/contracts-boundary.test.ts` fails on any other importer (DECISIONS 2026-12-04).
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
- The "unknown outcome" rule must match the idempotency key rule: use `keyIsSettled(error)` (app/api) or the same condition.
  Unknown = `mayHaveBeenApplied` (ApiError, NetworkError, TimeoutError), 5xx, 408, `idempotency_in_progress` (a 409!),
  `invalid_response` of a 2xx. Check this BEFORE any 409/conflict branch. Only a definite 4xx (incl. an unreadable 4xx) is a refusal.
  Test every branch with its exact text. (Found in T-118, T-040, T-083.)
- A failed background refetch never replaces a page or an open form that already has data: blocking error only when
  `data === undefined`, otherwise a non-blocking notice. Do not put the form's own reads under a key you invalidate after save.
  (Found in T-040, T-083.)
- A field the contract requires but the form hides (`when`) still gets a value in the body; a contract issue on a field that is not
  rendered goes to the form-level error. (Found in T-040.)
- Tests must be able to fail: no `waitFor(() => expect(x).toBeNull())` that passes before load, no `.catch(() => null)`, the title
  says what the test asserts. A test that a race or reset works needs its own case.
- Fixtures: use the shared session/test helpers of app/ (env ids are UUIDs since T-115), never private copies, so a session change
  does not leave your tests stale after merge. Merge main into your branch before the final report.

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
