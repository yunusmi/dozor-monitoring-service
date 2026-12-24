# Realtime: WebSocket gateway `/ws` (T-056)

A Nest gateway on the ws adapter (`@nestjs/platform-ws`) on the HTTP server of the API, path `/ws`. It pushes the events of
`@dozor/contracts/ws` (`WsServerEvent`, every type of API.md) to the panel and the apps; they invalidate their queries.

## Protocol (what `apps/web/src/app/api/socket.ts` speaks)

| Step | Client | Server |
|---|---|---|
| handshake | `GET /ws` upgrade; cookie session (web) or `Authorization: Bearer` (mobile) | upgrade accepted; the credential is checked right after it (below). Only headers are read: a `?token=` in the URL is ignored |
| auth | nothing to send | no valid person: close **4401**. The way is chosen from the headers: `Authorization: Bearer` means the bearer authenticator only (a stale cookie cannot hide it); otherwise the cookie session, and only when the Origin is allowed. A cookie from another origin is never looked at and gets the same 4401 as no credential (no signed-in oracle) |
| subscribe | `{type:'subscribe', org_id, env_ids}` (max 100 envs) | no answer; not a member or no such company: close **4403**; then events |
| unsubscribe | `{type:'unsubscribe', org_id}` | events of that company stop |
| events | parses with `parseServerEvent`, drops other org/env | one `WsServerEvent` JSON per text frame, nothing else |
| heartbeat | none (browsers answer pings by themselves) | protocol ping every 30 s; no pong by the next ping: terminated |
| reconnect | backoff with jitter, refetches everything on every open (`onResync`) | no resume, no replay, no cursor: every open is a new subscription |

Close codes (`protocol.ts` `CLOSE`): 1001 shutdown, 1008 bad message / message rate, 1009 frame too big (ws),
1011 the access check failed (database), 1013 too many connections / slow reader / address or caller limit, 4401 not signed in or
the session ended, 4403 no membership (also a company that does not exist, or a membership removed while connected),
4408 no subscription within 30 s. The client stops and re-probes the session on 1008/4401/4403 and reconnects on the rest.

## Isolation

- Only people subscribe (session or bearer authenticator, principal `user`). API tokens, agents, action tokens: 4401.
- `subscribe` reads the membership and the environments in a **tenant scope of the named company** (RLS), like every request.
  No membership: 4403. The subscription gets `env_ids ∩ member scope ∩ environments of the company`; an asked environment outside it
  is dropped silently (an old list in a tab), it is never subscribed.
- A company that requires a second factor (T-382, `org_settings.mfa_required`) gives no subscription (4403) to a member without
  TOTP, owners included (the shipped policy of `auth/company-mfa.ts`, the same as the HTTP check, which answers 403 `mfa_required`).
  The second factor is the caller's, read by the session authenticator with the session (`Caller.secondFactor`; every recheck
  authenticates again): the check takes no second connection. The orgs module asks for a company-wide recheck when the requirement
  is switched on, which closes open subscriptions of such members.
- Delivery (`policy.ts` `mayReceive`): the company of the event must be the subscription's; an event of an environment needs that
  environment; an event without environment (`env_id: null`) goes to unlimited members, and to limited members only for
  company-wide objects (`schedule.changed`), following core `objectView` (an object in no environment is hidden from them).
- **The paged person (T-478, the rule of T-471 `incidents/access.ts` `sightOf`, DECISIONS 2026-12-24).** A member limited to some
  environments who was paged about an incident (a row of `incident_pages`, due as `ALERTED_ACCESS_PARAMS` says: `rung`, its `at`
  has come) gets the `incident.*` events of that incident from a live environment outside their scope (`pagedCandidate`). Another
  limited member, other incidents and other event types stay out; unlimited members are unchanged (they get what they subscribed
  to); an environment of the scope the client did not ask for is not opened by a page. `paged.ts`: the hub hands such an event once,
  with its candidate connections, to `PagedDelivery`; events are batched (one statement per company per batch:
  `incident_id = ANY AND user_id = ANY`, index `incident_pages_incident_idx`; one batch in flight per process, at most 10 000 waiting,
  more dropped and logged as `ws.paged_queue_full {count}`), and each connection checks its current subscription again before
  sending. A page found is remembered by the subscription until its next recheck (at most 1 000 incidents); a negative answer is
  asked again on the next event. A failed read is logged (`ws.paged_lookup_failed`) and delivers nothing (fail closed). Events of
  one company keep their order per connection; those that went through a page arrive after the direct ones of the same dispatch.
  The fan-out of the notifier sends no ws event when it records a page: the first live event the person gets is the next event of
  the incident (they were paged on their phone already). The web client (`apps/web/src/app/api/socket.ts`) still drops events of
  environments it did not subscribe to: it must let incident events of other environments through for this to show (follow-up).
