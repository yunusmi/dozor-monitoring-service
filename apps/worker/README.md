# @dozor/worker

Scheduler, run consumers and result writer (T-035); the isolated check runner and the heartbeat sweep (T-171,
[src/runner/README.md](src/runner/README.md)); the incident engine and the round sweep (T-050,
[src/incidents/README.md](src/incidents/README.md)); their wiring in one process (T-191); the notifier (T-052,
[src/notifier/core/README.md](src/notifier/core/README.md)), started by the worker (T-221). The realtime relay is T-172.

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
runs), `WORKER_SCHEDULER` (`on`/`off`), `WORKER_PREFETCH` (1..256), `ENCRYPTION_KEY`, `JANITOR_HEARTBEAT_RUNS_DAYS` (1..3650, INTERIM Q-120 30) and `JANITOR_COMPANIES_PER_TICK` (1..10000, 100, a page; see "On-call swaps and the janitor"). A remote broker or Redis needs TLS (`amqps:`,
`rediss:`). Template: [.env.example](.env.example).

- `CLOUD_LOCATIONS` (T-546, DZ-30): the cloud locations of the whole installation that have a probe, comma separated (`fra,hel,msk`),
  or `none` (agents only). A round never waits for another location and the scheduler publishes no run for it, so a check that still
  lists `hel` or `msk` on an installation that runs only `fra` is judged by `fra` at once (no late alert, the incident closes by
  itself). `WORKER_LOCATIONS` must be inside the list (else `ConfigError`). **Unset or empty** (the production compose passes an empty
  value by default): `WORKER_LOCATIONS` of this process, or every region when it runs none (the behaviour before T-546). One server
  needs nothing. **With several workers, set the same `CLOUD_LOCATIONS` on all of them**: the round of a check is created by whichever
  worker stores its first result, with that worker's list. A worker with the scheduler and a derived list logs
  `worker.cloud_locations_derived` (the list and where it comes from) once at every start.

- `ENCRYPTION_KEY`: the keyring of the API (same value, `<id>:active:<base64 of 32 bytes>[,<id>:decrypt:...]`). The check runner
  decrypts the secrets a check references just before a run. **Required when `WORKER_LOCATIONS` is set**; when it is set it is checked
  even without locations. A missing or malformed key stops the start with `ConfigError` `ENCRYPTION_KEY: <code>` (the code of the
  keyring and the entry number, never a part of the key). A scheduler-only worker (no locations) needs no key. The webhook sender
  needs it too (HMAC secrets of webhook channels): **required with `NOTIFIER_WEBHOOK=on`**. The invite sender needs it to open the
  invite token sealed in its outbox row (T-251): **required with `NOTIFIER_EMAIL=on`**. During a key rotation every worker must hold
  the new key before any API instance makes it active ([src/notifier/invite/README.md](src/notifier/invite/README.md)).

### Notifier (T-221)

