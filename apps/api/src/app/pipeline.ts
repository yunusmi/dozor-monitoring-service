// The way of every request after the guard, in this order:
//   1. body read with its limits (a route without a body: a few bytes, body-policy.ts), then params, query and body validated by the contract (ContractPipe);
//   2. the company of the request: `{org}` of the path, the company of the token, agent or path secret, or the X-Dozor-Org header;
//   3. ONE transaction with app.org_id (db.tenant), or app.user_id for `minRole: 'user'` (db.user), or a tenant scope of a fresh
//      company id with app.user_id (`newOrg` routes), or none for public routes (they get request-owned scopes, public-scopes.ts);
//   4. in it: an API token is read again (`Authenticator.reread`) and its scopes checked again, the member is read (share lock for a
//      change), a signed-in person is refused a company that requires a second factor they have not switched on (T-382), the role is
//      checked against the action of the descriptor (core; with the environments of the company for a limited member on a viewing
//      route), fieldRoles, Idempotency-Key;
//   5. the handler; an audited endpoint must have recorded audit_log; a viewing route of a limited caller must have asked viewScope or
//      tokenViewScope; the answer is checked against the contract and stored for the key;
//   6. COMMIT, then the callbacks of `ctx.afterCommit`, then the answer is sent. Any error rolls everything back, also the audit entry
//      and the key, and drops the callbacks.
// A handler that returns `detached(...)` (probe-steps.ts, T-202) takes a slot of its probe caps last in step 5 (a refusal rolls back);
// after the COMMIT and the callbacks its probe runs with no transaction, then a second short transaction of the same company settles
// it: the rights of the caller are read again first (#recheck), then the answer is checked against the contract and the
// Idempotency-Key completed there; its own `afterCommit` callbacks (SettleStep) run after that COMMIT. A route without a company scope cannot.
// The answer leaves as a web `Response`: Nest sends its status and headers as they are (they win over @HttpCode), so a `Reply` with
// another status of the descriptor, and the replay of a stored answer, keep their own status.
import type { IncomingMessage } from 'node:http';
import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor } from '@nestjs/common';
import { type Action, actionReach } from '@dozor/core/config';
import type { Keyring } from '@dozor/crypto/keyring';
import { type Endpoint, isUuidShaped, OrgRef, type ResponseSpec } from '@dozor/contracts/common';
import { type Scope, type TenantScope, type UserScope, uuidv7 } from '@dozor/database/client';
import { loadMember, type RowLock } from '@dozor/database/models/core';
import { from, lastValueFrom, type Observable } from 'rxjs';
import { checkMember, enforceFieldRoles, needsCompanyEnvs, wasViewScoped } from './access.ts';
import { type AuditActor, AuditRecorder } from './audit.ts';
import { type Authenticator, authRequestOf, type Caller, checkTokenScope, type Principal } from './auth.ts';
import { CommitCallbacks, type Member, type OperatorContext, Reply, type RequestContext } from './context.ts';
import { summaryOf } from './error-filter.ts';
import { ApiError, FoundationError } from './errors.ts';
import { IdempotentCall, type IdempotencyOwner, notRepeatable, readIdempotencyKey, type RequestHash, requestHash, type StoredAnswer } from './idempotency.ts';
import { ContractPipe, parseQuery, type RawInput, type ValidInput } from './input.ts';
import { readJsonBody, readNoBody } from './json-body.ts';
import type { Logger } from './logger.ts';
import { assertOperatorActive, type OperatorApiDatabase, type OperatorApiScope } from './operator.ts';
import { OperatorAuditRecorder } from './operator-audit.ts';
import { Detached, type Finish, type FirstStep, type Hold, probeInSteps, type ProbeSlots, settleCommitted } from './probe-steps.ts';
import { PublicScopes } from './public-scopes.ts';
import { type RequestState, stateOf } from './request-state.ts';
import type { RouteDefinition } from './route.ts';
import { type ApiDatabase, type ApiModels, AUTHENTICATORS, CLOCK, type Clock, DATABASE, KEYRING, LOGGER, OPERATOR_DATABASE, PROBE_SLOTS } from './tokens.ts';
// The one module file the foundation reads (T-382): it imports only types from app/, so there is no cycle through app/index.ts.
import { type CompanyMfaPolicy, companySecondFactorMissing, SHIPPED_COMPANY_MFA, secondFactorOf } from '../modules/auth/company-mfa.ts';

