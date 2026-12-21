# Realtime events of the worker (T-287)

The panel learns of what the worker commits through `dozor.realtime`, the exchange the API ws relay consumes
(`apps/api/src/modules/ws/README.md`, "Feeding from the worker"). The worker never publishes an event directly: it writes an
**outbox row of kind `realtime`** in the transaction of the change, and the realtime relay publishes committed rows. An event exists
if and only if its change commits.

## Writing an event: `writeRealtime(query, orgId, event)` (`write.ts`)

```ts
import { writeRealtime } from '../notifier/realtime/write.ts';

// inside the tenant scope (dozor_app) of the change, with ITS query:
await app.tenant(orgId, { timeoutMs }, async ({ query }) => {
  ...change...
  await writeRealtime(query, orgId, { type: 'incident.acked', org_id: orgId, env_id: envId, at: new Date(at).toISOString(),
    data: { incident_id: id, number, status: 'acknowledged', severity } });
});
```

- `event` is a `WsServerEvent` of `@dozor/contracts/ws`, or an array of them (one INSERT for up to 100).
- **Fail closed.** Every event is checked before any statement (`event.ts` `realtimeEvent`), with the rules of the API relay: the
  contract, no field the contract does not know (at any depth), `org_id` equal to `orgId` (`foreign_org`), at most 16 KiB on the wire.
  A failure throws `RealtimeEventError {code, paths}` (paths, never values) and nothing is written; the caller's transaction is not
  touched by it, the caller decides whether its change goes on.
- `writeRealtimeHints(query, orgId, events, logger)`: for a change that must never fail because of a hint (a stored result, an offline
  judgement). A refused event is logged as `realtime.event_refused {code, type}` and skipped; the rest is written.
- Ids are lower-cased (envelope and `data`): the API compares them as strings with its own lower-case ids.
- `at` is the time of the change as it is stored (the database clock or the decision instant that went into the rows), so the panel's
  event time matches what it refetches.
- The row is `INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'realtime', $2::jsonb)`, payload `{v: 1, event}` (T-310 schema,
  `outbox_kind_check` with `realtime`). `dozor_app` may insert exactly these columns.

### Incident changes of the worker (T-378)

Written by `incidents/realtime.ts` **inside the statement of the change** (a CTE of the conditional UPDATE `changeWithEvent`, of the
opening `IncidentStore.openIncident`, of `insertIncident` when it is given a stamp): the row is inserted only when the change matched,
it takes the stored `number` of the incident (the payload is checked with a placeholder number, `NUMBER_PLACEHOLDER`, the largest one,
and the statement puts the real one in with `jsonb_set`), and no statement is added to any transaction (the statement budgets of
T-222 hold). One committed change = one event; a conflict, a rollback or a redelivered result that changes nothing = none. env_id =
the incident's environment (never null: a member limited to other environments never gets it), `at` = the decision instant that went
into the rows, `data: {incident_id, number, status, severity}` as stored after the change. A payload the contract refuses is logged
(`realtime.event_refused {code, type}`) and left out; the change goes on (a hint never costs a page or a closing).

| Change | Event | Where |
|---|---|---|
| incident opened | `incident.opened` | engine (openIncident); agent offline: agents/sweep.ts `insertIncident(n, stamp)` |
| closed (round, janitor orphan or age closing) | `incident.resolved` | engine (closure); janitor `closeOrphans`/`closeOverAge` with `realtime: logger` (janitor.ts passes `null` until its unit fakes, janitor.test.ts, read the wrapped UPDATE) |
| escalation step sent (timer or a person) | `incident.escalated` | escalation/escalator.ts `#write` |
| any other change of the row: last alert and alert count of a failing round, severity raise, label lift, grouping, release, repeat, timer rearm or stop | `incident.updated` | engine `#apply`, escalator `#write` |
| acknowledged | `incident.acked` | API (`realtime.publish`); the worker never acknowledges (`changeEventType` maps it anyway) |
| note to the admins about a timer that cannot be decided | `incident.event` (`event_type` `note`, `event_id` of the note) | escalator `#timerInvalid`, `writeRealtimeHints` after the note |
| note of a mail with an unknown result | `incident.event` (`note`) | notifier/email/email.ts `noteUnknown`, `timelineWithEvent` |
| automatic status page update of a Critical opening | `incident.event` (`status_page`) | notifier/status/auto.ts `publishAutoUpdates`, `timelineWithEvent`; a refused event is the problem code `status.auto_realtime_refused` (the fan-out logs it) |

