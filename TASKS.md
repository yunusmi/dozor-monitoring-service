> ⚠️ **Generated file — human-readable table only.** The source of truth is `.claude/tasks/roadmap.json`. Do not edit by hand: changes are overwritten and the gate turns red.
> Change tasks with `node scripts/harness/tasks.mjs claim|set|add …`; refresh this file with `node scripts/harness/tasks.mjs render --out TASKS.md`.

# my-project roadmap

**Status legend:** ⬜ TODO · 🟡 IN_PROGRESS · 🔍 IN_REVIEW · ♻️ CHANGES_REQUESTED · ✅ VERIFIED · ⚙️ CONFIGURED · ⛔ BLOCKED · ❌ FAILED · ➖ NOT_APPLICABLE

## Phase 1 — Phase 1

| ID | Task | Agent | Depends on | Status | Evidence | Blocker |
|---|---|---|---|---|---|---|
| T-001 | Example task - replace or delete | implementer |  | ⬜ TODO |  |  |
| T-002 | Guard: cover PowerShell and Git Bash drive paths | claude |  | 🔍 IN_REVIEW | node --test: 1997 tests, 1980 pass, 15 fail (same 15 as before the change), 2 skipped; powershell.test.mjs 123/123; gate RED because of the 15 pre-existing failures |  |
| T-004 | Harness scripts green on Windows, .gitattributes | claude |  | 🔍 IN_REVIEW | gate GREEN; node --test: 1998 tests, 1996 pass, 0 fail, 2 skipped (macOS-only); fresh clone with autocrlf=true: all files LF, validate ok |  |
| T-005 | Gate: wrong EMPTY_TREE hash, committed files are skipped in a single-commit repo (found during T-004) | claude | T-004 | ⛔ BLOCKED | gate GREEN on the whole content (52 files) and normally; 2004 tests, 2002 pass, 0 fail, 2 skipped | fix is committed and green; cannot be claimed until T-004 is VERIFIED (independent review), then review T-005 |

Closed: 1 — `tasks.mjs render --scope all`

## Open questions

None.