- Cookie origin (`originAllowed`): by default the Origin must be exactly `https://<Host header>`, scheme included (`http://` only on a
  loopback host for local stands and tests).
- The session and every subscription are checked again every ~2 minutes (jittered), and after a commit that calls:
  - `realtime.sessionEnded(hook, userId)`: every connection of the person at once, subscribed or not, also one still signing in
    (hub index by person). Lost session: 4401.
  - `realtime.accessChanged(hook, orgId, userId)`: the connections of that person at once; `userId: null` (company-wide): the
    company's connections, each after a random delay of 0..10 s. Lost membership: 4403. A narrowed scope applies without a close.
- A subscribe whose membership read overlaps an access change of the same company is checked again at once (an access generation
  per company in the hub is compared before and after the read), so a change that raced the read is not missed.

## Limits

Frame 16 KiB (ws closes with 1009 before parsing) · 20 messages per minute · 4 messages waiting for an access check · 10 companies
per connection · 20 connections per person · 10 000 per process · the address limit of the foundation counts each upgrade, the caller
limit each signed-in connection · at most 8 access checks (authentication, membership reads) in flight per process, the rest wait
in order, so a company-wide recheck cannot drain the database pool (size `maxChecksInFlight` at a quarter of `poolMax` of the app
database or less; each check holds one connection for a few milliseconds) · at most 2 000 checks waiting: one more closes its
connection with 1013, and waiters of closed connections are dropped, never run · the 30 s subscribe timer stops when a `subscribe`
arrives, so waiting for a check never ends in 4408 · access generations are kept per company for one recheck interval (at most
10 000), and at most one spread recheck is pending per connection · backpressure: a client with more than 256 KiB queued is closed with 1013 (it reconnects and refetches
instead of reading a stream with holes) and terminated after 5 s if it never drains. Values: `DEFAULT_OPTIONS` in `protocol.ts`.

Logs: event names and error descriptions through the redacting logger only. No person, company, cookie, token or event content.
Warnings without fields: `ws.cookie_origin_refused` (a cookie from a disallowed origin was ignored: attacks or a misconfigured
origin), `ws.checks_queue_full`, `ws.slow_reader` (byte count only).

## Publishing (for modules)

```ts
import { REALTIME, type Realtime } from '../ws/module.ts';
constructor(@Inject(REALTIME) private readonly realtime: Realtime) {}
```

- `publish(hook, scope, event)`: validates the event against the contract and checks `event.org_id === scope.orgId` **inside** the
  transaction (a broken or foreign event throws, the change rolls back), and sends it only after `hook` reports the COMMIT.
- `withCommit(work)`: a `hook` for code that owns its scope: `realtime.withCommit((stage) => db.tenant(org, async (scope) => { ...;
  realtime.publish(stage, scope, event); }))`. `db.tenant` resolves only after COMMIT; a rejection drops the events.
- HTTP handlers: the RequestContext is the hook (`ctx.afterCommit` of the foundation runs after the COMMIT of the request scope,
  never after a rollback): `this.realtime.publish(ctx, ctx.tenant!, event)`.
- `publishCommitted(event)`: for a fact already committed that this process learnt alone; it is sent to the other instances too. A
  feed that every instance consumes by itself must not use it (each instance would send it on): the relay writes to the in-process bus.
- `accessChanged(hook, orgId, userId | null)` and `sessionEnded(hook, userId)`: take the same commit hook as `publish` and go out
  only after the COMMIT (a rolled back removal does not close anything).
- With `AMQP_URL` set, all four reach the connections of every API instance (below, "several API instances"); without it, of this one.

