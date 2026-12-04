// Rules of the maintenance screens that need no database (pure).
import { objectView, type Subject } from '@dozor/core/config';
import type { MaintenanceWindow } from '@dozor/contracts/maintenance';
import type { z } from 'zod';
import { ApiError, type WherePart } from '../../app/index.ts';
import type { WindowRecord } from './models.ts';

// Sequelize 6 operators are registered symbols (see app/pagination.ts): the API has no dependency on sequelize of its own.
const OP = { and: Symbol.for('and'), or: Symbol.for('or'), gte: Symbol.for('gte'), lte: Symbol.for('lte'), ne: Symbol.for('ne'), overlap: Symbol.for('overlap') } as const;

/**
 * The services a member sees (Q-51, core `objectView`): null for a member of every environment (no limit), else the services that have
 * one of their environments in scope. `serviceEnvs` are the rows of service_envs in the scope of the member.
 */
export function visibleServices(
  subject: Subject,
  serviceEnvs: readonly { readonly serviceId: string; readonly envId: string }[],
  companyEnvIds: readonly string[],
): ReadonlySet<string> | null {
  if (subject.envScope === null) return null;
  const byService = new Map<string, string[]>();
  for (const row of serviceEnvs) byService.set(row.serviceId, [...(byService.get(row.serviceId) ?? []), row.envId]);
  const seen = new Set<string>();
  for (const [serviceId, envIds] of byService) if (objectView(subject, { kind: 'service', envIds }, companyEnvIds).visible) seen.add(serviceId);
  return seen;
}

export interface ListFilter {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/**
 * The windows of a time range: those that end at or after `from` (a repeating window always, its later occurrences are expanded by
 * whoever reads it, core/incidents maintenance) and start at or before `to`. A range that ends before it starts is a client error.
 * `visible` limits the list to windows that name a service the member sees.
 */
export function listWhere(filter: ListFilter, visible: ReadonlySet<string> | null): WherePart {
  const parts: WherePart[] = [];
  if (filter.from !== undefined && filter.to !== undefined && Date.parse(filter.to) < Date.parse(filter.from)) {
    throw new ApiError('validation_failed', 'to must not be before from', { field: 'query.to' });
  }
  if (filter.from !== undefined) parts.push({ [OP.or]: [{ endsAt: { [OP.gte]: new Date(filter.from) } }, { repeat: { [OP.ne]: null } }] });
  if (filter.to !== undefined) parts.push({ startsAt: { [OP.lte]: new Date(filter.to) } });
  if (visible !== null) parts.push({ serviceIds: { [OP.overlap]: [...visible] } });
  return { [OP.and]: parts };
}

/** The answer of the contract; a limited member gets only the services they see. */
export function windowAnswer(row: WindowRecord, visible: ReadonlySet<string> | null): z.input<typeof MaintenanceWindow> {
  return {
    id: row.id,
    title: row.title,
    starts_at: row.startsAt.toISOString(),
    ends_at: row.endsAt.toISOString(),
    service_ids: visible === null ? [...row.serviceIds] : row.serviceIds.filter((id) => visible.has(id)),
    message: row.message,
    suppress_alerts: row.suppressAlerts,
    repeat: row.repeat,
  };
}

/** The services of a new window: ids in lower case, none twice (the database refuses a repetition too). */
export function serviceIdsOf(ids: readonly string[]): string[] {
  const lower = ids.map((id) => id.toLowerCase());
  if (new Set(lower).size !== lower.length) throw new ApiError('validation_failed', 'a service is named twice', { field: 'body.service_ids' });
  return lower;
}