/**
 * Q-46 (open): how a request on a path without `{org}` names its company. Until it is answered the client sends the id or the slug of
 * the company in this header; a path with `{org}` ignores it. Changing the answer changes `companyOf` only.
 */
export const ORG_HEADER = 'x-dozor-org';

interface Outcome {
  readonly status: number;
  readonly contentType: string;
  /** What is sent: JSON text, text, bytes, or nothing (204). */
  readonly payload: string | Buffer | undefined;
  /** The validated JSON answer, stored for an Idempotency-Key. */
  readonly json: unknown;
}

type Target =
  | { readonly kind: 'tenant'; readonly orgId: string; readonly orgRef: string | undefined }
  | { readonly kind: 'account'; readonly userId: string }
  | { readonly kind: 'new_org'; readonly orgId: string; readonly userId: string }
  | { readonly kind: 'none' };

function actorOf(principal: Principal): AuditActor {
  switch (principal.kind) {
    case 'user':
      return { type: 'user', id: principal.userId, source: principal.source };
    case 'action_token':
      // The person, from the channel of the token (push or telegram, T-152).
      return { type: 'user', id: principal.userId, source: principal.source };
    case 'token':
      return { type: 'token', id: principal.tokenId, source: 'api' };
    default:
      return { type: 'system', id: null, source: 'api' };
  }
}

type TokenPrincipal = Extract<Principal, { readonly kind: 'token' }>;

/** Who holds a probe slot (probe-steps.ts): the person (in any company), else the token, agent or path secret. */
export function callerOf(principal: Principal): string {
  switch (principal.kind) {
    case 'user':
    case 'action_token':
      return `user:${principal.userId}`;
    case 'token':
      return `token:${principal.tokenId}`;
    case 'agent':
      return `agent:${principal.agentId}`;
    case 'path_token':
      return `path:${principal.objectId}`;
    default:
      return 'anonymous';
  }
}

/** What step 3 of a detached probe needs from step 1. */
interface Carry {
  readonly orgId: string;
  readonly person: string | null;
  readonly principal: Principal;
  readonly now: Date;
  readonly key: string | undefined;
  readonly hash: RequestHash | null;
}

type Step1 = FirstStep<Carry, Outcome>;

/** The person acting in a company, whose membership decides: a signed-in user or the person of an action token. */
function personOf(principal: Principal): string | null {
  return principal.kind === 'user' || principal.kind === 'action_token' ? principal.userId : null;
}

/**
 * T-382: the policy of the company-required second factor (auth/company-mfa.ts). Its two parameters are open product points with no
 * default there; this is the shipped choice (INTERIM): owners included, sessions that exist when the requirement is switched on are
 * refused from their next request (no grace).
 */
const COMPANY_MFA: CompanyMfaPolicy = SHIPPED_COMPANY_MFA;

/**
 * T-382: a signed-in person (session cookie or app access token) is refused a company that requires a second factor they have not
 * switched on: 403 `mfa_required` (the session stays valid). Runs right after the member is read, before the role check. The requirement
 * is read in the transaction of the request; the second factor is the one the session authenticator read with the session
 * (`principal.secondFactor`): no second connection is taken while the tenant one is held, and the tenant scope keeps no app.user_id.
 *   - Account routes (`minRole: 'user'`: /me, /me/mfa/*, /me/orgs, sessions) and public ones (sign-in, sign-out) have no tenant scope
 *     and are never checked: a refused person can always switch TOTP on, and sign out.
 *   - Every company route is checked, leaving the company too (no exemption; a person who will not set it up can be removed).
 *   - Not bound (open owner questions, Q-132): action tokens of push and Telegram, API tokens, agents and path secrets.
 */
async function checkCompanySecondFactor(tenant: TenantScope<ApiModels>, principal: Principal, member: Member | null): Promise<void> {
  if (member === null || principal.kind !== 'user') return;
  if (await companySecondFactorMissing(tenant, member, COMPANY_MFA, secondFactorOf(principal))) {
    throw new ApiError('mfa_required', 'this company requires a second factor: switch it on in your profile first', { status: 403 });
  }
}

const notFound = (): ApiError => new ApiError('not_found', 'no such company');

