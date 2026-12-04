// "Possibly caused by deploy X" (BUSINESS_LOGIC 10): an incident that starts within the window after a deploy of a related service in
// its environment gets the link of core (`findDeployLink`): the latest such deploy, as a `note` event `{kind: possible_deploy}`.
// The incident engine links an incident when it opens; the API links the incidents that are already there when a deploy is recorded
// (a CI job reports after the rollout, the clocks of the hosts differ, or both transactions ran at once and missed each other).
import { type Deploy as CoreDeploy, type DeployLinkResult, findDeployLink } from '@dozor/core/incidents';
import { type DeployModels, type DeployRecord, type IncidentRecord, type Tenant } from './models.ts';

/** BUSINESS_LOGIC 10 says 30 minutes. Q-23 (30 min or 2 h) is open: this is the one place to change. */
export const DEPLOY_LINK_WINDOW_MS = 30 * 60_000;
/** Incidents looked at for one new deploy; more than this in one environment within the window is an outage, not a link. */
export const MAX_LINKED_INCIDENTS = 100;
/** Deploys looked at for one incident: the latest win, and nobody deploys a service hundreds of times in 30 minutes. */
export const MAX_CANDIDATE_DEPLOYS = 200;

// Sequelize 6 operators are registered symbols (see app/pagination.ts): the API has no dependency on sequelize of its own.
const OP = { and: Symbol.for('and'), gte: Symbol.for('gte'), lte: Symbol.for('lte') } as const;

/**
 * The services whose deploy may have caused an incident of `rootServiceId`: the service itself and the services it depends on
 * (service_deps, one level, suggested ones too: a dependency that is only suggested is still a likely cause).
 */
export async function relatedServiceIds(tenant: Tenant, rootServiceId: string): Promise<ReadonlySet<string>> {
  const deps = await tenant.models.ServiceDep.findAll({
    where: { serviceId: rootServiceId },
    attributes: ['dependsOnId'],
    transaction: tenant.transaction,
  });
  return new Set([rootServiceId, ...deps.map((dep) => dep.dependsOnId)]);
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

function isLinkTo(data: unknown, deployId: string): boolean {
  return typeof data === 'object' && data !== null && Reflect.get(data, 'kind') === 'possible_deploy' && Reflect.get(data, 'deployId') === deployId;
}

/**
 * After a deploy is stored: every incident of its environment that started within the window after it and whose best link (core) is
 * this deploy gets the note, once. Returns the incidents linked now with the ids of their new events.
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
  const linked: { incidentId: string; eventId: string }[] = [];
  for (const incident of incidents) {
    const result = await deployLinkOf(tenant, models, incident);
    if (result.status !== 'linked' || result.link.deployId !== deploy.id) continue;
    const notes = await models.IncidentEvent.findAll({
      where: { incidentId: incident.id, type: 'note' },
      attributes: ['id', 'incidentId', 'type', 'data'],
      transaction: tenant.transaction,
    });
    if (notes.some((note) => isLinkTo(note.data, deploy.id))) continue;
    // The event of core (`note`, `{kind: possible_deploy, deployId, version}`); its time is the time of the database.
    const { link } = result;
    const created = await models.IncidentEvent.create(
      { orgId: tenant.orgId, incidentId: incident.id, type: 'note', actorId: null, data: { kind: 'possible_deploy', deployId: link.deployId, version: link.version } },
      { transaction: tenant.transaction },
    );
    linked.push({ incidentId: incident.id, eventId: created.id });
  }
  return linked;
}