| Variable | Value |
|---|---|
| `WORKER_NOTIFIER` | `on` / `off`, **required, no default** (a missing value stops the start): this process runs the outbox relay and the delivery consumer. **At least one worker of a deployment must run with `WORKER_NOTIFIER=on`, otherwise nothing is delivered**; several may (claim and take, [src/notifier/core/README.md](src/notifier/core/README.md)). |
| `NOTIFIER_EMAIL`, `NOTIFIER_WEBHOOK` | `on` / `off`, **both required** with `WORKER_NOTIFIER=on` (no default), like `NOTIFIER_TELEGRAM` (T-300, below): the senders of this instance. A delivery of a channel without a sender here waits for an instance that has one (`notifier.no_sender`, bounded by the 60 min expiry). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_FROM`, `NOTIFIER_MESSAGE_ID_DOMAIN` | required with `NOTIFIER_EMAIL=on`, and only then. `SMTP_TLS`: `tls`, `starttls` (demanded) or `plain-loopback` (a loopback IP only). The Message-ID domain is a host name of at least two labels. The dev stand's Mailpit is SMTP `127.0.0.1:10259` (UI `127.0.0.1:18259`). **Provisional (Q-24, open):** where the operator's SMTP credentials live is not decided; `SMTP_*` from the environment is interim. |
| `ENCRYPTION_KEY` | **required with `NOTIFIER_EMAIL=on`** (T-251, the invite letters): the keyring of the API, see above. |
| `PUBLIC_URL` | optional, **provisional (Q-24, open)**: the origin of the web app, the same name and rules as the API's (an origin only, `https`, or `http` on a loopback host). The invite letter links to `<PUBLIC_URL>/invites/accept#token=...`; without it the letter carries the invite code. |
| `SMTP_USER`, `SMTP_PASSWORD` | together or not at all. Errors name the variable only; the password is a mailer `Secret` (masked in JSON and inspect). |
| `SMTP_CLIENT_NAME` | EHLO name, default `NOTIFIER_MESSAGE_ID_DOMAIN`. |
| `NOTIFIER_WEBHOOK_SCHEMES` | `https` (default) or `https,http`: https is always included (a list without it is refused); plain http only where the owner allows it, and then every start logs the warning `notifier.webhook_plain_http`. |
| `NOTIFIER_WEBHOOK_PORTS` | `any` (default, the ports of the cloud checks' `CLOUD_POLICY`) or a list of ports and ranges, `443,8443,9000-9100`. |
| `NOTIFIER_WEBHOOK_DENY_CIDRS` | CIDRs added to the deny list of `CLOUD_POLICY` (e.g. the public addresses of Dozor itself). Targets are public addresses only in any case. |

The mail bounds are fixed in `src/config.ts` (`MAIL_TIMEOUTS`: 60 s in total, the notifier's `MAIL_TOTAL_TIMEOUT_MS`; `MAIL_LIMITS`: 16
sends at once, body `EMAIL_BODY_LIMIT`), the webhook timeout is `WEBHOOK_TIMEOUT_MS` (15 s). Lists are at most 4096 characters and 256
items. The interim answers of the open notifier questions (Q-21, Q-30, a person without a personal rule, the people of a recovery) are
`INTERIM_NOTIFIER_POLICY` in `src/notifier/core/params.ts`; `startWorker` takes `notifierPolicy`, `relayTickMs`, `mailer` (a factory, tests pass a fake)
and `webhookDns`.

**Rolling deploy of T-221:** `WORKER_NOTIFIER`, and with it on `NOTIFIER_EMAIL` and `NOTIFIER_WEBHOOK`, have no default. A new replica
started from an environment that does not set them exits at start with `ConfigError` (`WORKER_NOTIFIER: not set ...`) and never
becomes ready, so the old replicas keep running. Add the variables to every worker's environment BEFORE rolling out this version,
with at least one worker `WORKER_NOTIFIER=on`. Old replicas ignore the new variables.

**Invite mail (T-251, [src/notifier/invite/README.md](src/notifier/invite/README.md)):** with `NOTIFIER_EMAIL=on` the worker also
sends the letters of invites (outbox kind `invite_email`). It then needs `ENCRYPTION_KEY`, the same keyring as the API: the invite
token travels encrypted in its outbox row. `PUBLIC_URL` (optional, provisional Q-24) gives the link; without it the letter carries the
invite code. All mail of one instance (email deliveries, status page mail, invite letters) goes through one SMTP mailer.

**Rolling deploy of T-251:** a new replica with `NOTIFIER_EMAIL=on` and no `ENCRYPTION_KEY` exits at start with `ConfigError`
(`ENCRYPTION_KEY: missing (required with ... NOTIFIER_EMAIL=on)`) and never becomes ready, so the old replicas keep running. Add the key to the environment of every such worker
BEFORE rolling out this version. Order: migration 0004-03, then this worker on every instance, then the API (a worker of before T-251
fails an `invite_email` row at once as unreadable).

### Telegram (T-300, wiring of T-053)

| Variable | Value |
|---|---|
| `NOTIFIER_TELEGRAM` | `on` / `off`, **required** with `WORKER_NOTIFIER=on` (no default): this instance sends telegram deliveries ([src/notifier/telegram/README.md](src/notifier/telegram/README.md)). Off: they wait for an instance that has the sender (60 min expiry). |
| `ENCRYPTION_KEY` | **required with `NOTIFIER_TELEGRAM=on`**: the token of a company bot is an encrypted secret of the company, and the «Беру» buttons are signed under the keyring (label `dozor/v1/mac/telegram-callback`, T-301; the API verifies with the same `ENCRYPTION_KEY`). `TELEGRAM_CALLBACK_KEYS` (T-053) is not read any more. |
| `TELEGRAM_BOT_TOKEN` | optional, **provisional (Q-24), INTERIM Q-11**: the shared Dozor bot (`<id>:<secret>`), checked when set. **Unused while Q-114 is open** (below). |
| `PUBLIC_URL` | (above) an `https` origin gives the messages the «Открыть» button; `http` or unset: no button (Telegram refuses such a URL). |

Errors name the variable, never the value; the token and the keys are kept in a `Secret` (masked in JSON and inspect) and never logged.

**INTERIM Q-114 (open): the shared bot writes to nobody.** Nothing proves yet that the chat of a channel on the shared Dozor bot belongs
to the company (a company could make the Dozor bot post its template text into another company's group), and a person's telegram contact
cannot be linked yet (T-302). Until the owner answers, `SHARED_BOT_INTERIM_Q114 = 'none'` (`src/notifier/core/audience.ts`):

- the fan-out writes a telegram delivery only for an enabled channel whose config names its own bot (`bot_token: {secret: "<name>"}`);
- a channel of the shared bot is left out and logged in `notifier.fanout_problems` as `notifier.telegram_shared_bot_channel`, a personal
  telegram step or contact (always the shared bot) as `notifier.telegram_shared_bot_contact`, a malformed config as
  `notifier.telegram_channel_malformed` (codes only, never a chat id or a text);
- the sender gets no shared token, so a channel whose config lost its own bot after the fan-out fails at send (`telegram.no_shared_bot`)
  instead of being written by the shared bot. Every start of a Telegram sender logs `notifier.telegram_shared_bot_off`.

Telegram is also left out of the notice channels (`NOTICE_SENDERS` in `src/notifier/core/index.ts`). The answer of the owner therefore
changes two places: `SHARED_BOT_INTERIM_Q114` to `'all'` and telegram added to `NOTICE_SENDERS`. The sender marks and clears the X8 banner
in `telegram_chat_problems` (migration 0004-05), which `GET /api/v1/telegram/problems` of the API reads.

**Rolling deploy of T-300:** order: migration 0004-05, then this worker on every notifier instance, then the API (its banner route reads
the table). `NOTIFIER_TELEGRAM` has no default: add it (and with `on` `ENCRYPTION_KEY`) to the environment of
every worker with `WORKER_NOTIFIER=on` BEFORE rolling out; a replica without it exits at start with `ConfigError` and never becomes ready.
A notifier of before T-300 fails a telegram delivery row as unreadable, so finish the rollout of every notifier instance quickly: a row
written by a new fan-out and taken by an old consumer is lost (`failed`).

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
- **Agent results** (`src/jobs/agent-result.ts`, `src/jobs/agent-consumer.ts`, T-215): `dozor.agent.results` (quorum, single
  active consumer, delivery limit 20, reject-publish when full) dead-lettered to `dozor.agent.results.dead` (quorum, 7 days, at most
  100,000 messages, oldest dropped first). The wire format (v 1), the queue names and arguments and the 64 KiB bound are shared with the
  API in `@dozor/contracts/agents` (`result-queue.ts`, T-318). Every worker declares both queues and subscribes on every connect; the
  broker delivers to one of them at a time. See "Agent results: rollout, dead letters, failover" below.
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
- **Shutdown**: SIGTERM/SIGINT stop claiming and consuming, in this order: all producers at once (scheduler, round sweep, heartbeat sweep,
  agent offline sweep, escalation timer, swap expiry sweep, janitor, outbox relay: told to stop together and settled together, so the longest counts, not the sum),
  then the run consumers and the delivery consumer together (one grace of 12 s for runs and deliveries, not two), then
  close the check runner (`runner.close()`: its threads and its database), the mailer, the broker and the databases. Every step runs
  even when an earlier one fails (each failure is logged under its own event, the first is thrown at the end as it is, also an
  `undefined` rejection). Hard limit 60 s (`src/main.ts`: producers up to 25 s, the grace 12 s, closing up to 18 s: 55 s worst case plus 5 s of slack); the
  termination grace of the deployment must be longer (for example 75 s). A stop during a multi-batch scheduler tick ends it after the batch in progress.
  Unacknowledged jobs and claims are delivered again, a row taken and not finished is claimed again when its take lapses. A start
  that fails stops what was started in the same order (the delivery consumer without grace) and closes the broker, the mailer, the
  runner and the databases, each in its own catch: one that fails does not skip the rest.
- **Agent offline sweep** (`src/agents/sweep.ts`, T-216, wired by T-241): starts and stops with the scheduler (`WORKER_SCHEDULER=on`), next
  to the heartbeat sweep; it judges the agents an API process left `online` when it died (silent longer than 60 s + 35 s grace), with
  no leader (the agent row lock). `startWorker` takes `agentSweepTickMs` (default 5 s) and `agentOfflineParams` (default
  `INTERIM_AGENT_OFFLINE_PARAMS`, Q-94 interim). At least one worker should run with `WORKER_SCHEDULER=on`, or a dead API process leaves
  its agents online. A stop waits for the agent in hand and is one of the producers stopped together in the shutdown above.
- **Notifier** (T-052, wired by T-221, `WORKER_NOTIFIER=on`): the relay and the delivery consumer are registered before the broker
  starts (the consumer subscribes on every connect; the relay claims nothing while the broker is down). They use their own system scope
  (dozor_system, shared with the scheduler when both run) and the app scope. The fan-out children lookup (`payload->>'parent'`) has the
  partial index `outbox_children_idx` (migration `0003-21-outbox-children`).
  **Deploy note:** the index is built inside the migration's transaction (plain `CREATE INDEX`), so it blocks writes to the outbox
  (new notifications, delivery results) while it builds. The outbox keeps its final rows and has no retention yet: on a large
  production outbox, run this migration in a quiet window.

## On-call swaps and the janitor (T-260)

- **Swap expiry sweep** (`src/oncall/expiry.ts`, former T-262): starts and stops with the scheduler (`WORKER_SCHEDULER=on`), no leader. In
  the scope of one company it locks the pending swap requests whose shift has started (`FOR NO KEY UPDATE SKIP LOCKED`, database clock),
  core `expireSwapRequests` decides, each is written `expired` (with `decided_at`) only while it is still pending, and one outbox row
  `{v: 1, source: 'oncall_swap', event: 'oncall.swap.expired', userId: <the person who asked>, ...}` is written per request in the same
  transaction. A request starting exactly now is not expired (the API may still accept it). Two workers never expire a request twice;
  an accept of the API racing it changes nothing once the sweep wrote first (and the other way round). A tick walks the companies after
  a cursor, page by page (500 per list statement), until its time budget (10 s) is spent, so many companies take more ticks, not longer ones; tick 30 s. A stop ends the pass
  after the company in flight. No audit row (like the janitor: `audit_log.source` has no worker value, Q-62 item 5).
- **Swap notices are not delivered yet.** The payload of `source: 'oncall_swap'` (requested, accepted, declined, cancelled, expired) is a
  strict schema in `src/notifier/core/payload.ts` (`OncallSwapSchema`, `oncallSwapPayload`; it checks that the person told is the one
  core names), but `readMessage` does not read it: the notifier fails such a row at once as unreadable, like any unknown source. The
  delivery needs a swap subject in the fan-out and in the email, push and Telegram senders (outside T-260's owns; see its report).
- **Janitor** (`src/jobs/janitor`, T-058, wired by T-260): starts and stops with the scheduler (`WORKER_SCHEDULER=on`). It is safe on every
  such worker at once, but it does not split the work: each janitor walks the same companies with its own cursor. Every statement
  locks its rows (`SKIP LOCKED`; `heartbeat_runs` waits for one bounded statement) and evaluates its rule again, so two janitors never
  do a thing twice; the second mostly finds nothing left to do. Settings: `JANITOR_HEARTBEAT_RUNS_DAYS` (INTERIM Q-120, default 30 days, said in
  `worker.started`) and `JANITOR_COMPANIES_PER_TICK` (a page of the company list, default 100; tick 60 s).
  **Throughput (T-058 review m2, T-260):** a tick visits companies page by page after a cursor until its time budget (30 s) is spent, so
  a pass over many companies takes more ticks, not a fixed 100 companies per tick; the first company of a tick is always visited. In a
  company, `rounds` goes on past the 10 steps of 500 rows while it comes back full and the budget lasts (at most 1000 steps), so a company
  with many check environments cannot grow `check_rounds` without bound. **Stop:** after the statement in flight no step, company list or
  archived environments list starts, and the cursor stays at the last company visited; every statement has a scope timeout of 20 s
  (`JANITOR_SCOPE_TIMEOUT_MS`), inside the 25 s of the producers.

## Re-verification of confirmed domains (T-277)

`ReverifySweep` ([src/domains/README.md](src/domains/README.md)) runs with the scheduler (`WORKER_SCHEDULER=on`), next to the scope
janitor; no leader (the stamp locks the row `SKIP LOCKED`, the outcome is a compare-and-set on it). It looks at every confirmed domain
again and releases a confirmation (and the status page claims it covered) whose proof stayed definitely gone; page claims no
confirmed domain of the company covers any more are released at once. DNS and HTTP failures never count as gone.

| Variable | Value |
|---|---|
| `DOMAIN_REVERIFY_INTERVAL_HOURS` | 1..720, **INTERIM 6** (not in the spec, open): a confirmed domain is looked at again after this long. |
| `DOMAIN_REVERIFY_GRACE_HOURS` | 0..2160, **INTERIM 72** (not in the spec, open): a proof gone this long (still gone at a later look) releases. |
| `DOMAIN_REVERIFY_DENY_CIDRS` | CIDRs the file look-up never connects to, added to the deny list of `CLOUD_POLICY`; PROVISIONAL Q-24 (e.g. the public addresses of Dozor itself). |

All three are read and checked whenever set, also with `WORKER_SCHEDULER=off`. The interval and grace are logged in `worker.started`
(`domainReverify`). The first tick comes a tick (60 s) after the start, then one tick a minute: at most 100 companies and 20 look-ups
(5 per company) per tick, look-ups one after another with a 5 s time-out. **Stop:** the statement and the look-up in flight are
cancelled (the transaction rolls back; a row already stamped is looked at again after the interval), well inside the 25 s of the
producers. Open: a file-confirmed host that resolves only to denied addresses is never released (Q-24); the audit source `api` of
worker jobs.

## Agent results: rollout, dead letters, failover (T-215, T-318)

The API reads a result of an agent, publishes it to `dozor.agent.results` with a publisher confirm and answers the agent's ping
(pong) only after the confirm; this worker stores it once and runs the incident engine on it in the same transaction
(`src/results/agent-writer.ts`). A pong means the broker has the result on disk, so a message the worker later loses is lost for good:
the agent does not send it again.

**Rollout: the worker goes first.** Only the worker declares the queues; the API publishes `mandatory` through the default exchange,
so before the queue exists every result comes back to the API as returned, its agents get 1011 and keep their results (buffered up to
24 h) until it does. Deploy (or start) a worker of this version, check that `dozor.agent.results` and `dozor.agent.results.dead` exist
in the vhost, then roll out the API. The queue arguments are fixed: a declaration with other arguments closes the channel
(PRECONDITION_FAILED), so changing one needs a new queue name and a migration of the broker.

**A long database outage dead-letters results that were already acknowledged.** While the database cannot be reached, the consumer
holds each message (unacknowledged, tries not counted) for at most 10 minutes (`MAX_HOLD_MS`), then treats its failures as ordinary
ones: 6 more tries with backoff (about a minute) and back to the queue. Every return to the queue (and every lost channel) counts toward
the delivery limit of 20, so one message lives through about 20 x (10 min + about 1 min) of outage: **a database outage of about
3.5-4 h dead-letters results whose agents already got the pong.** They are kept in `dozor.agent.results.dead` for 7 days (at most
100,000 messages, the oldest dropped first) and must be replayed by hand after the outage, as below.

### Replaying dozor.agent.results.dead

1. **Fix the cause first.** The database answers again, at least one worker of this version runs and consumes `dozor.agent.results`
   (the queue has a consumer, its backlog drains). A replay into a broken database only dead-letters the messages again after 20 more
   deliveries. **Wait until the main queue is well below its limits** (T-320): `dozor.agent.results` holds at most 1,000,000 messages
   and 2 GiB of bodies and then refuses publishes (`reject-publish`), the shovel's too: the broker nacks them. **A move into a full
   main queue can lose acknowledged results for good.** With `"ack-mode":"on-confirm"` a nacked message goes back to
   `dozor.agent.results.dead`, and every such return counts: RabbitMQ 4 drops a quorum-queue message after 20 returns (step 2), so
   a shovel that keeps retrying into a full queue drops the very results the replay is for. Verify this on the deployed RabbitMQ
   version (its shovel's handling of a nack and its quorum-queue delivery limit) before the first replay. Before step 3 the main
   queue's messages plus those moved must stay far below 1,000,000, and their body bytes far below 2 GiB: `rabbitmqctl list_queues
   -p <vhost> name messages message_bytes`, or Management UI -> Queues. The main queue is back to near zero once its backlog drained;
   until then wait, the dead letters are kept 7 days. The dead-letter queue has no byte limit: its 100,000 messages of up to 64 KiB
   (about 6 GiB) can alone be more than the main queue takes, so when its `message_bytes` is not far below 2 GiB, move it in parts
   (step 3).
2. **Inspect.** Management UI: Queues -> `dozor.agent.results.dead` (vhost of the deployment) -> Get messages, with Ack mode
   "Nack message requeue true" (the messages stay). Or `rabbitmqadmin -V <vhost> get queue=dozor.agent.results.dead count=20
   ackmode=ack_requeue_true`. RabbitMQ 4 counts every return of a quorum-queue message, and a quorum queue without its own limit (as
   this one) drops a message after 20 returns: look a few times only, never in a loop. The header `x-first-death-reason` tells why: `delivery_limit` (failed writes, e.g. the outage) is what
   a replay is for; `rejected` is a message the worker could not read (above 64 KiB, not JSON, not the v 1 schema): a replay dead-letters
   it again at once, so look for the producer's defect instead. The `message-id` is `agent/check/env/at`. The body is customer data
   (company, agent and check ids, the result and its error text): never copy it into tickets or logs.
3. **Move back.** With the shovel plugins (`rabbitmq_shovel`, `rabbitmq_shovel_management`): Management UI -> Queues ->
   `dozor.agent.results.dead` -> Move messages -> destination queue `dozor.agent.results`. Or a dynamic shovel that moves the messages
   present now and then deletes itself, acknowledging each source message only after the destination confirmed it:

   ```sh
   rabbitmqctl set_parameter -p <vhost> shovel agent-results-replay \
     '{"src-protocol":"amqp091","src-uri":"amqp:///<vhost>","src-queue":"dozor.agent.results.dead",
       "dest-protocol":"amqp091","dest-uri":"amqp:///<vhost>","dest-queue":"dozor.agent.results",
       "ack-mode":"on-confirm","src-delete-after":"queue-length"}'
   ```

   (`amqp:///<vhost>`: the local broker, the vhost of the deployment URL-encoded; a bare `amqp://` is the default vhost `/`.)
   Moved messages start a new life in the main queue (delivery count 0). Do not run two moves at once: the order of the
   dead-letter queue is roughly the order of failure, not of the results. **Watch the main queue during the move** (messages and
   `message_bytes`, as in step 1): when it nears either limit, delete the shovel (`rabbitmqctl clear_parameter -p <vhost> shovel
   agent-results-replay`) before the broker nacks it, and go on in parts.
   **In parts** (a large dead-letter queue, step 1): the same shovel with `"src-delete-after":<N>` instead of `"queue-length"` moves
   N messages (for example 10,000) and then deletes itself. Between parts let the main queue drain and check step 1 again; then start
   the next part, until the dead-letter queue is empty (or only `rejected` ones are left).
4. **Check.** The dead-letter queue is empty (or only `rejected` ones are left), the main queue drains, and the worker's
   `agent_result.counts` log shows the outcomes.

**Why a replay is safe.** The writer de-duplicates every message on the run (check, environment, agent location, time = `at`) under
the check's due-row lock, whatever its round: a message that was written before (its acknowledgement was lost, or it was replayed
twice) is acknowledged as `duplicate` and changes nothing; a second run in the same round is stored without a round (`extra_run`); a
message whose agent or check was removed, disabled or archived meanwhile is dropped as `not_assigned`; the company is re-checked against
the agent row, never taken from the message alone. A replayed result is older than results stored since: its row is stored (history,
uptime), but the incident engine ignores its round when a later round of the check was already decided (the usual case: the agents'
later results were stored meanwhile), so such a replay does not reopen or page for an outage that is over. A check with no later
decided round is judged on the replayed result as it would have been when it arrived.

### Failover between workers and the order of results

The queue has a single active consumer: the broker delivers to one worker and moves to the next when its channel closes **or when it
cancels its subscription**. A worker that cannot reach the database pauses by cancelling, while it still holds its unacknowledged
messages (up to the prefetch, 32). The broker then hands the queue to another worker at once, which takes later results of the same
checks while the first one still holds earlier ones. Results of one check are therefore written in queue order only within one worker:
across such a handover (and after any requeue or lost channel) an earlier result can be written after a later one, by either worker. The
due-row lock keeps the two writers of a check from interleaving, the de-duplication keeps each run once, and the engine ignores a round
older than one it decided, so the only effect is that a late result is stored without moving the incident state. If the database is down
for every worker, each of them in turn takes up to a prefetch of messages and pauses; they are held, never counted, for the 10 minutes
above.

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