function readOrgRef(value: unknown): string {
  const parsed = OrgRef.safeParse(value);
  if (!parsed.success) throw new ApiError('validation_failed', 'not a company id or slug', { field: `header.${ORG_HEADER}` });
  return parsed.data;
}

/** Rows of the rights of the caller are read with a share lock for a change, so they cannot be taken while it runs. */
const lockOf = (endpoint: Endpoint): RowLock => (endpoint.method === 'GET' ? 'none' : 'share');

/**
 * The existing environments of the company of the scope that are not archived, in its transaction. An archived environment grants
 * nothing (Q-65, T-177): it is left out in SQL, so a member whose scope names only archived environments is refused like one whose
 * environments are all gone, never widened.
 */
export async function companyEnvIdsOf(tenant: Pick<TenantScope<ApiModels>, 'models' | 'transaction'>): Promise<readonly string[]> {
  const rows = await tenant.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: tenant.transaction });
  return rows.map((row) => row.id);
}

/**
 * The caller a `shown` or `objects` route must filter for, by `viewScope` (a limited member) or `tokenViewScope` (a limited token);
 * null when nothing needs filtering. The pipeline refuses the answer when the handler did not ask (`wasViewScoped`).
 */
function limitedViewer(action: Action | null, member: Member | null, principal: Principal): object | null {
  if (action === null) return null;
  const reach = actionReach(action);
  if (reach !== 'shown' && reach !== 'objects') return null;
  if (member !== null) return member.envScope === null ? null : member;
  if (principal.kind === 'token') return principal.envScope === null ? null : principal;
  return null;
}

/**
 * The scope as the handler sees it: a savepoint that rolls back also drops the `afterCommit` callbacks registered while it ran, so a
 * handler that catches the failure of a savepoint and commits the rest never announces what was undone.
 */
function withCommitSavepoints<S extends Scope<ApiModels>>(scope: S, commits: CommitCallbacks): S {
  return {
    ...scope,
    savepoint: async <T>(fn: () => Promise<T>): Promise<T> => {
      const mark = commits.mark();
      try {
        return await scope.savepoint(fn);
      } catch (error) {
        commits.trim(mark);
        throw error;
      }
    },
  };
}

/** The answer of the handler against the descriptor: one of its responses, the JSON checked (and stripped) by the contract schema. */
export function toOutcome(endpoint: Endpoint, value: unknown): Outcome {
  const [primary] = endpoint.responses;
  if (primary === undefined) throw new FoundationError(`${endpoint.id} has no response`);
  let spec: ResponseSpec = primary;
  let body = value;
  if (value instanceof Reply) {
    const found = endpoint.responses.find((r) => r.status === value.status && r.contentType === value.contentType);
    if (found === undefined) throw new FoundationError(`${endpoint.id} has no response ${value.status} ${value.contentType}`);
    spec = found;
    body = value.body;
  }
  if (spec.status === 204 || spec.schema === null) {
    if (body !== undefined) throw new FoundationError(`${endpoint.id} answers ${spec.status} without a body`);
    return { status: spec.status, contentType: spec.contentType, payload: undefined, json: undefined };
  }
  if (spec.contentType === 'application/json') {
    const parsed = spec.schema.safeParse(body);
    if (!parsed.success) throw new FoundationError(`the answer of ${endpoint.id} does not match its contract`);
    return { status: spec.status, contentType: 'application/json; charset=utf-8', payload: JSON.stringify(parsed.data), json: parsed.data };
  }
  if (spec.binary) {
    if (!Buffer.isBuffer(body)) throw new FoundationError(`${endpoint.id} answers bytes`);
    return { status: spec.status, contentType: spec.contentType, payload: body, json: undefined };
  }
  if (typeof body !== 'string') throw new FoundationError(`${endpoint.id} answers text`);
  return { status: spec.status, contentType: `${spec.contentType}; charset=utf-8`, payload: body, json: undefined };
}

function replayOf(stored: StoredAnswer): Outcome {
  // Q-54 (open), placeholder: an answer that was not stored is not repeated (idempotency.ts, `notRepeatable`).
  if (!stored.stored) throw notRepeatable();
  const payload = stored.body === undefined ? undefined : JSON.stringify(stored.body);
  return { status: stored.status, contentType: 'application/json; charset=utf-8', payload, json: stored.body };
}

