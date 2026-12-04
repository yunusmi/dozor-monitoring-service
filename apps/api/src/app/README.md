# API foundation (T-025)

NestJS on Express. `src/main.ts` starts the process with `DATABASE_URL` and `ENCRYPTION_KEY` (optional `PORT`, default 3000, and `HOST`,
default 0.0.0.0). A remote database is reached with TLS (certificate verified), 127.0.0.1/localhost/::1 without.

## How to add a module (T-030 ... T-090)

1. Create `src/modules/<name>/module.ts` (the directory is your `owns`). It is found by its directory; no other file changes:

   ```ts
   import { Controller, Inject, Module } from '@nestjs/common';
   import { servicesCreate } from '@dozor/contracts/services';
   import { Ctx, DATABASE, Route, auditSnapshot, type ApiDatabase, type RequestContext } from '../../app/index.ts';

   @Controller() // no prefix: the descriptor has the full path
   class ServicesController {
     constructor(@Inject(DATABASE) private readonly db: ApiDatabase) {} // explicit tokens, no emitDecoratorMetadata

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
   response of the descriptor, a string for text, a Buffer for binary, `undefined` for 204.
4. Errors: `throw new ApiError(code, message, { field })`; never put a value of the request or a secret into the message.

## What every request gets, in this order

| Step | Where |
|---|---|
| address rate limit (before anything is read) | `bootstrap.ts`, `rate-limit.ts` |
| authentication by the `auth` list of the descriptor; caller rate limit; `insufficient_scope` for tokens | `auth.ts` |
| body: byte limit, scan of depth, keys and numeric strings before `JSON.parse` (Q-38) | `json-body.ts` |
| params, query, body by the zod schemas of the descriptor (`ContractPipe`) | `input.ts` |
| company: `{org}` (id or slug), the company of a token/agent/path secret, else the `X-Dozor-Org` header (Q-46 open) | `pipeline.ts` |
| ONE transaction: `db.tenant` (app.org_id), `db.user` for `minRole: 'user'`, none for public routes | `pipeline.ts` |
| member read in it (share lock for a change), role from the action, company-wide action refused to a limited member | `access.ts` |
| `fieldRoles`: an own key of the sent body (also null) needs its role; tokens never | `access.ts` |
| `Idempotency-Key`: row inserted first, replay of the stored answer, conflict for another request | `idempotency.ts` |
| handler; an audited endpoint must have called `ctx.audit.record` (else 500 and rollback) | `pipeline.ts`, `audit.ts` |
| answer checked by the contract, stored for the key, COMMIT, sent | `pipeline.ts` |
| any error: `{error:{code,message,field?}}`; a server fault is logged, error and request redacted separately | `errors.ts`, `error-filter.ts`, `logger.ts` |

Limited members: the central check only refuses company-wide actions. Whether a limited member may see or change a given service, check
or incident is the handler's (`objectView`, `canChange` of core/config with the stored object read in the same transaction).

## Rules for handlers

- Use `ctx.tenant` / `ctx.account` and always pass `transaction`. Never open another scope for the same company inside a handler.
- Audit with plain snapshots: `auditSnapshot(row, ['id', 'name'])` or your own object. A model instance or `toJSON` of one is refused;
  keys that look secret (`*_hash`, `*_enc`, `*_mac`, token, password, secret, value...) are dropped; the diff is cut to JsonPayload bounds
  and 64 KiB before the insert.
- Lists: `keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit)` and `toPage(...)`: newest first by `(at, id)` in milliseconds.
- E-mail from inside a company: `findMemberByEmail(ctx.tenant, email)` only. `db.lookup('email')` is for sign-in.
- Public routes (no scope of their own) open scopes on `ctx.database` and audit with `ctx.audit.recordIn(scope, entry)`.
- Authenticators: a module may export a provider implementing `Authenticator` (`kind`: session, bearer, api_token, agent, path_token,
  action_token) and list its token in `apiModule.authenticators`. One per kind. Until one exists, every endpoint of that kind answers 401.

## Tests

- `pnpm --filter @dozor/api test`: unit and HTTP tests (Nest with a database stand-in).
- `pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts`: the real database of a slot
  (`DOZOR_IT_DATABASES`, default `dozor_t251,dozor_t252`; the first one is undone and migrated again).

## Known gaps

- The esbuild bundle (`pnpm build`) has no source directory, so it cannot discover modules and refuses to start; the build needs a step
  that lists `src/modules/*/module.ts` (follow-up, `apps/api/package.json` is not owned by T-025).
- Open questions used as parameters: Q-46 (company on paths without `{org}`: header `X-Dozor-Org`), Q-54 (a repeated key whose answer
  is not stored: `idempotency_conflict`), rate limit values, trust of a proxy address.
