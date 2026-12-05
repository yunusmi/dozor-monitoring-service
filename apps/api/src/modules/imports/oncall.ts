// On-call objects of an import (PagerDuty): schedules first, then escalation policies that name them, each one through the create
// handler of the on-call module (contract, core validation of the rotation, Q-40, the limit of 200 per company, the audit entry), one
// savepoint per object. People are matched by e-mail address to members of THIS company only (findMemberByEmail: an address of an
// account elsewhere and an unknown one look the same); nobody is invited or created.
import { CreatePolicyRequest } from '@dozor/contracts/policies';
import { CreateScheduleRequest } from '@dozor/contracts/oncall';
import { ApiError, findMemberByEmail } from '../../app/index.ts';
import type { PoliciesController } from '../oncall/policies.controller.ts';
import type { SchedulesController } from '../oncall/schedules.controller.ts';
import { contractReason, idOf, type Mapped, policyCall, Refusal, reasonOf, type Run, scheduleCall } from './calls.ts';
import type { Discovery, PlannedTarget, Skip } from './model.ts';

/**
 * The create handlers of the on-call module. They are made by module.ts without the realtime publisher: an imported schedule sends
 * no `schedule.changed` event (step 3 of a fetch has no afterCommit of its own), clients see it at their next read.
 */
export interface OnCallCreators {
  readonly schedules: SchedulesController;
  readonly policies: PoliciesController;
}

/** Members of this company by e-mail address (lower case); an address that is no member is absent. */
async function membersByEmail(run: Run, emails: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const email of new Set(emails.map((e) => e.toLowerCase()))) {
    const member = await findMemberByEmail(run.tenant, email);
    if (member !== null) out.set(email, member.userId);
  }
  return out;
}

const notMembers = (n: number): string => `${String(n)} ${n === 1 ? 'person is' : 'people are'} not members of the company (matched by e-mail)`;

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
  const emails = [
    ...discovery.schedules.flatMap((s) => s.layer.memberEmails),
    ...discovery.policies.flatMap((p) => p.steps.flatMap((step) => step.targets.flatMap((t) => (t.type === 'user' ? [t.email] : [])))),
  ];
  const members = await membersByEmail(run, emails);
  const scheduleIds = new Map<string, string>();

  for (const plan of discovery.schedules) {
    try {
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
      const steps = plan.steps.map((step) => {
        const targets = step.targets.map(targetOf);
        if (targets.some((t) => t === null)) throw new Refusal('a step names a schedule that was not imported or a person who is not a member');
        return { delay_min: step.delayMin, targets };
      });
      const bindings = plan.serviceNames.flatMap((name) => {
        const id = serviceIds.get(name);
        return id === undefined ? [] : [{ service_id: id, check_kind: null, severity: null }];
      });
      const body = CreatePolicyRequest.safeParse({ name: plan.name, repeat_times: plan.repeatTimes, steps, bindings });
      if (!body.success) throw new Refusal(contractReason('escalation policy', body.error.issues));
      await run.tenant.savepoint(() => creators.policies.create(policyCall(run, body.data)));
      mapped.push({ ...plan.from, target: 'escalation_policy' });
      created['escalation_policy'] = (created['escalation_policy'] ?? 0) + 1;
    } catch (error) {
      if (!(error instanceof ApiError) && !(error instanceof Refusal)) throw error;
      skipped.push({ ...plan.from, reason: reasonOf(error) });
    }
  }
  return { mapped, skipped, created };
}
