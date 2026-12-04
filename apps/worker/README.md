# @dozor/worker

Scheduler, run consumers and result writer (T-035); the isolated check runner and the heartbeat sweep (T-171,
[src/runner/README.md](src/runner/README.md)); the incident engine and the round sweep (T-050,
[src/incidents/README.md](src/incidents/README.md)); their wiring in one process (T-191). The realtime relay is T-172.

## Commands

```sh
pnpm --filter @dozor/worker test               # unit tests, no stand
pnpm --filter @dozor/worker test:integration   # dev stand + slot t035 (DOZOR_IT_SLOT=t035b for the second slot)
pnpm --filter @dozor/worker build              # dist/main.cjs and the check thread entry dist/check-child.cjs
pnpm --filter @dozor/worker start              # node dist/main.cjs (variables below)
```

The build bundles two entries with the same esbuild options: `src/main.ts` -> `dist/main.cjs` and `src/runner/child.ts` ->
`dist/check-child.cjs`. Ship both files together: a worker with `WORKER_LOCATIONS` refuses to start without the thread entry next to
`dist/main.cjs`.

The integration run migrates the slot database (`db:migrate`, only what is missing), deletes the checks of every company in it and purges
the run queues of the slot's vhost: a slot belongs to one run at a time.

## Variables

`DATABASE_URL` (dozor_app), `DATABASE_SYSTEM_URL` (dozor_system), `AMQP_URL`, `REDIS_URL`, `WORKER_LOCATIONS` (`fra,hel,msk`, empty = no
runs), `WORKER_SCHEDULER` (`on`/`off`), `WORKER_PREFETCH` (1..256), `ENCRYPTION_KEY`. A remote broker or Redis needs TLS (`amqps:`,
`rediss:`). Template: [.env.example](.env.example).

- `ENCRYPTION_KEY`: the keyring of the API (same value, `<id>:active:<base64 of 32 bytes>[,<id>:decrypt:...]`). The check runner
  decrypts the secrets a check references just before a run. **Required when `WORKER_LOCATIONS` is set**; when it is set it is checked
  even without locations. A missing or malformed key stops the start with `ConfigError` `ENCRYPTION_KEY: <code>` (the code of the
  keyring and the entry number, never a part of the key). A scheduler-only worker (no locations) needs no key.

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
- **Escalation timer** (`src/escalation/timer.ts`, T-051, wired by T-210): starts and stops with the scheduler (`WORKER_SCHEDULER=on`), next
  to the round sweep, with `Escalator` and `INTERIM_ESCALATION_PARAMS` (`src/escalation/params.ts`; `startWorker` takes `escalationParams`
  and `escalationTickMs`, default 5 s). It may run on several workers at once (row lock `SKIP LOCKED`), so no leader is needed. At least one worker must run with `WORKER_SCHEDULER=on`, otherwise nothing escalates
  (rounds and heartbeats depend on it in the same way). A stop waits for the pass in flight (it ends after the incident being decided). See [src/escalation/README.md](src/escalation/README.md).
- **Reconnect** (`src/amqp/broker.ts`): backoff with jitter, topology, publisher channel and consumers come back on every reconnect.
- **Heartbeat sweep** (`src/checks/heartbeat/sweep.ts`, T-171): starts and stops with the scheduler (`WORKER_SCHEDULER=on`), in the
  same process; it writes heartbeat results (location `heartbeat`, `round_at` = the fire instant, one row per enabled environment)
  and gives each result that judges the job (ok, fail) to the incident engine (`afterResult`, oldest round first) in the same
  transaction, under the due row lock, with the conflict retry of the result writer; an engine error that repeats drops that
  evaluation (`incident.engine_gave_up`). no_data results (configuration problems, a failed evaluation) are results only: written
  on the evaluation grid at the current time, a round there would move the engine's cursor past fires not judged yet. They never
  block a fire's own ok/fail at the same instant (only a judged row refuses a judged write). A stop leaves the tick after the group
  of checks in progress (at most `concurrency`, 8); a check claimed and not evaluated is due again after its 60 s lease.
- **Runs in flight** (T-171 review N1): the consumer's prefetch per location is capped at `threads / locations`, where `threads` is the
  pool of the check runner (`poolSize` in `src/runner/index.ts`: memory budget, at most `WORKER_PREFETCH x locations`, at most 256).
  So the unacknowledged runs of all locations never ask for more threads than the pool has, and a run never waits for a thread
  inside its time limit. A capped prefetch is logged as `worker.prefetch_capped`; fewer threads than locations (the memory allows
  less than one run per location) stops the start with `RunCapacityError`. Exception: after a consumer channel is lost, the runs of
  the old channel finish while the new channel already receives, so for that moment the pool may queue runs (within their limit).
- **Memory budget without a cgroup limit**: the pool is sized from `process.constrainedMemory()`, the container's memory limit. On a
  host without a cgroup memory limit (bare metal, a VM, a container without `--memory`), the budget is the WHOLE machine
  (`os.totalmem()`), whatever else runs on it: set a memory limit on the container, or a `WORKER_PREFETCH` small enough that
  `prefetch x locations x 64 MB + 512 MB` fits what the worker may really use.
- **Shutdown**: SIGTERM/SIGINT stop claiming and consuming (scheduler, round sweep, heartbeat sweep, escalation timer, consumers), let runs finish for
  12 s, then close the check runner (`runner.close()`: its threads and its database), the broker and the databases (hard limit 28 s;
  the termination grace must be longer); unacknowledged jobs are delivered again.

## Check runner (T-171)

`checkRunner()` (`src/runner/index.ts`) returns the isolated runner for a worker with `WORKER_LOCATIONS`; `startWorker` closes it on
shutdown. Isolation, memory budget, secrets and the heartbeat evaluation: [src/runner/README.md](src/runner/README.md).

## Not here

- Rounds (`check_rounds` with expected locations and deadline) are created by the incident engine, see
  [src/incidents/README.md](src/incidents/README.md): dozor_system cannot insert them, the scheduler only sets `round_at`. A
  heartbeat round expects the one location `heartbeat` (agent-like: no quorum, it confirms alone) and waits until
  `fire + grace + 65 s` (core `heartbeatRoundDeadline`: settle time and sweep margin), so the missed result of the heartbeat sweep
  is judged before the round would go blind. A heartbeat whose config has no valid grace gets no round
  (`incident.heartbeat_round_refused`, error level). The flapping guard uses the check's stored `flap_n`/`flap_m` (the API stores
  2 of 3 for heartbeats, so two missed fires of three open an incident).
- Agent locations (`agent:<id>`, run through the agent gateway) are not scheduled here.
