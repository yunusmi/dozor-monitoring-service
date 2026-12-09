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

### For the incident engine and the escalation timer (T-339, T-268 or a later round)

Their emission points are not written yet. When they are:

| Change | Event | Where |
|---|---|---|
| incident opened | `incident.opened` | engine, with the opening (incidents/store.ts insertIncident) |
| severity, maintenance label, other fields | `incident.updated` | engine, with the conditional update |
| acknowledged | `incident.acked` | API (already via `realtime.publish`) |
| escalation step sent | `incident.escalated` | escalation timer, with the step |
| resolved | `incident.resolved` | engine, with the closing |
| timeline entry | `incident.event` (`event_type` text of 32) | wherever an incident event row is appended, if the panel shall see it live |

Use `writeRealtime` in the same transaction (or `writeRealtimeHints` where a broken hint must not cost the change), env_id = the
incident's environment, `data: {incident_id, number, status, severity}` as stored after the change.

## What the worker emits today

- `agent.status offline` (agents/sweep.ts): one per offline judgement, in its transaction, `env_id: null`, `at` = the judgement time
  (database clock, as in the incidents and the no_data results). The same shape as the API's own (`apps/api agents/module.ts`).
- `check.result` (results/writer.ts, results/agent-writer.ts): one per stored result (also an agent's `extra_run`), not for a
  duplicate or a gone check; `at` = the stored `time`; `data` = check_id, location, ok (`outcome = ok`), latency_ms, status.
  `kind` (optional in the contract) is left out to keep the row small.
- `service.state` (same writers): when the engine opened, changed or closed an incident in the transaction; the state of the check's
  service in the result's environment by the API's rule (worst open incident, else `ok` with data in the last 24 hours, else
  `no_data`), `at` = the engine's decision instant. Not emitted: the change of an incident of another service that the check feeds
  (the incident events above cover it once they exist), and `ok -> no_data` after 24 silent hours (nobody commits anything then).

## Publishing: the realtime relay (`relay.ts`)

Runs beside the notify relay in every worker instance that runs the relay (`OutboxRelay` creates and starts it; `realtime: false`
turns it off). Its own timer (500 ms), its own claim and its own transactions.

**Invariant: some instance of the deployment runs the relay.** The rows are written by every instance that stores results or sweeps
agents, but the realtime relay runs only where `WORKER_NOTIFIER=on` (worker.ts starts the notifier, hence `OutboxRelay`, only
there). config.ts already requires at least one such worker per deployment (the pages need it too); with none, pending realtime rows
(and pages) pile up in the outbox, about 500 rows/s, unbounded. FOLLOW-UP outside T-287's files (worker.ts, notifier/core/index.ts):
start a `RealtimeRelay({system, broker, logger})` on every instance that has a broker, independent of `WORKER_NOTIFIER`, and pass
`realtime: false` to the `OutboxRelay` of `startNotifier`, so the invariant no longer depends on the notifier flag.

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

The worker publishes to `dozor.realtime` and declares it (amqp/topology.ts `assertTopology`, `topic`, durable, no arguments, the same
declaration as the API, so either may start first).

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

  **Blast radius of a missing permission.** The realtime relay publishes on the broker's single confirm channel, the one the
  scheduler, the run consumers' deferrals and the notify relay publish on (amqp/broker.ts). Without `write` the broker refuses the
  publish by closing that channel with ACCESS_REFUSED, and the broker drops and re-establishes the whole connection: every realtime
  tick with pending rows (every 500 ms) then interrupts all publishing and consuming of the instance, not only the panel's events
  (logs `amqp.channel_error`, `amqp.connection_lost`, `realtime.publish_failed` in a loop; the rows expire after 60 s). Without
  `configure` the topology declaration fails and the broker never connects at all. So the permission must be in place **before** the
  worker of T-287 is rolled out (see the deploy order below). FOLLOW-UP outside T-287's files (amqp/broker.ts): a confirm channel of
  its own for the realtime publishes, so a refusal closes only that channel.

## Deploy order

1. Migration `0003-92-outbox-realtime` (T-310): the `realtime` kind, `outbox_realtime_pending_idx`, DELETE for dozor_system and the
   trigger. A worker of T-287 on an older schema fails every result write (the outbox check refuses the kind).
2. Broker permissions of the worker user on every vhost: `configure` and `write` on `dozor\.realtime` (above).
3. This worker, with at least one instance on `WORKER_NOTIFIER=on` (the invariant above).
4. Afterwards, the follow-up migration that narrows `outbox_pending_idx` (above).
