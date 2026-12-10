# Status

**2026-12-10, early morning (05:50).** Packages 2-4 of the coverage map (`docs/COVERAGE.md`) are being finished by parallel Opus agents; package 5
(mobile) starts with the owner today, package 6 (platform) later. The roadmap is `.claude/tasks/roadmap.json`; read it in `TASKS.md`.
Decisions are in `docs/DECISIONS.md`, deferred review minors in `docs/MINORS.md`, **owner questions with recommendations in
`docs/OWNER_QUESTIONS.md`**.

## Checkpoint
- The integration branch is `main` (local, not pushed). Pushes of `feat/*` to origin are allowed (owner, 2026-12-09); main is not pushed.
- Tracker: about 260 CONFIGURED; the rest is mobile, platform, owner-blocked or batched minors (see `TASKS.md`).
- Merged overnight 2026-12-09/10: T-287, T-348, T-177, T-343, T-345, T-296, T-340, T-351, T-335, T-279, T-350, T-344 (menu and X7),
  T-238 (archived environments, rest), T-282 (refresh race), T-213 (unverified-domain limits), T-254 (invite to an unconfirmed address),
  T-352 (K4 SAN, SSL tab), T-269 (status/public contracts), T-346 (outbox index 0003-94), T-277 (domain re-verification),
  T-229 (notifier take-time expiry), T-354 (notify queue declared before the relay publishes), T-182 (secrets fill), T-244 (onboarding
  steps 3-4), T-272 (one probe gate for domains and status), T-211 (per-endpoint body limits), T-274 (status feed days in the company
  zone, subscriber cap). T-227 closed as done in T-200.
- Data-correctness bugs found and fixed overnight: T-335 (the notifier never paged the cover of an on-call member who left the
  company), T-282 (refresh race losers stalled 30 s and answered 503), T-354 (notifications on a fresh RabbitMQ vhost waited 60 s),
  T-274 review (the subscriber cap first revealed whether an address was subscribed; fixed before merge).
- iOS and Android code has never been compiled here. The full gate, qa-live and e2e are deferred to the end (owner's decision).

## In flight (resume here)
| Task | State | Next step |
|---|---|---|
| T-252 agent discoveries (migration 0003-96, gateway, GET) | implementer | review, DB + agents integration on fresh slots, merge; then the onboarding discovery card (T-244 seam), T-349 (0003-97), T-205 |
| T-203 public resolver for check test runs (security) | implementer | review, merge |
| T-284 on-call API follow-ups (truncated window 409) | implementer | review, oncall integration, merge |
| T-267, T-306 worker minors; T-278 worker integration isolation; T-247 modules.test budget; T-297 web demo postmortem | implementers | review, merge |

## Next
- T-205 (verify-email password_kept) after T-252 frees `endpoint-table.ts`; T-349 after T-252.
- Waiting for the owner: T-353 (checks on a revoked domain, Q-06), T-068 (agent self-update: is it wanted, T-075 question), T-082/T-235
  (AI model, Q-13), T-167 (Q-46).
- Batched minors at the end (`docs/MINORS.md` and the minors tasks), then T-121 security review, T-120 E2E, qa-live, full gate.

## Waits for the owner
- `docs/OWNER_QUESTIONS.md`: every interim choice of the night with a recommendation.
- Older open questions are in `TASKS.md`: Q-46 (T-167 web screens against the real API), Q-114 (Telegram), Q-13 (AI model, T-082),
  Q-119 (Terraform), Q-120, Q-121, Q-122, Q-98, Q-58, Q-84, Q-24 (deny list), Q-62 (audit sources), Q-102 (company size).
- Mac runner (`dozor-mac`): agreed, the owner sets it up when ready; then `mac-checks.yml`.
- Operations notes for production: redact `/api/v1/heartbeat/*` in proxy logs; admin app CSP (T-206); migrations 0003-21, 0003-70 and
  0003-94 build plain indexes (quiet window; 0003-94 only after the T-287 worker runs everywhere); every worker sets
  `WORKER_NOTIFIER=on|off`; status mail needs `STATUS_LINK_KEYS` and `STATUS_PUBLIC_URL`; scheduled sends `WORKER_SCHEDULED_SENDS`;
  domain re-verification `DOMAIN_REVERIFY_*` (T-277).
- Deletion, only on a yes: stray test databases and slots of finished tasks, `dozor-sequelize-*` in `%TEMP%`, merged worktrees and
  branches (about 250 worktrees under `.claude/worktrees`), the leftover `.claude/worktrees/diag-notify` and `.claude/worktrees/t182b-mut` directories.

## Test notes
- A full database integration run on a loaded machine needs `DOZOR_IT_NESTED_TIMEOUT_MS` above the 40-minute default (7200000 worked).
- Load-flaky (pass alone): web onboarding focus test under a full run, worker T-210 escalation after push.integration (MINORS), T-278.

## Harness
- G-HARNESS refuses a subagent's read-only `node -e` on roadmap.json; reviewers cannot run node (the orchestrator runs tests and check-diff).
- Subagents may not merge main; the orchestrator merges main into worktrees.
- Agents sometimes leave a hung `python -` process (a stray heredoc); check `tasklist | grep python` after a wave.
