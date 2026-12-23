# Agents (T3) and the agent gateway `/agent` (T-070)

| File | What |
|---|---|
| `discoveries.ts` | discover.result items as stored (T-252): host in lower case, an item the table refuses left out, repeats merged, ordered, at most 1000 |
| `traffic-deps.ts` | dependencies found by the agent (T-401, pure): addresses of a base_url, services at a discovered host:port, the unconfirmed `traffic` edges to write (once per pair, at most 100 per list); the store writes them with an audit entry |
| `agents.controller.ts` | `GET /api/v1/agents/{id}/discoveries` (T-252, viewer, company reach); `GET/POST /api/v1/agents`, `DELETE /api/v1/agents/{id}`: the token `dz_agent_...` is answered once, only its SHA-256 is stored; audited; removing closes the agent's open offline incidents (core) and its live connection after the COMMIT (4401) |
| `install.ts` | install commands (Docker, Helm, file) after infra/agent/README.md, never with the token; registry and download URL are placeholders until decided (`DOZOR_AGENT_IMAGE`, `DOZOR_AGENT_DOWNLOAD`) |
| `gateway.ts` | the Nest gateway on the ws adapter: token checked before the upgrade (401), address and caller limits (429), `maxPayload` 512 KiB (1009), no compression, `autoPong: false`; the adapter's JSON.parse of frames is shut off for agent clients |
| `session.ts` | one connection: messages in order, the pong only after everything before the ping was stored (acknowledgement = storage), 1011 on a failed write (no pong, the agent resends), 1008 on a refused message, paused when its budget is spent, 1013 at the hard caps, silence 60 s drops it, `check.run_now` |
| `commands.ts` | `AGENT_COMMANDS` (exported; the module is global): `runNow(orgId, agentId, checkId)` for other modules (POST /checks/{id}/run, T-253): this process, else the holder through the relay; the holder's cooldown per agent and check |
| `command-relay.ts` | `check.run_now` to the API process holding the agent's connection over RabbitMQ (T-253): exchange `dozor.agent.commands`, a queue per process, the first reply wins |
| `bounded-json.ts`, `protocol.ts` | the only reader of agent frames: bounded parser (no digits-only or long keys as properties, strings < 16,384, nodes/depth/keys/items bounded), then the strict contract `AgentToServer` |
| `handoff.ts` | results to the worker (T-215): the message, the confirm channel of the process (`ResultHandoff`), the sink of the session |
| `results.ts` | `payload.outcome` / `payload.judges_target` / `payload.at` -> outcome and time; round = the check's grid point (same grid as the cloud scheduler) |
| `store.ts` | every statement, in ONE tenant scope per call, always naming the agent: authentication (hash lookup + constant-time compare), config.sync (only this agent's checks and secret names), result writing |
| `incidents.ts` | "agent unavailable": core `decideAgentOffline` / `decideAgentOnline`, company-row lock for the number, admins' policy copy, outbox `notify`, no_data results |
| `registry.ts` | live connections of this process (one per agent), the offline timers, the process-wide backlog of waiting frames |
| `params.ts` | INTERIM values of open questions |

## Results

**With a broker (T-215, `handoff.ts`; AMQP_URL or `defineAgentsModule({ results: { url } })`):** the session reads a result
(`results.ts`: outcome, time; a result too old or too far ahead is refused here) and publishes it to the durable quorum queue
`dozor.agent.results` (default exchange, `persistent`, `mandatory`, publisher confirm, message-id = agent/check/env/at). The pong of a
ping waits until every result before it is confirmed; not connected, nacked (full queue: reject-publish), returned (no queue),
channel lost or no confirm within 5 s closes the connection with 1011 and no pong, so the agent sends its window again. Right after
the API starts (agents reconnect at once while the broker connection is still being made), a result waits for the first broker
connect within the same 5 s from its publish instead of failing at once; the waiting results are published in order when it is there
(T-318). After the first connect a lost connection fails at once. Results are
published without waiting for each confirm (in order, on one channel); at most 500 results / 256 KiB per connection wait for their
confirm, and their bytes count in the registry like waiting frames and toward the session's fair share (T-318; the bound below grows
by at most 16 MiB, the handoff's cap, see registry.ts). The message (snake_case, v 1, at most 64 KiB) is the shared contract
`@dozor/contracts/agents` (`result-queue.ts`: schema, queue names and arguments, bounds), which the worker reads with; it names the
company and agent of the token; the worker
(apps/worker/src/jobs/agent-consumer.ts, results/agent-writer.ts) re-checks them against the agent row, stores the result once and
runs the incident engine in the same transaction. Broker trouble is logged as counts once a minute (`agents.results_not_confirmed`),
never the content. `handoff.integration.ts` runs the gateway, the broker and the worker's consumer together.

While RabbitMQ blocks the connection (a memory or disk alarm), a publish fails at once (`blocked`) without writing; the bytes handed
to publish and not yet confirmed (also those amqplib still buffers, and those waiting for the first connect) are capped at 16 MiB per
process (`overloaded`) and count until the broker settles them or the channel closes. Both end the connection with 1011, so the agent keeps its results.

**Deploy order:** the worker declares `dozor.agent.results`, the API only publishes to it. On rollout the worker goes first
(apps/worker/README.md, "Agent results": rollout, dead-letter replay, failover); an API
that runs before the queue exists gets every result returned (mandatory publish), so its agents get 1011 and keep their results
(buffered up to 24 h) until the queue exists. Production refuses to start without AMQP_URL (`handoffSettings`, module.ts).

**Without a broker** (no AMQP_URL outside production; logged at start as `agents.results_engine_off`; with NODE_ENV=production the
API refuses to start without AMQP_URL, so agent results can never skip the engine there): the store writes the result itself, one
transaction per result: assignment checked (the check runs from `agent:<id>`, the environment is the agent's and the check's,
enabled, not archived), the check's `check_due` row locked (seeded on the scheduler's grid if missing), a duplicate refused on
(check_id, env_id, location, `at`), the row inserted, then the `engine` option (none in production: such results open no incident).
A second run in the same round is stored with `round_at` NULL and does not reach the engine. `ok:false` with `judges_target: false`
or `outcome: no_data` is `no_data` and never pages.

