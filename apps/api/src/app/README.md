# API foundation (T-025, T-151, T-147, T-144)

NestJS on Express. `src/main.ts` starts the process with `DATABASE_URL` and `ENCRYPTION_KEY` (optional `PORT`, default 3000, and `HOST`,
default 0.0.0.0). A remote database is reached with TLS (certificate verified), 127.0.0.1/localhost/::1 without.

## Configuration (`config.ts`, `apps/api/.env.example`)

Required: `DATABASE_URL`, `ENCRYPTION_KEY`. Everything else is optional; a wrong value stops the start with a `ConfigError` that
names the variable and the problem, never the value. Modules read some variables of their own (their README).

| Variable | Default | What |
|---|---|---|
| `HOST`, `PORT` | `0.0.0.0`, `3000` | where the API listens |
| `DATABASE_CA_FILE` | none | PEM file of the authority of a REMOTE database with a private CA (refused for a local one); still verified |
| `TRUSTED_PROXIES` | none | proxies whose `X-Forwarded-For` gives the client address: addresses, CIDR blocks of at least /8 (IPv4) or /32 (IPv6), or `loopback`, `linklocal`, `uniquelocal` (wide: all of RFC 1918); at most 64 entries |
| `RATE_LIMIT_ADDRESS_PER_MINUTE` | 1200 | requests per minute of one address (IPv6 by /64), before anything is read; 1..1000000 |
| `RATE_LIMIT_CALLER_PER_MINUTE` | 600 | requests per minute of one caller (person, API token, agent) after authentication; 1..1000000 |
| `CALLER_MAX_IN_FLIGHT` | 16 | requests of one caller running at once (an anonymous one by its address); 1..1000 |
| `MACHINE_MAX_IN_FLIGHT` | 32 | requests of one agent or heartbeat URL running at once; 1..1000 |
| `DATABASE_OPERATOR_URL` | none | the operator database (role `dozor_operator`, T-197) of the operator API under `/api/admin/v1/` (T-198; "Operator routes" below); pool of 2, same TLS rule and `DATABASE_CA_FILE` as `DATABASE_URL`; probed at the start (a wrong URL stops it). None: the operator routes answer 503 `unavailable` to an operator credential, everything else works |
| `AMQP_URL` | none | RabbitMQ of the relays between API processes (realtime events, agent commands) and of agent results to the worker; the rule of the worker: `amqp://` only on this machine, `amqps://` for a remote host. None: one API process (refused with `NODE_ENV=production` by the agents module). Modules (the ws relay, the agents command relay and results handoff) take it from the `AMQP_URL` token, never from the environment |

The limit values are Q-72 (open) parameters. **Every limit is per process**: the address and caller windows, the in-flight caps and the
heavy-read gates of the audit module live in the memory of ONE process. With N API processes behind a balancer a client gets up to N
times each of them; size the values (and `poolMax` of all processes together against the database) for that, or run one API process
per database until the limits are shared.

### Deployment behind a proxy

Behind a proxy or balancer the socket address of every request is the proxy's: without `TRUSTED_PROXIES` all clients share ONE address
bucket and one anonymous in-flight slot set. List the proxies in `TRUSTED_PROXIES` (the exact addresses, not a wide name if avoidable);
then `X-Forwarded-For` is read, only from those addresses (Express `trust proxy` with that list, never `true`), for HTTP and for
WebSocket upgrades alike (`modules/ws/address.ts`). Without it the process logs a warning once when it apparently runs behind a proxy:
at the start when `HOST` is an address of this machine only (`api.proxy_untrusted`; `config.ts`, `proxyHint`), else on the first
request that carries `X-Forwarded-For` or `Forwarded` (`api.forwarded_header_untrusted`; `rate-limit.ts`, `ForwardedHeaderWarning`, in
the address-limit middleware of `bootstrap.ts`). The header is never logged and never used as an address.

### Idempotency-Key and the keyring (T-173)

