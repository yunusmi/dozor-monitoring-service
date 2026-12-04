# API foundation (T-025)

NestJS on Express. `src/main.ts` starts the process with `DATABASE_URL` and `ENCRYPTION_KEY` (optional `PORT`, default 3000, and `HOST`,
default 0.0.0.0). A remote database is reached with TLS (certificate verified), 127.0.0.1/localhost/::1 without.

## How to add a module (T-030 ... T-090)

1. Create `src/modules/<name>/module.ts` (the directory is your `owns`). It is found by its directory; no other file changes.
   Entries whose name starts with a dot (`.gitkeep`, `.DS_Store`, `.cache/`) are ignored; any other entry must be such a directory
   with a `module.ts` that exports `apiModule` named like the directory, else the API does not start. A missing `src/modules` fails
   the start too, unless the caller says zero modules are fine (`allowNoModules`; `main.ts` does, while no module exists yet):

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
| answer checked by the contract, stored for the key, COMMIT (also of `ctx.scopes`), sent as a web `Response` with its own status | `pipeline.ts` |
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
- Authenticators: a module may export a provider implementing `Authenticator` (`kind`: session, bearer, api_token, agent, path_token,
  action_token) and list its token in `apiModule.authenticators`. One per kind. Until one exists, every endpoint of that kind answers 401.

## Tests

- `pnpm --filter @dozor/api test`: unit and HTTP tests (Nest with a database stand-in).
- `pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`: the real database of a slot
  (`DOZOR_IT_DATABASES`, default `dozor_t251,dozor_t252`; the first one is undone and migrated again).

## Known gaps

- The esbuild bundle (`pnpm build`) has no source directory, so it cannot discover modules and refuses to start; the build needs a step
  that lists `src/modules/*/module.ts` (follow-up, `apps/api/package.json` is not owned by T-025).
- Open questions used as parameters: Q-46 (company on paths without `{org}`: header `X-Dozor-Org`), Q-54 (PLACEHOLDER: a repeated key
  whose answer is not stored gets 409 `idempotency_in_progress` with the neutral message of a running request, `notRepeatable` in
  `idempotency.ts`), rate limit values, trust of a proxy address.
- The address rate limit keys IPv6 by /64 and evicts the oldest window when its table is full (it never refuses an unknown key).
