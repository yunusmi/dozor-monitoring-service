// "Possibly caused by deploy X" (BUSINESS_LOGIC 10): an incident that starts within the window after a deploy of a related service in
// its environment gets the link of core (`findDeployLink`): the latest such deploy, as a `note` event `{kind: possible_deploy}`.
// The incident engine links an incident when it opens; the API links the incidents that are already there when a deploy is recorded
// (a CI job reports after the rollout, the clocks of the hosts differ, or both transactions ran at once and missed each other).
import { DbError } from '@dozor/database/client';
import {
  type Deploy as CoreDeploy,
  DEPLOY_LINK_MAX_CANDIDATES,
  type DeployLinkResult,
  findDeployLink,
  INTERIM_DEPLOY_LINK_WINDOW_MS,
} from '@dozor/core/incidents';
import { type DeployModels, type DeployRecord, type IncidentRecord, type Tenant } from './models.ts';

/**
 * BUSINESS_LOGIC 10 says 30 minutes. Q-23 (30 min or 2 h) is open: the one place to change is core INTERIM_DEPLOY_LINK_WINDOW_MS, which
 * the incident engine links with at the opening too (T-379), so the two paths never use different windows.
 */
export const DEPLOY_LINK_WINDOW_MS = INTERIM_DEPLOY_LINK_WINDOW_MS;
/** Incidents looked at for one new deploy; more than this in one environment within the window is an outage, not a link. */
export const MAX_LINKED_INCIDENTS = 100;
/** Deploys looked at for one incident (`deployLinkOf`): core DEPLOY_LINK_MAX_CANDIDATES, the bound of the engine's opening as well. */
export const MAX_CANDIDATE_DEPLOYS = DEPLOY_LINK_MAX_CANDIDATES;
/** The most deploys one batch of incidents is matched against (the incidents of one window span at most twice the window). */
export const MAX_BATCH_DEPLOYS = 1000;
/** The unique index of migration 0003-02: one note per incident and deploy. */
export const DEPLOY_NOTE_KEY = 'incident_events_deploy_note_key';

// Sequelize 6 operators are registered symbols (see app/pagination.ts): the API has no dependency on sequelize of its own.
const OP = { and: Symbol.for('and'), gte: Symbol.for('gte'), lte: Symbol.for('lte') } as const;

/**
 * The services whose deploy may have caused an incident of `rootServiceId`: the service itself and the services it depends on
 * (service_deps, one level, suggested ones too: a dependency that is only suggested is still a likely cause).
 */
export async function relatedServiceIds(tenant: Tenant, rootServiceId: string): Promise<ReadonlySet<string>> {
  return (await relatedServiceIdsOf(tenant, [rootServiceId])).get(rootServiceId) ?? new Set([rootServiceId]);
}

/** `relatedServiceIds` of many services in one query. */
async function relatedServiceIdsOf(tenant: Tenant, rootServiceIds: readonly string[]): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const roots = [...new Set(rootServiceIds)];
  const related = new Map<string, Set<string>>(roots.map((id) => [id, new Set([id])]));
  if (roots.length === 0) return related;
  const deps = await tenant.models.ServiceDep.findAll({ where: { serviceId: roots }, attributes: ['serviceId', 'dependsOnId'], transaction: tenant.transaction });
  for (const dep of deps) related.get(dep.serviceId)?.add(dep.dependsOnId);
  return related;
}

const toCore = (row: DeployRecord): CoreDeploy => ({ id: row.id, envId: row.envId, serviceId: row.serviceId, version: row.version, at: row.at.getTime() });

/** The link of core for one incident, from the deploys stored in the window before it started. */
export async function deployLinkOf(tenant: Tenant, models: DeployModels, incident: IncidentRecord): Promise<DeployLinkResult> {
  if (incident.rootServiceId === null) return { status: 'none' };
  const related = await relatedServiceIds(tenant, incident.rootServiceId);
  const startedAt = incident.startedAt.getTime();
  const rows = await models.Deploy.findAll({
    where: {
      envId: incident.envId,
      serviceId: [...related],
      at: { [OP.gte]: new Date(startedAt - DEPLOY_LINK_WINDOW_MS), [OP.lte]: incident.startedAt },
    },
    attributes: ['id', 'envId', 'serviceId', 'version', 'at'],
    order: [['at', 'DESC'], ['id', 'DESC']],
    limit: MAX_CANDIDATE_DEPLOYS,
    transaction: tenant.transaction,
  });
  return findDeployLink({ incident: { envId: incident.envId, startedAt }, relatedServiceIds: related, deploys: rows.map(toCore), windowMs: DEPLOY_LINK_WINDOW_MS });
}

const isPossibleDeploy = (data: unknown): data is Record<string, unknown> => typeof data === 'object' && data !== null && Reflect.get(data, 'kind') === 'possible_deploy';
const deployIdOf = (data: unknown): string | null => {
  const id = isPossibleDeploy(data) ? Reflect.get(data, 'deployId') : null;
  return typeof id === 'string' ? id : null;
};

