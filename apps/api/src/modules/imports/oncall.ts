// On-call objects of an import (PagerDuty): schedules first, then escalation policies that name them, each one through the create
// handler of the on-call module (contract, core validation of the rotation, Q-40, the limit of 200 per company, the audit entry), one
// savepoint per object. People are matched by e-mail address to members of THIS company only (the tenant scope shows only members:
// an address of an account elsewhere and an unknown one look the same); nobody is invited or created.
//
// Names are not unique in the on-call tables, so an import that is applied again would make a second copy of every schedule and
// policy. PRODUCT DECISION (README.md): a schedule or policy whose name the company already has (case-insensitive) is skipped with a
// reason, read with the company row held (lockCompany of the on-call store, the lock its create handlers take), so two imports of one
// company cannot both miss each other's names. A policy is bound only to services this import created; a binding to a service that
// was there before (or that was skipped) is listed as skipped and is made by hand: an import never changes the routing of an
// existing service.
import { CreateScheduleRequest, type schedulesCreate } from '@dozor/contracts/oncall';
import { CreatePolicyRequest, type policiesCreate } from '@dozor/contracts/policies';
import { ApiError, type RequestContext } from '../../app/index.ts';
import type { OnCallStore } from '../oncall/store.ts';
import { contractReason, idOf, type Mapped, policyCall, Refusal, reasonOf, type Run, scheduleCall } from './calls.ts';
import { MAX_PEOPLE } from './limits.ts';
import type { Discovery, PlannedTarget, Skip } from './model.ts';

/** On-call objects a company has at most (MAX_SCHEDULES and MAX_POLICIES of the on-call module): all of their names are read. */
const MAX_ONCALL_NAMES = 200;

/**
 * The create handlers of the on-call module and the reads of its store an import needs. They are made by module.ts without the
 * realtime publisher: an imported schedule sends no `schedule.changed` event (step 3 of a fetch has no afterCommit of its own),
 * clients see it at their next read.
 */
export interface OnCallCreators {
  readonly schedules: { create(ctx: RequestContext<typeof schedulesCreate>): Promise<unknown> };
  readonly policies: { create(ctx: RequestContext<typeof policiesCreate>): Promise<unknown> };
  readonly store: Pick<OnCallStore, 'lockCompany' | 'listSchedules' | 'listPolicies' | 'membersAmong'>;
}

/** Members of this company by e-mail address (lower case): two queries whatever the number of addresses. */
async function membersByEmail(run: Run, store: OnCallCreators['store'], emails: readonly string[]): Promise<Map<string, string>> {
  const distinct = [...new Set(emails.map((e) => e.toLowerCase()))];
  const out = new Map<string, string>();
  if (distinct.length === 0) return out;
  // sources.ts refuses an export with more people first; this keeps the query bounded whatever the caller.
  if (distinct.length > MAX_PEOPLE) throw new ApiError('limit_reached', `an import names at most ${String(MAX_PEOPLE)} people: import it in parts`);
  const { models, transaction } = run.tenant;
  // users.email is citext; the tenant scope shows only the users of this company.
  const users = await models.User.findAll({ where: { email: distinct }, attributes: ['id', 'email'], transaction });
  const members = await store.membersAmong(run.tenant, users.map((user) => user.id));
  for (const user of users) if (members.has(user.id)) out.set(user.email.toLowerCase(), user.id);
  return out;
}

const notMembers = (n: number): string => `${String(n)} ${n === 1 ? 'person is' : 'people are'} not members of the company (matched by e-mail)`;
const lower = (name: string): string => name.toLowerCase();
const EXISTS = (what: string): string => `the company already has ${what} with this name`;
const BINDING_SKIPPED = 'the service was not created by this import: bind it to the policy by hand';

export interface OnCallOutcome {
  readonly mapped: readonly Mapped[];
  readonly skipped: readonly Skip[];
  readonly created: Readonly<Record<string, number>>;
}

