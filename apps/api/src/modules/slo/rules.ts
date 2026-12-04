// What an SLO may be and what a member sees of it. Pure functions: the controller reads the rows, these decide.
import { objectView, type Role } from '@dozor/core/config';
import { SloError } from '@dozor/core/slo';
import type { Slo } from '@dozor/contracts/slo';
import type { z } from 'zod';
import { ApiError } from '../../app/index.ts';
import { formatTarget, targetMilliOf } from './budget.ts';
import type { CheckRef, EnvFilter, SloFields, StoredSlo } from './store.ts';

/** The SLI of a request (create, or the merged one of a change). */
export interface SliInput {
  readonly kind: 'availability' | 'latency';
  readonly check_ids: readonly string[];
  readonly route?: string | undefined;
  readonly threshold_ms?: number | undefined;
}

export interface SloInput {
  readonly name: string;
  readonly service_ids: readonly string[];
  readonly sli: SliInput;
  readonly target: number;
  readonly window_days: number;
}

const invalid = (message: string, field: string): ApiError => new ApiError('validation_failed', message, { field });

/** The target as numeric text; 100% and more than 3 decimals are refused as core refuses them (Q-37 open for 100%). */
export function targetText(target: number): string {
  try {
    return formatTarget(targetMilliOf(target));
  } catch (error) {
    if (error instanceof SloError) {
      const message = error.code === 'target_without_budget' ? 'a 100% target has no error budget' : 'a target is a percent with at most 3 decimals below 100';
      throw invalid(message, 'body.target');
    }
    throw error;
  }
}

function unique(ids: readonly string[], field: string): string[] {
  const lower = ids.map((id) => id.toLowerCase());
  if (new Set(lower).size !== lower.length) throw invalid('an id is repeated', field);
  return lower;
}

/**
 * The fields to store for `input`, checked against what the company has:
 * - every service exists (a service of the stored SLO that was deleted since may stay, like the trigger of the table allows);
 * - every check of the SLI that exists belongs to one of the services; a check that does not exist may stay only when the stored SLO
 *   already had it (deleted since), a new one must exist.
 * `services` are the ids among the requested ones that exist, `checks` the existing checks among the requested ones.
 */
export function sloFields(input: SloInput, before: StoredSlo | null, services: readonly string[], checks: readonly CheckRef[]): SloFields {
  const serviceIds = unique(input.service_ids, 'body.service_ids');
  const checkIds = unique(input.sli.check_ids, 'body.sli.check_ids');
  const known = new Set(services.map((id) => id.toLowerCase()));
  const had = new Set(before?.serviceIds.map((id) => id.toLowerCase()) ?? []);
  if (!serviceIds.every((id) => known.has(id) || had.has(id))) throw invalid('a service does not exist', 'body.service_ids');
  const found = new Map(checks.map((c) => [c.id.toLowerCase(), c]));
  const hadChecks = new Set(storedCheckIds(before));
  const listed = new Set(serviceIds);
  for (const id of checkIds) {
    const check = found.get(id);
    if (check === undefined) {
      if (!hadChecks.has(id)) throw invalid('a check does not exist', 'body.sli.check_ids');
    } else if (!listed.has(check.serviceId.toLowerCase())) {
      throw invalid('a check belongs to a service that is not one of the SLO', 'body.sli.check_ids');
    }
  }
  const { kind, route, threshold_ms: thresholdMs } = input.sli;
  const sli: Record<string, unknown> = { kind, check_ids: checkIds };
  if (route !== undefined) sli['route'] = route;
  if (kind === 'latency') {
    if (thresholdMs === undefined) throw invalid('a latency SLI needs threshold_ms', 'body.sli.threshold_ms');
    sli['threshold_ms'] = thresholdMs;
  }
  return { name: input.name, serviceIds, sli, target: targetText(input.target), windowDays: input.window_days };
}

/** The check ids of a stored SLI; [] when the stored value has another shape. */
export function storedCheckIds(slo: StoredSlo | null): string[] {
  const ids = slo?.sli['check_ids'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()) : [];
}

/** The stored SLO as a request would send it: the base of a change. */
export function inputOf(slo: StoredSlo): SloInput {
  const { kind, route, threshold_ms: thresholdMs } = slo.sli;
  return {
    name: slo.name,
    service_ids: slo.serviceIds,
    sli: {
      kind: kind === 'latency' ? 'latency' : 'availability',
      check_ids: storedCheckIds(slo),
      route: typeof route === 'string' ? route : undefined,
      threshold_ms: typeof thresholdMs === 'number' ? thresholdMs : undefined,
    },
    target: Number(slo.target),
    window_days: slo.windowDays,
  };
}

/** The answer of the contract. */
export function sloOf(slo: StoredSlo): z.input<typeof Slo> {
  return { id: slo.id, name: slo.name, service_ids: [...slo.serviceIds], sli: slo.sli as z.input<typeof Slo>['sli'], target: Number(slo.target), window_days: slo.windowDays };
}

/** What the audit log keeps of an SLO. */
export function auditOf(slo: StoredSlo): Record<string, unknown> {
  // The target as the API shows it (a number), not the numeric text of the column.
  return { id: slo.id, name: slo.name, service_ids: [...slo.serviceIds], sli: slo.sli, target: Number(slo.target), window_days: slo.windowDays };
}

export interface Viewer {
  readonly role: Role;
  /** null: every environment. */
  readonly envScope: readonly string[] | null;
}

/**
 * Whose results count for the budget a member sees. An unlimited member: every environment (null). A member limited to some
 * environments (Q-51: an SLO is shown to them, only the data of their environments): per check, the environments `objectView` of
 * core gives for it; a check that is gone or not seen counts nothing.
 */
export function envFilterFor(viewer: Viewer, checks: readonly CheckRef[], serviceEnvs: ReadonlyMap<string, readonly string[]>, companyEnvIds: readonly string[]): EnvFilter {
  if (viewer.envScope === null) return null;
  const filter = new Map<string, readonly string[]>();
  for (const check of checks) {
    const view = objectView(viewer, { kind: 'check', envIds: check.envIds, serviceEnvIds: serviceEnvs.get(check.serviceId) ?? [] }, companyEnvIds);
    if (view.visible) filter.set(check.id, view.envIds);
  }
  return filter;
}