`timelineWithEvent` wraps the INSERT of the one `incident_events` row (`WITH ev AS (INSERT ... RETURNING incident_id, at), rt AS
(INSERT INTO outbox ...)`): the env_id of the incident and the `at` of the entry (database clock) are put in by the statement over
placeholders the payload was checked with, so the event exists if and only if the entry does.

A recovery `notified` entry that follows a closing is part of the closing (one event, `incident.resolved`). The heartbeat sweep and the
round sweep reach incidents only through the engine, so they need nothing of their own.

Volume: a failing round of an open incident touches its row (`last_alert_at`, the alert count of the detail), so an open incident
writes one `incident.updated` per decided failing round, the same rate as its `service.state` rows (one per result writer change):
1 000 open incidents at 30 s are about 33 rows/s, next to 167 to 500 `check.result` rows/s.

## What the worker emits today

- `agent.status offline` (agents/sweep.ts): one per offline judgement, in its transaction, `env_id: null`, `at` = the judgement time
  (database clock, as in the incidents and the no_data results). The same shape as the API's own (`apps/api agents/module.ts`).
- `check.result` (results/writer.ts, results/agent-writer.ts): one per stored result (also an agent's `extra_run`), not for a
  duplicate or a gone check; `at` = the stored `time`; `data` = check_id, location, ok (`outcome = ok`), latency_ms, status.
  `kind` (optional in the contract) is left out to keep the row small.
- `service.state` (same writers): when the engine opened, changed or closed an incident in the transaction; the state of the check's
  service in the result's environment by the API's rule (worst open incident, else `ok` with data in the last 24 hours, else
  `no_data`), `at` = the engine's decision instant. Not emitted: the change of an incident of another service that the check feeds
  (the incident events above cover it), and `ok -> no_data` after 24 silent hours (nobody commits anything then).
- `incident.*` (T-378): see "Incident changes of the worker" above.

## Publishing: the realtime relay (`relay.ts`)

**One per worker instance, whatever `WORKER_NOTIFIER` says.** Every instance writes realtime rows (results, offline judgements), so
every instance drains them: worker.ts starts one `RealtimeRelay` after the broker connects and stops it with the other producers
(`RunningWorker.realtime`). The notify relay (`OutboxRelay`) never touches realtime rows (it neither polls nor publishes them), so
there is exactly one realtime relay per instance. Tests that need the rows drained start a `RealtimeRelay` themselves, through
`realtimePublisher` of a broker with the isolated channel (as relay.integration.ts does). Its own timer (500 ms), its own claim
and its own transactions; the relays of several instances share the rows (SKIP LOCKED). In the worker it publishes on the broker's
**isolated realtime channel** (`realtimePublisher`, below), never on the channel of the runs and pages.

How it works:

- The notify poll (core/rows.ts `POLL_SQL`) says `AND kind <> 'realtime'` literally; the realtime claim takes only that kind, through
  `outbox_realtime_pending_idx (created_at, id) WHERE status = 'pending' AND kind = 'realtime'` (T-310). A burst of check results never
  fills or delays the batch of pages, and pages never delay the panel. `outbox_pending_idx` still covers every pending row (T-310 keeps
  it as it was, so the worker of before T-287 runs on the same schema); the poll uses it and filters the realtime rows out. FOLLOW-UP
  after this worker is deployed (a migration of its own, 0003-92 DEPLOY NOTE): narrow it to `WHERE status = 'pending' AND kind <>
  'realtime'`, which the literal predicate of the poll then matches, so the poll no longer steps over pending realtime rows (at most
  60 s of them while the broker is away).
- One round = one dozor_system transaction: up to 500 pending realtime rows, oldest first within the round, locked `FOR UPDATE SKIP LOCKED` (several
  relays share the work) and **deleted** in the same statement (T-310 grants dozor_system DELETE on the outbox; the trigger
  `outbox_delete_realtime_only` refuses any other kind). A row older than 60 s by the database clock comes back marked expired and is
  not sent; every other payload is read again with the rules above (refused: counted, not published). The batch is published to
  `dozor.realtime`, routing key `event.<org_id>`, body `{"kind":"event","event":...}`, not persistent, `expiration` 60 s, with
  publisher confirms, **before** the commit. A failed publish rolls back the round: the rows are pending again (at least once; a copy
  is possible when the commit fails after the confirms).
- **Order and completeness.** Events leave oldest first only within one round of one instance. Rounds of several instances run side
  by side (SKIP LOCKED) and a rolled-back round goes out later, so events of one company may arrive out of order, twice, or (expired,
  refused) not at all. They are invalidation hints, as the API README says: the panel refetches; nothing may read them as a log.
- A full round is followed at once by the next one, at most 10 per tick: 5 000 rows per tick (10 000 per second) per instance.
- While the broker is down nothing is sent; rows older than 60 s are still deleted (counted as expired), so the backlog stays bounded
  (rate x 60 s, at most 30 000 rows at 500/s).
- Logs: `realtime.publish_failed {reason}`, `realtime.expired {count}`, `realtime.invalid {count}`, `realtime.relay_failed`. Never a
  payload.

### Volume (10 000 checks at 60 s)

One `check.result` row per stored result: 10 000 / 60 s = 167 rows/s per location of a check; with the usual 1 to 3 locations
**167 to 500 rows/s**, about 0.3 KB each (≈ 150 KB/s written to the outbox). `service.state` adds a row only on an incident change
(a few per minute). Every row is inserted once (one more statement in the result's transaction) and deleted once by the relay, so the
table holds only what is pending: under a second of rows (a few hundred) in normal operation, at most 60 s of them while the broker is
away. At 500 rows/s the relay runs one round of ≈ 250 rows per 500 ms tick per instance, far below its 10 000/s. The deletes leave dead
tuples for autovacuum at the same rate as the inserts.

## Broker permissions

The worker publishes to `dozor.realtime` and declares it (amqp/topology.ts `assertRealtimeTopology`, `topic`, durable, no arguments,
the same declaration as the API, so either may start first), both on the isolated realtime channel of its broker connection.

- **Dev stand:** every slot user has `configure`, `write` and `read` `.*` on its own vhost (`infra/dev/db.sh create`), so the worker of a
  slot may declare and publish `dozor.realtime` there without a change.
- **Production** (per vhost; RabbitMQ permissions are three regexes on resource names, `configure`, `write`, `read`). What T-287 adds
  to the patterns the worker user already has for its own topology:

  | User | configure | write | read |
  |---|---|---|---|
  | worker | `dozor\.realtime` (declares the exchange) | `dozor\.realtime` (publishes) | nothing (binds and consumes nothing there) |

  For the API (T-172, T-188; listed here so the vhost is set up in one go): configure `dozor\.realtime` and `amq\.gen-.*` (its
  server-named queues), write `dozor\.realtime` and `amq\.gen-.*` (publish, bind), read `dozor\.realtime` and `amq\.gen-.*` (bind,
  consume). Example for the worker, with `<existing>` the patterns it has today (anchored alternatives):

  ```sh
  rabbitmqctl set_permissions -p <vhost> <worker user> '^(<existing configure>|dozor\.realtime)$' '^(<existing write>|dozor\.realtime)$' '<existing read>'
  ```

  **Blast radius of a missing permission: the panel's events only.** The broker opens a confirm channel of its own for realtime
  (amqp/broker.ts `isolated`, `REALTIME_CHANNEL`; same publisher confirms and 5 s timeout as the main channel), declares the
  exchange on it and publishes only realtime there. RabbitMQ answers a refused declaration or publish (ACCESS_REFUSED, 403) with a
  close of that channel, not of the connection: the realtime publish fails at once (amqplib fails the unconfirmed callbacks on close),
  the channel is reopened alone with the reconnect
  backoff (250 ms .. 30 s, growing while the refusals go on, reset by a confirmed publish), and the connection, the main publisher
  (scheduler, deferrals, notify relay) and every consumer stay up. Meanwhile the realtime relay sends nothing and only deletes the
  rows older than 60 s. Logs: `amqp.isolated_channel_error {channel, reason}`, `amqp.isolated_channel_closed`,
  `amqp.isolated_channel_failed` (a setup that failed), `realtime.publish_failed`, `realtime.expired`. Still grant the permission
  before rolling out the worker of T-287 (deploy order below), or the panel gets no events from it.

## Deploy order

1. Migration `0003-92-outbox-realtime` (T-310): the `realtime` kind, `outbox_realtime_pending_idx`, DELETE for dozor_system and the
   trigger. A worker of T-287 on an older schema fails every result write (the outbox check refuses the kind).
2. Broker permissions of the worker user on every vhost: `configure` and `write` on `dozor\.realtime` (above). Without them the
   worker runs, but the panel gets no events from it.
3. This worker (every instance runs a realtime relay).
4. Afterwards, the follow-up migration that narrows `outbox_pending_idx` (above).