/** Creates the schedules and policies of the discovery. `serviceIds`: the services this import created, by name. */
export async function createOnCall(run: Run, creators: OnCallCreators, discovery: Discovery, serviceIds: ReadonlyMap<string, string>): Promise<OnCallOutcome> {
  const mapped: Mapped[] = [];
  const skipped: Skip[] = [];
  const created: Record<string, number> = {};
  if (discovery.schedules.length === 0 && discovery.policies.length === 0) return { mapped, skipped, created };
  const { store } = creators;
  await store.lockCompany(run.tenant);
  const scheduleNames = new Set((await store.listSchedules(run.tenant, MAX_ONCALL_NAMES)).map((s) => lower(s.name)));
  const policyNames = new Set((await store.listPolicies(run.tenant, MAX_ONCALL_NAMES)).map((p) => lower(p.name)));
  const emails = [
    ...discovery.schedules.flatMap((s) => s.layer.memberEmails),
    ...discovery.policies.flatMap((p) => p.steps.flatMap((step) => step.targets.flatMap((t) => (t.type === 'user' ? [t.email] : [])))),
  ];
  const members = await membersByEmail(run, store, emails);
  const scheduleIds = new Map<string, string>();

  for (const plan of discovery.schedules) {
    try {
      if (scheduleNames.has(lower(plan.name))) throw new Refusal(EXISTS('a schedule'));
      const ids = plan.layer.memberEmails.map((email) => members.get(email.toLowerCase()));
      const missing = ids.filter((id) => id === undefined).length;
      if (missing > 0) throw new Refusal(notMembers(missing));
      const body = CreateScheduleRequest.safeParse({
        name: plan.name,
        team: null,
        timezone: plan.timezone,
        anchor_date: plan.anchorDate,
        handoff_dow: plan.handoffDow,
        handoff_time: plan.handoffTime,
        layers: [{ kind: 'primary', rotation_days: plan.layer.rotationDays, members: ids, offset_days: 0, restrictions: null }],
      });
      if (!body.success) throw new Refusal(contractReason('schedule', body.error.issues));
      const id = idOf(await run.tenant.savepoint(() => creators.schedules.create(scheduleCall(run, body.data))));
      scheduleIds.set(plan.sourceId, id);
      scheduleNames.add(lower(plan.name));
      mapped.push({ ...plan.from, target: 'schedule' });
      created['schedule'] = (created['schedule'] ?? 0) + 1;
    } catch (error) {
      if (!(error instanceof ApiError) && !(error instanceof Refusal)) throw error;
      skipped.push({ ...plan.from, reason: reasonOf(error) });
    }
  }

  const targetOf = (target: PlannedTarget): { type: 'schedule' | 'user'; id: string } | null => {
    const id = target.type === 'schedule' ? scheduleIds.get(target.sourceId) : members.get(target.email.toLowerCase());
    return id === undefined ? null : { type: target.type, id };
  };
  for (const plan of discovery.policies) {
    try {
      if (policyNames.has(lower(plan.name))) throw new Refusal(EXISTS('an escalation policy'));
      const steps = plan.steps.map((step) => {
        const targets = step.targets.map(targetOf);
        if (targets.some((t) => t === null)) throw new Refusal('a step names a schedule that was not imported or a person who is not a member');
        return { delay_min: step.delayMin, targets };
      });
      const bindings: { service_id: string; check_kind: null; severity: null }[] = [];
      const unbound: string[] = [];
      for (const name of plan.serviceNames) {
        const id = serviceIds.get(name);
        if (id === undefined) unbound.push(name);
        else bindings.push({ service_id: id, check_kind: null, severity: null });
      }
      const body = CreatePolicyRequest.safeParse({ name: plan.name, repeat_times: plan.repeatTimes, steps, bindings });
      if (!body.success) throw new Refusal(contractReason('escalation policy', body.error.issues));
      await run.tenant.savepoint(() => creators.policies.create(policyCall(run, body.data)));
      policyNames.add(lower(plan.name));
      mapped.push({ ...plan.from, target: 'escalation_policy' });
      created['escalation_policy'] = (created['escalation_policy'] ?? 0) + 1;
      for (const name of unbound) skipped.push({ kind: 'binding', name: `${plan.name} → ${name}`.slice(0, 300), reason: BINDING_SKIPPED });
    } catch (error) {
      if (!(error instanceof ApiError) && !(error instanceof Refusal)) throw error;
      skipped.push({ ...plan.from, reason: reasonOf(error) });
    }
  }
  return { mapped, skipped, created };
}