## Offline

A connection ends or stays silent 60 s; after the threshold the process that held it judges the agent by its stored `last_seen_at`
(a connection on another process keeps it fresh). `last_seen_at` is written, judged and closed against only by the clock of the database (`statement_timestamp()`, T-246): `connected()` and `seen()` overwrite it under the agent row lock and use the stored time as the time of closing the offline incidents; `markOffline` and `closeRemoved` read the clock after the lock. The clock of an API process decides only WHETHER to write (the 10 s throttle) and when to look first; a skewed API host cannot make a live agent look silent nor resolve an incident before it started. The session never compares the two clocks: it re-judges a skip when the stored time is not later than its own last write, after the `retryInMs` the database returned. A crashed API process is covered by the offline sweep of the worker (T-216,
apps/worker/src/agents/sweep.ts): it judges agents whose stored `last_seen_at` is older than 60 s plus a grace, by the same rules and the same
database clock.

## Limits of a connection (session.ts)

At most 600 messages and 16 MiB of frames wait to be handled; above 8 MiB the socket is paused (TCP pushes back on the agent) and it
reads again below 4 MiB; beyond 600 / 16 MiB the connection closes with 1013.

**Budget over time** (budget.ts, T-070 review 2 m1 and T-218 review 1): two token buckets per AGENT, kept in the registry so a
reconnect does not reset them: 25,000 frames and 64 MiB per 60 s, burst 10 s of that rate (about 4,167 frames, 10.7 MiB). A frame
always takes its tokens; an agent below zero is paused for the time its rate needs, at least 250 ms (no pause and resume for every
chunk at the rate) and at most MAX_PAUSE_MS = 10 s. An agent replaying
its buffer after an outage is metered, not dropped: a whole window of the agent (500 results / 4 MiB) passes in under 4 s at the
rate. Only a debt of a whole burst (a peer that does not stop while paused) closes with 1013.