/** The input as hashed for the key: `{org}` of the path is the resolved company id, so the slug and the id are the same request. */
function hashedInput(input: ValidInput, tenant: TenantScope<ApiModels> | null): ValidInput {
  const params = input.params as Readonly<Record<string, unknown>>;
  if (tenant === null || params['org'] === undefined) return input;
  return { ...input, params: { ...params, org: tenant.orgId } };
}

/** The answer as a web Response: its status and headers are sent as they are. */
function toResponse(outcome: Outcome, personal: boolean): Response {
  const headers = new Headers();
  if (personal) headers.set('cache-control', 'no-store');
  if (outcome.payload === undefined) return new Response(null, { status: outcome.status, headers });
  headers.set('content-type', outcome.contentType);
  headers.set('content-length', String(Buffer.byteLength(outcome.payload)));
  const body = typeof outcome.payload === 'string' ? outcome.payload : new Uint8Array(outcome.payload);
  return new Response(body, { status: outcome.status, headers });
}

@Injectable()
export class RequestPipeline implements NestInterceptor {
  /** The authenticator of API tokens, which may read a token again in the transaction of the request (`reread`). */
  readonly #tokens: Authenticator | undefined;

  constructor(
    @Inject(DATABASE) private readonly database: ApiDatabase,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(AUTHENTICATORS) authenticators: readonly Authenticator[],
    @Inject(PROBE_SLOTS) private readonly probes: ProbeSlots,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(OPERATOR_DATABASE) private readonly operators: OperatorApiDatabase | null,
  ) {
    this.#tokens = authenticators.find((authenticator) => authenticator.kind === 'api_token');
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return from(this.#run(context, next));
  }

  async #run(context: ExecutionContext, next: CallHandler): Promise<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<IncomingMessage & { params?: Record<string, string>; url?: string }>();
    const state = stateOf(request);
    const { route, principal } = state;
    if (route === undefined || principal === undefined) throw new FoundationError('the guard did not run');
    if (route.audience === 'operator') return this.#operatorRequest(request, state, route, principal, next);
    // A route of a company never runs for an operator (the guard answers it not_found); a principal of the operator here is a defect.
    if (principal.kind === 'operator') throw new FoundationError('an operator on a route of a company');
    const now = this.clock();

    const raw: RawInput = {
      params: authRequestOf(request).params,
      query: parseQuery(request.url),
      // A route without a body reads a few bytes at most (T-211); the others JSON up to 1 MiB.
      body: route.body.kind === 'none' ? await readNoBody(request, route.body) : await readJsonBody(request, route.body.limits),
    };
    const input = new ContractPipe(route.endpoint).transform(raw);
    const key = route.endpoint.idempotent ? readIdempotencyKey(request.headers['idempotency-key']) : undefined;
    const target = await this.#target(route, principal, input, request.headers[ORG_HEADER]);
    const commits = new CommitCallbacks();
    const person = route.accountRows ? personOf(principal) : null;

    const first = async (hold: Hold): Promise<Step1> => {
      const run = (scope: TenantScope<ApiModels> | UserScope<ApiModels> | null, scopes: PublicScopes | null = null): Promise<Step1> =>
        this.#inScope({
          route,
          principal,
          now,
          raw,
          input,
          key,
          scope,
          scopes,
          next,
          requestId: state.requestId,
          commits,
          person,
          hold,
          setContext: (c) => (state.context = c),
        });
      let begun: Step1;
      try {
        begun = await this.#commit(target, person, run);
      } catch (error) {
        commits.discard();
        throw error;
      }
      // Committed: what the handler left for afterwards runs now; its failure is logged, the answer stays the committed one.
      commits.committed((error) => this.logger.error('request.after_commit_failed', error, summaryOf(request)));
      return begun;
    };
    const afterSettle = (error: unknown): void => this.logger.error('request.after_commit_failed', error, summaryOf(request));
    const outcome = await probeInSteps(this.probes, first, (finish, probe, carry) => this.#settle(route, finish, probe, carry, afterSettle), {
      abandon: (carry) => this.#abandonKey(route, carry, (error) => this.logger.error('request.idempotency_abandon_failed', error, summaryOf(request))),
    });
    return toResponse(outcome, principal.kind !== 'anonymous');
  }

  /**
   * A route of the operator API (T-198), the separate request target: body and input by the contract as everywhere, then ONE transaction
   * of the operator database (role dozor_operator, app.operator_id = the operator of the guard) in which the operator is read again (one
   * disabled meanwhile is refused), the handler runs with an `OperatorContext`, and at least one operator_audit_log entry must have been
   * written (reads included); the answer is checked by the contract before COMMIT. No company, no account, no Idempotency-Key, no
   * detached probe. Any error rolls everything back, the audit entry too, and drops the `afterCommit` callbacks.
   */
  async #operatorRequest(
    request: IncomingMessage & { params?: Record<string, string>; url?: string },
    state: RequestState,
    route: RouteDefinition,
    principal: Caller,
    next: CallHandler,
  ): Promise<Response> {
    if (principal.kind !== 'operator') throw new FoundationError('an operator route without an operator');
    const database = this.operators;
    // The guard answers this already; a second look costs nothing and never lets a request through without the database.
    if (database === null) throw new ApiError('unavailable', 'the operator API is not configured on this server');
    const { endpoint } = route;
    const raw: RawInput = {
      params: authRequestOf(request).params,
      query: parseQuery(request.url),
      body: route.body.kind === 'none' ? await readNoBody(request, route.body) : await readJsonBody(request, route.body.limits),
    };
    const input = new ContractPipe(endpoint).transform(raw);
    const now = this.clock();
    const commits = new CommitCallbacks();
    let outcome: Outcome;
    try {
      outcome = await database.operator(principal.operatorId, async (scope: OperatorApiScope) => {
        await assertOperatorActive(scope);
        const audit = new OperatorAuditRecorder(endpoint.id, scope);
        const context: OperatorContext = {
          requestId: state.requestId,
          endpoint,
          principal,
          now,
          params: input.params,
          query: input.query,
          body: input.body,
          operator: {
            ...scope,
            savepoint: async <T>(fn: () => Promise<T>): Promise<T> => {
              const mark = commits.mark();
              try {
                return await scope.savepoint(fn);
              } catch (error) {
                commits.trim(mark);
                throw error;
              }
            },
          },
          audit,
          afterCommit: (callback) => commits.add(callback),
        };
        state.operatorContext = context;
        const value: unknown = await lastValueFrom(next.handle(), { defaultValue: undefined });
        if (value instanceof Detached) throw new FoundationError(`${endpoint.id}: an operator route cannot detach a probe`);
        const result = toOutcome(endpoint, value);
        if (audit.count === 0) throw new FoundationError(`${endpoint.id} is an operator route and recorded no operator audit entry`);
        return result;
      });
    } catch (error) {
      commits.discard();
      throw error;
    }
    commits.committed((error) => this.logger.error('request.after_commit_failed', error, summaryOf(request)));
    return toResponse(outcome, true);
  }

  /**
   * Step 2 or 3 of a detached probe failed after step 1 committed the Idempotency-Key unfinished: the key is forgotten in a short
   * transaction, as a rollback forgets it for any failed request, so a repeat runs again. Its own failure is logged; the error of the
   * request is what the caller gets.
   */
  async #abandonKey(route: RouteDefinition, carry: Carry, onError: (error: unknown) => void): Promise<void> {
    const { key, hash } = carry;
    if (key === undefined || hash === null) return;
    try {
      await this.database.tenant(carry.orgId, carry.person !== null ? { userId: carry.person } : {}, async (scope) => {
        const owner = this.#owner(route, carry.principal, scope, null);
        if (owner === null) throw new FoundationError('the key of a detached probe has no owner');
        await new IdempotentCall(owner, key, route.endpoint.id, hash, carry.now).abandon();
      });
    } catch (error) {
      onError(error);
    }
  }

  /**
   * Step 3 of a detached probe: a second short transaction of the company (or none), the answer checked, the key completed. The
   * `afterCommit` callbacks of the settle run after that COMMIT (failures to `onAfterCommitError`), never after its rollback.
   */
  async #settle(route: RouteDefinition, finish: Finish, probe: Detached, carry: Carry, onAfterCommitError: (error: unknown) => void): Promise<Outcome> {
    const { endpoint } = route;
    const options = carry.person !== null ? { userId: carry.person } : {};
    if (probe.settleIn === 'none') {
      // Nothing is written, but the answer goes only to a caller who still may have it: a short transaction for the check alone.
      await this.database.tenant(carry.orgId, options, (scope) => this.#recheck(scope, route, carry.principal));
      return toOutcome(endpoint, await finish(null));
    }
    return settleCommitted(
      (commits) =>
        this.database.tenant(carry.orgId, options, async (scope) => {
          await this.#recheck(scope, route, carry.principal);
          const audit = new AuditRecorder(endpoint.id, actorOf(carry.principal), scope);
          const step = { tenant: withCommitSavepoints(scope, commits), audit, now: this.clock(), afterCommit: (callback: () => void | Promise<void>) => commits.add(callback) };
          const outcome = toOutcome(endpoint, await finish(step));
          if (carry.key !== undefined && carry.hash !== null) {
            const owner = this.#owner(route, carry.principal, scope, null);
            if (owner === null) throw new FoundationError('the key of a detached probe has no owner');
            await new IdempotentCall(owner, carry.key, endpoint.id, carry.hash, carry.now).complete(outcome.status, outcome.json, endpoint.storeResponse);
          }
          return outcome;
        }),
      onAfterCommitError,
    );
  }

  /**
   * Step 3 of a detached probe begins with the rights of the caller read again, as step 1 read them: a member removed while the probe
   * ran is `not_found` (the company is gone for them), a member whose role or environments no longer allow the action is refused like
   * in step 1, a token is read again by its authenticator. The checks of objects (canChange of a check, a domain row) are the
   * handler's: its settle reads its row again. Nothing is written when this throws.
   */
  async #recheck(tenant: TenantScope<ApiModels>, route: RouteDefinition, principal: Principal): Promise<void> {
    const { endpoint, action } = route;
    const now = principal.kind === 'token' ? await this.#rereadToken(tenant, principal, endpoint) : principal;
    const person = personOf(now);
    let member: Member | null = null;
    if (person !== null) {
      const stored = await loadMember(tenant, person, lockOf(endpoint));
      if (stored === null) throw notFound();
      member = { userId: stored.userId, role: stored.role, envScope: stored.envScope };
    }
    await checkCompanySecondFactor(tenant, now, member);
    if (action === null) return;
    if (member !== null) {
      checkMember(member, action, needsCompanyEnvs(member, action) ? await companyEnvIdsOf(tenant) : undefined);
    } else if (now.kind === 'token') {
      if (now.envScope !== null && actionReach(action) === 'company') throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
    } else throw new ApiError('forbidden', 'not allowed');
  }

  /**
   * The request in its scope; resolves only after the COMMIT of that scope (on a public route: of the request-owned one). `person`:
   * app.user_id beside app.org_id for a route that reads rows of the account (`accountRows`).
   */
  async #commit(
    target: Target,
    person: string | null,
    run: (scope: TenantScope<ApiModels> | UserScope<ApiModels> | null, scopes?: PublicScopes | null) => Promise<Step1>,
  ): Promise<Step1> {
    let outcome: Step1;
    switch (target.kind) {
      case 'tenant': {
        const options = person !== null ? { userId: person } : {};
        outcome = await this.database.tenant(target.orgId, options, async (scope) => {
          if (target.orgRef !== undefined) await this.#checkOrgRef(scope, target.orgRef);
          return run(scope);
        });
        break;
      }
      case 'new_org':
        outcome = await this.database.tenant(target.orgId, { userId: target.userId }, (scope) => run(scope));
        break;
      case 'account':
        outcome = await this.database.user(target.userId, (scope) => run(scope));
        break;
      default: {
        const scopes = new PublicScopes(this.database);
        try {
          outcome = await run(null, scopes);
        } catch (error) {
          await scopes.finish(false);
          throw error;
        }
        // COMMIT of the writing scope; a failed COMMIT, or a writing scope that failed while the handler caught its error, throws
        // here, and the caller drops the `afterCommit` callbacks.
        await scopes.finish(true);
      }
    }
    return outcome;
  }

  /** Which scope the request runs in. A company named by a caller who is not in it is `not_found`, never `forbidden`. */
  async #target(route: RouteDefinition, principal: Principal, input: ValidInput, header: string | string[] | undefined): Promise<Target> {
    const params = input.params as Readonly<Record<string, unknown>>;
    const pathRef = typeof params['org'] === 'string' ? params['org'] : undefined;
    switch (principal.kind) {
      case 'anonymous':
        return { kind: 'none' };
      case 'token':
      case 'agent':
      case 'path_token':
      case 'action_token':
        return { kind: 'tenant', orgId: principal.orgId, orgRef: pathRef };
      case 'user': {
        if (route.newOrg) return { kind: 'new_org', orgId: uuidv7(this.clock().getTime()), userId: principal.userId };
        if (route.endpoint.minRole === 'user') return { kind: 'account', userId: principal.userId };
        const ref = pathRef ?? (header === undefined ? undefined : readOrgRef(header));
        if (ref === undefined) throw new ApiError('validation_failed', 'the company is not named', { field: `header.${ORG_HEADER}` });
        if (!isUuidShaped(ref)) return { kind: 'tenant', orgId: await this.#orgIdBySlug(principal.userId, ref), orgRef: undefined };
        return { kind: 'tenant', orgId: ref.toLowerCase(), orgRef: undefined };
      }
      default:
        throw new FoundationError('unknown principal');
    }
  }

  /** A slug among the companies of this person (the policy of `orgs` shows only those while no company is set). */
  async #orgIdBySlug(userId: string, slug: string): Promise<string> {
    const orgId = await this.database.user(userId, async ({ models, transaction }) => {
      const org = await models.Org.findOne({ where: { slug }, attributes: ['id'], transaction });
      return org?.id ?? null;
    });
    if (orgId === null) throw notFound();
    return orgId;
  }

  /** `{org}` of the path, for a caller bound to a company (token, agent): it must name that company. */
  async #checkOrgRef(scope: TenantScope<ApiModels>, ref: string): Promise<void> {
    const org = await scope.models.Org.findOne({ where: { id: scope.orgId }, attributes: ['id', 'slug'], transaction: scope.transaction });
    if (org === null || (org.id !== ref.toLowerCase() && org.slug !== ref)) throw notFound();
  }

  async #inScope(call: {
    readonly route: RouteDefinition;
    readonly principal: Principal;
    readonly now: Date;
    readonly raw: RawInput;
    readonly input: ValidInput;
    readonly key: string | undefined;
    readonly scope: TenantScope<ApiModels> | UserScope<ApiModels> | null;
    readonly scopes: PublicScopes | null;
    readonly next: CallHandler;
    readonly requestId: string;
    readonly commits: CommitCallbacks;
    readonly person: string | null;
    readonly hold: Hold;
    readonly setContext: (context: RequestContext) => void;
  }): Promise<Step1> {
    const { route, scope } = call;
    const { endpoint, action } = route;
    const tenant = scope !== null && 'orgId' in scope ? scope : null;
    const account = scope !== null && !('orgId' in scope) ? scope : null;

    let principal = call.principal;
    // An API token is read again in this transaction (its creator may have lost rights since the guard read it); the scope check of
    // the guard is repeated on what is read now. A new object per request either way: `tokenViewScope` marks it.
    if (tenant !== null && principal.kind === 'token') principal = await this.#rereadToken(tenant, principal, endpoint);

    let member: Member | null = null;
    const person = personOf(principal);
    // A new company has no member yet: its creator becomes one in the handler.
    if (tenant !== null && person !== null && !route.newOrg) {
      const stored = await loadMember(tenant, person, lockOf(endpoint));
      if (stored === null) throw notFound();
      member = { userId: stored.userId, role: stored.role, envScope: stored.envScope };
      await checkCompanySecondFactor(tenant, principal, member);
    }
    if (action !== null) {
      if (member !== null) {
        // A limited member on a viewing route needs one of its environments to still exist and not be archived: core decides with the live ones.
        const companyEnvIds = tenant !== null && needsCompanyEnvs(member, action) ? await companyEnvIdsOf(tenant) : undefined;
        checkMember(member, action, companyEnvIds);
      } else if (principal.kind === 'token') {
        // A company-wide action is never for a token limited to environments.
        if (principal.envScope !== null && actionReach(action) === 'company') {
          throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
        }
      } else throw new ApiError('forbidden', 'not allowed');
    }
    enforceFieldRoles(endpoint, call.raw.body, member?.role ?? null);

    let idempotent: IdempotentCall | null = null;
    let hash: RequestHash | null = null;
    if (call.key !== undefined) {
      const owner = this.#owner(call.route, principal, tenant, account);
      if (owner !== null) {
        hash = requestHash(this.keyring, endpoint.id, hashedInput(call.input, tenant));
        idempotent = new IdempotentCall(owner, call.key, endpoint.id, hash, call.now);
        const stored = await idempotent.begin();
        if (stored !== null) return { kind: 'answer', answer: replayOf(stored) };
      }
    }

    const audit = new AuditRecorder(endpoint.id, actorOf(principal), scope);
    const context: RequestContext = {
      requestId: call.requestId,
      endpoint,
      action,
      principal,
      now: call.now,
      params: call.input.params,
      query: call.input.query,
      body: call.input.body,
      tenant: tenant === null ? null : withCommitSavepoints(tenant, call.commits),
      account: account === null ? null : withCommitSavepoints(account, call.commits),
      member,
      audit,
      scopes: scope === null ? call.scopes : null,
      afterCommit: (callback) => call.commits.add(callback),
    };
    call.setContext(context);
    const value: unknown = await lastValueFrom(call.next.handle(), { defaultValue: undefined });
    const outcome = value instanceof Detached ? null : toOutcome(endpoint, value);
    if (endpoint.audited && audit.count === 0) throw new FoundationError(`${endpoint.id} is audited and recorded no audit entry`);
    const viewer = limitedViewer(action, member, principal);
    if (viewer !== null && !wasViewScoped(viewer)) {
      throw new FoundationError(`${endpoint.id} answered a caller limited to some environments without viewScope or tokenViewScope`);
    }
    if (value instanceof Detached) {
      // Step 1 ends here: the slot is taken last (a refusal rolls the stamp and the audit entry back), the key stays open until step 3.
      if (tenant === null) throw new FoundationError(`${endpoint.id}: a detached probe needs the scope of a company`);
      if (idempotent !== null && value.settleIn === 'none') throw new FoundationError(`${endpoint.id}: an idempotent route settles its probe in a transaction`);
      const lease = call.hold(value.caps, tenant.orgId, callerOf(principal));
      return { kind: 'probe', detached: value, lease, carry: { orgId: tenant.orgId, person: call.person, principal, now: call.now, key: idempotent === null ? undefined : call.key, hash } };
    }
    if (outcome === null) throw new FoundationError('unreachable: an answer without an outcome');
    if (idempotent !== null) await idempotent.complete(outcome.status, outcome.json, endpoint.storeResponse);
    return { kind: 'answer', answer: outcome };
  }

  /** The token of the request read again by its authenticator in the transaction of the request, then checked like the guard did. */
  async #rereadToken(tenant: TenantScope<ApiModels>, principal: TokenPrincipal, endpoint: Endpoint): Promise<Principal> {
    const tokens = this.#tokens;
    if (tokens?.reread === undefined) return { ...principal };
    const fresh = await tokens.reread(tenant, principal, lockOf(endpoint));
    if (fresh.kind !== 'token' || fresh.tokenId !== principal.tokenId || fresh.orgId !== tenant.orgId) {
      throw new FoundationError('reread of an API token gave another principal');
    }
    checkTokenScope(endpoint, fresh);
    return { ...fresh };
  }

  #owner(
    route: RouteDefinition,
    principal: Principal,
    tenant: TenantScope<ApiModels> | null,
    account: UserScope<ApiModels> | null,
  ): IdempotencyOwner | null {
    // A new company: the key belongs to the account (account_idempotency_keys has no company), in the tenant scope that has app.user_id.
    if (route.newOrg && tenant !== null && principal.kind === 'user') return { table: 'account', scope: { ...tenant, userId: principal.userId } };
    if (tenant !== null && principal.kind === 'user') return { table: 'company', scope: tenant, actorType: 'user', actorId: principal.userId };
    if (tenant !== null && principal.kind === 'action_token') return { table: 'company', scope: tenant, actorType: 'user', actorId: principal.userId };
    if (tenant !== null && principal.kind === 'token') return { table: 'company', scope: tenant, actorType: 'token', actorId: principal.tokenId };
    if (account !== null) return { table: 'account', scope: account };
    return null;
  }
}