/**
 * After a deploy is stored: every incident of its environment that started within the window after it and whose best link (core) is
 * this deploy gets the note, once. Returns the incidents linked now with the ids of their new events.
 *
 * A fixed number of queries whatever the number of incidents: the incidents, their dependencies, the deploys of the window, the notes
 * they have, and the deploys those notes point to.
 *
 * A later deploy supersedes an older note: the incident already has a note for an older deploy, so the note of this one carries
 * `supersedes` (the newest older note by (at, id)). The table is append only for the API (no UPDATE, no DELETE for dozor_app), so the
 * older row STAYS and the incident then has two possible_deploy notes: a reader must show only the newest one (the incidents API
 * collapses them, acceptance of T-055). What is NOT added is a note for a deploy the incident already points to, or one that an even
 * later deploy has already replaced.
 */
export async function linkIncidentsTo(tenant: Tenant, models: DeployModels, deploy: DeployRecord): Promise<{ incidentId: string; eventId: string }[]> {
  const incidents = await models.Incident.findAll({
    where: {
      envId: deploy.envId,
      startedAt: { [OP.gte]: deploy.at, [OP.lte]: new Date(deploy.at.getTime() + DEPLOY_LINK_WINDOW_MS) },
    },
    attributes: ['id', 'envId', 'rootServiceId', 'startedAt'],
    order: [['startedAt', 'ASC'], ['id', 'ASC']],
    limit: MAX_LINKED_INCIDENTS,
    transaction: tenant.transaction,
  });
  const ofService = incidents.filter((incident) => incident.rootServiceId !== null);
  if (ofService.length === 0) return [];
  const related = await relatedServiceIdsOf(tenant, ofService.map((incident) => incident.rootServiceId ?? ''));
  const allRelated = [...new Set([...related.values()].flatMap((ids) => [...ids]))];
  const firstStart = Math.min(...ofService.map((incident) => incident.startedAt.getTime()));
  const lastStart = Math.max(...ofService.map((incident) => incident.startedAt.getTime()));
  const candidates = (
    await models.Deploy.findAll({
      where: { envId: deploy.envId, serviceId: allRelated, at: { [OP.gte]: new Date(firstStart - DEPLOY_LINK_WINDOW_MS), [OP.lte]: new Date(lastStart) } },
      attributes: ['id', 'envId', 'serviceId', 'version', 'at'],
      order: [['at', 'DESC'], ['id', 'DESC']],
      limit: MAX_BATCH_DEPLOYS,
      transaction: tenant.transaction,
    })
  ).map(toCore);

  const mine: IncidentRecord[] = [];
  for (const incident of ofService) {
    const ids = related.get(incident.rootServiceId ?? '') ?? new Set<string>();
    const result = findDeployLink({ incident: { envId: incident.envId, startedAt: incident.startedAt.getTime() }, relatedServiceIds: ids, deploys: candidates, windowMs: DEPLOY_LINK_WINDOW_MS });
    if (result.status === 'linked' && result.link.deployId === deploy.id) mine.push(incident);
  }
  if (mine.length === 0) return [];

  const notes = await models.IncidentEvent.findAll({
    where: { incidentId: mine.map((incident) => incident.id), type: 'note' },
    attributes: ['id', 'incidentId', 'type', 'data', 'at'],
    order: [['at', 'ASC'], ['id', 'ASC']],
    transaction: tenant.transaction,
  });
  const linkedTo = new Map<string, string[]>();
  for (const note of notes) {
    const deployId = deployIdOf(note.data);
    if (deployId !== null) linkedTo.set(note.incidentId, [...(linkedTo.get(note.incidentId) ?? []), deployId]);
  }
  const others = [...new Set([...linkedTo.values()].flat())].filter((id) => id !== deploy.id);
  const otherDeploys = others.length === 0 ? [] : await models.Deploy.findAll({ where: { id: others }, attributes: ['id', 'envId', 'serviceId', 'version', 'at'], transaction: tenant.transaction });
  const timeOf = new Map(otherDeploys.map((row) => [row.id, row] as const));

  const linked: { incidentId: string; eventId: string }[] = [];
  for (const incident of mine) {
    const existing = linkedTo.get(incident.id) ?? [];
    if (existing.includes(deploy.id)) continue;
    const newer = existing.some((id) => {
      const row = timeOf.get(id);
      return row !== undefined && (row.at.getTime() > deploy.at.getTime() || (row.at.getTime() === deploy.at.getTime() && row.id > deploy.id));
    });
    if (newer) continue;
    // The note of core (`note`, `{kind: possible_deploy, deployId, version}`); its time is the time of the database.
    const supersedes = existing[existing.length - 1];
    const values = { orgId: tenant.orgId, incidentId: incident.id, type: 'note', actorId: null, data: { kind: 'possible_deploy', deployId: deploy.id, version: deploy.version, ...(supersedes === undefined ? {} : { supersedes }) } } as const;
    // Two transactions at once both saw no note: the unique index (DEPLOY_NOTE_KEY) lets one win, the other skips it.
    const created = await tenant.savepoint(() => models.IncidentEvent.create(values, { transaction: tenant.transaction })).catch((error: unknown) => {
      if (error instanceof DbError && error.code === 'unique_violation' && error.constraint === DEPLOY_NOTE_KEY) return null;
      throw error;
    });
    if (created !== null) linked.push({ incidentId: incident.id, eventId: created.id });
  }
  return linked;
}