**Why 10 s:** a paused socket reads no ping, so no pong goes out, and the agent ends a connection whose ping waited more than its
pongTimeoutMs (apps/agent connection.ts DEFAULT_TIMINGS, 30 s; duplicated as budget.ts AGENT_PONG_TIMEOUT_MS, the API cannot depend
on the agent package, budget.test.ts ties them). 10 s is a third of it, with room for the store to handle what came before the ping.
The pauses for the own backlog and for the process's backlog are not capped: they wait for the store, and the pong waits for the
store anyway.

**The whole process** (registry.ts, m3, T-218 review 2, T-266): the marks follow the heap limit (v8 heap_size_limit): above 1/8 of it
(pauseBytes) the process is overloaded, below 1/16 (resumeBytes) it is not; the constructor takes an explicit pair. While overloaded,
a session stops reading once its own waiting frames and its results waiting for their confirm reach the fair share, and reads again
once they have drained below half of it (or the process is below the low mark). The share is FIXED: `share = max(64 KiB, resumeBytes / maxConnections)`. (A share that
followed the live count bounded nothing: a pause does not take back what a session holds, so sessions joining one after another each
filled under the share of their time, resumeBytes x (1 + ln N) in all.) No timer ends a pause, and with at most maxConnections sessions
the waiting frames of the process stay below, in any order of joins and leaves,

    pauseBytes + maxConnections x (share + frame) + frame      (frame: at most 512 KiB)