The request hash of a key row is an HMAC-SHA256 under the keyring label `dozor/v1/mac/idempotency` (`@dozor/crypto/hmac`), so a stored
hash of a body with a secret value cannot be searched with a list of candidates. A stored hash matches when it is the MAC under ANY key
of `ENCRYPTION_KEY` (a rotation keeps the rows of the day valid) or the bare SHA-256 that rows written before T-173 hold. Rows expire
24 h after their insert (`IDEMPOTENCY_TTL_MS`, the only TTL; expired rows are deleted before a compare), so 24 h after the last process
of the old release stopped, only MACs are left and the legacy compare can be removed. During the rolling deploy an OLD process compares
its SHA-256 with a MAC row written by a new one: a retry of the same request that reaches it answers 409 `idempotency_conflict` (a
client retrying with a new key, or after the deploy, is not affected).

## How to add a module (T-030 ... T-090)

1. Create `src/modules/<name>/module.ts` (the directory is your `owns`). It is found by its directory; no other file changes.
   Entries whose name starts with a dot (`.gitkeep`, `.DS_Store`, `.cache/`) are ignored; any other entry must be such a directory
   with a `module.ts` that exports `apiModule` named like the directory, else the API does not start. A missing `src/modules` fails
   the start too (there is no "zero modules are fine" switch). `modules.test.ts` discovers the real tree and checks its routes:

   ```ts
   import { Controller, Inject, Module } from '@nestjs/common';
   import { servicesCreate } from '@dozor/contracts/services';
   import { CLOCK, Ctx, Route, auditSnapshot, type Clock, type RequestContext } from '../../app/index.ts';

   @Controller() // no prefix: the descriptor has the full path
   class ServicesController {
     constructor(@Inject(CLOCK) private readonly clock: Clock) {} // explicit tokens, no emitDecoratorMetadata

     @Route(servicesCreate) // the action (services.manage) comes from the descriptor
     async create(@Ctx() ctx: RequestContext<typeof servicesCreate>) {
       const { models, transaction, orgId } = ctx.tenant!; // the transaction of the request, app.org_id is set
       const row = await models.Service.create({ orgId, name: ctx.body.name, type: ctx.body.type }, { transaction });
       await ctx.audit.record({ objectType: 'service', objectId: row.id, after: auditSnapshot(row, ['id', 'name', 'type']) });
       return { /* the response of the contract */ };
     }
   }

   @Module({ controllers: [ServicesController] })
   class ServicesModule {}

   export const apiModule = { name: 'services', module: ServicesModule };
   ```

2. Every handler is `@Route(descriptor)`. The descriptor of @dozor/contracts names its action of core/config (`endpoint.action`,
   T-144); the role it gives must equal `minRole` of the descriptor, otherwise the API does not start. The action is null exactly for
   `minRole: 'user'` and for descriptors without a role. A route may still name it (`@Route(descriptor, { action })`, modules written
   before T-144), but only the same action: another one fails the start. Only a descriptor made outside @dozor/contracts without an
   action (a test) takes it from the route.
3. The handler returns the primary response (checked and stripped by its schema), `new Reply(status, body, contentType)` for another
   response of the descriptor (sent with exactly that status, also when replayed for an Idempotency-Key), a string for text, a Buffer
   for binary, `undefined` for 204.
4. A route that creates a company (`minRole: 'user'`): `@Route(orgsCreate, { newOrg: true })`. The whole request runs in
   ONE tenant scope of a fresh id (`ctx.tenant.orgId`, uuidv7) with app.user_id set; the handler creates the `orgs` row with exactly that
   id and the owner membership, then `ctx.audit.record(...)` (audit_log of the new company). The key goes to account_idempotency_keys.
5. Errors: `throw new ApiError(code, message, { field })`; never put a value of the request or a secret into the message.
6. WebSocket gateways: `createApi` installs the ws adapter (`WsAdapter` of `@nestjs/platform-ws`) before `app.init()`, so a
   `@WebSocketGateway({ path })` provider of a module runs on the HTTP server of the API (never socket.io, which is not a dependency).
   Upgrades do not pass the Express middleware: a gateway applies the address limit itself (`addressKey`, `LIMITERS`) and
   authenticates with `AUTHENTICATORS` (and `readCookie` for the session cookie).

## What a module imports from `app/index.ts`

