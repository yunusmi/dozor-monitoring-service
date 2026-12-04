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
reads again below 4 MiB. The budget of a minute is 25,000 frames and 64 MiB: when it is spent the socket is paused until the minute is
over, so an agent replaying its buffer after an outage waits instead of being dropped and reconnecting over and over (T-070 review 2
m1). The connection closes with 1013 only at the hard caps: the 600 messages or 16 MiB waiting, or twice the budget of a minute (a
paused socket still hands over what ws had read; only a peer that ignores the pause gets there). While the server keeps a socket
paused, its silence is not counted and last_seen_at is written every 10 s (another process may judge the agent by it). Closing a
paused socket resumes it first, so the close code reaches the agent and ws does not wait 30 s for the close frame (m2).

The whole process (registry.ts, m3): above 256 MiB of waiting frames in all its sessions every session pauses, also those without a
backlog and those that connect meanwhile, until the total is below 128 MiB. 256 MiB is 32 sessions at their own mark; a waiting frame
costs two to three times its bytes once parsed, so the process holds below about 768 MiB of agent messages.

The numbers follow the largest real agent: 500 results / 4 MiB in flight, 5000 checks, two environments each at 30 s. Strings kept
from a frame are copied (bounded-json.ts `detached`, through latin1 when every code unit is below 256 so the copy stays one byte per
character, m4), so a waiting message does not pin its whole frame. Dropped results are logged as counts once a minute.

## check.run_now

`AGENT_COMMANDS.runNow(orgId, agentId, checkId)` asks the live connection of the agent in this process, in the order of the connection:
the config.sync is built again (the same statement and checks as every sync, so exactly its scope: this company, this agent, its
environments, enabled, not archived, passing the contract) and sent when it changed, then `check.run_now` only for a check in it.
Answers: `sent`, `not_assigned` (also a malformed id), `not_connected` (no connection here, another company, closed or removed),
`busy` (20 requests wait on the connection already). A store failure rejects the request and leaves the connection alone.
Not covered: an endpoint that triggers it (no contract yet) and an agent connected to another API process (needs a fan-out).

## Discovery (discover.result)

Accepted (strict contract, at most 1000 items, each frame within the budgets above) and counted in the log, NOT stored: there is no
table for discovered services yet (packages/database, outside this module). Storing it needs a migration first (T-218 report).

## Removing an agent

In the transaction of `DELETE`, with the agent row locked (offline judgements and reconnections lock it first too), its open offline
incidents close through core `resolve`: reason `orphaned` (as core closes the records of a removed check), a `resolved` event with the
person as actor, escalation cancelled, and no recovery message (the agent did not come back). A row core refuses to read stays open and
is logged as a count.

`DELETE` closes the agent's socket at once only when it is connected to the same API process. On another process the connection
ends at its next write of last_seen_at (a heartbeat or a result, within about 25 s), and its results are refused meanwhile
(`not_assigned`: the agent row is gone). DELETE -> 4401 over a live socket is in agents.integration.ts.

## Not decided (params.ts)

Severity of the offline incident (interim warning), whether it follows a bound policy (interim: admins' copy), `secrets.deliver`
(off: the contract marks it not decided, the agent refuses it, so agent checks with secrets end `secret_missing` as no_data), maximum
age of a buffered result (24 h).
