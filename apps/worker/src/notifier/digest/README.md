# Scheduled sends: digest, shift reminder, SLO burn (T-328)

Producers only. They write `outbox` rows of kind `notify`; delivering them (reading the source, choosing recipients and channels,
sending) is `notifier/oncall` (T-340): `PersonNoticePlanner` turns the row into `notice` children (one per recipient, channel and rule
step), the email, push and telegram senders send them with the texts of `render.ts`. A source the notifier does not know still fails
closed.

| Source | Job | When | Once per (scheduled_sends key) | Recipients (resolved at send time by T-340) |
|---|---|---|---|---|
| `digest` | `jobs/digest` `DigestJob` | daily at `digest_settings.send_time` in its `timezone` | company and local date `YYYY-MM-DD` | channels routed to the event `digest` (DATA_MODEL `routes`), payload `audience: 'digest_route'` |
| `shift_reminder` | `jobs/reminders` `ShiftReminderJob` | 24 h before a shift starts (BUSINESS_LOGIC 5) | `schedule:layer:person:start ms` | the person (`userId`), their own contacts and rules |
| `slo_burn` | `jobs/slo-burn` `SloBurnJob` | x14 over 1 h, x6 over 6 h fire (BUSINESS_LOGIC 8, critical) | `slo:rule:bucket start ms` (bucket = the rule window on the epoch grid) | `BurnPolicy.audience` (open, below) |

The warning rule (x1 over 3 days) is never sent alone: the digest carries it (`sloWarnings`), whatever its sections. The SLOs it did
not evaluate (past 200, unreadable, refused by core) are counted in `sloSkipped` and named in the text, never a silent "all fine".

The digest of a company runs in three transactions of its scope: (1) settings, decision, sent before; (2) the SLO warnings alone; (3) the
rest of the content and the once-only send. A database error in (2) (a statement timeout over many results) cannot abort the digest: it
goes out with `sloUnavailable: true` (the text says the SLOs were not checked), the visit counts `slo_failed`, and
`digest.slo_part_failed` is logged (orgId only). The decision of (1) can be up to about 40 s old when (3) sends (two scope timeouts
in between); the content is gathered as of the slot and the once-only key is the local date, so this changes nothing that is sent.

## Once only

`once.ts` `sendOnce` writes the `scheduled_sends` row and the outbox row in ONE statement
(`INSERT ... ON CONFLICT DO NOTHING RETURNING`, then the outbox insert from what it returned), in the transaction of the company scope,
after `FOR KEY SHARE` on the company row. A second worker, a restart or the next pass writes nothing. The integration test runs two
workers on the same company at the same moment for all three.

## The walk over the companies

`walker.ts` `CompanyWalk`, like the maintenance sweep of the status pages: `dozor_system` lists `orgs.id` (it cannot read
`digest_settings`, `schedules` or `slos`), each company is visited in its own scope as `dozor_app`. At most `orgsPerTick` (100)
companies per tick, a cursor goes on after the last company reached, a tick starts no new company after `budgetMs` (30 s),
`stop()` ends the pass after the current company. A tick that left work behind (a full batch before the end of the list, or the budget
spent) is followed by the next tick at once (`WalkReport.more`); only a tick that reached the end of the list waits `tickMs` (60 s). So
the throughput is not bound to 100 companies a minute, while one tick stays bounded. A visit may open several scopes of its company
(`InScope`).

Per company, a pass is bounded too, and a company with more goes on at its next pass (a cursor per company in the job, never a silent cut):

- reminders: 200 schedules per pass (`REMINDER_MAX_SCHEDULES`), then after the last one read; at most 500 reminders WRITTEN per pass
  (`REMINDER_MAX_PER_PASS`). The ones sent before are left out first (one statement on `scheduled_sends`), so they never use up the
  cap; reminders past it are counted `deferred` and the same page is read again at the next pass.
- burn alerts: 200 SLOs per pass (`BURN_MAX_SLOS`), then after the last one read (counted `continued`). The counts of all the SLOs of
  a pass come from at most two statements (availability from the minute aggregate, latency from the raw results), never one per SLO.

Permanent problems of a stored object (malformed digest settings, a schedule core cannot read, an SLO with a 100% target) are logged
once per process, object and version (`updated_at`) by `once-log.ts`, not on every pass; a change that keeps it broken is logged again. A company that fails is logged (`<job>.visit_failed`, orgId only) and retried at the
next pass. Every decision uses the clock of the database (`SELECT now()`), never the process clock.

## Payloads and texts (for T-340)