| Export | What |
|---|---|
| `Route`, `Ctx`, `Reply`, `RequestContext`, `Member` | handlers |
| `ApiError`, `FoundationError` | errors |
| `auditSnapshot`, `buildDiff`, `AuditEntry`, `AuditRecorder` | audit |
| `decodeCursor`, `encodeCursor`, `keysetQuery`, `toPage` (+ types) | lists |
| `findMemberByEmail`, `checkAuthRoles`, `checkMember`, `enforceFieldRoles`, `roleOfAction` | members and roles |
| `viewScope`, `tokenViewScope`, `isObjectScoped` | viewing routes of callers limited to some environments (see "Limited members") |
| `DATABASE`, `KEYRING`, `LOGGER`, `CLOCK`, `LIMITERS`, `IN_FLIGHT`, `PROBE_SLOTS`, `AUTHENTICATORS`, `AMQP_URL` | injection tokens (`AMQP_URL`: the checked broker URL or null), all from the global foundation module: inject them in any module without importing anything |
| `ApiDatabase`, `ApiModels`, `Clock`, `Logger`, `RequestLimiters`, `RateLimiter`, `InFlightLimits`, `InFlightLimiter` | types of what those tokens give |
| `anonymousInFlightKey` | the in-flight key of an anonymous address, the one the gate uses: a module that caps a path outside the pipeline takes a slot of `IN_FLIGHT` under it, never a cap of its own (T-281) |
| `Authenticator`, `AuthRequest`, `Principal`, `readCookie`, `addressKey` | own authenticators, gateways (cookie of an upgrade, address key of the rate limit) |
| `ApiModuleDefinition`, `PublicScopes`, `ORG_HEADER` | module definition, public routes, Q-46 header |

Import from `app/index.ts` only, not from the files behind it.

## What every request gets, in this order

| Step | Where |
|---|---|
| address rate limit (before anything is read) | `bootstrap.ts`, `rate-limit.ts` |
| authentication by the `auth` list of the descriptor (`AuthGuard`, a Nest guard); caller rate limit; `insufficient_scope` for tokens | `auth.ts` |
| in-flight cap (429 before the body is read): one slot of `IN_FLIGHT` per caller, an anonymous one by its address; the same pair for every route and module of the process, released when the pipeline ends (success, error, a client that went away). Nest runs guards before interceptors, so the guard has authenticated the caller (and counted its rate limit) before the gate can refuse it: the slot is keyed by the caller, a wrong credential is 401, never 429 | `bootstrap.ts` (`InFlightGate`, an interceptor around the pipeline), `rate-limit.ts` |
| body: byte limit, scan of depth, keys and numeric strings before `JSON.parse` (Q-38) | `json-body.ts` |
| a route whose descriptor has no body reads at most 64 bytes (413 above, also chunked); a heartbeat URL drops a non-JSON one (`curl -d`) | `body-policy.ts` |
| params, query, body by the zod schemas of the descriptor (`ContractPipe`) | `input.ts` |
| company: `{org}` (id or slug), the company of a token/agent/path secret, else the `X-Dozor-Org` header (Q-46 open) | `pipeline.ts` |
| ONE transaction: `db.tenant` (app.org_id), `db.user` for `minRole: 'user'`, `db.tenant` of a fresh id with app.user_id for `newOrg`, none for public routes (request-owned `ctx.scopes`) | `pipeline.ts`, `public-scopes.ts` |
| an API token read again in it (`Authenticator.reread`, share lock for a change), its scopes and environments checked again | `pipeline.ts`, `auth.ts` |
| member read in it (share lock for a change), role from the action of the descriptor, company-wide action refused to a limited member, the environments of the company read for a limited member on a viewing route | `access.ts`, `pipeline.ts` |
| `fieldRoles`: an own key of the sent body (also null) needs its role; tokens never | `access.ts` |
| `Idempotency-Key`: row inserted first, replay of the stored answer, conflict for another request; `{org}` is hashed as the resolved id; the hash is a keyed MAC (see "Idempotency-Key and the keyring") | `idempotency.ts`, `pipeline.ts` |
| handler; an audited endpoint must have called `ctx.audit.record`, a viewing route of a limited caller `viewScope` / `tokenViewScope` (else 500 and rollback) | `pipeline.ts`, `audit.ts`, `access.ts` |
| answer checked by the contract, stored for the key, COMMIT (also of `ctx.scopes`) | `pipeline.ts`, `public-scopes.ts` |
| `ctx.afterCommit` callbacks (only after that COMMIT), then the answer as a web `Response` with its own status | `pipeline.ts`, `context.ts` |
| every answer: `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin` | `bootstrap.ts` |
| any error: `{error:{code,message,field?}}`; a server fault is logged, error and request redacted separately. `ApiErrorFilter` (the global filter) passes everything to `ErrorFilter`; before routing (an error of Express itself) a 4xx status counts as the client's, after it only an `ApiError` or a Nest exception does, a bare status is a 500 | `bootstrap.ts` (`ApiErrorFilter`), `errors.ts`, `error-filter.ts`, `logger.ts` |

