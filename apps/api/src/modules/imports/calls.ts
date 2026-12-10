// Calls of the create handlers of the owning modules (services, checks, on-call) on behalf of an import: the context each handler gets
// is the one the pipeline would give for that body, with the caller, the transaction, the audit recorder and the after-commit
// callbacks of the import. The member is the one of the transaction the import writes in: the one the pipeline read for an uploaded
// file, and the one read again in step 3 after a fetch (`memberNow`), so a handler judges with the role of now, not of step 1.
// imports.manage is company-wide, so the member is never limited to some environments (the pipeline refuses such a caller).
import { checksCreate, type CreateCheckRequest } from '@dozor/contracts/checks';
import { type CreateScheduleRequest, schedulesCreate } from '@dozor/contracts/oncall';
import { type CreatePolicyRequest, policiesCreate } from '@dozor/contracts/policies';
import { type CreateServiceRequest, servicesCreate } from '@dozor/contracts/services';
import { loadMember } from '@dozor/database/models/core';
import type { z } from 'zod';
import { ApiError, type AuditRecorder, FoundationError, type Member, type RequestContext } from '../../app/index.ts';
import type { Tenant } from '../services/store.ts';
import type { SourceObject } from './model.ts';

/** The request an import runs for, in the transaction it writes in (the request's, or step 3 of a fetch). */
export interface Run {
  readonly ctx: RequestContext;
  readonly tenant: Tenant;
  readonly audit: AuditRecorder;
  readonly now: Date;
  /** The member as the transaction of `tenant` reads it (null: the caller is not a person). */
  readonly member: Member | null;
  /** After-commit callbacks of the transaction of `tenant` (`ctx.afterCommit`, or those of step 3). */
  readonly afterCommit: (callback: () => void | Promise<void>) => void;
}

/**
 * The member of step 3 of a URL import, read again in its transaction. The pipeline has just read the rights again (probe-steps.ts,
 * `#recheck`, with the same row lock) and refused a caller who lost them, but it hands the handler none: the role of step 1 could
 * be stale. A member gone in between is `not_found`, as the pipeline answers.
 */
export async function memberNow(tenant: Tenant, member: Member | null): Promise<Member | null> {
  if (member === null) return null;
  const stored = await loadMember(tenant, member.userId, 'share');
  if (stored === null) throw new ApiError('not_found', 'no such company');
  return { userId: stored.userId, role: stored.role, envScope: stored.envScope };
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
    member: run.member,
    audit: run.audit,
    scopes: null,
    afterCommit: run.afterCommit,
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
