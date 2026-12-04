# Realtime: WebSocket gateway `/ws` (T-056)

A Nest gateway on the ws adapter (`@nestjs/platform-ws`) on the HTTP server of the API, path `/ws`. It pushes the events of
`@dozor/contracts/ws` (`WsServerEvent`, every type of API.md) to the panel and the apps; they invalidate their queries.

## Protocol (what `apps/web/src/app/api/socket.ts` speaks)

| Step | Client | Server |
|---|---|---|
| handshake | `GET /ws` upgrade; cookie session (web) or `Authorization: Bearer` (mobile) | upgrade accepted; the credential is checked right after it (below) |
| auth | nothing to send | no valid person: close **4401**; cookie from an origin other than the panel's: close **1008** |
| subscribe | `{type:'subscribe', org_id, env_ids}` (max 100 envs) | no answer; not a member or no such company: close **4403**; then events |
| unsubscribe | `{type:'unsubscribe', org_id}` | events of that company stop |
| events | parses with `parseServerEvent`, drops other org/env | one `WsServerEvent` JSON per text frame, nothing else |
| heartbeat | none (browsers answer pings by themselves) | protocol ping every 30 s; no pong by the next ping: terminated |
| reconnect | backoff with jitter, refetches everything on every open (`onResync`) | no resume, no replay, no cursor: every open is a new subscription |

Close codes (`protocol.ts` `CLOSE`): 1001 shutdown, 1008 bad message / message rate / foreign origin, 1009 frame too big (ws),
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
- The session and every subscription are checked again every ~2 minutes (jittered) and at once after `realtime.accessChanged(org, user)`.
  Lost session: 4401. Lost membership: 4403. A narrowed scope applies without a close.

## Limits

Frame 16 KiB (ws closes with 1009 before parsing) · 20 messages per minute · 4 messages waiting for an access check · 10 companies
per connection · 20 connections per person · 10 000 per process · the address limit of the foundation counts each upgrade, the caller
limit each signed-in connection · backpressure: a client with more than 256 KiB queued is closed with 1013 (it reconnects and refetches
instead of reading a stream with holes) and terminated after 5 s if it never drains. Values: `DEFAULT_OPTIONS` in `protocol.ts`.

Logs: event names and error descriptions through the redacting logger only. No person, company, cookie, token or event content.

## Publishing (for modules)

```ts
import { REALTIME, type Realtime } from '../ws/module.ts';
constructor(@Inject(REALTIME) private readonly realtime: Realtime) {}
```

- `publish(hook, scope, event)`: validates the event against the contract and checks `event.org_id === scope.orgId` **inside** the
  transaction (a broken or foreign event throws, the change rolls back), and sends it only after `hook` reports the COMMIT.
- `withCommit(work)`: a `hook` for code that owns its scope: `realtime.withCommit((stage) => db.tenant(org, async (scope) => { ...;
  realtime.publish(stage, scope, event); }))`. `db.tenant` resolves only after COMMIT; a rejection drops the events.
- HTTP handlers: the request scope belongs to the foundation pipeline, which has no commit hook yet (Foundation, below).
- `publishCommitted(event)`: for a feed of facts committed elsewhere (the worker). `accessChanged(orgId, userId | null)`: after a
  commit that removed a member, changed a scope or ended a session.

The module is global: other modules inject `REALTIME` without importing it.

## Feeding from the worker (T-035) and several API instances

Today the bus (`bus.ts`) is in-process: events produced in this API process reach the connections of this process. Plan:

1. The worker writes check results, incidents and escalations with an **outbox row in the same transaction** (event JSON, org_id).
2. The outbox relay publishes committed rows to a RabbitMQ topic exchange `dozor.realtime`, routing key `<org_id>`, persistent
   messages; the payload is the `WsServerEvent` (or the `access` message of `BusMessage`).
3. Every API instance binds an exclusive auto-delete queue to the exchange (`#`, or per subscribed company later) and calls
   `bus.publish(message)` for each one after validating it with `WsServerEvent` (a broken message is dropped and counted).
4. API-side `publish` goes through the same exchange (the `REALTIME_BUS` provider in `module.ts` is the one place to swap), so a
   connection on instance B sees a change committed on instance A. Delivery stays at-most-once: clients refetch on every reconnect.

## Foundation (requests to T-025, not done here: `apps/api/src/app/**` is not owned by T-056)

1. **Required**: `createApi` (bootstrap.ts) must install the adapter before `app.init()`:
   `installRealtimeAdapter(app)` from this module, i.e. `app.useWebSocketAdapter(new WsAdapter(app))`. Without it Nest falls back to
   socket.io, which is not a dependency, and the API does not start once this module is discovered. The tests do it themselves.
2. `RequestContext.afterCommit(callback)`: run after the COMMIT of the request scope (also of `ctx.scopes`), dropped on rollback.
   With it a handler publishes with `this.realtime.publish(ctx, ctx.tenant!, event)`.
3. Export `AUTHENTICATORS` from the global foundation module (today this module reads it with `ModuleRef.get(..., { strict: false })`),
   and export `LIMITERS`, `RequestLimiters`, `addressKey`, `readCookie` from `app/index.ts` (imported from the files now).
4. T-030: the session cookie must be sent on `GET /ws` (Path=/ or a path covering /ws, not only /api/v1; SameSite=Lax works for a
   same-site page), or every browser connection ends with 4401.
5. `modules.test.ts` asserts that `src/modules` does not exist; that test and `allowNoModules` in `main.ts` go once any module lands.

## Open questions

- Do members limited to some environments see on-call schedules (`schedule.changed` with `env_id: null`)? Assumed yes.
- Which origins may use the cookie session on `/ws`: same host as the request (default) or a configured list (proxy/CDN setups)?
- Close codes 4401/4403/4408 are not in the contracts or API.md yet (the web client assumes 4401/4403, Q-46).
