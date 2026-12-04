# API foundation (T-025, T-151)

NestJS on Express. `src/main.ts` starts the process with `DATABASE_URL` and `ENCRYPTION_KEY` (optional `PORT`, default 3000, and `HOST`,
default 0.0.0.0). A remote database is reached with TLS (certificate verified), 127.0.0.1/localhost/::1 without.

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

     @Route(servicesCreate, { action: 'services.manage' })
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

2. Every handler is `@Route(descriptor, { action })`. The action is one of core/config (`ACTIONS`); the role it gives must equal `minRole`
   of the descriptor, otherwise the API does not start. `action: null` exactly for `minRole: 'user'` and for descriptors without a role.
3. The handler returns the primary response (checked and stripped by its schema), `new Reply(status, body, contentType)` for another
   response of the descriptor (sent with exactly that status, also when replayed for an Idempotency-Key), a string for text, a Buffer
   for binary, `undefined` for 204.
4. A route that creates a company (`minRole: 'user'`): `@Route(orgsCreate, { action: null, newOrg: true })`. The whole request runs in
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
| `DATABASE`, `KEYRING`, `LOGGER`, `CLOCK`, `LIMITERS`, `AUTHENTICATORS` | injection tokens, all from the global foundation module: inject them in any module without importing anything |
| `ApiDatabase`, `ApiModels`, `Clock`, `Logger`, `RequestLimiters`, `RateLimiter` | types of what those tokens give |
| `Authenticator`, `AuthRequest`, `Principal`, `readCookie`, `addressKey` | own authenticators, gateways (cookie of an upgrade, address key of the rate limit) |
| `ApiModuleDefinition`, `PublicScopes`, `ORG_HEADER` | module definition, public routes, Q-46 header |

Import from `app/index.ts` only, not from the files behind it.

## What every request gets, in this order

| Step | Where |
|---|---|
| address rate limit (before anything is read) | `bootstrap.ts`, `rate-limit.ts` |
| authentication by the `auth` list of the descriptor; caller rate limit; `insufficient_scope` for tokens | `auth.ts` |
| body: byte limit, scan of depth, keys and numeric strings before `JSON.parse` (Q-38) | `json-body.ts` |
| params, query, body by the zod schemas of the descriptor (`ContractPipe`) | `input.ts` |
| company: `{org}` (id or slug), the company of a token/agent/path secret, else the `X-Dozor-Org` header (Q-46 open) | `pipeline.ts` |
| ONE transaction: `db.tenant` (app.org_id), `db.user` for `minRole: 'user'`, `db.tenant` of a fresh id with app.user_id for `newOrg`, none for public routes (request-owned `ctx.scopes`) | `pipeline.ts`, `public-scopes.ts` |
| member read in it (share lock for a change), role from the action, company-wide action refused to a limited member | `access.ts` |
| `fieldRoles`: an own key of the sent body (also null) needs its role; tokens never | `access.ts` |
| `Idempotency-Key`: row inserted first, replay of the stored answer, conflict for another request; `{org}` is hashed as the resolved id | `idempotency.ts`, `pipeline.ts` |
| handler; an audited endpoint must have called `ctx.audit.record` (else 500 and rollback) | `pipeline.ts`, `audit.ts` |
| answer checked by the contract, stored for the key, COMMIT (also of `ctx.scopes`) | `pipeline.ts`, `public-scopes.ts` |
| `ctx.afterCommit` callbacks (only after that COMMIT), then the answer as a web `Response` with its own status | `pipeline.ts`, `context.ts` |
| every answer: `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin` | `bootstrap.ts` |
| any error: `{error:{code,message,field?}}`; a server fault is logged, error and request redacted separately | `errors.ts`, `error-filter.ts`, `logger.ts` |

Limited members: the central check asks core `can` with the member's real environment scope and refuses company-wide actions (a
limited owner is a corrupt record and gets nothing). Whether a limited member may see or change a given service, check
or incident is the handler's (`objectView`, `canChange` of core/config with the stored object read in the same transaction).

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
  A handler never injects `DATABASE` to open scopes of its own.
- After the change: `ctx.afterCommit(() => ...)` for effects outside the database that must follow a COMMITTED change (a realtime
  event: `this.realtime.publish(ctx, ctx.tenant!, event)` of the ws module, a cache drop). The callbacks run once, in order, after the
  scope of the request committed (tenant, account, new company, or the writing scope of `ctx.scopes`) and before the answer is sent.
  A rollback drops them: an error, a 4xx, an answer off the contract, a missing audit entry, and on a public route also a writing scope
  that failed while the handler caught its error. A callback that throws or rejects is logged (`request.after_commit_failed`, redacted)
  and changes nothing of the answer; a promise is not awaited, so keep callbacks short. A replayed Idempotency-Key answer runs no
  handler and no callback. Inside `scope.savepoint(...)`, register only after the savepoint resolved: a savepoint rolled back by itself
  leaves the request committing, and callbacks registered in it would still run. Never write to the database in a callback.
- API tokens: the guard authenticates a token with the rights of its creator as read at that moment, in a scope of its own. A handler
  that CHANGES data for an `api_token` principal reads the token and its creator again in the request transaction with a share lock,
  `loadTokenAccess(ctx.tenant!, ctx.principal, 'share')` of the tokens module, and decides with those rights (until the pipeline
  does it, T-144).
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
  `idempotency.ts`), rate limit values, trust of a proxy address.
- The address rate limit keys IPv6 by /64 and evicts the oldest window when its table is full (it never refuses an unknown key).