## Operator routes (T-198; Q-24, Q-98)

The descriptors of `@dozor/contracts/admin` (`audience: 'operator'`, paths under `/api/admin/v1/`) are a request target of their own;
`route.ts` (`checkAudience`) refuses at the start an operator route outside that prefix, with an auth way of a company, a role, an
action, an Idempotency-Key or route options, or not audited, and a route of a company under `/api/admin/`.

| Step | Where |
|---|---|
| guard: on an operator route only `Authorization: Bearer dz_op_<43 base64url>` counts, looked up by its SHA-256 in `operators` through the operator database (`lookup`). Nothing else (a cookie, an app or API token, an agent, nobody) gets 404 `not_found`, the same answer as a path that does not exist, and no authenticator of a company is asked; a malformed, unknown or disabled operator credential is 401; without `DATABASE_OPERATOR_URL` an operator credential is 503 | `auth.ts`, `operator.ts` |
| guard, every other route: a header that names an operator credential (`dz_op_` at the start, any scheme, any case) is 404 before any authenticator sees it | `auth.ts`, `operator.ts` |
| ONE transaction `operator(operatorId)` (app.operator_id) on the operator database; the operator read again in it (disabled meanwhile: 401, nothing commits) | `pipeline.ts`, `operator.ts` |
| handler with `@OperatorCtx()` (`OperatorContext`: `operator` scope, `audit`, `now`, params, query, body); it must call `ctx.audit.record` (operator_audit_log, reads too), else 500 and rollback | `context.ts`, `operator-audit.ts`, `pipeline.ts` |
| answer checked by the contract, COMMIT | `pipeline.ts` |

The operator database is given to the guard and the pipeline only (provided by the root module, not the global one): a module cannot
inject it, and the API never changes `operators` (the credential and `disabled_at` are changed by the audited command of
`scripts/operator/README.md` only).

## Limited members

A member (or an API token) limited to some environments (`envScope` a list) gets a route by the reach of its action in core/config:

| Reach | Actions | Limited caller |
|---|---|---|
| `company` | `view`, `*.manage` of company objects, settings, members, secrets, audit | refused centrally (`env_scope_denied`) |
| `environments` | changes of services, checks, incidents, deploys, rules | passes; the handler decides per object with `canChange` / `tokenCanChange` |
| `shown` | `policies.view`, `schedules.view`, `status_page.view`, `slo.view`, `maintenance.view` | passes while one of its environments exists |
| `objects` | `services.view`, `checks.view`, `incidents.view` (T-147) | passes while one of its environments exists; sees only what lies in them |
| `self` | `org.leave` (Q-39 16), `me.settings` (personal notification rules, T-332) | passes with any valid scope (also empty or gone); the handler touches only the caller's own rows |

- The central check asks core `can` with the member's real scope (a limited owner is a corrupt record and gets nothing). For a
  `shown` or `objects` route of a limited member the pipeline reads the existing environments of the company in the transaction of
  the request and passes them to `checkMember`: a member none of whose environments exists is refused before the handler runs.
