import { canEverFire, isValidTimeZone, parseCron } from '@dozor/core/checks';
import { canChange } from '@dozor/core/config';
import { subjectOf, type Actor } from '../../app/public';
import type { HeartbeatCheck } from './source';

export const GRACE_MAX = 1440;
export const CRON_MAX = 100;

/**
 * Whether the actor may change the schedule of the check (rbac.ts `checks.manage`: engineer, reach `environments`), decided by core
 * `canChange` on the check as it is stored: `env_ids: null` means "the environments of the service" (not "all"), so the service's own
 * environments are what a limited member must cover. The same object before and after: the schedule does not move the check.
 * Deny by default.
 */
export function canEditHeartbeat(actor: Actor, check: HeartbeatCheck, serviceEnvIds: readonly string[]): boolean {
  const object = { kind: 'check', envIds: check.envIds === null ? null : [...check.envIds], serviceEnvIds: [...serviceEnvIds] } as const;
  return canChange(subjectOf(actor), 'checks.manage', { before: object, after: object }, actor.companyEnvironmentIds);
}

export type CronProblem = 'empty' | 'tooLong' | 'invalid' | 'never';
export type ScheduleProblem = { readonly cron: CronProblem | null; readonly tz: boolean; readonly grace: boolean };

export function scheduleProblems(input: { readonly cron: string; readonly tz: string; readonly grace: string }): ScheduleProblem {
  const cron = input.cron.trim();
  let cronProblem: CronProblem | null = null;
  if (cron === '') cronProblem = 'empty';
  else if (cron.length > CRON_MAX) cronProblem = 'tooLong';
  else {
    const parsed = parseCron(cron);
    cronProblem = !parsed.ok ? 'invalid' : canEverFire(parsed.schedule) ? null : 'never';
  }
  const grace = Number(input.grace);
  return {
    cron: cronProblem,
    tz: !isValidTimeZone(input.tz.trim()),
    grace: input.grace.trim() === '' || !Number.isInteger(grace) || grace < 0 || grace > GRACE_MAX,
  };
}

export const hasProblem = (p: ScheduleProblem): boolean => p.cron !== null || p.tz || p.grace;
