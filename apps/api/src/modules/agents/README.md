# Agents (T3) and the agent gateway `/agent` (T-070)

| File | What |
|---|---|
| `agents.controller.ts` | `GET/POST /api/v1/agents`, `DELETE /api/v1/agents/{id}`: the token `dz_agent_...` is answered once, only its SHA-256 is stored; audited; a removed agent's live connection is closed after the COMMIT (4401) |
| `install.ts` | install commands (Docker, Helm, file) after infra/agent/README.md, never with the token; registry and download URL are placeholders until decided (`DOZOR_AGENT_IMAGE`, `DOZOR_AGENT_DOWNLOAD`) |
| `gateway.ts` | the Nest gateway on the ws adapter: token checked before the upgrade (401), address and caller limits (429), `maxPayload` 512 KiB (1009), no compression, `autoPong: false`; the adapter's JSON.parse of frames is shut off for agent clients |
| `session.ts` | one connection: messages in order, the pong only after everything before the ping was stored (acknowledgement = storage), 1011 on a failed write (no pong, the agent resends), 1008 on a refused message, 1013 when flooded, silence 60 s drops it |
| `bounded-json.ts`, `protocol.ts` | the only reader of agent frames: bounded parser (no digits-only or long keys as properties, strings < 16,384, nodes/depth/keys/items bounded), then the strict contract `AgentToServer` |
| `results.ts` | `payload.outcome` / `payload.judges_target` / `payload.at` -> outcome and time; round = the check's grid point (same grid as the cloud scheduler) |
| `store.ts` | every statement, in ONE tenant scope per call, always naming the agent: authentication (hash lookup + constant-time compare), config.sync (only this agent's checks and secret names), result writing |
| `incidents.ts` | "agent unavailable": core `decideAgentOffline` / `decideAgentOnline`, company-row lock for the number, admins' policy copy, outbox `notify`, no_data results |
| `registry.ts` | live connections of this process (one per agent) and the offline timers |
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
reads again below 4 MiB; beyond the hard limits, or beyond 25,000 frames or 64 MiB a minute, the connection closes with 1013. The
numbers follow the largest real agent: 500 results / 4 MiB in flight, 5000 checks, two environments each at 30 s. Strings kept from a
frame are copied (bounded-json.ts `detached`), so a waiting message does not pin its whole frame. Dropped results are logged as counts
once a minute.

## Removing an agent

`DELETE` closes the agent's socket at once only when it is connected to the same API process. On another process the connection
ends at its next write of last_seen_at (a heartbeat or a result, within about 25 s), and its results are refused meanwhile
(`not_assigned`: the agent row is gone). The integration test of DELETE -> 4401 over a live socket is in T-218.

## Not decided (params.ts)

Severity of the offline incident (interim warning), whether it follows a bound policy (interim: admins' copy), `secrets.deliver`
(off: the contract marks it not decided, the agent refuses it, so agent checks with secrets end `secret_missing` as no_data), maximum
age of a buffered result (24 h).
