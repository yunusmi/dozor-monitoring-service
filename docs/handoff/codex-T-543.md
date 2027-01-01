# Codex brief: T-543 Make the legal texts precise (from the T-511 review)

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-543`, branch `feat/T-543-legal-precision`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- **Owns (the only path you may edit):** `apps/site/src/i18n/legal.ts`. Another task is editing `SiteFooter.astro` and `i18n.test.ts` right now, so do not touch them.

## What
These texts are the owner's draft privacy and terms pages. They are published, and a lawyer will review them later. Fix only the factual points below. Keep the Russian and English versions saying the same thing, and keep the tone and structure. Each point comes from the review in `docs/MINORS.md`, section "T-511 (review r2 2027-01-01)". Check each claim against the code cited there before you change it.
1. Check results (about `legal.ts:142-143`). Raw `check_results` are removed after 30 days. After that, only the verdicts of the last 60 rounds (`check_rounds`) stay. The text must not read as if the results themselves are kept longer.
2. Backups (about `legal.ts:175`). "Up to 16 days" holds while the daily copies succeed. Add that condition; see `infra/prod/backup/backup.sh:100-106`.
3. sessionStorage (about `legal.ts:244-245`). The email is also stored there on login by code (`apps/web/src/features/auth/LoginPage.tsx:128`), and so is the OAuth sign-in marker (`validation.ts:218`).
4. AI provider (about `legal.ts:272-273`, self-hosted section). The provider is chosen per company region, and `ANTHROPIC_BASE_URL` can point elsewhere; see `apps/worker/src/config.ts`.
5. Export (about `legal.ts:196-197`). After the list of what is exported, say that everything else is not exported. Do not list every missing table.
6. The effective date is written twice: `LEGAL_EFFECTIVE` at line 11 and a string inside `legalUi.draft` at line 34. Derive the second from the first.

Do not add new legal promises, contacts or names.

## Checks before the final report
```
pnpm --filter @dozor/site lint
pnpm --filter @dozor/site typecheck
pnpm --filter @dozor/site test
node scripts/harness/tasks.mjs check-diff T-543 --base main
```

Commit only on `feat/T-543-legal-precision`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
