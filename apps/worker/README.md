# @dozor/worker

Scheduler, run consumers and result writer (T-035). The isolated check runner is T-171, the realtime relay T-172.

## Commands

```sh
pnpm --filter @dozor/worker test               # unit tests, no stand
pnpm --filter @dozor/worker test:integration   # dev stand + slot t035 (DOZOR_IT_SLOT=t035b for the second slot)
```

The integration run migrates the slot database (`db:migrate`, only what is missing), deletes the checks of every company in it and purges
the run queues of the slot's vhost: a slot belongs to one run at a time.

## Variables

`DATABASE_URL` (dozor_app), `DATABASE_SYSTEM_URL` (dozor_system), `AMQP_URL`, `REDIS_URL`, `WORKER_LOCATIONS` (`fra,hel,msk`, empty = no
runs), `WORKER_SCHEDULER` (`on`/`off`), `WORKER_PREFETCH` (1..256). A remote broker or Redis needs TLS (`amqps:`, `rediss:`).

## Design

- **Due times live in Postgres** (`check_due`). Every scheduler instance claims due rows with `FOR NO KEY UPDATE SKIP LOCKED` as dozor_system,
  publishes the jobs with publisher confirms, moves `due_at` and commits. There is no leader: the claim is the lock (advisory locks are
  refused by the SQL guard). A confirmed publish followed by a failed commit repeats the same keys, which the consumers drop.
- **Jitter**: the grid of a check is `k * interval + jitterMs(checkId, interval)` (core/checks), the same in every process and after every
  restart. A row late by more than one interval runs its latest grid point once (no catch-up burst).
- **Jobs** carry keys and limits only (`src/jobs/job.ts`), never the check's configuration. Idempotency key:
  `org/check/env/location/slotAt`; `round_at` of the result is `slotAt`.
- **Topology** (`src/amqp/topology.ts`): `dozor.run` direct -> quorum queue per cloud location; `dozor.run.retry` (headers) -> one quorum queue per
  delay tier (1 s, 5 s, 15 s, 60 s, queue-level TTL, so a long delay never blocks a short one), dead-lettered back to `dozor.run`; `dozor.run.dead` dead-letter queue (invalid jobs, out of retries, delivery limit 5, overflow). Queue arguments are
  fixed: changing one needs a new queue name.
- **Consumer** (`src/jobs/consumer.ts`): a failed settle requeues (nack); a consumer channel that closes or is cancelled is
  subscribed again (after 3 failures the connection is closed for a full reconnect); manual ack, prefetch per location; stale -> drop; result exists -> ack; Redis claim `SET NX PX`
  (run limit + write timeout) so two copies never run at once; a claimed copy is deferred by the largest delay tier not longer than the claim's remainder and the job's time left (at least 1 s; it may return early and defer again, because of the 1 s floor it may land up to 1 s after `expiresAt` and is then dropped as stale); a failed run releases the claim and
  retries with backoff, then dead-letters.
- **Writer** (`src/results/writer.ts`): in the scope of the company, locks the check's due row (`FOR NO KEY UPDATE`), looks for a result
  of the same environment, location and round, inserts through `check_results_of_org` only when there is none. A deleted check's result
  is dropped.
- **Reconnect** (`src/amqp/broker.ts`): backoff with jitter, topology, publisher channel and consumers come back on every reconnect.
- **Shutdown**: SIGTERM/SIGINT stop claiming and consuming, let runs finish for 12 s, then close (hard limit 28 s; the termination grace must be longer); unacknowledged jobs are delivered again.

## For T-171 (runner)

Implement `CheckRunner` (`src/runner/runner.ts`) and return it from `checkRunner()` in `src/runner/index.ts`. A failing service is a
result, a throw means the run could not happen. Until then a worker with `WORKER_LOCATIONS` refuses to start.

## Not here

- Rounds (`check_rounds` with expected locations and deadline) are created by the incident engine side (T-050): dozor_system cannot
  insert them, the scheduler only sets `round_at`.
- Heartbeat checks (no location; T-171) and agent locations (`agent:<id>`, run through the agent gateway) are not scheduled here.
