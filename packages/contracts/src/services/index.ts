import { z } from 'zod';
import {
  NONE,
  Name,
  NoContent,
  Page,
  ServiceState,
  ServiceType,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  pageQueryShape,
  text,
  userOrToken,
} from '../common/index.ts';

export const MANAGED_BY = ['terraform'] as const;
export const ManagedBy = z.enum(MANAGED_BY);
/** Address of a service in an environment. For `http` a URL, for the other types a host or connection string; the server validates by type. */
export const BaseUrl = text(2048, 1);

export const ServiceEnv = z.object({ env_id: Uuid, base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const SERVICE_DEP_SOURCES = ['manual', 'traffic'] as const;
export const ServiceDep = z.object({ depends_on_id: Uuid, source: z.enum(SERVICE_DEP_SOURCES) });

export const Service = z.object({
  id: Uuid,
  name: Name,
  type: ServiceType,
  owner_team: text(80).nullable(),
  managed_by: ManagedBy.nullable(),
  envs: list(ServiceEnv, 100),
  deps: list(ServiceDep, 200),
  created_at: Timestamp,
});

export const ServiceEnvInput = z.strictObject({ env_id: Uuid, base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const CreateServiceRequest = z.strictObject({
  name: Name,
  type: ServiceType,
  owner_team: text(80, 1).nullable().optional(),
  managed_by: ManagedBy.nullable().optional(),
  envs: z.array(ServiceEnvInput).max(100).optional(),
});
/** The type of a service cannot change: it is absent here and an unknown key is rejected. */
export const UpdateServiceRequest = z.strictObject({
  name: Name.optional(),
  owner_team: text(80, 1).nullable().optional(),
  managed_by: ManagedBy.nullable().optional(),
});
export const ListServicesQuery = z.strictObject({ ...pageQueryShape, env: Uuid.optional(), type: ServiceType.optional() });

export const SetServiceEnvRequest = z.strictObject({ base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const MAX_DEPS = 200;
/** `PUT /services/{id}/deps`: the array replaces the dependencies. A cycle is rejected with `dependency_cycle`. */
export const SetDepsRequest = z.array(z.strictObject({ depends_on_id: Uuid })).max(MAX_DEPS);

export const GraphQuery = z.strictObject({ env: Uuid.optional() });
export const GraphNode = z.object({ id: Uuid, name: Name, type: ServiceType, state: ServiceState.optional() });
export const GraphEdge = z.object({ from: Uuid, to: Uuid, source: z.enum(SERVICE_DEP_SOURCES) });
export const ServiceGraph = z.object({ nodes: list(GraphNode, 1000), edges: list(GraphEdge, 5000) });

const IdParams = z.strictObject({ id: Uuid });
const SERVICES = userOrToken('services:write');

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'services.list', method: 'GET', path: '/api/v1/services', auth: SERVICES, query: ListServicesQuery, response: Page(Service), summary: 'Services' }),
  defineEndpoint({ ...NONE, id: 'services.create', method: 'POST', path: '/api/v1/services', auth: SERVICES, body: CreateServiceRequest, response: Service, summary: 'Create a service' }),
  // A literal segment: matched before `/services/{id}`.
  defineEndpoint({ ...NONE, id: 'services.graph', method: 'GET', path: '/api/v1/services/graph', auth: USER, query: GraphQuery, response: ServiceGraph, summary: 'Dependency graph of an environment' }),
  defineEndpoint({ ...NONE, id: 'services.get', method: 'GET', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, response: Service, summary: 'Service' }),
  defineEndpoint({ ...NONE, id: 'services.update', method: 'PATCH', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, body: UpdateServiceRequest, response: Service, summary: 'Change a service' }),
  defineEndpoint({ ...NONE, id: 'services.delete', method: 'DELETE', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, response: NoContent, status: 204, summary: 'Delete a service' }),
  defineEndpoint({
    ...NONE,
    id: 'services.setEnv',
    method: 'PUT',
    path: '/api/v1/services/{id}/envs/{env}',
    auth: SERVICES,
    params: z.strictObject({ id: Uuid, env: Uuid }),
    body: SetServiceEnvRequest,
    response: ServiceEnv,
    summary: 'Set the address and the on/off switch of a service in an environment',
  }),
  defineEndpoint({ ...NONE, id: 'services.setDeps', method: 'PUT', path: '/api/v1/services/{id}/deps', auth: SERVICES, params: IdParams, body: SetDepsRequest, response: list(ServiceDep, MAX_DEPS), summary: 'Replace the dependencies of a service' }),
] as const;