- An `objects` action is only for viewer-level reading routes (GET, not audited, no Idempotency-Key); the start refuses it elsewhere.
- The handler of a `shown` or `objects` route reads the environments of the company (`models.Environment`, in `ctx.tenant`) and asks
  `viewScope(ctx.member, ctx.action, companyEnvIds)` for a member or `tokenViewScope(ctx.principal, ctx.action, companyEnvIds)` for an
  API token. Both answer null for a caller of every environment (no filter), else the caller's environments that still exist (never
  empty: `env_scope_denied`). A list filters its rows by that list (a service by its `service_envs`, a check and an incident by their
  environment); a single object goes through `objectView` / `tokenObjectView` of core with the same `companyEnvIds` and is
  `not_found` when it is not visible, never `forbidden`.
- The pipeline enforces the call: when the caller is limited and the handler of such a route did not ask `viewScope` /
  `tokenViewScope` for `ctx.member` / `ctx.principal` (pass them as they are, not a copy), the answer is a 500 and the transaction rolls
  back, like a missing audit entry. Ask it on a single object page too.
- Whether a limited member may change a given service, check or incident is the handler's (`canChange` of core/config with the stored
  object read in the same transaction).

## Rules for handlers

- Use `ctx.tenant` / `ctx.account` and always pass `transaction`. Never open another scope for the same company inside a handler.
- Audit with plain snapshots: `auditSnapshot(row, ['id', 'name'])` or your own object. A model instance or `toJSON` of one is refused;
  keys that look secret (`*_hash`, `*_enc`, `*_mac`, token, password, secret, value...) are dropped; the diff is cut to JsonPayload bounds
  and 64 KiB before the insert.
- Lists: `const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit)`, then `where: page.where(filters)` (filters and the
  page condition under `Op.and`; never spread the page into your filters, an `Op.or` would be lost), `order: page.order`,
  `limit: page.limit`, and `toPage(...)`: newest first by `(at, id)` in milliseconds.
- E-mail from inside a company: `findMemberByEmail(ctx.tenant, email)` only. `db.lookup('email')` is for sign-in.
- Public routes (no scope of their own) use `ctx.scopes` (null on every other route): `lookup(kind, value, fn)` reads at once;
  `user(userId, fn)` or `tenant(orgId, { userId }, fn)` (one per request) stays open and COMMITs only after the answer passed the
  contract and the audit count, so a 500 never leaves a change behind. Audit there with `ctx.audit.recordIn(scope, entry)`.
  A handler never injects `DATABASE` to open scopes of its own. The one exception (T-434, auth-deferred-mail only): verify-email resend
  and password forgot of `modules/auth` (both `audited: false`) answer before reading anything and then, after the answer, open one
  account scope of their own in which the code or reset link and its audit entry commit together (`auth/deferred.ts`, auth README
  "Mail abuse"). No other handler may copy it.
- After the change: `ctx.afterCommit(() => ...)` for effects outside the database that must follow a COMMITTED change (a realtime
  event: `this.realtime.publish(ctx, ctx.tenant!, event)` of the ws module, a cache drop). The callbacks run once, in order, after the
  scope of the request committed (tenant, account, new company, or the writing scope of `ctx.scopes`) and before the answer is sent.
  A rollback drops them: an error, a 4xx, an answer off the contract, a missing audit entry, and on a public route also a writing scope
  that failed while the handler caught its error. A callback that throws or rejects is logged (`request.after_commit_failed`, redacted)
  and changes nothing of the answer; a promise is not awaited, so keep callbacks short. A replayed Idempotency-Key answer runs no
  handler and no callback. Inside `scope.savepoint(...)`, register only after the savepoint resolved: a savepoint rolled back by itself
  leaves the request committing; `ctx.tenant.savepoint` and `ctx.account.savepoint` drop the callbacks registered while a savepoint
  ran when it rolls back. Any thenable a callback returns counts as a promise. Never write to the database in a callback (the same
  auth-deferred-mail exception as above: its write starts from the `finish` of the answer, in a scope and transaction of its own).
- API tokens: the guard authenticates a token with the rights of its creator as read at that moment, in a scope of its own. When the
  `api_token` authenticator implements `reread(tenant, principal, lock)`, the pipeline reads the token again in the transaction of the
  request (`share` for a change, `none` for reading), repeats the scope check and the refusal of company-wide actions to a limited
  token on what it read, and gives that principal to the handler as `ctx.principal`. The tokens module implements it
  (T-165): the pipeline re-reads token principals via `Authenticator.reread`, so `ctx.principal` of a handler is already the fresh one.
