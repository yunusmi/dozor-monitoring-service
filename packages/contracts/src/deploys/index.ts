import { z } from 'zod';
import { EnvKey, NONE, NameNotUuid, Page, Timestamp, USER, Uuid, defineEndpoint, pageQueryShape, text, userOrToken } from '../common/index.ts';
import { endpoints as metricsEndpoints } from './metrics.ts';

// The metrics of a service are read on the service screen next to the deploys: one import for the web. They live in this domain
// (metrics.ts) because a domain imports no other domain; services/index.ts is not part of T-154.
export * from './metrics.ts';

export const DEPLOY_SOURCES = ['ci', 'manual'] as const;
/**
 * `{service, env, version, deployed_by}`. A CI job knows names, the web app knows ids, so a service is an id or a
 * name and an environment is an id or a key (API.md does not say which). `deployed_by` is what a CI job says; for a person the server writes
 * who is signed in and the field is ignored (so it is optional here, and required in practice only for a token).
 */
export const CreateDeployRequest = z.strictObject({
  service: z.union([Uuid, NameNotUuid]),
  env: z.union([Uuid, EnvKey]),
  version: text(100, 1),
  deployed_by: text(200, 1).optional().describe('Who deployed. A CI token MUST send it (400 without); for a person the server stamps who is signed in and ignores it.'),
});
export const Deploy = z.object({
  id: Uuid,
  env_id: Uuid,
  service_id: Uuid,
  version: text(100, 1),
  deployed_by: text(200, 1),
  source: z.enum(DEPLOY_SOURCES),
  at: Timestamp,
});

/** A row of the list of a service: the deploy, its note and the first incident of the service in the 24 hours after it. */
export const FIRST_INCIDENT_WINDOW_S = 24 * 3600;
export const FirstIncident = z.object({ title: text(200, 1), after_s: z.int().min(0).max(FIRST_INCIDENT_WINDOW_S) });
export const ServiceDeploy = Deploy.extend({
  /** The commit or release note; null when none was recorded (the deploy has no such column yet). */
  message: text(500).nullable(),
  first_incident: FirstIncident.nullable(),
});
export const ListServiceDeploysQuery = z.strictObject({ ...pageQueryShape, env: Uuid.optional() });
export const ServiceDeploysParams = z.strictObject({ id: Uuid });

/** Record a deploy (CI token with deploys:write) */
export const deploysCreate = defineEndpoint({ ...NONE, id: 'deploys.create', action: 'deploys.mark', minRole: 'engineer', method: 'POST', path: '/api/v1/deploys', auth: userOrToken('deploys:write'), body: CreateDeployRequest, response: Deploy, summary: 'Record a deploy (CI token with deploys:write)' });

/** Deploys of a service, newest first */
export const deploysList = defineEndpoint({ ...NONE, id: 'deploys.list', action: 'services.view', method: 'GET', path: '/api/v1/services/{id}/deploys', auth: USER, params: ServiceDeploysParams, query: ListServiceDeploysQuery, response: Page(ServiceDeploy), summary: 'Deploys of a service, newest first' });

export const endpoints = [deploysCreate, deploysList, ...metricsEndpoints] as const;