`payload.ts`: strict zod schemas, built by `digestPayload`, `shiftReminderPayload`, `sloBurnPayload` and read by
`readScheduledMessage(kind, payload)` (null for anything else). `render.ts`: `digestTexts(payload, locale)`,
`shiftReminderTexts({reminder, scheduleName, timeZone, locale})`, `sloBurnTexts({burn, sloName, timeZone, locale})` give `{subject, text}`,
plain text, Russian unless the locale is exactly `en` (DECISIONS T-264; a company channel is Russian). The digest carries its content as of
the slot (counts and names of the company, bounded); the reminder and the burn alert carry ids and numbers, so T-340 reads the schedule
or SLO name, the person's locale and zone (`users.timezone`, as the swap notices) at send time, and skips a person who is no longer a member.
The instant of a burn alert is written in `timeZone`: the recipient's zone for a person, the company zone for a channel.

## Open choices (parameters, never silent defaults)

The jobs take them as required options; `INTERIM_*` in `params.ts` are what the composition passes until the owner answers.

- `DigestPolicy.maxLateMs` (INTERIM 60 min): a digest whose slot passed longer ago (the worker was down) is skipped that day, as the
  outbox expires messages older than 60 min (BUSINESS_LOGIC 6).
- `DigestPolicy.sectionTypes` (INTERIM): services = `http`, `cron`; infrastructure = `postgres`, `redis`, `rabbitmq`, `kafka`, `k8s`;
  server resources = `server`. A service is "down" while it has an open incident as root service in that environment.
- `BurnPolicy.audience` (INTERIM `critical_route`; also `admins`): an SLO has no environment and no escalation policy, so "the on-call
  person" is not defined for it.
- `BurnPolicy.minEvents` (INTERIM 10, Q-37, the same as the web T-081): a window with fewer events never fires. The digest's SLO
  warnings use it too.

Fixed by the spec or by core: the rules (`DEFAULT_BURN_RULES`), the 24 h lead (`REMINDER_LEAD_MS`), DST handling of the slot (core
`digestDue`: a time in a gap is the first valid time after it, in an overlap its first occurrence), reminders of a shift made less than
24 h ahead go out at the next pass (core `reminderForNewShift` semantics).

## Wiring into worker.ts (done in T-340)

The legacy switch `WORKER_SCHEDULED_SENDS` (default off) controls the digest and provides the default for both other jobs.
`WORKER_SHIFT_REMINDERS` and `WORKER_SLO_BURN_ALERTS` independently override that default with on or off. Empty values inherit.
Every enabled job requires `WORKER_NOTIFIER=on`. The worker stops only the jobs it started before closing the broker and databases.
The pattern when all three are enabled:

```ts
import { DigestJob, INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY, ShiftReminderJob, SloBurnJob } from './notifier/digest/index.ts';

// where the relay runs (one place is enough; every job is safe with several instances)
const scheduled = [
  new DigestJob({ system, app, logger, policy: INTERIM_DIGEST_POLICY, burnPolicy: INTERIM_BURN_POLICY }),
  new ShiftReminderJob({ system, app, logger }),
  new SloBurnJob({ system, app, logger, policy: INTERIM_BURN_POLICY }),
];
for (const job of scheduled) job.start();
// on shutdown, before the databases close:
await Promise.all(scheduled.map((job) => job.stop()));
```

`system` is the `SystemDatabase` (dozor_system) and `app` the `AppDatabase` (dozor_app) the notifier already gets (`SystemRunner`,
`TenantRunner` of `notifier/core/rows.ts`). Each `stop()` waits for at most one company transaction.

## Known gaps

- A reminder whose shift start moves (an override edited) is a new shift and is reminded again.
- Owner question (review T-328, item 8): should the person who takes the shift back when an override ends get a reminder? Today the
  run after an override is a shift of its own and is reminded like any other (24 h before, or at once when it is nearer); nothing else.
- Owner question (review T-328, item 6): the burn buckets are the rule window on the epoch grid. A burn that is firing across a bucket
  edge (e.g. 10:59 and 11:00 for the 1 h rule) gives a second page a minute after the first. A sliding "not within one window of the
  last alert" would need a read of the last send; left as is until the owner decides.
- Changing the time zone of the digest the same day may give a second digest under another local date.
- The burn counts repeat the statement of the API budget (`apps/api/src/modules/slo/store.ts` `burnCounts`, every environment);
  a change there must be made here too.
- Retention of `scheduled_sends` (DELETE is granted) is a later task.

## Tests

- `pnpm --filter @dozor/worker exec vitest run src/notifier/digest src/jobs/digest src/jobs/reminders src/jobs/slo-burn`
- `DOZOR_IT_SLOT=<slot> pnpm --filter @dozor/worker exec vitest run --config vitest.integration.config.ts src/jobs/digest/scheduled.integration.ts`
- delivery (T-340): `src/notifier/oncall` (unit), `src/notifier/core/notifier.integration.ts` and `src/notifier/oncall/worker.integration.ts`
  (integration, a built worker writes a due digest and delivers it once)
