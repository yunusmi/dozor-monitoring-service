# Review minors (one list, done at the end)

Owner decision 2026-12-09: review findings that are not security or data correctness are collected here instead of becoming tasks.
Each item: task it came from, where, what. Strike through when done.

## T-311 (alerting and on-call real API)
- m1 `apps/api/src/modules/oncall/shift.controller.ts:31-41`: /me/shift reads every schedule and up to 2001 overrides per schedule on each poll; narrow to schedules where the caller is a layer member or has an override, group overrides once (fix before /me/shift sees real load).
- m2 `apps/api/src/modules/oncall/shift.test.ts`: tests only in UTC; add a DST crossing, reserve layer with samePersonBothLayers=forbid, a departed member covered by the caller.
- m3 `apps/api/src/modules/oncall/oncall.integration.ts`: no test for a limited member whose environments are all gone (env_scope_denied).
- m5 `packages/contracts/src/alerting/index.ts:78,83`: IntegrationId closed enum and items cap in response mode reject a future fifth integration; settle with Q-122.
- m6 `packages/contracts/src/oncall/oncall.test.ts:30-41`: the integrations contract test belongs in an alerting contracts test.
- m7 `packages/contracts/src/alerting/index.ts:79-80`: AlertHistoryDays up to 3650 is not tied to retention; settle with Q-122.

## T-336 (web route clash)
- `apps/web/src/features/search/actions.ts:36`: the "silence" action goes to `/maintenance/new`, which X4 does not register (only `/maintenance`); the search test checks only the pathname. Other action targets there are assumed paths too (Q-46); fix with the menu task.
