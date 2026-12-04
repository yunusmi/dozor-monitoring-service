import { z } from 'zod';
import { EnvKey, NONE, NameNotUuid, Timestamp, Uuid, defineEndpoint, text, userOrToken } from '../common/index.ts';

export const DEPLOY_SOURCES = ['ci', 'manual'] as const;
/**
 * `{service, env, version, deployed_by}`. A CI job knows names, the web app knows ids, so a service is an id or a
 * name and an environment is an id or a key (API.md does not say which).
 */
export const CreateDeployRequest = z.strictObject({
  service: z.union([Uuid, NameNotUuid]),
  env: z.union([Uuid, EnvKey]),
  version: text(100, 1),
  deployed_by: text(200, 1),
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

/** Record a deploy (CI token with deploys:write) */
export const deploysCreate = defineEndpoint({ ...NONE, id: 'deploys.create', action: 'deploys.mark', minRole: 'engineer', method: 'POST', path: '/api/v1/deploys', auth: userOrToken('deploys:write'), body: CreateDeployRequest, response: Deploy, summary: 'Record a deploy (CI token with deploys:write)' });

export const endpoints = [deploysCreate] as const;