**For T-030 (auth) and the members module**: logout, session revoke, "sign out everywhere", password reset and refresh-token revoke
call `sessionEnded(ctx, userId)`; removing a member or changing its role or environment scope calls `accessChanged(ctx, orgId, userId)`;
deleting an environment or a company calls `accessChanged(ctx, orgId, null)`. Without these calls an open socket keeps receiving
events for up to ~2.5 minutes (the periodic recheck).

The module is global: other modules inject `REALTIME` without importing it.

**Order and loss.** After-commit callbacks of different requests may run in another order than their COMMITs, and an event is lost
when a COMMIT went through but its reply never reached the API (the request fails, nothing is published). Events are therefore
invalidation hints, not a log: each carries `at`, the client refetches what it shows on every (re)connect (`onResync`) and after
each event batch, so a late or missing event costs staleness until the next event of the object or the next reconnect. No consumer may
treat the stream as complete or ordered (open question below: a per-object version).

## Feeding from the worker (T-035, T-172) and several API instances

The in-process bus (`bus.ts`) brings events produced in this API process to the connections of this process. The relay (`relay.ts`,
T-172) brings in what other processes publish, and (T-188, point 5) sends out what this process commits:

1. The worker writes check results, incidents and escalations with an **outbox row in the same transaction** (event JSON, org_id).
2. The outbox relay of the worker publishes committed rows to the RabbitMQ topic exchange **`dozor.realtime`** (durable).
   Routing keys: `event.<org_id>`, `access.<org_id>`, `session`. **The worker publisher** (T-287,
   `apps/worker/src/notifier/realtime/relay.ts`, README beside it) publishes outbox rows of kind `realtime` as `event.<org_id>`
   only, **non-persistent with `expiration` 60 s** (a panel event older than a minute is worth nothing; rows older than that are
   dropped unsent), with publisher confirms; the names, routing keys and the body below are its contract.
3. Every API instance runs a `RealtimeRelay`: an exclusive, auto-delete, server-named queue bound to `#`, consumed with manual ack
   (prefetch 200), each message passed to the in-process bus. The relay starts with the application (in the background, it never
   blocks the start), reconnects with backoff (250 ms .. 30 s, jittered) and declares everything again on every connection, and
   `app.close()` stops it (consumer cancelled, connection closed) in `onApplicationShutdown`, i.e. after the HTTP server closed, so a
   change committed by a request that drains during the shutdown still goes out. It runs only when `AMQP_URL` is set (or `defineWsModule(options,
   { url })` is given); without it the API is one process and the bus stays in-process.
