# Codex brief: T-528 [DZ-23] The docs must say the repository is public

Read `AGENTS.md` first. Its rules are binding. Then read `CLAUDE.md`.

## Where
- Worktree: `C:\Projects\dozor-monitoring-service\.claude\worktrees\T-528`, branch `feat/T-528-public-repo`. Work only in this folder.
- Before you start, run `pnpm install --frozen-lockfile --offline`. If that fails, run `pnpm install --frozen-lockfile`. Do not change dependencies.
- For the screenshot, build the offline demo: `pnpm --filter @dozor/web exec vite build --mode demo` (see `apps/web/src/app/build/public-demo.ts` and `apps/web/README.md` for the exact demo build). Serve it on port **5228** only. Do not start Docker, databases or the local stand.
- **Owns (the only paths you may edit):** `README.md`, `docs/open-source/**`, `docs/images/**`, `infra/prod/README.md`, `infra/prod/operator/README.md`.
  Do NOT edit `docs/STATUS.md`, `docs/DECISIONS.md` or the tracker. The orchestrator keeps those.

## Spec
- `design_handoffs/design_handoff_dozor/TASKS_2026-12-31.md`, section DZ-23.
- `design_handoffs/design_handoff_dozor/DECISIONS_2026-12-31.md`. The repository is open under the MIT licence. The former client's name is being removed. The tone is in `TONE.md`: Dozor "sends an alert to the person on call" and does not "wake" anyone.

## What
1. No text may say the repository must stay private or is private. Search for this in English and Russian ("private", "приват"). Keep the legitimate uses: private network, private CA, private registry credentials, the operator panel on a private proxy. Change only the statements about the repository itself.
2. `README.md` must open with what Dozor is, in one or two sentences, followed by a filled screenshot of the panel:
   - Take the screenshot from the demo build. It uses fake data only. Use the overview at 1280 px in the light theme.
   - Save it as `docs/images/dozor-overview.png` (or `.webp`, under 300 KB).
   - Replace the old image link to `design_handoffs/design_handoff_dozor/screenshots/...`.
3. `docs/open-source/README.md` must describe the current state: the repository is public, there is a licence, and a security contact is given. List the remaining owner steps as open items. Do not mark them as done:
   - turn on GitHub private vulnerability reporting;
   - fill in the About section;
   - decide GHCR visibility.
4. Do not add, change or remove any real names, emails or company names. Use fictional ones only where an example is needed.

## Checks before the final report
```
node --test docs/open-source/*.test.mjs
node scripts/harness/tasks.mjs check-diff T-528 --base main
```
Check that every relative link in the edited Markdown files points to an existing file.

Commit only on `feat/T-528-public-repo`. Do not push or merge. No AI attribution in commits: no `Co-Authored-By` trailer and no mention of Codex, Claude or AI. Write the final report as described in `AGENTS.md`.
