// Escalation policies (R2, API.md): list, create, change, simulate. The version grows with every change (an open incident keeps the copy
// of the version it opened with, Q-56 A); validation and the simulation are those of core/oncall, the same the web R2 runs.
import { Controller, Inject } from '@nestjs/common';
import {
  MAX_ADMINS,
  MAX_OVERRIDES,
  OnCallError,
  buildPlan,
  simulate,
  validatePolicy,
  type Policy as CorePolicy,
  type Schedule as CoreSchedule,
  type Severity,
} from '@dozor/core/oncall';
import { policiesCreate, policiesList, policiesUpdate } from '@dozor/contracts/policies';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, Ctx, FoundationError, LOGGER, type Logger, type RequestContext, Route } from '../../app/index.ts';
import { memberOf, notFound, tenantOf, viewed } from './access.ts';
import { policiesSimulate } from './descriptors.ts';
import {
  STALE_REFERENCE_CODES,
  adminsInstead,
  capped,
  coreScheduleOf,
  coreTarget,
  corePolicy,
  departedOf,
  duplicateBinding,
  ignoredWarning,
  instantOf,
  issueError,
  parseStoredTarget,
  policyAnswer,
  policyField,
  recipientAnswer,
  referencedIds,
  storedTarget,
  storedTargets,
  targetAnswer,
  truncatedWarning,
  warningAnswer,
  type PolicyInput,
} from './rules.ts';
import type { BindingRecord, OnCallStore, PolicyRecord, Tenant } from './store.ts';
import { ONCALL_STORE } from './tokens.ts';

/** The contract lists at most 200 policies (`list(Policy, 200)`): a company has at most that many. */
export const MAX_POLICIES = 200;
/**
 * The severity a simulation assumes when the request names none (TODO-contracts: `severity` in the body of simulate). Critical: a
 * layer restriction (critical_only) mutes nobody, so the answer shows everyone who could be woken. A parameter, not a product rule.
 */
export const SIMULATE_SEVERITY: Severity = 'critical';
/** The warnings of one simulated step (`list(OnCallWarning, 100)` of the answer). */
export const MAX_STEP_WARNINGS = 100;

type Body = { readonly service_id: string | null; readonly check_kind: string | null; readonly severity: string | null };

const bindingsOf = (raw: readonly Body[]): BindingRecord[] => raw.map((b) => ({ serviceId: b.service_id, checkKind: b.check_kind, severity: b.severity }));

function storedSteps(input: PolicyInput) {
  return input.steps.map((s) => ({ delayMin: s.delayMin, targets: s.targets.map(storedTarget) }));
}

function inputOfStored(p: PolicyRecord): PolicyInput['steps'] {
  return p.steps.map((s) => ({ delayMin: s.delayMin, targets: storedTargets(s.targets).map(parseStoredTarget) }));
}

