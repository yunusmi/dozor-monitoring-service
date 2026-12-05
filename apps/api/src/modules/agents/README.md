# Agents (T3) and the agent gateway `/agent` (T-070)

| File | What |
|---|---|
| `agents.controller.ts` | `GET/POST /api/v1/agents`, `DELETE /api/v1/agents/{id}`: the token `dz_agent_...` is answered once, only its SHA-256 is stored; audited; removing closes the agent's open offline incidents (core) and its live connection after the COMMIT (4401) |
| `install.ts` | install commands (Docker, Helm, file) after infra/agent/README.md, never with the token; registry and download URL are placeholders until decided (`DOZOR_AGENT_IMAGE`, `DOZOR_AGENT_DOWNLOAD`) |
| `gateway.ts` | the Nest gateway on the ws adapter: token checked before the upgrade (401), address and caller limits (429), `maxPayload` 512 KiB (1009), no compression, `autoPong: false`; the adapter's JSON.parse of frames is shut off for agent clients |
| `session.ts` | one connection: messages in order, the pong only after everything before the ping was stored (acknowledgement = storage), 1011 on a failed write (no pong, the agent resends), 1008 on a refused message, paused when its budget is spent, 1013 at the hard caps, silence 60 s drops it, `check.run_now` |
| `commands.ts` | `AGENT_COMMANDS` (exported): `runNow(orgId, agentId, checkId)` for other modules |
| `bounded-json.ts`, `protocol.ts` | the only reader of agent frames: bounded parser (no digits-only or long keys as properties, strings < 16,384, nodes/depth/keys/items bounded), then the strict contract `AgentToServer` |
| `results.ts` | `payload.outcome` / `payload.judges_target` / `payload.at` -> outcome and time; round = the check's grid point (same grid as the cloud scheduler) |
| `store.ts` | every statement, in ONE tenant scope per call, always naming the agent: authentication (hash lookup + constant-time compare), config.sync (only this agent's checks and secret names), result writing |
| `incidents.ts` | "agent unavailable": core `decideAgentOffline` / `decideAgentOnline`, company-row lock for the number, admins' policy copy, outbox `notify`, no_data results |
| `registry.ts` | live connections of this process (one per agent), the offline timers, the process-wide backlog of waiting frames |
| `params.ts` | INTERIM values of open questions |

## Results

One transaction per result: assignment checked (the check runs from `agent:<id>`, the environment is the agent's and the check's,
enabled, not archived), the check's `check_due` row locked (seeded on the scheduler's grid if missing), a duplicate refused on
(check_id, env_id, location, `at`), the row inserted, then the incident engine. A second run in the same round is stored with
`round_at` NULL and does not reach the engine. `ok:false` with `judges_target: false` or `outcome: no_data` is `no_data` and never pages.

**Design question (open):** the incident engine (`IncidentEngine.afterResult`) lives in `apps/worker/src/incidents`, which the API
cannot import. `ResultEngine` is the port; the module runs with `engine: null` until the engine moves to a package (or agent results
are handed to the worker's writer through RabbitMQ). Until then agent results are stored but open no incident.

## Offline

A connection ends or stays silent 60 s; after the threshold the process that held it judges the agent by its stored `last_seen_at`
(a connection on another process keeps it fresh). Not covered: the API process dies while holding connections (nothing judges those
agents until they reconnect); this needs a sweep with `dozor_system` in the worker (it may read and update `agents.status`).

## Limits of a connection (session.ts)

At most 600 messages and 16 MiB of frames wait to be handled; above 8 MiB the socket is paused (TCP pushes back on the agent) and it
reads again below 4 MiB; beyond 600 / 16 MiB the connection closes with 1013, as does a new connection above the cap of the process.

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

**The whole process** (registry.ts, m3, T-218 review 2): the marks follow the heap limit (v8 heap_size_limit): above 1/8 of it the
process is overloaded, below 1/16 it is not (256 / 128 MiB for a 2 GiB heap, 512 / 256 MiB for 4 GiB; the constructor takes an
explicit pair). While overloaded, a session stops reading once its own waiting frames reach the fair share, and reads again once its
own queue has drained below half of it (or the process is below the low mark). The share is the low mark divided among the live
sessions, at least 64 KiB: `share = max(64 KiB, resumeBytes / live sessions)`. A session that joins or leaves while overloaded
changes the share, so every live session is judged again at once: those holding at least the new share pause, those below half of it
read. No timer ends such a pause, so however long the overload lasts, the waiting frames of the process stay below

    pauseBytes + sum over k = 1..N of max(64 KiB, resumeBytes / k) + (N + 1) x frame      (frame: at most 512 KiB)

with N live sessions. A pause stops reading, it does not take back what a session holds: bytes held under a larger share stay held
while the share shrinks. The sum is about resumeBytes x (1 + ln N) for sessions that join one after another, and at most
2 x resumeBytes for a batch (300 agents fill to 437 KiB each, 700 more join), so the usual worst case is
`pauseBytes + 2 x resumeBytes + N x frame`: 256 + 2 x 128 MiB + N x 512 KiB for a 2 GiB heap, about 256 + 128 MiB + N x 150 KiB with
typical results. The N x frame term is bounded by the **connection cap** (registry.ts `maxConnections`, heap / 2 MiB: 1,024 for a
2 GiB heap, 2,048 for 4 GiB; the second constructor argument overrides it): a connection above it is closed with 1013 at start, before
anything is stored, and none is accepted until one leaves. A reconnect of an agent that has a connection here replaces it and does
not count twice. The agent treats 1013 like any close: it requeues what was not acknowledged and reconnects after its backoff
(apps/agent connection.ts `closed`; only 401/403 at the upgrade make it wait longest). A pause lasts as long as the session's own
store needs to drain half a share; a quiet agent (of any company) holding less than the share is never paused, and a paused session
always has queued work, so it drains. A store stalled past the agent's pong timeout ends in a reconnect, as any stalled store does.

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
Not covered: an endpoint that triggers it (no contract yet) and an agent connected to another API process (needs a fan-out).

## Discovery (discover.result)

Accepted (strict contract, at most 1000 items, each frame within the budgets above) and counted in the log, NOT stored: there is no
table for discovered services yet (packages/database, outside this module). Storing it needs a migration first (T-218 report).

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