4. Body (JSON, at most 16 KiB, snake_case like the contracts, strict: an unknown field anywhere drops the message):
   - `{"kind":"event","event":<WsServerEvent>}`
   - `{"kind":"access","org_id":"<uuid>","user_id":"<uuid>|null"}`
   - `{"kind":"session","user_id":"<uuid>"}`

   The routing key must agree with the body (`event.<org_id>` / `access.<org_id>` with the body's company, `session` exactly), else
   the message is dropped as `routing_mismatch`. **The worker must send lower-case ids inside `data` too**: only the ids of the
   envelope (`org_id`, `env_id`) are lower-cased by the relay.

   Events are validated by the contract and every id of the envelope is lower-cased, exactly as `publishCommitted` does; access and
   session ids are lower-cased too. A message that fails (too large, not JSON, wrong shape, unknown field) is acked and dropped, and
   counted per code and logged as `ws.relay_message_dropped {name, code, count}` at most once per code per minute (`too_large`, `not_json`, `invalid`, `unknown_field`, `routing_mismatch`): never its content. The connect has a 10 s socket timeout, the heartbeat (15 s) goes in the URL query, and `stop` waits at most 2 s for a connect in flight (a late connection closes itself).
5. **What the API commits goes to the other instances too (T-188).** `publish`, `publishCommitted`, `accessChanged` and `sessionEnded`
   write to the cluster bus (`ClusterBus`, provider `REALTIME_CLUSTER_BUS`): the message is delivered to the connections of this
   process at once (in-process bus `REALTIME_BUS`) and sent by the relay (`RealtimeRelay.send`) to `dozor.realtime` in the same body
   and routing keys as above, with the AMQP header **`x-dozor-origin: <instance id>`** (a random UUID per process). Every queue gets
   every message, including the sender's own; the sender acks its own copy unread (**echo suppression**: only an exact string equal
   to its id; anything else is parsed and checked like a worker message), so each instance delivers a message once. What the relay
   receives enters only the in-process bus and is never sent on. The header is no credential: a forged one can only make an instance
   skip a message (its connections fall back to the recheck), never deliver or grant anything.
   - **Nothing from the broker widens access.** An `access`/`session` message only makes the connections named in it check again
     against the database (`recheck`, as the periodic one does); an event goes only to subscriptions the delivery rules allow. A
     message from the broker never subscribes, never adds an environment and never names who may see what.
   - **Outage.** `send` never throws and never blocks the request. Without a broker connection the messages wait in memory, oldest
     first, at most `MAX_PENDING` (1 000) and at most `PENDING_MAX_AGE_MS` (120 s, one recheck interval); more or older ones are
     dropped. At most `MAX_UNCONFIRMED` (1 000) are published and not yet confirmed; the rest wait. A refused (nacked) message, or one
     unconfirmed when its channel closed, is not sent again. A publish that throws amqplib's `IllegalOperationError` (closed channel)
     puts the message back at the head of the queue and closes the connection (the reconnect sends it); any other throw drops that
     message as `internal` and goes on, so one bad message cannot hold the queue. A confirmation that arrives inside a publish call
     that then throws is ignored (the message is requeued or dropped, never also counted as nacked). Counted per code and logged as
     `ws.relay_publish_dropped {name, code, count}` at most once per code per minute (`too_large`, `overflow`, `expired`, `nacked`,
     `internal`, `closed`: sent after `stop`); `stop` logs `ws.relay_pending_discarded {count}`. The API keeps serving its own
     connections throughout; the other instances fall back to their periodic recheck (~2 minutes) for what was lost.
   - **Reconnect gap.** A queue lives only while its instance is connected: a message sent while another instance is reconnecting is
     lost for that instance. So after every connect that ends a gap (a lost connection, or failed attempts before it, also at start;
     not a first connect that succeeded at once) the relay calls `hub.recheckAll()`: every connection of this instance checks its
     session and subscriptions again, spread over `broadcastSpreadMs` (0..10 s) like a company-wide change, and every access
     generation changes, so a subscription read in flight is checked again too. A revoke sent during the gap takes effect seconds
     after the broker is back, not at the periodic recheck. Delivery stays at-most-once: clients refetch on every reconnect.
   - Order: messages of one instance keep their order on the broker; between instances there is no order (events are hints, above).
   - Tests: `cluster.test.ts` (two applications over the in-memory broker of `testing.ts`) and `cluster.integration.ts` (two
     applications over the RabbitMQ vhost and the database of the slot, `test/vitest.integration.config.ts`).

Addresses: an upgrade does not pass Express, so the gateway applies the address limit itself with the rule of HTTP (`address.ts`): the
socket address, and only behind `TRUSTED_PROXIES` (the `trust proxy` of the app) the nearest address of `X-Forwarded-For` that is not
a trusted proxy, then `addressKey`. The gateway does not log addresses.

## Requests to other tasks

- T-030: the session cookie must be sent on `GET /ws` (Path=/ or a path covering /ws, not only /api/v1; SameSite=Lax works for a
  same-site page), or every browser connection ends with 4401. The foundation (T-151) installs the ws adapter in `createApi` and
  provides `ctx.afterCommit` and AUTHENTICATORS/LIMITERS; nothing else is needed from it.

## Open questions

- A per-object version (or a sequence) in the events, so that a client can drop an event older than the data it already has. Not in
  the contract today; events are hints and clients refetch, see "Order and loss".
- Do members limited to some environments see on-call schedules (`schedule.changed` with `env_id: null`)? Assumed yes.
- Which origins may use the cookie session on `/ws`: same host as the request (default) or a configured list (proxy/CDN setups)?
  Owner question Q-75; `allowedOrigins` already takes a list, it is not wired to configuration yet.

## Follow-ups

- Configurable allowed origins (Q-75, above).
- A cap of open sockets per client address. The client address behind proxies exists now (`address.ts`); the address limit still
  counts upgrades per window, not open sockets.
- Close codes 4401/4403/4408 are not in the contracts or API.md yet (the web client assumes 4401/4403, Q-46).
