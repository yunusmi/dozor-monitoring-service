// Calls of the create handlers of the owning modules (services, checks, on-call) on behalf of an import: the context each handler gets
// is the one the pipeline would give for that body, with the caller, the transaction and the audit recorder of the import. The member
// is the one the pipeline read (and, after a fetch, read again in step 3): imports.manage is company-wide, so it is never limited.
import { checksCreate, type CreateCheckRequest } from '@dozor/contracts/checks';
import { type CreateScheduleRequest, schedulesCreate } from '@dozor/contracts/oncall';
import { type CreatePolicyRequest, policiesCreate } from '@dozor/contracts/policies';
import { type CreateServiceRequest, servicesCreate } from '@dozor/contracts/services';
import type { z } from 'zod';
import { type ApiError, type AuditRecorder, FoundationError, type RequestContext } from '../../app/index.ts';
import type { Tenant } from '../services/store.ts';
import type { SourceObject } from './model.ts';

/** The request an import runs for, in the transaction it writes in (the request's, or step 3 of a fetch). */
export interface Run {
  readonly ctx: RequestContext;
  readonly tenant: Tenant;
  readonly audit: AuditRecorder;
  readonly now: Date;
}

export interface Mapped extends SourceObject {
  readonly target: string;
}

/** A planned object refused before a handler saw it; the reason names fields, never values. */
export class Refusal extends Error {
  override readonly name = 'Refusal';
}

const MAX_REASON = 500;
const clip = (text: string): string => (text.length <= MAX_REASON ? text : text.slice(0, MAX_REASON));

/** The reason of a refusal: the message of the API error (never a value of a request, app/README.md) or of the Refusal. */
export function reasonOf(error: ApiError | Refusal): string {
  return clip(error.message);
}

/** A contract refusal as a reason: the path of the first issue (keys of the schema, never values). */
export function contractReason(what: string, issues: readonly { readonly path: readonly PropertyKey[] }[]): string {
  const path = issues[0]?.path.map((part) => (typeof part === 'symbol' ? '?' : String(part))).join('.') ?? '';
  return clip(path === '' ? `the ${what} does not fit Dozor` : `the ${what} does not fit Dozor (${path})`);
}

/** The id of an answer of a create handler. */
export function idOf(answer: unknown): string {
  if (typeof answer === 'object' && answer !== null && 'id' in answer && typeof answer.id === 'string') return answer.id;
  throw new FoundationError('a create handler answered without an id');
}

function base(run: Run) {
  const { ctx } = run;
  return {
    requestId: ctx.requestId,
    action: ctx.action,
    principal: ctx.principal,
    now: run.now,
    tenant: run.tenant,
    account: null,
    member: ctx.member,
    audit: run.audit,
    scopes: null,
    // After a fetch (step 3) the callbacks of the request are over: this throws, so a handler that needs one fails loudly.
    afterCommit: (callback: () => void | Promise<void>) => ctx.afterCommit(callback),
  };
}

export function serviceCall(run: Run, body: z.output<typeof CreateServiceRequest>): RequestContext<typeof servicesCreate> {
  return { ...base(run), endpoint: servicesCreate, params: servicesCreate.params.parse({}), query: servicesCreate.query.parse({}), body };
}

export function checkCall(run: Run, serviceId: string, body: z.output<typeof CreateCheckRequest>): RequestContext<typeof checksCreate> {
  return { ...base(run), endpoint: checksCreate, params: checksCreate.params.parse({ id: serviceId }), query: checksCreate.query.parse({}), body };
}

export function scheduleCall(run: Run, body: z.output<typeof CreateScheduleRequest>): RequestContext<typeof schedulesCreate> {
  return { ...base(run), endpoint: schedulesCreate, params: schedulesCreate.params.parse({}), query: schedulesCreate.query.parse({}), body };
}

export function policyCall(run: Run, body: z.output<typeof CreatePolicyRequest>): RequestContext<typeof policiesCreate> {
  return { ...base(run), endpoint: policiesCreate, params: policiesCreate.params.parse({}), query: policiesCreate.query.parse({}), body };
}