plus the results waiting for their confirm: per connection 256 KiB and one message of 64 KiB, of the process at most 16 MiB (the
handoff's cap), so `+ min(16 MiB, maxConnections x 320 KiB)`.

**Connection cap**: `maxConnections` = heap / 8 MiB (second constructor argument of `AgentRegistry` overrides it), so the share is one
frame (512 KiB) at any heap size and the bound is heap / 8 + heap / 8 + 512 KiB:

| heap | pauseBytes / resumeBytes | maxConnections | share | counted bytes at most |
|---|---|---|---|---|
| 2 GiB | 256 / 128 MiB | 256 | 512 KiB | 512 MiB + 512 KiB (+ 16 MiB unconfirmed) |
| 4 GiB | 512 / 256 MiB | 512 | 512 KiB | 1 GiB + 512 KiB (+ 16 MiB unconfirmed) |

A frame costs two to three times its bytes once parsed and lives on the V8 heap while handled, so the agents' frames may hold a
quarter of the heap, counted. Above the cap the gateway answers the upgrade with 503 (gateway.ts verifyClient, after the token is
checked; an agent that has a connection here may reconnect and replaces it, so it does not count twice) and no socket is opened; a
connection that raced past that check is terminated at `start()` (the agent reads 1006, and its first burst is never read). The
agent backs off on any failed upgrade (apps/agent connection.ts: `error` then `close`, the next attempt after its backoff; only 401/403
make it wait longest), and requeues what was not acknowledged. Refusals are logged as one count per 60 s (`agents.connections_refused`).
An agent refused by every process keeps its stored last_seen_at and is judged offline like any silent agent; whether 256 / 512
agents per process is enough for the fleet is an owner question (Q-111).

Not in the bound: a closed or replaced session (also one removed with `disconnect`) keeps its queued frames counted until its
in-flight store call returns; the rest of its queue is then skipped and released at once. The call is bounded by the database: the pool
wait is at most `acquireTimeoutMs` (5 s), a new connection `connectTimeoutMs` (5 s), the statement and lock timeouts are
`scopeTimeoutMs` (30 s) and the client's `query_timeout` 35 s (apps/api config.ts DATABASE_DEFAULTS), so about 45 s at the very most.
Reconnect churn that outpaces it is limited by the address and agent limiters of the upgrade. A pause lasts as long as the session's
own store needs to drain half a share; a quiet agent (of any company) holding less than the share is never paused, and a paused
session always has queued work or results waiting for a confirm (settled within 5 s), so it drains. A store stalled past the agent's pong timeout ends in a reconnect.

**Silence and last_seen_at:** silence (60 s without a frame) is counted also while paused, so a dead agent behind a paused socket is
dropped and judged offline as usual (every pause but the backlog's is far shorter). last_seen_at is only ever the time of a real frame,
written at most every 10 s; a pause can delay the next write by up to 10 s more.

Closing a paused socket resumes it first, so the close code reaches the agent and ws does not wait 30 s for the close frame (m2).
Strings kept from a frame are copied (bounded-json.ts `detached`, through latin1 when every code unit is below 256 so the copy stays
one byte per character, m4), so a waiting message does not pin its whole frame. Dropped results are logged as counts once a minute.

## check.run_now

`AGENT_COMMANDS.runNow(orgId, agentId, checkId)` asks the live connection of the agent in this process, in the order of the connection:
the config.sync is built again (the same statement and checks as every sync, so exactly its scope: this company, this agent, its
environments, enabled, not archived, passing the contract) and sent when it changed, then `check.run_now` only for a check in it.
Requests waiting together share one build (a build started after a request was made is as fresh as its own); a later request builds
again. Answers: `sent`, `not_assigned` (also a malformed id), `not_connected` (no connection here, another company, closed or removed),
`sync_too_large` (the agent's config.sync is above 16 MiB, so it does not have the current one), `busy` (20 requests wait on the
connection already). A store failure rejects the request and leaves the connection alone.

**Cooldown (T-253).** The process holding the connection sends `check.run_now` of one check to one agent at most once per
`RUN_NOW_COOLDOWN_MS` (10 s, INTERIM); a request inside it is `rate_limited` and the agent is not asked. It is reserved before the
connection is asked (two requests at once: one passes) and given back when nothing was sent. Every request for an agent meets at its
holder, so the cooldown holds for all API processes; at most `MAX_COOLDOWN_ENTRIES` (10,000) are kept, the oldest go first.

**The endpoint** is POST /api/v1/checks/{id}/run of the checks module (checks/run-now.ts, README there). The agents module is
`@Global`, so the checks module injects `AGENT_COMMANDS` without importing it (an import would bind the routes of this module twice).

**Another API process (T-253, `command-relay.ts`).** With AMQP_URL (or `defineAgentsModule({ commands: { url } })`; `null` turns it
off) a request whose agent is not connected here goes to every API process: each declares the durable topic exchange
`dozor.agent.commands` and two exclusive, auto-delete, server-named queues on one channel (manual acks): a request queue bound with
`run_now` (`PREFETCH` 32: at most 32 requests of others handled at once) and a reply queue, not bound, with a consumer of its own
(`REPLY_PREFETCH` 64, each reply acked as soon as it is read). Prefetch is per consumer, so replies to a process never wait behind
requests of others that hang in its handler (T-360). The request `{v:2, kind:'run_now', request_id, org_id, agent_id, check_id,
expires_at}` is published non-persistent with `expiration` and `reply_to` = the reply queue of the asking process; `expires_at` is its
deadline (the asker's wall clock + the reply timeout, epoch ms). The process holding a live connection of that agent OF THAT COMPANY
runs it (`runLocal`, the cooldown above) and replies `{v:1, kind:'run_now_reply', request_id, outcome}` through the default exchange;
the others stay silent. The first reply wins (a second one is counted); none within `REPLY_TIMEOUT_MS` (5 s, INTERIM) is
`not_connected`; no broker connection (or one lost while waiting) is `unreachable`; a holder whose store failed replies `failed`,
which the asking process answers as `unreachable`. At most 1,000 requests of a process wait (`busy` beyond).

**Deadline (T-360).** The holder takes `min(expires_at - now, its own reply timeout)`. A request at or past its deadline (or a broken
clock) is dropped before the handler runs (`expired`): nothing is sent to the agent and no cooldown is reserved, since the asker has
given up. A request that arrives in time reserves the cooldown at once (`runLocal`), and the slow part comes after: the wait in the
connection's queue and the config.sync build from the store. So the handler gets an AbortSignal that aborts at the deadline and
passes it to `LiveConnection.runNow`; the session (session.ts) checks it when the turn of the request comes (no build is started)
and right before `check.run_now` is sent. Aborted means `not_connected` and nothing sent, and `runLocal` gives the reservation back
like for any run that was not sent (a config.sync that changed is still sent: the agent needs it anyway). A handler still running at
the deadline is given up by the relay: the request is acked (its prefetch slot is free again), nothing is answered
(`handler_timeout`, counted once, also when the handler fails later). Only a run_now actually sent before the deadline keeps the
cooldown. The deadline is a wall-clock time
of another process: the clocks of the API processes must agree well within the reply timeout (NTP); a holder whose clock is ahead by
more than 5 s drops every request of the others, one behind is bounded by its own reply timeout. The cooldown itself runs on a
monotonic clock (`performance.now`).

**Cancelled consumer (T-360).** A consumer cancelled by the broker (basic.cancel, e.g. its queue was deleted; amqplib calls the
consumer with `null`) leaves the channel open but dead, so the relay logs `agents.command_relay_consumer_cancelled`, ends the
waiting requests as `unreachable` and closes the connection; the reconnect declares everything again. The realtime relay
(`ws/relay.ts`) does the same with `ws.relay_consumer_cancelled` (a gap: `onResume` follows).

**Rolling deploy.** Requests of v 1 (before T-360, no deadline) are refused as `invalid`, and a v 1 process refuses v 2: while both
versions run, a request across processes of different versions is `not_connected`. Replies stay v 1.

Nothing from the broker is trusted: at most 1 KiB, strict schema (an unknown field drops it), a request only through the exchange with
`run_now`, a reply only through the default exchange, `reply_to` only a server-named queue (`amq.gen-...`), so a forged request
cannot make a process publish into a named queue such as `dozor.agent.results`. A forged request can at most ask an agent to run a
check of its own config.sync once more per cooldown; a forged deadline far ahead holds a slot no longer than the holder's reply
timeout. Drops are counted and logged as `agents.command_relay_dropped {code, count}` at most once a minute per code, never content
(codes: `too_large`, `not_json`, `invalid`, `unknown_field`, `wrong_route`, `bad_reply_to`, `expired`, `late_reply`,
`handler_failed`, `handler_timeout`, `publish_failed`). Delivery is at most once. Both sides are the API: it declares the exchange itself, no
deploy order with the worker. Tests: `command-relay.test.ts`, `commands.test.ts` (in memory) and
`checks/run-now.integration.ts` (two applications over the broker of the slot).

## check.test of a draft (T-410)

`POST /checks/test` with `run_from: agent:<id>` (checks.controller.ts) runs an unsaved draft once on that agent. The controller
checks the agent is of this company (else 400 `body.run_from`) and registered in the env of the test (else 400 `body.env_id`), the
draft, its addresses and every referenced secret by name, with a value for that env (else 400 on its field), then: an agent not
`online` in the table answers `agent_offline` at once, nothing sent. The draft goes to the agent as
`{type:'check.test', request_id, check}` (`check-test.ts`: the check id is the request id, one target, the secrets **by name only**);
the agent answers `{type:'test.result', request_id, ok, status, latency_ms, phases, body_preview, assertions, error}` (strict).
The agent uses only secret values it already holds from config.sync, else it answers `secret_missing` without running.

`session.ts` keeps the waiting tests by request id (at most `MAX_TESTS_WAITING` 4 per connection, else `busy`); a test.result whose id
is not waiting on THIS connection (late, unknown, or sent by another agent) is dropped and counted (`test_unmatched`), so an agent of
another company can never answer. The wait is `timeout_ms + AGENT_TEST_WAIT_GRACE_MS` (1.5 s, INTERIM), then `timeout`; the end of
the connection ends its tests as `not_connected`. `commands.ts` `test()` asks the local connection first, else the relay: the
request `{v:1, kind:'check_test', request_id, org_id, agent_id, expires_at, test}` (routing key `check_test`, at most 128 KiB) and the
reply `{v:1, kind:'check_test_reply', request_id, outcome, answer}` follow the run_now rules above (the holder checks the company,
drops past the deadline, waits at most `MAX_TEST_WAIT_MS` 15 s whatever a forged deadline says). The test carries no secret value,
so nothing secret crosses RabbitMQ; the answer's body preview does (non-persistent). Outcomes map to the answer of the endpoint in
`checks/probe.ts` `agentTestAnswer`: unreachable -> `agent_offline`, no reply/timeout -> `timeout`, busy -> `busy`, invalid ->
`unsupported`, failed -> `agent_error`. Tests: `session.test.ts`, `commands.test.ts`, `command-relay.test.ts`,
`check-test.integration.ts` (two applications over the broker of the slot).

## Discovery (discover.result, T-252)

**Reading** (protocol.ts): the envelope is strict (`type` and `items` only, at most 1000 items; a broken envelope is 1008 like any
refused message); the items are read one by one with the contract's `DiscoveredItem`, and an item it refuses (a kind a newer agent
knows, a bad host or port) is left out and counted, never the whole list. `discoveries.ts` then puts the host in lower case, leaves out
a host that is not an address or a name (`[0-9a-z._:%-]`, 1 to 253, the rule of the table), merges repeats and orders the list.

**Storing** (store.writeDiscoveries, migration 0003-96): like a result, in the order of the connection and before the pong of the next
ping (a failed write is 1011, the agent sends the list again). One transaction: the agent row locked FOR NO KEY UPDATE, the agent's
rows in `agent_discoveries` deleted, the new list inserted (jsonb_array_elements, one statement), `agents.discovered_at` set to the
database clock (also for an empty list: "found nothing" differs from "reported nothing", which is NULL). A list equal to the stored one
(as a set) is `unchanged`: only `discovered_at` moves, the rows and their `seen_at` stay. A trigger of the table refuses
more than 1000 rows per agent whoever writes them (counted after the agent row lock, so it relies on READ COMMITTED, the level of every
scope).

**Bounded writes (T-252 review):** a full replace costs a lock, up to 1000 deletes and 1000 inserts, so the frame budget alone is not
enough. At most ONE list per connection is written; at most one per agent per `discoveryMinIntervalMs` (params.ts, 60 s) per API
process, the time kept in the registry like the budget so a reconnect does not reset it (a failed or stale write does not start it).
Any other list is acknowledged like a stored one, not written, and counted in the once-a-minute `agents.results_dropped` line
(`discovery_repeated`, `discovery_throttled`). The real agent sends one list per process start (apps/agent agent.ts afterOpen) and
again only after a reconnect that lost the acknowledgement, which is then stored already. Not covered: an agent restarted within the
interval whose new scan also ends within it; its list is acknowledged and not stored until its next start. The log has counts only (`agents.discovery_stored` / `agents.discovery_stale`:
items, dropped), never hosts.

**Order:** discover.result has no time or sequence of its own (the protocol of apps/agent is not changed here). The order of lists is
the order of connections: `agents.discovery_connected_at` keeps the last_seen_at that connected() stored for the connection the stored
list came over (database clock, rising under the agent row lock). A list of an older connection (a write still in flight when the
agent reconnected) is `stale` and changes nothing; a later list of the same connection replaces it. Not covered: two connections in the
same millisecond, or a database clock that steps back; the agent sends its list again after every reconnect until a pong acknowledges
it, and a new agent process scans again.

**Reading over REST:** `GET /api/v1/agents/{id}/discoveries` (`agents.discoveries`, action `view` like `agents.list`: a viewer of the
whole company; a member limited to some environments gets 403 `env_scope_denied`, whichever environments, archived or not; API tokens
have no access) answers `{agent_id, discovered_at, items[{kind, host, port}]}` from one statement, so the time and the items are of the
same list; 404 for an agent that is not one of this company. The agent's rows go with it (ON DELETE CASCADE).

**For T-244 and anything that turns a discovered item into a check or a service address:** a discovered host is what an agent (or a
stolen agent token) said, checked here only for its form. Such code must validate the host itself, like any address a user types (the
SSRF rule of the backend rules: the resolved address, also after redirects), and never trust it because it came from the company's own
agent.

## Dependencies found by the agent (BL 2 / K2, Q-125, T-401)

The discovery is a port scan (no packet capture): it knows what listens, not who talks to whom. After a list is stored (`written` or
`unchanged`) the session calls `store.suggestTrafficDeps` in its OWN tenant transaction (`traffic-deps.ts` holds the pure rules):

- **from** = every service with a check that runs through this agent (`checks.run_from` has `agent:<id>`). The data model links an
  agent to environments only, so this is the decision of T-401 for "the service the discovery belongs to". A side effect: two services
  both checked through the agent and both discovered get edges both ways (unconfirmed edges count for no cycle; confirming the second
  is refused as a cycle).
- **to** = every service of the company with a `base_url` (any environment) whose host:port is in the stored list; never the service
  itself. Hosts compare as lower-case text (IPv6 without brackets); a URL without a port takes 80/443, a host list without a port takes
  the standard port of the service type (postgres 5432, redis 6379, rabbitmq 5672, kafka 9092), other types match only with a port.
- The edge is `source = 'traffic'`, `confirmed_at = NULL`, inserted `ON CONFLICT DO NOTHING`: an existing edge (manual, confirmed or
  not) is never touched. A pair whose reverse edge counts (B->A manual or confirmed) is skipped: the person already said which way
  the dependency goes.
- Memory: every pair the agent matched gets ONE audit entry (actor `system`, source `system`, action `agents.trafficDep`, object_type
  `service_dep`, object_id `<from>/<to>`): `after` is the written edge, or `edge_existed: true` when an edge of that pair was there
  already (nothing of it changed). A pair with an entry is never suggested again, so an edge a person removed (the only "reject" of the
  data model), a manual one too, does not come back.
- The memory depends on the audit pruning of T-329 (Q-62, 365 days): its acceptance keeps the newest `service_dep` /
  `agents.trafficDep` row per object_id. Pruning those rows without that rule would let a removed edge be suggested again.
- At most `MAX_TRAFFIC_EDGES_PER_DISCOVERY` (100) pairs per call (written edges and memory entries together), ordered by (from, to); the
  rest come with later lists.
- Locks: the row of the company first (`FOR NO KEY UPDATE`, as every writer of dependencies), then `FOR KEY SHARE` on both ends of the
  chosen edges (a service deleted meanwhile is left out). The agent row is not locked here, so the lock order never meets
  writeDiscoveries'.
- A failure never closes the connection: it is logged as `agents.traffic_deps_failed` (the redacted error), the next stored list tries
  again. Success with something written logs `agents.traffic_deps` with counts only, never hosts.

## Removing an agent

In the transaction of `DELETE`, with the agent row locked and then its open offline incidents (FOR NO KEY UPDATE, the order of the
offline judgement and of a reconnection), those incidents close through core `resolve`: reason `orphaned` (as core closes the records of a removed check), a `resolved` event with the
person as actor, escalation cancelled, and no recovery message (the agent did not come back). A row core refuses to read stays open and
is logged as a count. A lost race (not expected with the locks) is answered 409 `conflict`, never 500.

`DELETE` closes the agent's socket at once only when it is connected to the same API process. On another process the connection
ends at its next write of last_seen_at (a heartbeat or a result, within about 25 s), and its results are refused meanwhile
(`not_assigned`: the agent row is gone). DELETE -> 4401 over a live socket is in agents.integration.ts.

## Not decided (params.ts)

Severity of the offline incident (interim warning), whether it follows a bound policy (interim: admins' copy), `secrets.deliver`
(off: the contract marks it not decided, the agent refuses it, so agent checks with secrets end `secret_missing` as no_data), maximum
age of a buffered result (24 h).
