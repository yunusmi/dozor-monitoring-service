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
- Delivery (`policy.ts` `mayReceive`): the company of the event must be the subscription's; an event of an environment needs that
  environment; an event without environment (`env_id: null`) goes to unlimited members, and to limited members only for
  company-wide objects (`schedule.changed`), following core `objectView` (an object in no environment is hidden from them).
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
- `publishCommitted(event)`: for a feed of facts committed elsewhere (the worker).
- `accessChanged(hook, orgId, userId | null)` and `sessionEnded(hook, userId)`: take the same commit hook as `publish` and go out
  only after the COMMIT (a rolled back removal does not close anything).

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

The bus (`bus.ts`) is in-process: events produced in this API process reach the connections of this process. The relay (`relay.ts`,
T-172) brings in what other processes publish:

1. The worker writes check results, incidents and escalations with an **outbox row in the same transaction** (event JSON, org_id).
2. The outbox relay of the worker publishes committed rows to the RabbitMQ topic exchange **`dozor.realtime`** (durable), persistent
   messages. Routing keys: `event.<org_id>`, `access.<org_id>`, `session`. **No worker publisher exists yet** (T-035 publishes only
   on `dozor.run*`): the names, routing keys and the body below are defined here, for the worker task that writes the publisher.
3. Every API instance runs a `RealtimeRelay`: an exclusive, auto-delete, server-named queue bound to `#`, consumed with manual ack
   (prefetch 200), each message passed to the in-process bus. The relay starts with the application (in the background, it never
   blocks the start), reconnects with backoff (250 ms .. 30 s, jittered) and declares everything again on every connection, and
   `app.close()` stops it (consumer cancelled, connection closed). It runs only when `AMQP_URL` is set (or `defineWsModule(options,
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
5. API-side `publish` stays on the in-process bus for now: a connection on instance B does not yet see a change committed on instance A
   through the API (only worker facts are relayed). Sending API facts through the exchange as well (`REALTIME_BUS` is the one place to
   swap) needs the exchange to carry them without echo to their own instance; not done. Delivery stays at-most-once: clients refetch
   on every reconnect.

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
