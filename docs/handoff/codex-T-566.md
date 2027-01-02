# Codex brief: T-566 One email subject per incident

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md` and `.claude/rules/backend.md` if it exists.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-566`, branch `feat/T-566-one-subject`. Work only in this folder.
- First run `pnpm install --frozen-lockfile --offline`. If that fails, drop `--offline`. Do not change dependencies.
- Do not start Docker, databases or the local stand.
- **Owns** (the only paths you may edit): `packages/core/src/notify/**` and `apps/worker/src/notifier/email/**`.
  If you need another file, stop and name it in your report.

## Why
T-564 (on main) threads the recovery email to the outage email with In-Reply-To and References. Gmail and Outlook only group emails whose subjects match, though. Today the subjects differ: «Не отвечает: X», «Снова работает: X, не отвечал…». The owner decided on one subject per incident.

## What
- In `packages/core/src/notify/incident-mail.ts`, every kind of incident email (down, warn, escalation, up) uses the same subject: `Инцидент: {place}` in ru and `Incident: {place}` in en.
  - `{place}` is the same service/environment string the down subject uses today.
  - Keep the rule of no incident number in the subject.
- The status («Сбой», «Предупреждение», «Никто не взял», «Снова работает») and the duration move out of the subject into the preheader, the label and the heading. Most of that is already there; check each kind.
- Tenant (company) templates keep their own subject. Admin and system emails (escalation_invalid, round_invalid etc.) keep theirs.
- Update the comment at the top of the file and the tests.
  - Add one test that builds all four kinds for one incident and asserts that their subjects are identical, in ru and en.
  - Add a test that warning followed by critical keeps the subject.
- Update the worker email tests that assert subjects.

## Checks before the final report
```
pnpm --filter @dozor/core lint
pnpm --filter @dozor/core typecheck
pnpm --filter @dozor/core exec vitest run src/notify
pnpm --filter @dozor/worker lint
pnpm --filter @dozor/worker typecheck
pnpm --filter @dozor/worker exec vitest run src/notifier
node scripts/harness/tasks.mjs check-diff T-566 --base main
```

Commit only on `feat/T-566-one-subject`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