@Controller()
export class PoliciesController {
  constructor(
    @Inject(ONCALL_STORE) private readonly store: OnCallStore,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Route(policiesList)
  async list(@Ctx() ctx: RequestContext<typeof policiesList>): Promise<unknown> {
    const t = tenantOf(ctx);
    const envs = await viewed(ctx, this.store, t);
    const policies = await this.store.listPolicies(t, MAX_POLICIES);
    if (envs === null) return policies.map((p) => policyAnswer(p));
    // A limited member sees the policies (Q-51 (3)) but only the bindings of services they can see (one of its environments in scope).
    const serviceIds = [...new Set(policies.flatMap((p) => p.bindings.flatMap((b) => (b.serviceId === null ? [] : [b.serviceId]))))];
    const serviceEnvs = await this.store.serviceEnvIds(t, serviceIds);
    const visible = (b: BindingRecord): boolean => b.serviceId === null || (serviceEnvs.get(b.serviceId) ?? []).some((env) => envs.includes(env));
    return policies.map((p) => policyAnswer(p, p.bindings.filter(visible)));
  }

  @Route(policiesCreate)
  async create(@Ctx() ctx: RequestContext<typeof policiesCreate>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const body = ctx.body;
    const id = uuidv7(ctx.now.getTime());
    const input: PolicyInput = { repeatTimes: body.repeat_times, steps: body.steps.map((s) => ({ delayMin: s.delay_min, targets: s.targets })) };
    await this.#validate(t, corePolicy(id, 1, input), input, false);
    const bindings = bindingsOf(body.bindings);
    await this.#checkBindings(t, bindings);
    await this.store.lockCompany(t);
    if ((await this.store.countPolicies(t)) >= MAX_POLICIES) throw new ApiError('limit_reached', `a company has at most ${MAX_POLICIES} escalation policies`);
    await this.store.insertPolicy(t, id, { name: body.name, repeatTimes: body.repeat_times, repeatPauseMin: body.repeat_pause_min, version: 1 }, storedSteps(input), bindings);
    const stored = await this.#stored(t, id);
    const answer = policyAnswer(stored);
    await ctx.audit.record({ objectType: 'escalation_policy', objectId: id, after: answer });
    return answer;
  }

  @Route(policiesUpdate)
  async update(@Ctx() ctx: RequestContext<typeof policiesUpdate>): Promise<unknown> {
    const t = tenantOf(ctx);
    memberOf(ctx);
    const body = ctx.body;
    const before = await this.store.findPolicy(t, ctx.params.id, 'no_key_update');
    if (before === null) throw notFound('escalation policy');
    const input: PolicyInput = {
      repeatTimes: body.repeat_times ?? before.repeatTimes,
      steps: body.steps === undefined ? inputOfStored(before) : body.steps.map((s) => ({ delayMin: s.delay_min, targets: s.targets })),
    };
    // Every change bumps the version (Q-56 A: an open incident keeps the copy of its own version).
    const version = before.version + 1;
    // Steps that are not changed may name people or schedules that went since they were stored: that does not block a rename.
    await this.#validate(t, corePolicy(before.id, version, input), input, body.steps === undefined);
    const bindings = body.bindings === undefined ? null : bindingsOf(body.bindings);
    if (bindings !== null) await this.#checkBindings(t, bindings);
    const head = { name: body.name ?? before.name, repeatTimes: input.repeatTimes, repeatPauseMin: body.repeat_pause_min ?? before.repeatPauseMin, version };
    await this.store.updatePolicy(t, before.id, head, body.steps === undefined ? null : storedSteps(input), bindings);
    const answer = policyAnswer(await this.#stored(t, before.id));
    await ctx.audit.record({ objectType: 'escalation_policy', objectId: before.id, before: policyAnswer(before), after: answer });
    return answer;
  }

  @Route(policiesSimulate)
  async simulate(@Ctx() ctx: RequestContext<typeof policiesSimulate>): Promise<unknown> {
    const t = tenantOf(ctx);
    await viewed(ctx, this.store, t);
    const p = await this.store.findPolicy(t, ctx.params.id, 'none');
    if (p === null) throw notFound('escalation policy');
    const startAt = ctx.body.start_at === undefined ? ctx.now.getTime() : instantOf(ctx.body.start_at, 'body.start_at');
    const severity = ctx.body.severity ?? SIMULATE_SEVERITY;
    const levels = inputOfStored(p);
    const refs = referencedIds(levels);
    // A person named directly who left the company is nobody to page; a step left with nobody pages the admins instead, as the worker
    // does (apps/worker escalation resolver.ts).
    const members = await this.store.membersAmong(t, refs.users);
    const reachable = levels.map((l) => l.targets.filter((target) => target.type !== 'user' || members.has(target.id)));
    const allLeft = levels.map((l, i) => l.targets.length > 0 && (reachable[i]?.length ?? 0) === 0);
    const policy: CorePolicy = { id: p.id, version: p.version, repeatTimes: p.repeatTimes, levels: levels.map((l, i) => ({ delayMin: l.delayMin, targets: (reachable[i] ?? []).map(coreTarget) })) };
    const options = { repeatPauseMin: p.repeatPauseMin };
    let lastAt: number;
    try {
      const plan = buildPlan(policy, startAt, options);
      const last = plan[plan.length - 1];
      if (last === undefined) throw new ApiError('invalid_state', 'the stored policy cannot be planned');
      lastAt = last.at;
    } catch (error) {
      if (error instanceof OnCallError) throw new ApiError('validation_failed', `not accepted: ${error.code}`, { field: 'body.start_at' });
      throw error;
    }
    const { schedules, truncated } = await this.#schedules(t, refs.schedules, startAt, lastAt + 1);
    const admins = await this.store.unlimitedAdmins(t, MAX_ADMINS + 1);
    const result = simulate(policy, startAt, options, { schedules, severity, onNobody: 'notify_admins', admins });
    return result.rows.map((row) => {
      const level = row.level - 1;
      const instead = allLeft[level] === true ? adminsInstead(admins, MAX_ADMINS) : null;
      // a schedule of the step whose overrides were cut at MAX_OVERRIDES: its answer may be wrong, so the step says so
      const cut = [...new Set((reachable[level] ?? []).filter((target) => target.type === 'schedule' && truncated.has(target.id)).map((target) => target.id))];
      const warnings = [...(instead?.warnings ?? row.warnings).map(warningAnswer), ...cut.map((id) => truncatedWarning(id, MAX_OVERRIDES))];
      return {
        at: new Date(row.at).toISOString(),
        // the targets as stored, so that the answer compares with the plan of the stored policy (web R2 cross-check)
        targets: (levels[level]?.targets ?? []).map((target) => targetAnswer(coreTarget(target))),
        cycle: row.cycle,
        level: row.level,
        offset_min: row.offsetMin,
        recipients: (instead?.recipients ?? row.recipients).map(recipientAnswer),
        warnings: warnings.slice(0, MAX_STEP_WARNINGS),
      };
    });
  }

  /**
   * The schedules the targets name as core reads them over [from, to); an unknown one is left out (core: unknown_schedule). `truncated`
   * holds the schedules with more than MAX_OVERRIDES overrides in the range: only the newest MAX_OVERRIDES of each were read.
   */
  async #schedules(t: Tenant, ids: readonly string[], from: number, to: number): Promise<{ schedules: Record<string, CoreSchedule>; truncated: Set<string> }> {
    const out: Record<string, CoreSchedule> = {};
    const truncated = new Set<string>();
    const recs = await this.store.schedulesAmong(t, ids);
    if (recs.length === 0) return { schedules: out, truncated };
    const read = await this.store.overridesOfSchedules(t, recs.map((r) => r.id), new Date(from), new Date(to), MAX_OVERRIDES + 1);
    const members = await this.store.membersAmong(t, recs.flatMap((r) => r.layers.flatMap((l) => l.members)));
    for (const rec of recs) {
      const own = capped(read.filter((o) => o.scheduleId === rec.id), MAX_OVERRIDES);
      if (own.truncated) {
        truncated.add(rec.id);
        this.logger.warn('oncall.overrides_truncated', { orgId: t.orgId, scheduleId: rec.id, limit: MAX_OVERRIDES });
      }
      const converted = coreScheduleOf(rec, own.rows, departedOf(rec, members), { from, to });
      const warning = ignoredWarning(converted);
      if (warning !== null) this.logger.warn('oncall.ignored_entries', { orgId: t.orgId, scheduleId: rec.id, paths: warning.paths });
      out[rec.id] = converted.schedule;
    }
    return { schedules: out, truncated };
  }

  /** validatePolicy of core with the people, channels and schedules of the company; the first issue is the answer. */
  async #validate(t: Tenant, policy: CorePolicy, input: PolicyInput, ignoreStale: boolean): Promise<void> {
    const refs = referencedIds(input.steps);
    const userIds = await this.store.membersAmong(t, refs.users);
    const channelIds = await this.store.channelsAmong(t, refs.channels);
    const schedules = await this.store.scheduleKinds(t, refs.schedules);
    const issues = validatePolicy(policy, { userIds, channelIds, schedules }).filter((i) => !ignoreStale || !STALE_REFERENCE_CODES.has(i.code));
    const error = issueError(issues, policyField);
    if (error !== null) throw error;
  }

  async #checkBindings(t: Tenant, bindings: readonly BindingRecord[]): Promise<void> {
    const twice = duplicateBinding(bindings);
    if (twice >= 0) throw new ApiError('validation_failed', 'the same binding twice', { field: `body.bindings[${twice}]` });
    const services = await this.store.servicesAmong(t, bindings.flatMap((b) => (b.serviceId === null ? [] : [b.serviceId])));
    const unknown = bindings.findIndex((b) => b.serviceId !== null && !services.has(b.serviceId));
    if (unknown >= 0) throw new ApiError('validation_failed', 'not accepted: unknown_service', { field: `body.bindings[${unknown}].service_id` });
  }

  async #stored(t: Tenant, id: string): Promise<PolicyRecord> {
    const stored = await this.store.findPolicy(t, id, 'none');
    if (stored === null) throw new FoundationError('oncall: the policy just stored is not visible');
    return stored;
  }
}