- Authenticators: a module may export a provider implementing `Authenticator` (`kind`: session, bearer, api_token, agent, path_token,
  action_token) and list its token in `apiModule.authenticators`. One per kind. Until one exists, every endpoint of that kind answers 401.
  The global foundation module imports exactly the modules that list authenticators, to provide `AUTHENTICATORS` to every module; so
  an authenticator must not itself inject `AUTHENTICATORS` (a cycle).

## Tests

- `pnpm --filter @dozor/api test`: unit and HTTP tests (Nest with a database stand-in).
- `pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`: the real database of a slot
  (`DOZOR_IT_DATABASES`, default `dozor_t251,dozor_t252`; the first one is undone and migrated again). It collects
  `test/**/*.integration.ts` and `src/modules/**/*.integration.ts`: a module puts its database tests in its own directory, no config
  of its own.

## Bundle (T-143)

`pnpm --filter @dozor/api build` runs `build/bundle.mjs`: esbuild cannot read `src/modules` at run time, so the build lists the module
directories itself and replaces `modules.ts` with a generated static list (`discoverModules` of the bundle ignores its directory;
`main.ts` gets a placeholder `import.meta.dirname`). The generated list must stay in step with `discoverModules`: same exports
(`discoverModules`, `ModuleDiscoveryError`, `MODULE_FILE`), same rules (dot entries skipped, directories only, `module.ts` required,
`apiModule` named like its directory). A change of those rules in `modules.ts` changes `build/bundle.mjs` in the same task. One
difference stays: a source tree without `src/modules` refuses to start, a bundle built from such a tree starts with zero modules.

## Known gaps

- Open questions used as parameters: Q-46 (company on paths without `{org}`: header `X-Dozor-Org`), Q-54 (PLACEHOLDER: a repeated key
  whose answer is not stored gets 409 `idempotency_in_progress` with the neutral message of a running request, `notRepeatable` in
  `idempotency.ts`), Q-72 (rate limit values, all per process: see "Configuration").
- The address rate limit keys IPv6 by /64 and evicts the oldest window when its table is full (it never refuses an unknown key).

## Network probes outside the transaction (T-202, `probe-steps.ts`)

A handler that must wait on the network (a DNS or file look-up, a test run of a check) never does it in the transaction of its
request. It returns `detached({ caps, probe, settle })` instead of an answer:

1. Step 1 is the request as usual: authorisation, the stamp of the attempt on its row, the audit entry. Last in it the pipeline takes a
   slot of `caps` (`ProbeSlots`, per kind: per process, per company, per caller); a refusal is 429 with Retry-After and rolls the
   step back. Then COMMIT and the `afterCommit` callbacks. A handler may ask `PROBE_SLOTS.check(...)` first, before work a rollback
   does not undo (an in-memory cooldown).
2. Step 2: `probe(signal)` with no transaction and no connection. After `caps.timeoutMs` the signal aborts and the probe settles as
   `{ kind: 'timed_out' }`; its slot stays taken until it really ends (at most `abandonMs`, 5 s, later).
3. Step 3: `settle.kind: 'transaction'` runs `settle.run(end, { tenant, audit, now })` in a NEW short transaction of the same company:
   compare-and-set on the stamp of step 1 (a deleted row, or one stamped again, gets nothing), the audit entry of the outcome, the
   answer. The Idempotency-Key of the request is completed there. `settle.kind: 'none'` (nothing to write, not for idempotent routes)
   answers without a transaction.

A probe that throws (or a step 3 that fails, also with 403/404/409) fails the request after step 1 committed: the audit entry of the
attempt stays, no outcome is written, and the unfinished Idempotency-Key is deleted in a short transaction (`IdempotentCall.abandon`),
as a rollback deletes it for any failed request, so a repeat with the same key runs again. Step 3 begins by reading the rights of the
caller again (`#recheck`: a removed member 404, a demoted one or a narrowed or revoked token refused). A probe must end within its own
time-out and honour the abort signal. Only routes with a company scope may detach.
