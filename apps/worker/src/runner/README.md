# Check runner and heartbeat evaluation (T-171)

Code: `src/runner/` (isolation, pool, wiring), `src/checks/` (loading, rules, checkers, mapping), `src/checks/heartbeat/` (heartbeat sweep).

## Isolation

- Worker threads (`pool.ts`), one run per thread at a time. A throw or `process.exit` ends that thread only. A run past
  `min(check timeout, job timeout) + 2 s` is ended by `terminate()`. The V8 heap is capped by `CHECK_RESOURCE_LIMITS`
  (96 MB old generation, 16 MB young, 4 MB stack). A thread gets an empty environment, and its stdout/stderr are discarded.
- What the isolation stops is a `no_data` result, not a retry: `check_crashed`, `check_memory_limit`, `check_stuck`.
  A throw (and so a retry by the consumer) only happens when the database cannot be read, on abort, or when the pool is closed.
- Production needs the bundle `dist/check-child.cjs` (from `src/runner/child.ts`) next to `dist/main.cjs`. `checkRunner()`
  refuses to start without it. The build script lives in `apps/worker/package.json`, outside T-171.

## Memory budget

- A loaded check thread holds about 30 MB of V8 heap (about 60 MB allocated). The pool is sized for an average of
  `RUN_MEMORY_BUDGET_MB` = 64 MB per busy thread:
  - `threads = min(WORKER_PREFETCH x locations, (memory - 512 MB) / 64 MB, 256)`, at least 1;
  - memory = `process.constrainedMemory()` (the cgroup limit), otherwise `os.totalmem()`.
- With fewer threads than runs in flight, runs wait for a thread within the consumer's time limit. Choose `WORKER_PREFETCH` so
  that `prefetch x locations x 64 MB + 512 MB` fits the container. The startup log line `runner.pool` shows the numbers.
- Memory outside the V8 heap (Buffers) has no cap per thread. Only the checkers' own read limits bound it.

## Secrets and cleartext credentials

- The runner decrypts the referenced secrets just before a run, with the value of the environment before the common one. The
  thread gets only those plaintexts, never a key.
- A missing or unreadable value is `no_data secret_missing`.
- Q-86 (open), interim rule `CLEARTEXT_CREDENTIALS = 'refuse'`: a credential that would travel without TLS is not sent. The
  run ends as `no_data cleartext_credentials (field=...)`. This covers:
  - a Redis password with `tls: false`;
  - RabbitMQ management over `http://`;
  - Postgres with `ssl: false`;
  - Kafka SASL without TLS;
  - a secret header over `http://`.

## A job the check no longer matches

The loader reads the check when the run starts. If the job's location is no longer in `run_from`, its environment is no longer in
`env_ids`, the environment is disabled or archived, or the address is agent-only, the run is not made. The answer is
`no_data check_not_runnable (reason=...)`. The writer stores it; a round ignores a location it does not expect. A deleted check's
result is dropped by the writer.

## Checker state: shared through Redis (T-195)

The state a run leaves for the next one is the RabbitMQ no_consumers timers, the Redis `between_runs` hit-rate baseline, the k8s
restart counts and the node CPU sample. Code: `state-store.ts`.

- **Where.** In Redis under `<prefix>state:<org>/<check>/<env>/<location>`: the run key without its slot. The prefix is `dozor:`,
  the same as the run claims. The next run finds it on any worker of the location, and after a restart. The company is part of the
  key, so tenants never share an entry.
- **How long.** An entry lives 25 h (`STATE_TTL_MS`). The checkers ignore a state older than 24 h anyway.
- **Order.** An entry carries the slot of the run that wrote it. A Lua compare-and-set never lets an older slot replace a newer
  one, for example a slow run of slot N that finishes after the run of slot N+1 on another worker. An entry more than a day ahead
  is not believed.
- **Bounds.** A state over 64 KB of JSON or nested deeper than 16 levels is not kept. The entry is emptied (the next run starts
  without a baseline) and `runner.state_dropped` is logged.
- **Untrusted on read.** At most 64 KB + 256 bytes of an entry are read. The format, JSON, depth, envelope, slot and kind are
  checked; a bad entry is dropped with `runner.state_invalid`. An entry more than a day ahead of the clock is not served, from
  Redis or the process. An error answer of Redis (`ReplyError`, for example WRONGTYPE) is logged the same way, for that entry
  only. It does not pause Redis for the other checks.
- **Redis away.** The runner has its own fail-fast client (no offline queue). Every state is also kept in the process (at most
  10,000 entries, `runner.state_evicted`). A read takes the newer slot of Redis and the process copy. After a failure Redis is left
  alone for 5 s, and each call waits at most 500 ms. Logged are `runner.state_store_unavailable` (at most once a minute),
  `runner.state_store_recovered` and `runner.states_redis_error` (connection errors by name, at most once a minute). A run never
  fails because of the store. While Redis is away, workers behave as before T-195: a run that lands on another worker starts
  without the state.

## Heartbeat checks

- **Scheduling.** `HeartbeatSweep` (`src/checks/heartbeat/sweep.ts`) uses `check_due` like the run scheduler, for heartbeat checks
  only. It seeds missing rows, claims due rows with a 60 s lease, and evaluates each check in its company's scope.
- **One snapshot.** One SQL statement reads every event time, the creation time and the database clock. It does top-1 lookups per
  event, served by the index `(org_id, check_id, event, at DESC)` of T-192.
- **Results.** A result is written per fire: `round_at` = the fire instant, location `heartbeat`, one row per enabled environment
  of the check.
  - Every fire after the last success whose deadline has passed fails. After a /fail, the fires up to the one it belongs to fail
    at once.
  - At most 10 rounds are written per evaluation, the newest. Older fires of a long outage get no result.
  - A satisfied last fire is `ok`.
  - Configuration and evaluation errors are `no_data` on the grid of the check's interval.
- **When the result of fire F is written.**
  - The sweep evaluates at `deadline + 1 ms + SETTLE_MS`, where deadline = F + grace and `SETTLE_MS` = 5 s (a signal stamped
    before the deadline may commit just after it).
  - On top comes the sweep's latency: up to one tick (1 s) plus the claim and the evaluation, normally under 2 s under no load.
  - So the result of F is in the table by about **F + grace + 5 s + a few seconds**. An `ok` may come earlier: at the first
    evaluation after the signal, which is at most one interval (`interval_s`) later.
- **For the round engine (T-050, T-191).** A heartbeat round with `deadlineAt = F + grace` (quorum.ts) would be judged blind before
  its result can exist: the result is always at least `SETTLE_MS` later. The round's deadline must be at least
  `F + grace + SETTLE_MS + sweep margin`; 60 s of margin is advised, so `F + grace + 65 s`. That still fits `MAX_ROUND_SPAN_MS`
  (1 day + 10 min) for the longest grace (1440 min).
